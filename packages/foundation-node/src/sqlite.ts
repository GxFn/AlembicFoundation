import { rename, rm } from 'node:fs/promises';
import { backup, DatabaseSync, type StatementSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { Fault } from '@alembic/foundation/fault';
import type { FactSink, Outcome } from '@alembic/foundation/observe';

export type SqlValue = null | number | bigint | string | Uint8Array;
export type Params = SqlValue[] | [Record<string, SqlValue>];

export interface Statement<Row> {
  get(...params: Params): Row | undefined;
  all(...params: Params): Row[];
  run(...params: Params): { changes: number; lastInsertRowid: bigint };
}
export interface SqliteConnection {
  readonly path: string;
  readonly readOnly: boolean;
  readonly inTransaction: boolean;
  prepare<Row = Record<string, SqlValue>>(
    sql: string,
    options?: { bigints?: boolean; arrays?: boolean }
  ): Statement<Row>;
  exec(sql: string): void;
  // SQL-6：回调必须同步，返回 Promise 的回调在类型上被拒绝，运行时抛 TypeError。
  atomic<T>(work: () => T extends PromiseLike<unknown> ? never : T): T;
  // SQL-14：读快照，回调中的读取看到同一时刻已提交的内容；回调同样必须同步。
  read<T>(work: () => T extends PromiseLike<unknown> ? never : T): T;
  dataVersion(): number;
  backup(targetPath: string): Promise<void>;
  close(): Promise<void>;
}

const CACHE_SIZE = 128; // 决定 S7：固定值，不做成选项
// 嵌套的保存点按层编号：回调释放了它时 RELEASE 失败，而不是落到外层的同名保存点（SQL-9）。
const SAVEPOINT = 'alembic_atomic';
const RETRY_MS = 5; // 切换日志模式时两次尝试的间隔
const ALL_PAGES = 2 ** 31 - 1; // node 接受的最大步长：备份一步复制全部页

export function sqliteErrorCode(error: unknown): number | undefined {
  const code = (error as { errcode?: unknown } | null | undefined)?.errcode;
  return typeof code === 'number' ? code : undefined;
}
// SQL-8、SQL-12：只有锁等待超时转为 BUSY，其余 SQLite 错误原样抛出。
const busy = (error: unknown) =>
  ((sqliteErrorCode(error) ?? 0) & 0xff) === 5
    ? new Fault('BUSY', 'sqlite lock wait timed out', { cause: error })
    : error;

export function openSqlite(options: {
  path: string;
  mode: 'read' | 'write';
  create?: boolean;
  busyTimeoutMs: number;
  journalMode?: 'wal' | 'delete';
  onFact?: FactSink;
}): SqliteConnection {
  const { path, mode, create = false, busyTimeoutMs, journalMode = 'wal', onFact } = options;
  if (!Number.isSafeInteger(busyTimeoutMs) || busyTimeoutMs < 0) {
    throw new RangeError('invalid sqlite busyTimeoutMs');
  }
  const readOnly = mode === 'read';
  // SQL-1：path 永远按文件路径解释。node:sqlite 把 file: 开头的字符串当作 URI，所以一律转成 file: URL，
  // 打开时解析一次，备份的只读连接沿用。mode=rw 让“文件必须存在”与打开成为同一步，没有时间差。
  const file = pathToFileURL(path);
  const at = (access: 'ro' | 'rw' | 'rwc') => {
    const url = new URL(file);
    url.search = `mode=${access}`;
    return url;
  };
  const location = path === ':memory:' ? path : at(readOnly ? 'ro' : create ? 'rwc' : 'rw');
  const db = new DatabaseSync(location, {
    readOnly,
    timeout: busyTimeoutMs,
    enableForeignKeyConstraints: true,
  });
  if (!readOnly) {
    // SQL-8：切换日志模式要把读锁升级为独占锁，SQLite 为避免死锁此时不调用忙等待、立即报忙，
    // 只能在截止时间内自己重试。已是目标模式时 SQLite 不取锁，第一次就成功。
    const deadline = performance.now() + busyTimeoutMs;
    for (;;) {
      try {
        db.exec(`PRAGMA journal_mode = ${journalMode === 'wal' ? 'WAL' : 'DELETE'}`);
        break;
      } catch (error) {
        const fault = busy(error);
        if (fault === error || performance.now() >= deadline) {
          // SQL-2：打开途中失败时先关闭连接再抛错。
          db.close();
          throw fault;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RETRY_MS);
      }
    }
  }

  const statements = new Map<string, StatementSync>();
  const copies = new Set<Promise<void>>(); // 进行中的备份，close() 等它们结束（SQL-10）
  let closed = false;
  let closing: Promise<void> | undefined;
  const use = () => {
    if (closed) {
      throw new Fault('CLOSED', 'sqlite connection closed');
    }
    return db;
  };
  // SQL-12：用自己的只读连接在一个读事务里一步复制全部页，本连接的事务与并发写入都不影响它。
  // 先写目标所在目录的临时文件，成功后改名替换目标。
  async function copyTo(targetPath: string) {
    // 让出一次：在 atomic() 回调中调用时，等该事务提交后再取读锁；delete 日志模式下读者会挡住提交。
    await null;
    const temp = `${targetPath}.${Math.random().toString(36).slice(2)}.tmp`;
    try {
      const source = new DatabaseSync(at('ro'), { readOnly: true, timeout: busyTimeoutMs });
      try {
        // 先用语句取读锁：等待超时的错误码在这里保留，node 的 backup() 会把它报成 0。
        source.exec('BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1');
        await backup(source, pathToFileURL(temp), { rate: ALL_PAGES }); // 目标同样按文件路径（SQL-1）
      } finally {
        source.close();
      }
      await rename(temp, targetPath);
    } catch (error) {
      // SQL-12：失败时删除临时文件，目标保持原状；等读锁超时按 SQL-8 得到 BUSY。
      await rm(temp, { force: true });
      throw busy(error);
    }
  }
  const report = (outcome: Outcome, dispatched: boolean, waitMs: number, runMs: number) => {
    try {
      onFact?.({ op: 'sqlite.atomic', outcome, dispatched, waitMs, runMs });
    } catch {
      // OBS-3：观测失败不能影响操作结果。
    }
  };
  let depth = 0; // 正在执行的 atomic() 回调层数：大于 0 时的 atomic() 是嵌套调用（SQL-5）
  // SQL-6、SQL-14：异步回调的后半段会落在事务之外，只能拒绝。
  const synchronous = <T>(result: T): T => {
    if (typeof (result as { then?: unknown } | null)?.then === 'function') {
      throw new TypeError('sqlite work must be synchronous');
    }
    return result;
  };
  const call = <T>(work: () => T): T => {
    depth++;
    try {
      return synchronous(work());
    } finally {
      depth--;
    }
  };
  // SQL-9：事务或保存点已不在，无法确认回调提交了什么。
  const unknown = (cause?: unknown) =>
    new Fault('OUTCOME_UNKNOWN', 'sqlite transaction outcome unknown', { cause });
  // SQL-13：事务在回调执行期间被结束后，经本连接的语句不再执行，不会以自动提交方式生效。
  const ready = () => {
    if (depth > 0 && !use().isTransaction) {
      throw unknown();
    }
    return use();
  };
  // SQL-7、SQL-9：撤销成功时原错误照旧；撤销失败说明事务或保存点已不在，结果无法确认。
  // 回调关闭了连接时，关闭已经回滚（SQL-10）。
  const undo = (error: unknown, sql: string) => {
    if (closed) {
      return error;
    }
    try {
      db.exec(sql);
      return error;
    } catch {
      // SQL-9：没有可撤销的事务或保存点。
      return unknown(error);
    }
  };

  function nested<T>(work: () => T): T {
    const name = `${SAVEPOINT}${depth}`;
    ready().exec(`SAVEPOINT ${name}`);
    let result: T;
    try {
      result = call(work);
    } catch (error) {
      // SQL-5、SQL-7：只撤销内层；保存点或事务已不在时按 SQL-9 得到 OUTCOME_UNKNOWN。
      throw undo(error, `ROLLBACK TO ${name}; RELEASE ${name}`);
    }
    const connection = use();
    try {
      connection.exec(`RELEASE ${name}`);
    } catch (error) {
      // SQL-9：回调释放了这个保存点或结束了事务，无法确认它提交了什么。
      throw unknown(error);
    }
    return result;
  }

  function atomic<T>(work: () => T): T {
    if (depth > 0) {
      return nested(work);
    }
    if (closed) {
      report('CLOSED', false, 0, 0);
    }
    if (use().isTransaction) {
      // SQL-5、SQL-14：atomic() 只在自己开启的写事务中执行，不接管 exec() 或 read() 开启的事务。
      report('FAILED', false, 0, 0);
      throw new TypeError('sqlite atomic() inside a transaction it did not start');
    }
    const submitted = performance.now();
    try {
      db.exec('BEGIN IMMEDIATE'); // 决定 S5
    } catch (error) {
      // SQL-8：没有取得写锁，什么也没写。
      const fault = busy(error);
      report(fault === error ? 'FAILED' : 'BUSY', false, performance.now() - submitted, 0);
      throw fault;
    }
    const began = performance.now();
    let outcome: Outcome = 'FAILED';
    let failure: unknown; // 回调抛出的错误
    try {
      let result: T;
      try {
        result = call(work);
      } catch (error) {
        // SQL-7：事务仍在则回滚、原样抛出；已不在则按 SQL-9 得到 OUTCOME_UNKNOWN。
        failure = error;
        throw undo(error, 'ROLLBACK');
      }
      const connection = use(); // 回调关闭了连接后正常返回：CLOSED（SQL-10）
      try {
        connection.exec('COMMIT');
      } catch (error) {
        // SQL-9：回滚成功说明没有提交，按原错误处理（忙按 SQL-8 得到 BUSY）；否则结果无法确认。
        // 回调自行结束了事务时 COMMIT 也在这里失败。
        const settled = undo(error, 'ROLLBACK');
        throw settled === error ? busy(error) : settled;
      }
      outcome = 'OK';
      return result;
    } catch (error) {
      // OBS-1 与 5.5：本模块作出的决定用错误码，回调抛出而原样传出的一律记 FAILED。
      if (error !== failure && error instanceof Fault) {
        outcome = error.code;
      }
      throw error;
    } finally {
      report(outcome, true, began - submitted, performance.now() - began);
    }
  }

  // SQL-14：延迟的 BEGIN 不取写锁，事务中的读取共用一个快照；已在事务中时沿用它。
  function read<T>(work: () => T): T {
    if (ready().isTransaction) {
      return synchronous(work());
    }
    db.exec('BEGIN');
    let result: T;
    try {
      result = synchronous(work());
    } catch (error) {
      // SQL-14：回滚后原样抛出；回调关闭了连接或自行结束了读事务时，没有可回滚的。
      if (!closed && db.isTransaction) {
        db.exec('ROLLBACK');
      }
      throw error;
    }
    const connection = use(); // 回调关闭了连接后正常返回：CLOSED（SQL-10）
    try {
      connection.exec('COMMIT');
    } catch (error) {
      // SQL-14：回调写过而提交失败时事务仍开着，回滚后原样抛出，连接不留在事务中。
      if (connection.isTransaction) {
        connection.exec('ROLLBACK');
      }
      throw error;
    }
    return result;
  }

  function prepare<Row = Record<string, SqlValue>>(
    sql: string,
    options: { bigints?: boolean; arrays?: boolean } = {}
  ) {
    const bigints = options.bigints === true;
    const key = `${bigints ? 'b' : '-'}${options.arrays ? 'a' : '-'}${sql}`;
    let statement = statements.get(key);
    if (statement) {
      statements.delete(key); // 重新插入以记为最近使用
    } else {
      statement = use().prepare(sql);
      statement.setReadBigInts(bigints);
      statement.setReturnArrays(options.arrays === true);
      if (statements.size >= CACHE_SIZE) {
        statements.delete(statements.keys().next().value!);
      }
    }
    statements.set(key, statement);
    const target = statement;
    const bind = (params: Params) => {
      ready(); // SQL-10、SQL-13
      return params as [Record<string, SqlValue>];
    };
    return {
      get: (...params: Params) => target.get(...bind(params)) as Row | undefined,
      all: (...params: Params) => target.all(...bind(params)) as Row[],
      run(...params: Params) {
        // SQL-10：先检查连接；关闭后语句已被 node 定稿，再设选项会抛 node 自己的错误。
        const values = bind(params);
        // SQL-3、决定 S6：普通 run 在行号超出安全整数时先写入再抛错，所以按 bigint 读回执。
        target.setReadBigInts(true);
        try {
          const { changes, lastInsertRowid } = target.run(...values);
          return { changes: Number(changes), lastInsertRowid: lastInsertRowid as bigint };
        } finally {
          target.setReadBigInts(bigints);
        }
      },
    };
  }

  return {
    path,
    readOnly,
    get inTransaction() {
      return use().isTransaction;
    },
    prepare,
    exec: (sql) => ready().exec(sql),
    atomic,
    read,
    dataVersion: () => Number(prepare('PRAGMA data_version').get()!.data_version),
    async backup(targetPath) {
      use();
      if (path === ':memory:') {
        throw new TypeError('sqlite :memory: database has no file to back up');
      }
      const copy = copyTo(targetPath);
      copies.add(copy);
      try {
        await copy;
      } finally {
        copies.delete(copy);
      }
    },
    close() {
      closing ??= (async () => {
        closed = true;
        statements.clear();
        const open = db.isTransaction;
        db.close(); // SQL-10：SQLite 关闭连接时回滚未结束的事务并释放锁
        await Promise.allSettled(copies); // SQL-10：备份用自己的连接，继续完成后才兑现
        if (open) {
          throw new Error('sqlite connection closed with an open transaction; rolled back');
        }
      })();
      return closing;
    },
  };
}

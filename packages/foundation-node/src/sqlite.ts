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
  atomic<T>(work: () => T): T;
  dataVersion(): number;
  backup(targetPath: string): Promise<void>;
  close(): Promise<void>;
}

const CACHE_SIZE = 128; // 决定 S7：固定值，不做成选项
const SAVEPOINT = 'alembic_atomic'; // 保存点严格后进先出，同名时总是落到最内层
const RETRY_MS = 5; // 切换日志模式时两次尝试的间隔

export function sqliteErrorCode(error: unknown): number | undefined {
  const code = (error as { errcode?: unknown } | null | undefined)?.errcode;
  return typeof code === 'number' ? code : undefined;
}
// SQL-8：只有锁等待超时转为 BUSY，其余 SQLite 错误原样抛出。
const busy = (error: unknown) =>
  ((sqliteErrorCode(error) ?? 0) & 0xff) === 5
    ? new Fault('BUSY', 'sqlite write lock wait timed out', { cause: error })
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
  let location: string | URL = path;
  if (!readOnly && !create && path !== ':memory:') {
    // SQL-1：mode=rw 让“文件必须存在”与打开成为同一步，没有先查再开的时间差。
    location = pathToFileURL(path);
    location.search = 'mode=rw';
  }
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
  let closed = false;
  let closing: Promise<void> | undefined;
  const use = () => {
    if (closed) {
      throw new Fault('CLOSED', 'sqlite connection closed');
    }
    return db;
  };
  // 回调可能在事务中关闭连接（SQL-10），关闭后不能再读事务状态。
  const active = () => !closed && db.isTransaction;
  const report = (outcome: Outcome, dispatched: boolean, waitMs: number, runMs: number) => {
    try {
      onFact?.({ op: 'sqlite.atomic', outcome, dispatched, waitMs, runMs });
    } catch {
      // OBS-3：观测失败不能影响操作结果。
    }
  };
  // SQL-6：异步回调的后半段会落在事务之外，只能拒绝。
  const call = <T>(work: () => T): T => {
    const result = work();
    if (typeof (result as { then?: unknown } | null)?.then === 'function') {
      throw new TypeError('atomic work must be synchronous');
    }
    return result;
  };
  // SQL-9：回调自行结束了事务，无法确认它提交了什么。
  const unknown = (cause?: unknown) =>
    new Fault('OUTCOME_UNKNOWN', 'sqlite transaction outcome unknown', { cause });

  function nested<T>(work: () => T): T {
    db.exec(`SAVEPOINT ${SAVEPOINT}`);
    try {
      const result = call(work);
      if (!use().isTransaction) {
        throw unknown();
      }
      db.exec(`RELEASE ${SAVEPOINT}`);
      return result;
    } catch (error) {
      // SQL-5、SQL-7：只撤销内层；SQLite 已自行结束事务时没有可回滚的保存点。
      if (active()) {
        db.exec(`ROLLBACK TO ${SAVEPOINT}; RELEASE ${SAVEPOINT}`);
      }
      throw error;
    }
  }

  function atomic<T>(work: () => T): T {
    if (closed) {
      report('CLOSED', false, 0, 0);
    }
    if (use().isTransaction) {
      return nested(work);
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
    // 观测规则：只有本模块作出的决定用错误码，回调抛出的一律记 FAILED。
    let outcome: Outcome = 'FAILED';
    try {
      const result = call(work);
      if (!use().isTransaction) {
        outcome = 'OUTCOME_UNKNOWN';
        throw unknown();
      }
      try {
        db.exec('COMMIT');
      } catch (error) {
        // SQL-9：事务仍然打开说明没有提交，回滚后按原错误处理；否则结果无法确认。
        const fault = db.isTransaction ? busy(error) : unknown(error);
        outcome = fault === error ? 'FAILED' : (fault as Fault).code;
        throw fault;
      }
      outcome = 'OK';
      return result;
    } catch (error) {
      // SQL-6、SQL-7、SQL-9：事务仍然打开时回滚，错误原样传出。
      if (active()) {
        db.exec('ROLLBACK');
      }
      throw error;
    } finally {
      report(outcome, true, began - submitted, performance.now() - began);
    }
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
      use();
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
    exec: (sql) => use().exec(sql),
    atomic,
    dataVersion: () => Number(prepare('PRAGMA data_version').get()!.data_version),
    async backup(targetPath) {
      await backup(use(), targetPath);
    },
    close() {
      closing ??= (async () => {
        closed = true;
        statements.clear();
        const open = db.isTransaction;
        try {
          if (open) {
            db.exec('ROLLBACK'); // SQL-10：先回滚，再如实报告
          }
        } finally {
          db.close();
        }
        if (open) {
          throw new Error('sqlite connection closed with an open transaction; rolled back');
        }
      })();
      return closing;
    },
  };
}

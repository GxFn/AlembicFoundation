import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Fault } from '@alembic/foundation/fault';
import type { JsonValue } from './receipts.js';
import type { SqliteConnection } from './sqlite.js';

export interface JournalRecord<S> {
  readonly key: string;
  readonly host: string;
  readonly instance: string;
  readonly epoch: number;
  readonly version: number;
  readonly finished: boolean;
  readonly state: S;
  readonly createdAt: number;
  readonly updatedAt: number;
}
export interface Holder<S, E> {
  readonly key: string;
  commit(change: {
    state?: S;
    events?: readonly E[];
    finish?: boolean;
  }): { status: 'committed'; version: number } | { status: 'stale' };
}
export type TakeOver<S, E> =
  | { status: 'taken'; record: JournalRecord<S>; holder: Holder<S, E> }
  | { status: 'alive' | 'foreign' | 'finished' | 'missing' };
export type EventPage<E> =
  | { status: 'ok'; events: { seq: number; at: number; data: E }[]; next: number; more: boolean }
  | { status: 'reset'; floor: number; head: number }
  | { status: 'missing' };
export interface Journal<S, E> {
  create(key: string, state: S, events?: readonly E[]): Holder<S, E>;
  holding(): Holder<S, E>[];
  get(key: string): JournalRecord<S> | undefined;
  list(options: { host?: string; finished?: boolean; limit: number }): JournalRecord<S>[];
  isOwnerAlive(record: JournalRecord<S>): boolean;
  takeOver(key: string): TakeOver<S, E>;
  events(key: string, options: { after: number; limit: number }): EventPage<E>;
  prune(options: { finishedBefore: number; limit: number }): number;
  close(): Promise<void>;
}

// 表名与列归 Foundation；state 与事件内容对本模块是不透明的 JSON（决定 J6）。
// lease 是每次取得时生成的随机值，持有者凭它提交（JRN-2）：id 会被复用，回滚的插入不占用 id。
// head 是最新的事件序号，与记录一起保存，裁剪与接管都不改变它（JRN-7）。
const SCHEMA = `CREATE TABLE IF NOT EXISTS foundation_journal (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  host TEXT NOT NULL,
  instance TEXT NOT NULL,
  lease TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  version INTEGER NOT NULL,
  finished INTEGER NOT NULL,
  state TEXT NOT NULL,
  head INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS foundation_journal_age ON foundation_journal (host, finished, updated_at);
CREATE TABLE IF NOT EXISTS foundation_journal_event (
  record INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  at INTEGER NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (record, seq)
) STRICT, WITHOUT ROWID;`;
const COLUMNS = 'id, key, host, instance, epoch, version, finished, state, created_at, updated_at';
interface Row {
  id: number;
  key: string;
  host: string;
  instance: string;
  epoch: number;
  version: number;
  finished: number;
  state: string;
  created_at: number;
  updated_at: number;
}

// JRN-14：键与宿主种类存入 SQLite，node:sqlite 会把孤立代理项换成 U+FFFD，不同的值会变成同一个。
function named(text: string, what: string) {
  if (text === '' || !text.isWellFormed()) {
    throw new TypeError(`journal ${what} must be a non-empty well-formed string`);
  }
}
// JRN-14：SQLite 把负数 LIMIT 当作不限。
function counted(value: number, what: string, least = 1) {
  if (!Number.isSafeInteger(value) || value < least) {
    throw new RangeError(`invalid journal ${what}`);
  }
}
const busy = (error: unknown) =>
  (((error as { errcode?: number } | null)?.errcode ?? 0) & 0xff) === 5;
// JRN-6：只有 ENOENT 说明锁文件不存在；无权访问等其余错误原样抛出。
function exists(path: string) {
  try {
    statSync(path);
    return true;
  } catch (error) {
    // JRN-6：同上，无法确认不存在时不能判为已退出。
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

export function openJournal<S extends JsonValue, E extends JsonValue>(options: {
  connection: SqliteConnection;
  host: string;
  lockDirectory: string;
  maxEvents: number;
}): Journal<S, E> {
  const { connection, host, maxEvents } = options;
  named(host, 'host');
  counted(maxEvents, 'maxEvents');
  // JRN-14：空串会落到当前工作目录。
  if (options.lockDirectory === '') {
    throw new TypeError('journal lockDirectory must not be empty');
  }
  const { readOnly } = connection;
  // JRN-15：建表要随本次打开生效。在宿主的事务中打开，外层回滚后表消失，journal 却已返回。
  if (!readOnly && connection.inTransaction) {
    throw new TypeError('openJournal cannot run inside a transaction on a writable connection');
  }
  // 与 SQL-1 相同按文件路径解释：打开时解析成绝对路径，node:sqlite 不会把它当作 URI，之后改变工作目录也不影响。
  const directory = resolve(options.lockDirectory);
  const lockPath = (of: string) => join(directory, `${of}.lock`);
  const instance = randomUUID();
  // JRN-14：sqlite/sqlite@version-3.54.1:src/os_unix.c:180 定 MAX_PATHNAME 为 512，
  // sqlite/sqlite@version-3.54.1:src/pager.c:4864 在 nPathname+8 > mxPathname 时返回 SQLITE_CANTOPEN
  // （8 字节留给 -journal 后缀），所以超过 504 字节的路径打不开。在建表、建目录之前拒绝。
  if (Buffer.byteLength(lockPath(instance)) > 504) {
    throw new RangeError('journal lock file path is too long for SQLite');
  }
  let lock: DatabaseSync | undefined;
  if (!readOnly) {
    connection.atomic(() => connection.exec(SCHEMA));
    mkdirSync(directory, { recursive: true });
    // JRN-6：独占锁一直持有到关闭，进程以任何方式退出，操作系统都会释放它。日志放在内存：
    // 空库上的写事务要初始化第一页，默认的日志模式会为此建出 -journal 文件，进程被杀后留下。
    lock = new DatabaseSync(lockPath(instance), { timeout: 0 });
    lock.exec('PRAGMA journal_mode = MEMORY; BEGIN EXCLUSIVE');
  }

  // JRN-6：持有者的独占锁挡住一切读取。探测只取共享锁，多个进程同时探测同一个已退出的实例时
  // 互不阻挡；若也取独占锁，探测者之间会互相看成“存活”。
  function alive(of: string) {
    const path = lockPath(of);
    let probe: DatabaseSync;
    try {
      probe = new DatabaseSync(path, { readOnly: true, timeout: 0 });
    } catch (error) {
      // JRN-6：实例标识从不复用，确认锁文件不存在即已退出；文件在却打不开时原样抛出。
      if (exists(path)) {
        throw error;
      }
      return false;
    }
    try {
      probe.prepare('SELECT 1 FROM sqlite_schema').get();
      return false;
    } catch (error) {
      // JRN-6：取不到共享锁，持有者仍在；其余错误原样抛出。
      if (busy(error)) {
        return true;
      }
      throw error;
    } finally {
      probe.close();
    }
  }

  let closing: Promise<void> | undefined;
  const live = () => {
    if (closing) {
      throw new Fault('CLOSED', 'journal closed');
    }
  };
  // JRN-11：只读连接没有存活标记，不能持有或删除记录。
  const writable = () => {
    live();
    if (readOnly) {
      throw new TypeError('journal on a read-only connection cannot write');
    }
  };
  // JRN-11：只读连接不建表；表还不存在时读取结果为空。
  const absent = () =>
    readOnly &&
    connection
      .prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'foundation_journal'")
      .get() === undefined;
  const record = (row: Row): JournalRecord<S> => ({
    key: row.key,
    host: row.host,
    instance: row.instance,
    epoch: row.epoch,
    version: row.version,
    finished: row.finished === 1,
    state: JSON.parse(row.state),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

  // JRN-7：序号接着记录里保存的最新序号；JRN-9：在同一事务中裁剪最旧的事件。
  function append(id: number, head: number, events: readonly E[], at: number) {
    const insert = connection.prepare(
      'INSERT INTO foundation_journal_event (record, seq, at, data) VALUES (?, ?, ?, ?)'
    );
    events.forEach((data, i) => {
      insert.run(id, head - events.length + i + 1, at, JSON.stringify(data));
    });
    connection
      .prepare('DELETE FROM foundation_journal_event WHERE record = ? AND seq <= ?')
      .run(id, head - maxEvents);
  }

  // JRN-2：持有者凭取得时的租约提交。记录被接管、已结束，或取得所在的事务已回滚，租约都对不上。
  const holder = (id: number, key: string, lease: string): Holder<S, E> => ({
    key,
    commit({ state, events = [], finish = false }) {
      live();
      // JRN-2、JRN-4：校验与改写是同一条语句。JRN-3：状态、事件与结束标记在同一事务。
      return connection.atomic(() => {
        const at = Date.now();
        const row = connection
          .prepare<{ version: number; head: number }>(
            `UPDATE foundation_journal SET state = coalesce(?, state), version = version + 1,
               finished = ?, head = head + ?, updated_at = ?
             WHERE id = ? AND lease = ? AND finished = 0 RETURNING version, head`
          )
          .get(
            state === undefined ? null : JSON.stringify(state),
            finish ? 1 : 0,
            events.length,
            at,
            id,
            lease
          );
        if (!row) {
          return { status: 'stale' } as const;
        }
        append(id, row.head, events, at);
        return { status: 'committed', version: row.version } as const;
      });
    },
  });

  return {
    create(key, state, events = []) {
      writable();
      named(key, 'key');
      // JRN-1：初始状态与事件在同一事务写入，归本实例持有，代次为 1。
      return connection.atomic(() => {
        const at = Date.now();
        const lease = randomUUID();
        const { lastInsertRowid } = connection
          .prepare(
            `INSERT INTO foundation_journal (key, host, instance, lease, epoch, version, finished,
               state, head, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1, 0, ?, ?, ?, ?)`
          )
          .run(key, host, instance, lease, JSON.stringify(state), events.length, at, at);
        const id = Number(lastInsertRowid);
        append(id, events.length, events, at);
        return holder(id, key, lease);
      });
    },
    holding() {
      live();
      return connection.read(() =>
        absent()
          ? []
          : connection
              .prepare<{ id: number; key: string; lease: string }>(
                'SELECT id, key, lease FROM foundation_journal WHERE instance = ? AND finished = 0 ORDER BY id'
              )
              .all(instance)
              .map((row) => holder(row.id, row.key, row.lease))
      );
    },
    get(key) {
      live();
      named(key, 'key');
      return connection.read(() => {
        const row = absent()
          ? undefined
          : connection
              .prepare<Row>(`SELECT ${COLUMNS} FROM foundation_journal WHERE key = ?`)
              .get(key);
        return row && record(row);
      });
    },
    list({ host: of, finished, limit }) {
      live();
      if (of !== undefined) {
        named(of, 'host');
      }
      counted(limit, 'limit');
      return connection.read(() =>
        absent()
          ? []
          : connection
              .prepare<Row>(
                `SELECT ${COLUMNS} FROM foundation_journal
                 WHERE (?1 IS NULL OR host = ?1) AND (?2 IS NULL OR finished = ?2)
                 ORDER BY id DESC LIMIT ?3`
              )
              .all(of ?? null, finished === undefined ? null : Number(finished), limit)
              .map(record)
      );
    },
    isOwnerAlive(of) {
      live();
      return alive(of.instance);
    },
    takeOver(key) {
      writable();
      named(key, 'key');
      // JRN-5：判定与改写在同一个写事务中，多个进程同时接管时，后来者看到的已是新的持有者。
      return connection.atomic((): TakeOver<S, E> => {
        const row = connection
          .prepare<Row>(`SELECT ${COLUMNS} FROM foundation_journal WHERE key = ?`)
          .get(key);
        if (!row) {
          return { status: 'missing' };
        }
        if (row.finished === 1) {
          return { status: 'finished' };
        }
        if (row.host !== host) {
          return { status: 'foreign' };
        }
        if (alive(row.instance)) {
          return { status: 'alive' };
        }
        const epoch = row.epoch + 1;
        const lease = randomUUID();
        connection
          .prepare('UPDATE foundation_journal SET instance = ?, lease = ?, epoch = ? WHERE id = ?')
          .run(instance, lease, epoch, row.id);
        rmSync(lockPath(row.instance), { force: true }); // 原实例已退出，它的锁文件不再有用
        return {
          status: 'taken',
          record: record({ ...row, instance, epoch }),
          holder: holder(row.id, key, lease),
        };
      });
    },
    events(key, { after, limit }) {
      live();
      named(key, 'key');
      counted(after, 'cursor', 0);
      counted(limit, 'limit');
      // JRN-8：保留范围与本页取自同一个读快照，裁剪不会落在两次读取之间。
      return connection.read((): EventPage<E> => {
        const row = absent()
          ? undefined
          : connection
              .prepare<{ id: number; head: number }>(
                'SELECT id, head FROM foundation_journal WHERE key = ?'
              )
              .get(key);
        if (!row) {
          return { status: 'missing' };
        }
        const floor =
          connection
            .prepare<{ floor: number | null }>(
              'SELECT min(seq) AS floor FROM foundation_journal_event WHERE record = ?'
            )
            .get(row.id)!.floor ?? row.head + 1;
        if (after < floor - 1 || after > row.head) {
          return { status: 'reset', floor, head: row.head };
        }
        const events = connection
          .prepare<{ seq: number; at: number; data: string }>(
            'SELECT seq, at, data FROM foundation_journal_event WHERE record = ? AND seq > ? ORDER BY seq LIMIT ?'
          )
          .all(row.id, after, limit)
          .map(({ seq, at, data }) => ({ seq, at, data: JSON.parse(data) }));
        const next = events.at(-1)?.seq ?? after;
        return { status: 'ok', events, next, more: next < row.head };
      });
    },
    prune({ finishedBefore, limit }) {
      writable();
      counted(limit, 'limit');
      // JRN-14：NaN 让比较永远为假，什么都不删也不报错。
      if (!Number.isFinite(finishedBefore)) {
        throw new RangeError('journal finishedBefore must be a finite number');
      }
      // JRN-10：只删本宿主种类、已结束且早于 finishedBefore 的，从最早结束的开始，事件随记录删除。
      const doomed = `SELECT id FROM foundation_journal WHERE host = ? AND finished = 1
        AND updated_at < ? ORDER BY updated_at, id LIMIT ?`;
      return connection.atomic(() => {
        connection
          .prepare(`DELETE FROM foundation_journal_event WHERE record IN (${doomed})`)
          .run(host, finishedBefore, limit);
        return connection
          .prepare(`DELETE FROM foundation_journal WHERE id IN (${doomed})`)
          .run(host, finishedBefore, limit).changes;
      });
    },
    close() {
      // JRN-13：只释放并删除自己的存活标记，不改记录，宿主的连接由宿主关闭。
      closing ??= (async () => {
        if (lock) {
          lock.close();
          rmSync(lockPath(instance), { force: true });
        }
      })();
      return closing;
    },
  };
}

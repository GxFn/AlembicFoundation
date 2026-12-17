import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isFault } from '@alembic/foundation/fault';
import type { Fact } from '@alembic/foundation/observe';
import { createReceipts } from '@alembic/foundation-node/receipts';
import {
  openSqlite,
  type SqliteConnection,
  sqliteErrorCode,
} from '@alembic/foundation-node/sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { child, limitedChild } from './child.ts';

let dir: string;
const opened: SqliteConnection[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'alembic-sqlite-'));
});
afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((c) => c.close()));
  rmSync(dir, { recursive: true, force: true });
});

function open(options: Partial<Parameters<typeof openSqlite>[0]> = {}) {
  const connection = openSqlite({
    path: join(dir, 'db.sqlite'),
    mode: 'write',
    create: true,
    busyTimeoutMs: 0,
    ...options,
  });
  opened.push(connection);
  return connection;
}
function table(connection: SqliteConnection) {
  connection.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT UNIQUE)');
  return connection;
}
const insert = (connection: SqliteConnection, v: string) =>
  connection.prepare('INSERT INTO t(v) VALUES (?)').run(v);
const values = (connection: SqliteConnection) =>
  connection
    .prepare<{ v: string }>('SELECT v FROM t ORDER BY id')
    .all()
    .map((r) => r.v);
const insertPair = (connection: SqliteConnection) => {
  const add = connection.prepare("INSERT INTO t(v) VALUES ('w')");
  add.run();
  add.run();
};
const pragma = (connection: SqliteConnection, name: string) =>
  Object.values(connection.prepare(`PRAGMA ${name}`).get()!)[0];

// 返回 run 抛出的错误；没有抛错时测试失败。
function thrown(run: () => unknown): Error & { cause?: unknown } {
  try {
    run();
  } catch (error) {
    return error as Error & { cause?: unknown };
  }
  throw new Error('expected an error');
}

describe('sqlite', () => {
  test('SQL-1 只读或不创建时文件不存在则失败且不建文件，只读连接不改动数据库文件', async () => {
    const missing = join(dir, 'missing.sqlite');
    expect(() => open({ path: missing, mode: 'read' })).toThrow();
    expect(() => open({ path: missing, mode: 'write', create: false })).toThrow();
    expect(() => openSqlite({ path: missing, mode: 'write', busyTimeoutMs: 0 })).toThrow();
    expect(existsSync(missing)).toBe(false);

    table(open()).exec("INSERT INTO t(v) VALUES ('a')");
    const reader = open({ mode: 'read' });
    expect(reader.readOnly).toBe(true);
    expect(values(reader)).toEqual(['a']);
    let error: unknown;
    try {
      insert(reader, 'b');
    } catch (e) {
      error = e;
    }
    expect(sqliteErrorCode(error)).toBe(8);
    expect(() => reader.atomic(() => insert(reader, 'c'))).toThrow();
    expect(open({ create: false }).readOnly).toBe(false);
    // 临时表在临时库中，不属于数据库文件：只读连接可以用，数据库文件不变。
    const files = () => ['db.sqlite', 'db.sqlite-wal'].map((f) => readFileSync(join(dir, f)));
    const before = files();
    reader.exec('CREATE TEMP TABLE scratch(x)');
    reader.prepare('INSERT INTO scratch VALUES (?)').run(1);
    expect(reader.prepare('SELECT x FROM scratch').all()).toEqual([{ x: 1 }]);
    expect(files()).toEqual(before);
  });

  test('SQL-1 path 永远按文件路径解释：file: 开头的相对路径在当前目录建出同名文件，备份目标同样', async () => {
    // node:sqlite 把 file: 开头的字符串当作 URI：这个名字原本会打开一个内存库，不建任何文件。
    const name = 'file:x.db?mode=memory';
    const target = 'file:copy.db?mode=memory';
    const previous = process.cwd();
    process.chdir(dir);
    try {
      const created = table(open({ path: name }));
      insert(created, 'kept');
      await created.close();
      expect(readdirSync(dir)).toEqual([name]);
      // 只读打开与“必须已存在”的可写打开读到的是同一个文件。
      for (const mode of ['read', 'write'] as const) {
        const again = openSqlite({ path: name, mode, busyTimeoutMs: 0 });
        expect(again.path).toBe(name);
        expect(values(again)).toEqual(['kept']);
        await again.backup(target);
        await again.close();
      }
      expect(readdirSync(dir).sort()).toEqual([target, name].sort());
      const copy = openSqlite({ path: target, mode: 'read', busyTimeoutMs: 0 });
      expect(values(copy)).toEqual(['kept']);
      await copy.close();
      // 去掉 file: 前缀的同名文件没有被建出来。
      expect(existsSync(join(dir, 'x.db'))).toBe(false);
    } finally {
      process.chdir(previous);
    }
  });

  test('SQL-2 打开后外键、锁等待和日志模式已生效，打开途中失败先关闭连接', async () => {
    const writer = table(open({ busyTimeoutMs: 1234 }));
    expect(pragma(writer, 'foreign_keys')).toBe(1);
    expect(pragma(writer, 'busy_timeout')).toBe(1234);
    expect(pragma(writer, 'journal_mode')).toBe('wal');
    const reader = open({ mode: 'read', busyTimeoutMs: 77 });
    expect(pragma(reader, 'foreign_keys')).toBe(1);
    expect(pragma(reader, 'busy_timeout')).toBe(77);

    // 另一个连接还开着时，WAL 不能切回 delete：打开失败。
    expect(() => open({ journalMode: 'delete' })).toThrow();
    await writer.close();
    await reader.close();
    // 失败的那次打开若没有关闭连接，它会继续占着 WAL，这里的切换就会失败。
    const reset = open({ journalMode: 'delete' });
    expect(pragma(reset, 'journal_mode')).toBe('delete');
    expect(() => openSqlite({ path: ':memory:', mode: 'write', busyTimeoutMs: -1 })).toThrow(
      RangeError
    );
    // ':memory:' 的日志模式固定为 memory，journalMode 不起作用。
    expect(pragma(open({ path: ':memory:' }), 'journal_mode')).toBe('memory');
    expect(pragma(open({ path: ':memory:', journalMode: 'delete' }), 'journal_mode')).toBe(
      'memory'
    );
  });

  test('SQL-3 run 的 lastInsertRowid 总是 bigint，写入生效后不因行号过大而抛错', () => {
    const connection = table(open());
    const first = insert(connection, 'a');
    expect(first).toEqual({ changes: 1, lastInsertRowid: 1n });
    const huge = 2n ** 60n;
    expect(connection.prepare('INSERT INTO t(id, v) VALUES (?, ?)').run(huge, 'b')).toEqual({
      changes: 1,
      lastInsertRowid: huge,
    });
    // 表里已有超大行号后，自动分配的行号也超出安全整数。
    expect(insert(connection, 'c').lastInsertRowid).toBe(huge + 1n);
    const update = connection.prepare('UPDATE t SET v = v || ?').run('!');
    expect(update.changes).toBe(3);
    expect(typeof update.changes).toBe('number');
  });

  test('SQL-4 读取默认 number 且超出安全整数抛错，bigints 返回 bigint，arrays 返回数组', () => {
    const connection = table(open());
    insert(connection, 'small');
    connection.prepare('INSERT INTO t(id, v) VALUES (?, ?)').run(2n ** 60n, 'big');
    expect(() => connection.prepare('SELECT id FROM t').all()).toThrow();
    expect(connection.prepare('SELECT id FROM t WHERE v = ?').get('small')).toEqual({
      id: 1,
    });
    const big = connection.prepare('SELECT id FROM t ORDER BY id', { bigints: true }).all();
    expect(big).toEqual([{ id: 1n }, { id: 2n ** 60n }]);
    const rows = connection
      .prepare('SELECT v, id FROM t WHERE v = :v', { arrays: true, bigints: true })
      .all({ v: 'big' });
    expect(rows).toEqual([['big', 2n ** 60n]]);
    // 同一条 SQL 不同选项互不影响。
    expect(connection.prepare('SELECT v FROM t ORDER BY id').all()).toEqual([
      { v: 'small' },
      { v: 'big' },
    ]);
  });

  test('SQL-4 同一条 SQL 用不同选项准备的语句互不影响，run 之后仍按原选项读取', () => {
    const connection = table(open());
    insert(connection, 'a');
    const sql = 'SELECT id, v FROM t';
    const plain = connection.prepare(sql);
    const wide = connection.prepare(sql, { bigints: true });
    const rows = connection.prepare(sql, { arrays: true });
    expect([plain.get(), wide.get(), rows.get()]).toEqual([
      { id: 1, v: 'a' },
      { id: 1n, v: 'a' },
      [1, 'a'],
    ]);
    // run() 临时按 bigint 读回执，之后恢复：同一语句再读仍是 number。
    const write = connection.prepare('INSERT INTO t(v) VALUES (?) RETURNING id');
    expect(write.run('b').lastInsertRowid).toBe(2n);
    expect(write.get('c')).toEqual({ id: 3 });
  });

  test('SQL-4 get 与 all 返回原型为 null 的行对象，与 Object.prototype 同名的列原样读出', () => {
    const connection = open();
    const statement = connection.prepare(
      'SELECT 1 AS "constructor", 2 AS "hasOwnProperty", 3 AS "__proto__", 4 AS "toString"'
    );
    for (const row of [statement.get()!, statement.all()[0]!]) {
      expect(Object.getPrototypeOf(row)).toBeNull();
      // 逐个赋值复制进普通对象（如 Object.assign）时，__proto__ 列会触发 Object.prototype 上的设置器而丢失。
      expect(Object.entries(row)).toEqual([
        ['constructor', 1],
        ['hasOwnProperty', 2],
        ['__proto__', 3],
        ['toString', 4],
      ]);
    }
  });

  test('SQL-5 最外层 BEGIN IMMEDIATE、嵌套用保存点，内层抛错只撤销内层，外层回滚撤销全部 OBS-1', () => {
    const facts: Fact[] = [];
    const a = table(open({ onFact: (f) => facts.push(f) }));
    const b = open();
    a.atomic(() => {
      // 还没写任何东西，写锁已被取得：另一个连接立即得到 BUSY。
      expect(() => b.atomic(() => 0)).toThrow(expect.objectContaining({ code: 'BUSY' }));
      insert(a, 'outer');
      expect(() =>
        a.atomic(() => {
          insert(a, 'inner');
          throw new Error('inner');
        })
      ).toThrow('inner');
      a.atomic(() => a.atomic(() => insert(a, 'nested')));
      expect(a.inTransaction).toBe(true);
    });
    expect(values(a)).toEqual(['outer', 'nested']);
    expect(() =>
      a.atomic(() => {
        a.atomic(() => insert(a, 'released'));
        throw new Error('outer');
      })
    ).toThrow('outer');
    expect(values(a)).toEqual(['outer', 'nested']);
    expect(a.inTransaction).toBe(false);
    // 只有最外层上报，两次 atomic 各一条。
    expect(facts.map((f) => [f.op, f.outcome, f.dispatched])).toEqual([
      ['sqlite.atomic', 'OK', true],
      ['sqlite.atomic', 'FAILED', true],
    ]);
  });

  test('SQL-5 在 exec 开启的事务中调用最外层 atomic 抛 TypeError，不接管该事务 OBS-1', () => {
    const facts: Fact[] = [];
    const connection = table(open({ onFact: (f) => facts.push(f) }));
    connection.exec('BEGIN');
    insert(connection, 'manual');
    let ran = false;
    expect(() =>
      connection.atomic(() => {
        ran = true;
      })
    ).toThrow(TypeError);
    expect(ran).toBe(false);
    expect(connection.inTransaction).toBe(true);
    connection.exec('ROLLBACK');
    expect(values(connection)).toEqual([]);
    expect(facts.map((f) => [f.outcome, f.dispatched])).toEqual([['FAILED', false]]);
  });

  test('SQL-5 三层嵌套：中间层抛错只撤销中间层与已返回的最内层，外层的写入保留', () => {
    const connection = table(open());
    connection.atomic(() => {
      insert(connection, 'outer');
      expect(() =>
        connection.atomic(() => {
          insert(connection, 'middle');
          connection.atomic(() => insert(connection, 'inner'));
          throw new Error('middle');
        })
      ).toThrow('middle');
      insert(connection, 'after');
    });
    expect(values(connection)).toEqual(['outer', 'after']);
  });

  test('SQL-6 回调返回不是 Promise 的 thenable 时同样回滚并抛 TypeError，内外层都如此', () => {
    const connection = table(open());
    // 类型认不出这种对象（它的 then 不返回 PromiseLike），只能靠运行时检查 then 是否为函数。
    // biome-ignore lint/suspicious/noThenProperty: SQL-6 要求拒绝的正是这种 thenable
    const thenable = () => ({ then() {} });
    expect(() =>
      connection.atomic(() => {
        insert(connection, 'outer');
        return thenable();
      })
    ).toThrow(TypeError);
    connection.atomic(() => {
      insert(connection, 'kept');
      expect(() =>
        connection.atomic(() => {
          insert(connection, 'inner');
          return thenable();
        })
      ).toThrow(TypeError);
    });
    expect(values(connection)).toEqual(['kept']);
  });

  test('SQL-6 回调返回 Promise 时回滚并抛 TypeError，内外层都如此，签名在类型上拒绝', () => {
    const connection = table(open());
    expect(() =>
      // @ts-expect-error SQL-6：签名拒绝异步回调
      connection.atomic(async () => {
        insert(connection, 'async');
      })
    ).toThrow(TypeError);
    connection.atomic(() => {
      insert(connection, 'kept');
      expect(() =>
        // @ts-expect-error SQL-6：签名拒绝返回 Promise 的回调
        connection.atomic(() => {
          insert(connection, 'inner-async');
          return Promise.resolve();
        })
      ).toThrow(TypeError);
    });
    expect(values(connection)).toEqual(['kept']);
    // 同步回调的返回类型照常推断。
    const count: number = connection.atomic(() => values(connection).length);
    expect(count).toBe(1);
    expect(
      connection.atomic(() => {
        insert(connection, 'void');
      })
    ).toBeUndefined();
  });

  test('SQL-7 回调抛错且事务仍在时回滚并原样抛出，约束冲突前的写入也被撤销', () => {
    const connection = table(open());
    const failure = new Error('work failed');
    let caught: unknown;
    try {
      connection.atomic(() => {
        insert(connection, 'x');
        throw failure;
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBe(failure);
    // 约束冲突发生在事务中途：前面的写入也被撤销。
    let conflict: unknown;
    try {
      connection.atomic(() => {
        insert(connection, 'y');
        insert(connection, 'y');
      });
    } catch (e) {
      conflict = e;
    }
    expect(sqliteErrorCode(conflict)).toBe(2067);
    expect(values(connection)).toEqual([]);
    expect(connection.inTransaction).toBe(false);
  });

  test('SQL-8 两个进程争用写锁，等待超时得到 BUSY 且没有写入 OBS-1', async () => {
    const path = join(dir, 'db.sqlite');
    table(open({ path })).exec(
      'CREATE TABLE orders(id INTEGER PRIMARY KEY, op TEXT, payload TEXT)'
    );
    const holder = child('hold-lock', path);
    expect(await holder.next()).toBe('locked');

    const facts: Fact[] = [];
    const waiter = open({ path, busyTimeoutMs: 50, onFact: (f) => facts.push(f) });
    let called = false;
    let error: unknown;
    try {
      waiter.atomic(() => {
        called = true;
      });
    } catch (e) {
      error = e;
    }
    expect(isFault(error, 'BUSY')).toBe(true);
    expect((error as { effect: string }).effect).toBe('none');
    expect(called).toBe(false);
    expect(waiter.inTransaction).toBe(false);
    expect(facts).toMatchObject([{ op: 'sqlite.atomic', outcome: 'BUSY', dispatched: false }]);

    holder.send('release');
    expect(await holder.exit()).toBe(0);
    waiter.atomic(() => insert(waiter, 'after'));
    expect(values(waiter)).toEqual(['after']);
  });

  test('SQL-8 切换日志模式等不到独占锁时，等待超过 busyTimeoutMs 才得到 BUSY 且没有写入', async () => {
    // SQLite 在锁升级时不调用忙等待：切换日志模式不能依赖它的锁等待时间。
    const holder = table(open({ journalMode: 'delete' }));
    holder.exec('BEGIN IMMEDIATE');
    insert(holder, 'held');
    const started = performance.now();
    let error: unknown;
    try {
      open({ busyTimeoutMs: 100 });
    } catch (e) {
      error = e;
    }
    expect(isFault(error, 'BUSY')).toBe(true);
    expect((error as { effect: string }).effect).toBe('none');
    expect(performance.now() - started).toBeGreaterThanOrEqual(100);
    holder.exec('ROLLBACK');
    expect(pragma(holder, 'journal_mode')).toBe('delete');
    expect(values(holder)).toEqual([]);
  });

  test('SQL-8 多个进程同时首次打开同一个新库，切换日志模式在锁等待时间内完成', async () => {
    for (let round = 0; round < 5; round++) {
      const path = join(dir, `fresh-${round}.sqlite`);
      const openers = Array.from({ length: 4 }, () => child('open', path));
      for (const opener of openers) {
        expect(await opener.next()).toBe('ready');
      }
      for (const opener of openers) {
        opener.send('go');
      }
      expect(await Promise.all(openers.map((o) => o.next()))).toEqual(['wal', 'wal', 'wal', 'wal']);
      expect(await Promise.all(openers.map((o) => o.exit()))).toEqual([0, 0, 0, 0]);
    }
  });

  test('SQL-9 回调自行结束事务得到 OUTCOME_UNKNOWN，提交失败而事务仍开时回滚并抛原错误', () => {
    const connection = table(open());
    let error: unknown;
    try {
      connection.atomic(() => {
        insert(connection, 'self');
        connection.exec('COMMIT');
      });
    } catch (e) {
      error = e;
    }
    expect(isFault(error, 'OUTCOME_UNKNOWN')).toBe(true);
    expect((error as { effect: string }).effect).toBe('possible');
    expect(values(connection)).toEqual(['self']);

    // 延迟外键约束让 COMMIT 失败但事务仍然打开。
    connection.exec(`CREATE TABLE p(id INTEGER PRIMARY KEY);
      CREATE TABLE c(p REFERENCES p(id) DEFERRABLE INITIALLY DEFERRED)`);
    let commit: unknown;
    try {
      connection.atomic(() => {
        insert(connection, 'lost');
        connection.exec('INSERT INTO c VALUES (9)');
      });
    } catch (e) {
      commit = e;
    }
    expect(sqliteErrorCode(commit)).toBe(787);
    expect(connection.inTransaction).toBe(false);
    expect(values(connection)).toEqual(['self']);
  });

  test('SQL-9 delete 日志模式下读者占着共享锁，COMMIT 忙时回滚并按 SQL-8 得到 BUSY', () => {
    const facts: Fact[] = [];
    const writer = table(open({ journalMode: 'delete', onFact: (f) => facts.push(f) }));
    const reader = open({ mode: 'read' });
    reader.exec('BEGIN');
    values(reader);
    let error: unknown;
    try {
      writer.atomic(() => insert(writer, 'blocked'));
    } catch (e) {
      error = e;
    }
    expect(isFault(error, 'BUSY')).toBe(true);
    expect(writer.inTransaction).toBe(false);
    expect(facts).toMatchObject([{ outcome: 'BUSY', dispatched: true }]);
    reader.exec('COMMIT');
    expect(values(reader)).toEqual([]);
  });

  test('SQL-9 SQLite 在回调中自行回滚时得到 OUTCOME_UNKNOWN，原错误为 cause，内外层都如此 OBS-1', () => {
    const facts: Fact[] = [];
    const connection = table(open({ onFact: (f) => facts.push(f) }));
    connection.exec(
      "CREATE TRIGGER boom BEFORE INSERT ON t WHEN NEW.v = 'boom' BEGIN SELECT RAISE(ROLLBACK, 'boom'); END"
    );
    // 回调抛出 SQLite 的原错误时事务已不在：结果无法确认。
    const direct = thrown(() =>
      connection.atomic(() => {
        insert(connection, 'a');
        insert(connection, 'boom');
      })
    );
    expect(isFault(direct, 'OUTCOME_UNKNOWN')).toBe(true);
    expect(sqliteErrorCode(direct.cause)).toBe(1811);
    // 嵌套：内层得到 OUTCOME_UNKNOWN；外层回调抛出它时事务已不在，外层也得到 OUTCOME_UNKNOWN。
    let inner: unknown;
    const outer = thrown(() =>
      connection.atomic(() => {
        insert(connection, 'b');
        inner = thrown(() => connection.atomic(() => insert(connection, 'boom')));
        throw inner;
      })
    );
    expect(isFault(inner, 'OUTCOME_UNKNOWN')).toBe(true);
    expect(sqliteErrorCode((inner as Error).cause)).toBe(1811);
    expect(isFault(outer, 'OUTCOME_UNKNOWN')).toBe(true);
    expect(outer.cause).toBe(inner);
    // 回调吞掉错误后正常返回：同样无法确认。
    let ignored: unknown;
    const swallowed = thrown(() =>
      connection.atomic(() => {
        insert(connection, 'c');
        ignored = thrown(() => insert(connection, 'boom'));
        return 'done';
      })
    );
    expect(sqliteErrorCode(ignored)).toBe(1811);
    expect(isFault(swallowed, 'OUTCOME_UNKNOWN')).toBe(true);
    expect(values(connection)).toEqual([]);
    expect(connection.inTransaction).toBe(false);
    expect(facts.map((f) => f.outcome)).toEqual([
      'OUTCOME_UNKNOWN',
      'OUTCOME_UNKNOWN',
      'OUTCOME_UNKNOWN',
    ]);
  });

  test('SQL-9 嵌套回调释放了 atomic 的保存点或自行提交时得到 OUTCOME_UNKNOWN，外层事务仍在时回滚并原样抛出 OBS-1', () => {
    const facts: Fact[] = [];
    const connection = table(open({ onFact: (f) => facts.push(f) }));
    // 三层：最内层回调释放了调用方在它之前开的保存点，最内层的保存点随之释放。
    let inner: unknown;
    const outer = thrown(() =>
      connection.atomic(() => {
        insert(connection, 'outer');
        connection.atomic(() => {
          insert(connection, 'middle');
          connection.exec('SAVEPOINT mine');
          inner = thrown(() =>
            connection.atomic(() => {
              insert(connection, 'inner');
              connection.exec('RELEASE mine');
            })
          );
          throw inner;
        });
      })
    );
    expect(isFault(inner, 'OUTCOME_UNKNOWN')).toBe(true);
    expect(outer).toBe(inner);
    // 释放保存点后再抛错：内层撤销不了，结果无法确认，原错误为 cause。
    const failure = new Error('after release');
    const released = thrown(() =>
      connection.atomic(() => {
        connection.exec('SAVEPOINT mine');
        connection.atomic(() => {
          insert(connection, 'x');
          connection.exec('RELEASE mine');
          throw failure;
        });
      })
    );
    expect(isFault(released, 'OUTCOME_UNKNOWN')).toBe(true);
    expect(released.cause).toBe(failure);
    expect(values(connection)).toEqual([]);
    // 嵌套回调自行提交：事务已不在，内外层都得到 OUTCOME_UNKNOWN。
    const committed = thrown(() =>
      connection.atomic(() =>
        connection.atomic(() => {
          insert(connection, 'committed');
          connection.exec('COMMIT');
        })
      )
    );
    expect(isFault(committed, 'OUTCOME_UNKNOWN')).toBe(true);
    expect(isFault(committed.cause, 'OUTCOME_UNKNOWN')).toBe(true);
    expect(values(connection)).toEqual(['committed']);
    expect(facts.map((f) => f.outcome)).toEqual(['FAILED', 'FAILED', 'OUTCOME_UNKNOWN']);
  });

  test('SQL-13 事务在回调中被结束后，经本连接的语句不再执行并抛 OUTCOME_UNKNOWN，不会自动提交', () => {
    const connection = table(open());
    connection.exec(
      "CREATE TRIGGER boom BEFORE INSERT ON t WHEN NEW.v = 'boom' BEGIN SELECT RAISE(ROLLBACK, 'boom'); END"
    );
    const write = connection.prepare('INSERT INTO t(v) VALUES (?)');
    const read = connection.prepare('SELECT v FROM t');
    // 回调里的错误先收集起来：回调中的断言失败也会被 atomic() 包成 OUTCOME_UNKNOWN。
    const attempts: unknown[] = [];
    const error = thrown(() =>
      connection.atomic(() => {
        insert(connection, 'before');
        attempts.push(thrown(() => insert(connection, 'boom')));
        attempts.push(thrown(() => write.run('after')));
        attempts.push(thrown(() => read.get()));
        attempts.push(thrown(() => read.all()));
        attempts.push(thrown(() => connection.exec("INSERT INTO t(v) VALUES ('exec')")));
        attempts.push(thrown(() => connection.atomic(() => write.run('nested'))));
      })
    );
    expect(sqliteErrorCode(attempts[0])).toBe(1811);
    expect(attempts.slice(1).map((e) => isFault(e, 'OUTCOME_UNKNOWN'))).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(isFault(error, 'OUTCOME_UNKNOWN')).toBe(true);
    expect(values(connection)).toEqual([]);
    // 最外层 atomic() 返回后恢复正常。
    write.run('later');
    expect(values(connection)).toEqual(['later']);
  });

  test('SQL-14 read 回调中的读取看到同一时刻已提交的内容，另一连接在两次读取之间提交的行回调结束后才看得到', () => {
    const connection = table(open());
    insert(connection, 'first');
    const other = open();
    const seen: string[][] = [];
    const result = connection.read(() => {
      seen.push(values(connection));
      other.atomic(() => insert(other, 'second'));
      seen.push(values(connection));
      return 'done';
    });
    expect(result).toBe('done');
    expect(seen).toEqual([['first'], ['first']]);
    expect(connection.inTransaction).toBe(false);
    expect(values(connection)).toEqual(['first', 'second']);
  });

  test('SQL-14 另一连接在两次读取之间删除表，回调中的第二次读取不报错，读到的是旧内容', () => {
    const connection = table(open());
    insert(connection, 'kept');
    const other = open();
    const count = () => connection.prepare<{ n: number }>('SELECT count(*) AS n FROM t').get()!.n;
    const seen = connection.read(() => {
      const before = values(connection);
      other.exec('DROP TABLE t');
      // 缓存中的语句与删表后才准备的语句都读快照里的表。
      return [before, values(connection), count()];
    });
    expect(seen).toEqual([['kept'], ['kept'], 1]);
    expect(() => values(connection)).toThrow(/no such table/);
  });

  test('SQL-14 read 用延迟的 BEGIN，不取写锁：另一连接持有写锁时立即读到已提交的内容', () => {
    const connection = table(open({ busyTimeoutMs: 1000 }));
    insert(connection, 'x');
    const writer = open();
    writer.exec('BEGIN IMMEDIATE');
    insert(writer, 'uncommitted');
    const started = performance.now();
    expect(connection.read(() => values(connection))).toEqual(['x']);
    expect(performance.now() - started).toBeLessThan(500);
    writer.exec('ROLLBACK');
  });

  test('SQL-14 回调抛错时回滚并原样抛出，回调返回 Promise 或 thenable 时回滚并抛 TypeError，签名在类型上拒绝 Promise', () => {
    const connection = table(open());
    insert(connection, 'x');
    const failure = new Error('read failed');
    expect(
      thrown(() =>
        connection.read(() => {
          values(connection);
          throw failure;
        })
      )
    ).toBe(failure);
    expect(connection.inTransaction).toBe(false);
    // @ts-expect-error SQL-14：签名拒绝异步回调
    expect(() => connection.read(async () => values(connection))).toThrow(TypeError);
    expect(connection.inTransaction).toBe(false);
    // biome-ignore lint/suspicious/noThenProperty: SQL-14 要求拒绝的正是这种 thenable
    const thenable = { then() {} };
    expect(() => connection.read(() => thenable)).toThrow(TypeError);
    expect(connection.inTransaction).toBe(false);
    // 同步回调的返回类型照常推断。
    const count: number = connection.read(() => values(connection).length);
    expect(count).toBe(1);
  });

  test('SQL-14 已在事务中时直接执行回调，回调中调用 atomic 抛 TypeError，事务已被结束时按 SQL-13 不执行', () => {
    const connection = table(open());
    // atomic 回调中：读到本事务未提交的写入，不另开事务。
    connection.atomic(() => {
      insert(connection, 'pending');
      expect(connection.read(() => values(connection))).toEqual(['pending']);
    });
    const other = open();
    connection.read(() => {
      const before = values(connection);
      other.atomic(() => insert(other, 'later'));
      // 嵌套的 read 沿用外层的读事务，看到同一时刻的内容。
      expect(connection.read(() => values(connection))).toEqual(before);
      expect(() => connection.atomic(() => insert(connection, 'inside-read'))).toThrow(TypeError);
    });
    expect(values(connection)).toEqual(['pending', 'later']);
    connection.atomic(() => insert(connection, 'after'));
    expect(values(connection)).toEqual(['pending', 'later', 'after']);
    // 直接执行时同样拒绝返回 Promise 或 thenable 的回调，外层事务照常回滚。
    // biome-ignore lint/suspicious/noThenProperty: SQL-14 要求拒绝的正是这种 thenable
    const thenable = { then() {} };
    connection.atomic(() => {
      expect(() => connection.read(() => thenable)).toThrow(TypeError);
      // @ts-expect-error SQL-14：签名拒绝异步回调
      expect(() => connection.read(async () => 1)).toThrow(TypeError);
    });
    // 事务已被回调结束的 atomic 回调中：按 SQL-13 不执行，不另开读事务。
    let inner: unknown;
    let ran = false;
    thrown(() =>
      connection.atomic(() => {
        insert(connection, 'committed');
        connection.exec('COMMIT');
        inner = thrown(() =>
          connection.read(() => {
            ran = true;
          })
        );
      })
    );
    expect(isFault(inner, 'OUTCOME_UNKNOWN')).toBe(true);
    expect(ran).toBe(false);
  });

  test('SQL-14 read 不上报事实，只读连接也能用，回调中关闭或关闭后调用得到 CLOSED', async () => {
    const facts: Fact[] = [];
    const writer = table(open({ onFact: (f) => facts.push(f) }));
    insert(writer, 'x');
    expect(writer.read(() => values(writer))).toEqual(['x']);
    expect(facts).toEqual([]);
    const reader = open({ mode: 'read' });
    expect(reader.read(() => values(reader))).toEqual(['x']);
    const closed = (e: unknown) => isFault(e, 'CLOSED');
    expect(() =>
      reader.read(() => {
        values(reader);
        void reader.close().catch(() => {});
      })
    ).toThrow(expect.toSatisfy(closed));
    await writer.close();
    expect(() => writer.read(() => 1)).toThrow(expect.toSatisfy(closed));
  });

  test('SQL-14 回调中写入而提交失败时回滚并原样抛出，连接不留在事务中', () => {
    // delete 日志模式下另一个连接持有读锁：提交要等它释放，超过 busyTimeoutMs 后失败，事务仍开着。
    const connection = table(open({ journalMode: 'delete', busyTimeoutMs: 50 }));
    const reader = open({ journalMode: 'delete' });
    reader.exec('BEGIN');
    values(reader);
    const error = thrown(() => connection.read(() => insert(connection, 'written')));
    expect((sqliteErrorCode(error) ?? 0) & 0xff).toBe(5);
    expect(connection.inTransaction).toBe(false);
    reader.exec('COMMIT');
    expect(values(connection)).toEqual([]);
  });

  test('SQL-9 COMMIT 因 I/O 错误失败而事务已被 SQLite 结束，得到 OUTCOME_UNKNOWN，新连接看不到写入，重提得到 applied', async () => {
    const path = join(dir, 'db.sqlite');
    const setup = open({ path });
    setup.exec('CREATE TABLE orders(id INTEGER PRIMARY KEY, op TEXT, payload TEXT)');
    createReceipts(setup);
    setup.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    await setup.close();
    // 子进程的文件大小上限容得下现有文件，容不下这次提交要写出的 WAL。
    const writer = limitedChild(120, 'commit-io-error', path);
    const [code, errcode, inTransaction] = (await writer.next()).split(' ');
    expect(await writer.exit()).toBe(0);
    expect([code, Number(errcode) & 0xff, inTransaction]).toEqual(['OUTCOME_UNKNOWN', 10, 'false']);
    const fresh = open({ path });
    expect(pragma(fresh, 'integrity_check')).toBe('ok');
    expect(fresh.prepare('SELECT count(*) AS n FROM orders').get()).toEqual({ n: 0 });
    const again = createReceipts(fresh).commitOnce(
      { scope: 's', id: 'big', fingerprint: 'f' },
      () => {
        const add = fresh.prepare('INSERT INTO orders(op, payload) VALUES (?, ?)');
        for (let i = 0; i < 200; i++) {
          add.run('big', 'x'.repeat(1000));
        }
        return 'done';
      }
    );
    expect(again).toEqual({ status: 'applied', result: 'done' });
    expect(fresh.prepare('SELECT count(*) AS n FROM orders').get()).toEqual({ n: 200 });
  });

  test('SQL-10 close 可重复调用，之后任何调用得到 CLOSED，未结束的事务被回滚且 close 拒绝', async () => {
    const path = join(dir, 'db.sqlite');
    const connection = table(open({ path }));
    const statement = connection.prepare('SELECT 1 AS x');
    const write = connection.prepare('INSERT INTO t(v) VALUES (?)');
    const wide = connection.prepare('INSERT INTO t(v) VALUES (?)', { bigints: true });
    await connection.close();
    await connection.close();
    const closed = (e: unknown) => isFault(e, 'CLOSED');
    expect(() => statement.get()).toThrow(expect.toSatisfy(closed));
    expect(() => write.run('late')).toThrow(expect.toSatisfy(closed));
    expect(() => wide.run('late')).toThrow(expect.toSatisfy(closed));
    expect(() => connection.prepare('SELECT 1')).toThrow(expect.toSatisfy(closed));
    // 关闭前准备过的 SQL 在语句缓存里：prepare() 本身也得到 CLOSED。
    expect(() => connection.prepare('SELECT 1 AS x')).toThrow(expect.toSatisfy(closed));
    expect(() => connection.exec('SELECT 1')).toThrow(expect.toSatisfy(closed));
    expect(() => connection.atomic(() => 1)).toThrow(expect.toSatisfy(closed));
    expect(() => connection.dataVersion()).toThrow(expect.toSatisfy(closed));
    expect(() => connection.inTransaction).toThrow(expect.toSatisfy(closed));
    await expect(connection.backup(join(dir, 'b.sqlite'))).rejects.toSatisfy(closed);

    const pending = open({ path });
    pending.exec('BEGIN IMMEDIATE');
    insert(pending, 'uncommitted');
    await expect(pending.close()).rejects.toThrow(/transaction/);
    expect(() => pending.exec('SELECT 1')).toThrow(expect.toSatisfy(closed));
    // 在回调里关闭：回滚生效，atomic 得到 CLOSED，事先准备好的语句也一样。
    const inner = open({ path });
    const prepared = inner.prepare('INSERT INTO t(v) VALUES (?)');
    expect(() =>
      inner.atomic(() => {
        prepared.run('inside');
        void inner.close().catch(() => {});
        prepared.run('after-close');
      })
    ).toThrow(expect.toSatisfy(closed));
    expect(values(open({ path }))).toEqual([]);
  });

  test('SQL-10 回调关闭连接后正常返回，atomic 抛 CLOSED，事实也记 CLOSED OBS-1', async () => {
    const facts: Fact[] = [];
    const connection = table(open({ onFact: (f) => facts.push(f) }));
    let closing: Promise<void> | undefined;
    expect(() =>
      connection.atomic(() => {
        insert(connection, 'inside');
        closing = connection.close();
      })
    ).toThrow(expect.toSatisfy((e) => isFault(e, 'CLOSED')));
    await expect(closing).rejects.toThrow(/transaction/);
    expect(facts.map((f) => [f.outcome, f.dispatched])).toEqual([['CLOSED', true]]);
    expect(values(open())).toEqual([]);
  });

  test('SQL-11 dataVersion 只在其他连接提交后变化', () => {
    const a = table(open());
    const b = open({ mode: 'read' });
    const [va, vb] = [a.dataVersion(), b.dataVersion()];
    insert(a, 'x');
    expect(a.dataVersion()).toBe(va);
    expect(b.dataVersion()).not.toBe(vb);
  });

  test('SQL-12 backup 产生可独立打开且完整性检查通过的副本，只读连接可作来源', async () => {
    const writer = table(open());
    insert(writer, 'kept');
    const reader = open({ mode: 'read' });
    const target = join(dir, 'copy.sqlite');
    await reader.backup(target);
    await writer.close();
    await reader.close();
    const copy = open({ path: target, mode: 'read' });
    expect(pragma(copy, 'integrity_check')).toBe('ok');
    expect(values(copy)).toEqual(['kept']);
  });

  test('SQL-12 本连接的事务不影响备份：在 atomic 回调或未结束的事务中调用，副本只含已提交的内容', async () => {
    for (const journalMode of ['wal', 'delete'] as const) {
      const copy = (name: string) => join(dir, `${journalMode}-${name}.sqlite`);
      const connection = table(open({ path: copy('source'), journalMode }));
      insert(connection, 'base');
      let pending: Promise<void> | undefined;
      expect(() =>
        connection.atomic(() => {
          insert(connection, 'undone');
          pending = connection.backup(copy('undone'));
          throw new Error('undo');
        })
      ).toThrow('undo');
      await pending;
      connection.atomic(() => {
        insert(connection, 'kept');
        pending = connection.backup(copy('kept'));
      });
      await pending;
      connection.exec('BEGIN IMMEDIATE');
      insert(connection, 'open');
      await connection.backup(copy('open'));
      connection.exec('ROLLBACK');
      const read = (name: string) => {
        const result = open({ path: copy(name), mode: 'read' });
        expect(pragma(result, 'integrity_check')).toBe('ok');
        return values(result);
      };
      expect(read('undone')).toEqual(['base']);
      expect([['base'], ['base', 'kept']]).toContainEqual(read('kept'));
      expect(read('open')).toEqual(['base', 'kept']);
    }
  });

  test('SQL-12 备份在途时本连接与其他连接继续写入，备份照常完成，副本只含完整的事务', async () => {
    const connection = open();
    connection.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT, b BLOB)');
    connection.atomic(() => {
      const add = connection.prepare("INSERT INTO t(v, b) VALUES ('base', randomblob(4000))");
      for (let i = 0; i < 2000; i++) {
        add.run();
      }
    });
    const other = open();
    const target = join(dir, 'copy.sqlite');
    let settled = false;
    const done = connection.backup(target).finally(() => {
      settled = true;
    });
    let writes = 0;
    while (!settled) {
      for (const writer of [connection, other]) {
        writer.atomic(() => {
          insertPair(writer);
        });
        writes += 2;
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    await done;
    const copy = open({ path: target, mode: 'read' });
    expect(pragma(copy, 'integrity_check')).toBe('ok');
    const count = (v: string) =>
      copy.prepare<{ n: number }>('SELECT count(*) AS n FROM t WHERE v = ?').get(v)!.n;
    expect(count('base')).toBe(2000);
    // 每个事务写两行：副本里只有完整的事务。
    expect(count('w') % 2).toBe(0);
    expect(count('w')).toBeLessThanOrEqual(writes);
  });

  test('SQL-12 等待读锁超过 busyTimeoutMs 得到 BUSY，目标保持原状且不留临时文件，成功时替换目标', async () => {
    const connection = table(open({ journalMode: 'delete', busyTimeoutMs: 100 }));
    insert(connection, 'x');
    const target = join(dir, 'copy.sqlite');
    writeFileSync(target, 'previous');
    const holder = open({ journalMode: 'delete' });
    holder.exec('BEGIN EXCLUSIVE');
    const before = readdirSync(dir).sort();
    const started = performance.now();
    const error = await connection.backup(target).then(
      () => undefined,
      (e: unknown) => e
    );
    expect(isFault(error, 'BUSY')).toBe(true);
    expect(performance.now() - started).toBeGreaterThanOrEqual(100);
    expect(readFileSync(target, 'utf8')).toBe('previous');
    expect(readdirSync(dir).sort()).toEqual(before);
    holder.exec('ROLLBACK');
    await connection.backup(target);
    expect(readdirSync(dir).sort()).toEqual(before);
    expect(values(open({ path: target, mode: 'read' }))).toEqual(['x']);
    // 复制完成后改名失败（目标是非空目录）：删除已写出的临时文件，目标保持原状。
    const folder = join(dir, 'folder');
    mkdirSync(folder);
    writeFileSync(join(folder, 'keep'), 'kept');
    const listing = readdirSync(dir).sort();
    await expect(connection.backup(folder)).rejects.toThrow();
    expect(readdirSync(dir).sort()).toEqual(listing);
    expect(readdirSync(folder)).toEqual(['keep']);
  });

  test('SQL-12 :memory: 连接调用 backup 以 TypeError 拒绝', async () => {
    const memory = open({ path: ':memory:' });
    const target = join(dir, 'memory.sqlite');
    const result = memory.backup(target);
    await expect(result).rejects.toThrow(TypeError);
    expect(existsSync(target)).toBe(false);
  });

  test('SQL-10 备份在途时 close 等备份结束才兑现，之后可以独占打开，关闭开始后的备份得到 CLOSED', async () => {
    const path = join(dir, 'db.sqlite');
    const setup = open({ path });
    setup.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, b BLOB)');
    setup.atomic(() => {
      const add = setup.prepare('INSERT INTO t(b) VALUES (randomblob(4000))');
      for (let i = 0; i < 2000; i++) {
        add.run();
      }
    });
    await setup.close();
    const connection = open({ path });
    const target = join(dir, 'copy.sqlite');
    const running = connection.backup(target);
    const closing = connection.close();
    await expect(connection.backup(join(dir, 'late.sqlite'))).rejects.toSatisfy((e) =>
      isFault(e, 'CLOSED')
    );
    await closing;
    expect(existsSync(target)).toBe(true);
    // 关闭兑现后没有任何连接占着库：可以切换到 delete 日志模式。
    expect(pragma(open({ path, journalMode: 'delete' }), 'journal_mode')).toBe('delete');
    await running;
    const copy = open({ path: target, mode: 'read' });
    expect(pragma(copy, 'integrity_check')).toBe('ok');
    expect(copy.prepare<{ n: number }>('SELECT count(*) AS n FROM t').get()!.n).toBe(2000);
  });
});

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReceipts, type JsonValue } from '@alembic/foundation-node/receipts';
import {
  openSqlite,
  type SqliteConnection,
  sqliteErrorCode,
} from '@alembic/foundation-node/sqlite';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { child } from './child.ts';

let dir: string;
let path: string;
const opened: SqliteConnection[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'alembic-receipts-'));
  path = join(dir, 'db.sqlite');
  const setup = open();
  setup.exec('CREATE TABLE orders(id INTEGER PRIMARY KEY, op TEXT NOT NULL, payload TEXT)');
  createReceipts(setup);
});
afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((c) => c.close()));
  rmSync(dir, { recursive: true, force: true });
});

function open() {
  const connection = openSqlite({ path, mode: 'write', create: true, busyTimeoutMs: 1000 });
  opened.push(connection);
  return connection;
}
const key = (id = 'k', fingerprint = 'f', scope = 's') => ({ scope, id, fingerprint });
const orders = (connection: SqliteConnection, op = 'k') =>
  connection
    .prepare<{ payload: string }>('SELECT payload FROM orders WHERE op = ? ORDER BY id')
    .all(op)
    .map((r) => r.payload);
const receiptCount = (connection: SqliteConnection) =>
  connection.prepare<{ n: number }>('SELECT count(*) AS n FROM foundation_operation_receipt').get()!
    .n;
function order(connection: SqliteConnection, payload: string, op = 'k') {
  connection.prepare('INSERT INTO orders(op, payload) VALUES (?, ?)').run(op, payload);
  return { payload, n: 1 };
}

describe('receipts', () => {
  test('ONCE-1 首次提交时写入、返回值和凭据在同一事务落盘，得到 applied', () => {
    const connection = open();
    const receipts = createReceipts(connection);
    expect(receipts.commitOnce(key(), () => order(connection, 'first'))).toEqual({
      status: 'applied',
      result: { payload: 'first', n: 1 },
    });
    const other = open();
    expect(orders(other)).toEqual(['first']);
    expect(receiptCount(other)).toBe(1);
  });

  test('ONCE-1 SQLite 在 work 中自行回滚而 work 吞掉错误继续写，业务写入与凭据都不落盘，重提得到 applied', () => {
    const connection = open();
    connection.exec(
      "CREATE TRIGGER boom BEFORE INSERT ON orders WHEN NEW.payload = 'boom' BEGIN SELECT RAISE(ROLLBACK, 'boom'); END"
    );
    const receipts = createReceipts(connection);
    let boom = true;
    const work = () => {
      order(connection, 'line-1');
      if (boom) {
        try {
          order(connection, 'boom'); // 尽力而为的附加写入
        } catch {
          // work 吞掉错误继续写：之后的语句不能以自动提交方式落盘
        }
      }
      order(connection, 'line-2');
      return { lines: 2 };
    };
    expect(() => receipts.commitOnce(key(), work)).toThrow(
      expect.objectContaining({ code: 'OUTCOME_UNKNOWN' })
    );
    expect(orders(connection)).toEqual([]);
    expect(receiptCount(connection)).toBe(0);
    boom = false;
    expect(receipts.commitOnce(key(), work)).toEqual({ status: 'applied', result: { lines: 2 } });
    expect(orders(connection)).toEqual(['line-1', 'line-2']);
  });

  test('ONCE-2 同标识同指纹不执行 work 得到 replayed，两次都返回 JSON 还原值，签名限定为 JSON 值', () => {
    const connection = open();
    const receipts = createReceipts(connection);
    receipts.commitOnce(key(), () => order(connection, 'first'));
    receipts.commitOnce(key('void'), () => undefined);
    let calls = 0;
    const again = createReceipts(open()).commitOnce(key(), () => {
      calls++;
      return order(connection, 'second');
    });
    expect(again).toEqual({ status: 'replayed', result: { payload: 'first', n: 1 } });
    expect(receipts.commitOnce(key('void'), () => 1)).toEqual({
      status: 'replayed',
      result: undefined,
    });
    expect(calls).toBe(0);
    expect(orders(connection)).toEqual(['first']);
    // 非有限数还原为 null：首次提交得到的就是还原值，与重放一致。
    const odd = () => ({ nan: Number.NaN, inf: Number.POSITIVE_INFINITY, list: [Number.NaN] });
    const restored = { nan: null, inf: null, list: [null] };
    expect(receipts.commitOnce(key('odd'), odd)).toEqual({ status: 'applied', result: restored });
    expect(receipts.commitOnce(key('odd'), odd)).toEqual({ status: 'replayed', result: restored });
    // 返回值在类型上限定为 JSON 值；Date 被拒绝，运行时按 toJSON 保存为字符串。
    const at = new Date(0);
    // @ts-expect-error ONCE-2：Date 不是 JSON 值
    const dated = receipts.commitOnce(key('date'), () => ({ at }));
    expect(dated).toEqual({ status: 'applied', result: { at: at.toJSON() } });
    // @ts-expect-error ONCE-2：函数不是 JSON 值
    const called = receipts.commitOnce(key('function'), () => () => 1);
    expect(called).toEqual({ status: 'applied', result: undefined });
  });

  test('ONCE-3 同标识异指纹不执行 work 得到 conflict，不同 scope 互不影响', () => {
    const connection = open();
    const receipts = createReceipts(connection);
    receipts.commitOnce(key(), () => order(connection, 'first'));
    let calls = 0;
    expect(
      receipts.commitOnce(key('k', 'other'), () => {
        calls++;
        return 0;
      })
    ).toEqual({ status: 'conflict' });
    expect(calls).toBe(0);
    expect(receipts.commitOnce(key('k', 'other', 's2'), () => order(connection, 'x'))).toEqual({
      status: 'applied',
      result: { payload: 'x', n: 1 },
    });
  });

  test('ONCE-4 work 抛错或 JSON.stringify 抛错时一起撤销，可以再次提交，签名拒绝非 JSON 值', () => {
    const connection = open();
    const receipts = createReceipts(connection);
    expect(() =>
      receipts.commitOnce(key(), () => {
        order(connection, 'thrown');
        throw new Error('business failed');
      })
    ).toThrow('business failed');
    // 循环引用符合 JSON 值的类型，JSON.stringify 在运行时抛错。
    expect(() =>
      receipts.commitOnce(key(), () => {
        const cyclic: { [key: string]: JsonValue } = { ...order(connection, 'cyclic') };
        cyclic.self = cyclic;
        return cyclic;
      })
    ).toThrow(TypeError);
    expect(() =>
      // @ts-expect-error ONCE-4：bigint 不是 JSON 值
      receipts.commitOnce(key(), () => ({ ...order(connection, 'big'), id: 1n }))
    ).toThrow(TypeError);
    expect(() =>
      // @ts-expect-error ONCE-4：返回 Promise 的 work 在类型上被拒绝
      receipts.commitOnce(key(), async () => {
        order(connection, 'async');
      })
    ).toThrow(TypeError);
    expect(orders(connection)).toEqual([]);
    expect(receiptCount(connection)).toBe(0);
    expect(receipts.commitOnce(key(), () => order(connection, 'retry')).status).toBe('applied');
  });

  test('ONCE-5 在外层 atomic 中调用时凭据随外层提交或回滚', () => {
    const connection = open();
    const receipts = createReceipts(connection);
    expect(() =>
      connection.atomic(() => {
        expect(receipts.commitOnce(key(), () => order(connection, 'nested')).status).toBe(
          'applied'
        );
        throw new Error('outer failed');
      })
    ).toThrow('outer failed');
    expect(receiptCount(connection)).toBe(0);
    expect(orders(connection)).toEqual([]);
    connection.atomic(() => receipts.commitOnce(key(), () => order(connection, 'kept')));
    expect(receipts.commitOnce(key(), () => 0).status).toBe('replayed');
    expect(orders(connection)).toEqual(['kept']);
  });

  test('ONCE-6 四个进程同时提交同一组标识，每个标识恰好一个 applied', async () => {
    const keys = 40;
    const racers = ['a', 'b', 'c', 'd'].map((label) => child('race', path, label, String(keys)));
    for (const racer of racers) {
      expect(await racer.next()).toBe('ready');
    }
    for (const racer of racers) {
      racer.send('go');
    }
    const tallies = await Promise.all(racers.map(async (r) => JSON.parse(await r.next())));
    const sum = (status: string) => tallies.reduce((n, t) => n + (t[status] ?? 0), 0);
    expect(sum('applied')).toBe(keys);
    expect(sum('replayed')).toBe(keys * 3);
    const connection = open();
    const counts = connection
      .prepare<{ n: number }>('SELECT count(*) AS n FROM orders GROUP BY op')
      .all()
      .map((r) => r.n);
    expect(counts).toEqual(Array(keys).fill(1));
    expect(await Promise.all(racers.map((r) => r.exit()))).toEqual([0, 0, 0, 0]);
  });

  test('ONCE-7 进程在提交前被 SIGKILL，再次提交得到 applied', async () => {
    const victim = child('kill-in-work', path);
    expect(await victim.next()).toBe('in-work');
    expect(await victim.kill()).toBe('SIGKILL');
    const connection = open();
    expect(orders(connection)).toEqual([]);
    expect(receiptCount(connection)).toBe(0);
    expect(createReceipts(connection).commitOnce(key(), () => order(connection, 'retry'))).toEqual({
      status: 'applied',
      result: { payload: 'retry', n: 1 },
    });
  });

  test('ONCE-7 进程在提交后、返回前被 SIGKILL，再次提交得到 replayed', async () => {
    const victim = child('kill-after-commit', path);
    expect(await victim.next()).toBe('committed');
    expect(await victim.kill()).toBe('SIGKILL');
    const connection = open();
    let calls = 0;
    expect(
      createReceipts(connection).commitOnce(key(), () => {
        calls++;
        return order(connection, 'retry');
      })
    ).toEqual({ status: 'replayed', result: { op: 'k', payload: 'first' } });
    expect(calls).toBe(0);
    expect(orders(connection)).toEqual(['first']);
    expect(Object.values(connection.prepare('PRAGMA integrity_check').get()!)).toEqual(['ok']);
  });

  test('ONCE-8 prune 单次删除不超过 limit 条，清理后同一标识再次执行', () => {
    const connection = open();
    const receipts = createReceipts(connection);
    for (const id of ['a', 'b', 'c', 'd', 'e']) {
      receipts.commitOnce(key(id), () => order(connection, 'old', id));
    }
    receipts.commitOnce(key('x', 'f', 'other'), () => 0);
    const before = Date.now() + 1;
    expect(receipts.prune({ scope: 's', committedBefore: before, limit: 3 })).toBe(3);
    expect(receipts.prune({ scope: 's', committedBefore: before, limit: 3 })).toBe(2);
    expect(receipts.prune({ scope: 's', committedBefore: before, limit: 3 })).toBe(0);
    expect(receiptCount(connection)).toBe(1);
    expect(receipts.commitOnce(key('a'), () => order(connection, 'again', 'a')).status).toBe(
      'applied'
    );
    expect(orders(connection, 'a')).toEqual(['old', 'again']);
    expect(() => receipts.prune({ scope: 's', committedBefore: before, limit: -1 })).toThrow(
      RangeError
    );
  });

  test('ONCE-8 只删除提交时间早于 committedBefore 的凭据，从最早的开始', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const connection = open();
      const receipts = createReceipts(connection);
      // 提交时间的先后与标识的字母序不同：b 最早，其次 c，a 最晚。
      for (const [id, at] of [
        ['a', 3000],
        ['b', 1000],
        ['c', 2000],
      ] as const) {
        vi.setSystemTime(at);
        receipts.commitOnce(key(id), () => order(connection, 'old', id));
      }
      // 早于而不是不晚于：2000 提交的 c 保留。
      expect(receipts.prune({ scope: 's', committedBefore: 2000, limit: 10 })).toBe(1);
      // 从最早的开始：只删一条时删的是 c。
      expect(receipts.prune({ scope: 's', committedBefore: 3001, limit: 1 })).toBe(1);
      const status = (id: string) =>
        receipts.commitOnce(key(id), () => order(connection, 'again', id)).status;
      expect([status('a'), status('b'), status('c')]).toEqual(['replayed', 'applied', 'applied']);
    } finally {
      vi.useRealTimers();
    }
  });

  test('ONCE-5 在 work 中用同一标识再次调用 commitOnce，外层写凭据违反唯一约束，全部回滚，再次提交得到 applied', () => {
    const connection = open();
    const receipts = createReceipts(connection);
    // 内层用同一指纹或另一个指纹：主键只含 scope 与 id，两种都让外层写凭据时冲突。
    for (const fingerprint of ['f', 'other']) {
      let error: unknown;
      try {
        receipts.commitOnce(key(), () => {
          receipts.commitOnce(key('k', fingerprint), () => order(connection, 'inner'));
          return order(connection, 'outer');
        });
      } catch (e) {
        error = e;
      }
      expect(sqliteErrorCode(error)).toBe(1555);
      expect(orders(connection)).toEqual([]);
      expect(receiptCount(connection)).toBe(0);
    }
    expect(receipts.commitOnce(key(), () => order(connection, 'retry'))).toEqual({
      status: 'applied',
      result: { payload: 'retry', n: 1 },
    });
    expect(receipts.commitOnce(key('k', 'other'), () => 0)).toEqual({ status: 'conflict' });
  });

  test('SQL-8 createReceipts 建表要取一次写锁，等待超时得到 BUSY', () => {
    const holder = open();
    holder.exec('BEGIN IMMEDIATE');
    const waiter = openSqlite({ path, mode: 'write', busyTimeoutMs: 0 });
    opened.push(waiter);
    expect(() => createReceipts(waiter)).toThrow(expect.objectContaining({ code: 'BUSY' }));
    holder.exec('ROLLBACK');
    expect(() => createReceipts(waiter)).not.toThrow();
  });

  test('ONCE-8 另一连接持有写锁时，prune 等满 busyTimeoutMs 后得到 BUSY', () => {
    const holder = open();
    const waiter = openSqlite({ path, mode: 'write', busyTimeoutMs: 100 });
    opened.push(waiter);
    const receipts = createReceipts(waiter);
    holder.exec('BEGIN IMMEDIATE');
    const started = performance.now();
    expect(() => receipts.prune({ scope: 's', committedBefore: Date.now(), limit: 10 })).toThrow(
      expect.objectContaining({ code: 'BUSY' })
    );
    expect(performance.now() - started).toBeGreaterThanOrEqual(100);
    holder.exec('ROLLBACK');
    expect(receipts.prune({ scope: 's', committedBefore: Date.now(), limit: 10 })).toBe(0);
  });

  test('ONCE-4 work 返回不是 Promise 的 thenable 时同样抛 TypeError，一起撤销', () => {
    const connection = open();
    const receipts = createReceipts(connection);
    // biome-ignore lint/suspicious/noThenProperty: ONCE-4 要求拒绝的正是这种 thenable
    const thenable = { then() {} };
    expect(() =>
      // @ts-expect-error ONCE-2：含函数的对象不是 JSON 值
      receipts.commitOnce(key(), () => {
        order(connection, 'thenable');
        return thenable;
      })
    ).toThrow(TypeError);
    expect(orders(connection)).toEqual([]);
    expect(receiptCount(connection)).toBe(0);
  });

  test('ONCE-9 标识或指纹含孤立代理项时抛 TypeError，不执行 work，不会与别的标识混同', () => {
    const connection = open();
    const receipts = createReceipts(connection);
    let calls = 0;
    const work = () => {
      calls++;
      return order(connection, 'x');
    };
    // node:sqlite 把孤立代理项都替换为 U+FFFD：不拒绝的话，这两个不同的标识会落到同一条凭据上。
    for (const bad of [
      key('\uD800'),
      key('\uDC00'),
      key('k', '\uD800'),
      key('k', 'f', 'a\uDBFFb'),
    ]) {
      expect(() => receipts.commitOnce(bad, work)).toThrow(TypeError);
    }
    expect(calls).toBe(0);
    expect(receiptCount(connection)).toBe(0);
    // 良构的代理对照常使用。
    expect(receipts.commitOnce(key('\uD83D\uDE00'), work).status).toBe('applied');
    expect(receipts.commitOnce(key('\uFFFD'), work).status).toBe('applied');
    expect(calls).toBe(2);
  });
});

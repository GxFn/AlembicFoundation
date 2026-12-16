import { createCache } from '@alembic/foundation/cache';
import { isFault } from '@alembic/foundation/fault';
import { LRUCache } from 'lru-cache';
import { describe, expect, test } from 'vitest';
import { defer, flush, seeded, settledState } from './helpers.ts';

// 每次 load 返回一个可控的 Promise，测试决定它何时、以什么结果结束。
function controlled<T>() {
  const calls: { key: string; signal: AbortSignal; done: ReturnType<typeof defer<T>> }[] = [];
  const load = (key: string, signal: AbortSignal) => {
    const done = defer<T>();
    calls.push({ key, signal, done });
    return done.promise;
  };
  return { calls, load };
}

describe('cache', () => {
  test('CACHE-1 同一代次内同键并发读取只加载一次', async () => {
    const { calls, load } = controlled<{ v: number }>();
    const cache = createCache({ max: 10, ttlMs: 1000, load });
    const reads = [cache.get('a'), cache.get('a'), cache.get('a'), cache.get('b')];
    await flush();
    expect(calls.map((c) => c.key)).toEqual(['a', 'b']);
    calls[0]!.done.resolve({ v: 1 });
    calls[1]!.done.resolve({ v: 2 });
    expect(await Promise.all(reads)).toEqual([{ v: 1 }, { v: 1 }, { v: 1 }, { v: 2 }]);
    expect(await cache.get('a')).toEqual({ v: 1 });
    expect(calls).toHaveLength(2);
  });

  test('CACHE-2 max=1 时并发读三个不同键全部成功（原型缺陷回归）', async () => {
    const { calls, load } = controlled<string>();
    const cache = createCache({ max: 1, ttlMs: 1000, load });
    const reads = [cache.get('a'), cache.get('b'), cache.get('c')];
    await flush();
    expect(calls).toHaveLength(3);
    for (const call of calls) {
      call.done.resolve(call.key.toUpperCase());
    }
    expect(await Promise.all(reads)).toEqual(['A', 'B', 'C']);
    expect(cache.size).toBe(1);
  });

  test('CACHE-2 已完成条目不超过 max，按最近使用淘汰', async () => {
    let loads = 0;
    const cache = createCache({ max: 2, ttlMs: 1000, load: (key) => `${key}${++loads}` });
    expect(await cache.get('a')).toBe('a1');
    expect(await cache.get('b')).toBe('b2');
    expect(await cache.get('a')).toBe('a1'); // 命中使 a 变为最近使用
    expect(await cache.get('c')).toBe('c3'); // 淘汰 b
    expect(cache.size).toBe(2);
    expect(await cache.get('a')).toBe('a1');
    expect(await cache.get('b')).toBe('b4');
  });

  test('CACHE-2 随机操作与 lru-cache 对照（固定种子）', async () => {
    for (const seed of [1, 7, 42, 2026]) {
      const random = seeded(seed);
      let clock = 1000;
      const now = () => clock;
      const max = 1 + Math.floor(random() * 4);
      // 时钟只走整数步：lru-cache 在年龄 > 10 时过期，本实现在年龄 >= 10.5 时过期，两者等价。
      const reference = new LRUCache<string, number>({
        max,
        ttl: 10,
        ttlResolution: 0,
        perf: { now },
      });
      let loads = 0;
      const loaded: string[] = [];
      const cache = createCache<number>({
        max,
        ttlMs: 10.5,
        now,
        load: (key) => {
          loaded.push(key);
          return ++loads;
        },
      });
      for (let step = 0; step < 400; step++) {
        const roll = random();
        if (roll < 0.75) {
          const key = `k${Math.floor(random() * 6)}`;
          const before = loaded.length;
          const value = await cache.get(key);
          const expected = reference.get(key);
          if (expected === undefined) {
            expect(loaded.length, `seed ${seed} step ${step}`).toBe(before + 1);
            reference.set(key, value);
          } else {
            expect(value, `seed ${seed} step ${step}`).toBe(expected);
            expect(loaded.length).toBe(before);
          }
        } else if (roll < 0.8) {
          cache.invalidate();
          reference.clear();
        } else {
          clock += Math.floor(random() * 6);
        }
        reference.purgeStale();
        expect(cache.size, `seed ${seed} step ${step}`).toBe(reference.size);
      }
    }
  });

  test('CACHE-3 invalidate 后旧读取得到自己的结果但不入缓存，新读取重新加载', async () => {
    const { calls, load } = controlled<string>();
    const cache = createCache({ max: 10, ttlMs: 1000, load });
    const old = cache.get('a');
    await flush();
    cache.invalidate();
    const fresh = cache.get('a');
    await flush();
    expect(calls).toHaveLength(2);
    calls[0]!.done.resolve('old');
    expect(await old).toBe('old');
    expect(cache.size).toBe(0);
    calls[1]!.done.resolve('new');
    expect(await fresh).toBe('new');
    expect(await cache.get('a')).toBe('new');
    expect(calls).toHaveLength(2);
  });

  test('CACHE-4 load 首次调用时 invalidate，64 个并发同键读取全部成功', async () => {
    let calls = 0;
    const cache = createCache<{ n: number }>({
      max: 10,
      ttlMs: 1000,
      load: async () => {
        calls++;
        if (calls === 1) {
          cache.invalidate();
        }
        await flush(1);
        return { n: calls };
      },
    });
    const results = await Promise.allSettled(Array.from({ length: 64 }, () => cache.get('q')));
    expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
    expect(calls).toBe(1);
    // 该次结果被分离，不入缓存；之后的读取重新加载。
    expect(cache.size).toBe(0);
    expect(await cache.get('q')).toEqual({ n: 2 });
  });

  test('CACHE-5 单个等待者取消只结束自己，最后一个离开时加载被取消并分离', async () => {
    const { calls, load } = controlled<string>();
    const cache = createCache({ max: 10, ttlMs: 1000, load });
    const a = new AbortController();
    const b = new AbortController();
    const first = cache.get('k', { signal: a.signal });
    const second = settledState(cache.get('k', { signal: b.signal }));
    await flush();
    const reason = new Error('mine');
    a.abort(reason);
    await expect(first).rejects.toBe(reason);
    await flush();
    expect(second.done).toBe(false);
    expect(calls[0]!.signal.aborted).toBe(false);
    b.abort(new Error('last'));
    await flush();
    expect(second.error).toEqual(new Error('last'));
    expect(calls[0]!.signal.aborted).toBe(true);
    const later = cache.get('k');
    await flush();
    expect(calls).toHaveLength(2);
    calls[0]!.done.resolve('stale');
    calls[1]!.done.resolve('fresh');
    expect(await later).toBe('fresh');
    expect(await cache.get('k')).toBe('fresh');
  });

  test('CACHE-6 每个调用方得到独立副本', async () => {
    const cache = createCache({ max: 10, ttlMs: 1000, load: () => ({ list: [1] }) });
    const [x, y] = await Promise.all([cache.get('a'), cache.get('a')]);
    x.list.push(2);
    expect(y.list).toEqual([1]);
    const z = await cache.get('a');
    expect(z.list).toEqual([1]);
    z.list.push(3);
    expect((await cache.get('a')).list).toEqual([1]);
    let copies = 0;
    const custom = createCache({
      max: 1,
      ttlMs: 1000,
      load: () => [1],
      copy: (v) => {
        copies++;
        return [...v];
      },
    });
    await custom.get('a');
    await custom.get('a');
    expect(copies).toBe(2);
    // 无法复制的值：加载后的等待者和之后的命中都以复制错误拒绝。
    const opaque = createCache({ max: 1, ttlMs: 1000, load: () => ({ fn: () => 1 }) });
    await expect(opaque.get('a')).rejects.toThrow(/could not be cloned/);
    await expect(opaque.get('a')).rejects.toThrow(/could not be cloned/);
  });

  test('CACHE-7 加载失败不入缓存，原始错误传给所有等待者', async () => {
    const { calls, load } = controlled<string>();
    const cache = createCache({ max: 10, ttlMs: 1000, load });
    const reads = [cache.get('a'), cache.get('a')];
    await flush();
    const error = new Error('load failed');
    calls[0]!.done.reject(error);
    for (const r of await Promise.allSettled(reads)) {
      expect(r).toEqual({ status: 'rejected', reason: error });
      expect((r as PromiseRejectedResult).reason).toBe(error);
    }
    expect(cache.size).toBe(0);
    const again = cache.get('a');
    await flush();
    calls[1]!.done.resolve('ok');
    expect(await again).toBe('ok');
  });

  test('CACHE-8 close 后等待者和新读取得到 CLOSED，close 等在途加载真正结束', async () => {
    const { calls, load } = controlled<string>();
    const cache = createCache({ max: 10, ttlMs: 1000, load });
    const waiting = cache.get('a');
    const detached = cache.get('b');
    await flush();
    cache.invalidate(); // b 的加载被分离，但仍需被 close 取消与等待
    const closing = settledState(cache.close());
    await expect(waiting).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
    await expect(detached).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
    await expect(cache.get('c')).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
    expect(calls.every((c) => c.signal.aborted)).toBe(true);
    await flush();
    expect(closing.done).toBe(false);
    calls[0]!.done.resolve('late');
    await flush();
    expect(closing.done).toBe(false);
    calls[1]!.done.reject(new Error('aborted'));
    await flush();
    expect(closing.done).toBe(true);
    expect(cache.size).toBe(0);
    await cache.close();
  });

  test('CACHE-8 close 通知等待者和取消加载期间发起的读取也得到 CLOSED', async () => {
    const late: Promise<unknown>[] = [];
    const reread = () => late.push(cache.get('b'));
    const cache = createCache({
      max: 10,
      ttlMs: 1000,
      // 宿主在加载被取消时再读一次，然后结束加载。
      load: (key: string, signal: AbortSignal) =>
        new Promise<string>((_, reject) =>
          signal.addEventListener('abort', () => {
            reread();
            reject(signal.reason);
          })
        ),
      onFact: (f) => f.outcome === 'CLOSED' && f.dispatched && reread(),
    });
    const waiting = cache.get('a');
    await flush();
    const closing = cache.close();
    await expect(waiting).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
    expect(late).toHaveLength(2);
    for (const read of late) {
      await expect(read).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
    }
    await closing;
    expect(cache.size).toBe(0);
  });

  test('CACHE-9 条目从加载完成时起计 ttlMs，过期后不返回旧值', async () => {
    let clock = 0;
    const { calls, load } = controlled<string>();
    const cache = createCache({ max: 10, ttlMs: 100, now: () => clock, load });
    const first = cache.get('a');
    await flush();
    clock = 50; // 加载耗时 50
    calls[0]!.done.resolve('v1');
    expect(await first).toBe('v1');
    clock = 149;
    expect(await cache.get('a')).toBe('v1');
    clock = 150;
    const second = cache.get('a');
    await flush();
    expect(calls).toHaveLength(2);
    calls[1]!.done.resolve('v2');
    expect(await second).toBe('v2');
  });
});

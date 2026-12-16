import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCache } from '@alembic/foundation/cache';
import { createObservationChannel, type Fact, type Point } from '@alembic/foundation/observe';
import { createGate } from '@alembic/foundation-node/gate';
import { type ProcessOptions, runProcess } from '@alembic/foundation-node/process';
import { openTextIndexes, openVectorIndexes } from '@alembic/foundation-node/search';
import { openSqlite } from '@alembic/foundation-node/sqlite';
import { createWorker } from '@alembic/foundation-node/worker';
import { describe, expect, test } from 'vitest';
import { defer, flush } from './helpers.ts';

const entry = new URL('./fixtures/worker.mjs', import.meta.url);
const allowed = new Set(['op', 'outcome', 'dispatched', 'waitMs', 'runMs', 'via']);

// 在资源模块上各执行一组成功、拒绝、取消和关闭的操作，返回操作数与各操作的结果。
async function exercise(onFact?: (fact: Readonly<Fact>) => void) {
  const results: string[] = [];
  const note = (p: Promise<unknown>) =>
    p.then(
      (v) => results.push(`ok:${JSON.stringify(v)}`),
      (e) => results.push(`err:${e?.code ?? e?.message}`)
    );
  let operations = 0;
  const track = (p: Promise<unknown>) => {
    operations++;
    return note(p);
  };

  const gate = createGate({ concurrency: 1, maxPending: 1, ...(onFact ? { onFact } : {}) });
  const hold = defer<number>();
  const c = new AbortController();
  const g1 = track(gate.run(() => hold.promise));
  const g2 = track(gate.run(() => 2, { signal: c.signal }));
  await track(gate.run(() => 3)); // BUSY
  c.abort(new Error('cancelled'));
  await g2;
  hold.resolve(1);
  await g1;
  await track(gate.run(() => Promise.reject(new Error('work failed'))));
  // 工作抛出另一个 Gate 的 BUSY：那是工作的失败，不是本 Gate 的决定，记为 FAILED。
  const inner = createGate({ concurrency: 1, maxPending: 0 });
  const innerHold = defer();
  void inner.run(() => innerHold.promise);
  await track(gate.run(() => inner.run(() => 0)));
  innerHold.resolve();
  await gate.close();
  await track(gate.run(() => 4)); // CLOSED

  let loads = 0;
  const cache = createCache({
    max: 4,
    ttlMs: 1000,
    load: (key: string) => {
      loads++;
      if (key === 'bad') {
        throw new Error('bad key');
      }
      return { key: `secret-${key}` };
    },
    ...(onFact ? { onFact } : {}),
  });
  await Promise.all([track(cache.get('a')), track(cache.get('a'))]); // loaded + joined
  await track(cache.get('a')); // hit
  await track(cache.get('bad'));
  await cache.close();
  await track(cache.get('a')); // CLOSED
  operations += loads; // 每次物理加载另有一条 cache.load 事实

  const worker = createWorker<{ kind: string }, unknown>({
    entry,
    capacity: 1,
    ...(onFact ? { onFact } : {}),
  });
  const w1 = track(worker.run({ kind: 'echo' }));
  await track(worker.run({ kind: 'echo' })); // BUSY
  await w1;
  await track(worker.run({ kind: 'throw' }));
  await worker.close();
  await track(worker.run({ kind: 'echo' })); // CLOSED

  const dir = mkdtempSync(join(tmpdir(), 'alembic-observe-'));
  const path = join(dir, 'db.sqlite');
  const sqlite = openSqlite({
    path,
    mode: 'write',
    create: true,
    busyTimeoutMs: 0,
    ...(onFact ? { onFact } : {}),
  });
  const other = openSqlite({ path, mode: 'write', busyTimeoutMs: 0 });
  const attempt = (work: () => unknown) => {
    operations++;
    try {
      results.push(`ok:${JSON.stringify(work())}`);
    } catch (e) {
      results.push(`err:${(e as { code?: string }).code ?? (e as Error).message}`);
    }
  };
  const add = (v: string) => sqlite.prepare('INSERT INTO t(v) VALUES (?)').run(v);
  attempt(() =>
    sqlite.atomic(() => {
      sqlite.exec('CREATE TABLE t(v TEXT)');
      add('secret-row');
      return 1;
    })
  );
  results.push(`rows:${JSON.stringify(other.prepare('SELECT count(*) AS n FROM t').get())}`);
  attempt(() =>
    sqlite.atomic(() => {
      add('discarded');
      throw new Error('work failed');
    })
  );
  other.exec('BEGIN IMMEDIATE');
  attempt(() => sqlite.atomic(() => 0)); // BUSY
  other.exec('ROLLBACK');
  attempt(() => sqlite.atomic(() => sqlite.exec('COMMIT'))); // OUTCOME_UNKNOWN
  sqlite.exec('BEGIN');
  attempt(() => sqlite.atomic(() => 0)); // SQL-5：exec() 开启的事务中被拒绝
  sqlite.exec('ROLLBACK');
  await sqlite.close();
  attempt(() => sqlite.atomic(() => 0)); // CLOSED
  await other.close();
  rmSync(dir, { recursive: true, force: true });

  const proc = (extra: Partial<ProcessOptions>) =>
    runProcess({
      file: '/bin/sh',
      args: ['-c', 'printf hi'],
      cwd: tmpdir(),
      env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      maxOutputBytes: 1024,
      signal: new AbortController().signal,
      ...(onFact ? { onFact } : {}),
      ...extra,
    });
  await track(proc({}));
  await track(proc({ signal: AbortSignal.abort(new Error('cancelled')) }));
  const stop = new AbortController();
  const running = track(proc({ args: ['-c', 'sleep 300'], signal: stop.signal }));
  stop.abort(new Error('cancelled'));
  await running;
  await track(proc({ file: '/nonexistent-dir/no-such-binary' }));
  // 参数不合法也以拒绝报告，不同步抛错。
  const invalid = proc({ maxOutputBytes: 1.5 });
  await track(invalid);
  results.push(`range:${await invalid.catch((e) => e instanceof RangeError)}`);
  // 搜索是同步的：未就绪、命中、参数不合法各一次。
  const db = openSqlite({ path: ':memory:', mode: 'write', busyTimeoutMs: 0 });
  const sink = onFact ? { onFact } : {};
  const text = openTextIndexes(db, { name: 'obs', ...sink }).use({
    fields: ['body'],
    tokenizerVersion: 't',
  });
  const vector = openVectorIndexes(db, { name: 'obs', ...sink }).use({
    provider: 'p',
    model: 'm',
    modelRevision: 'r',
    dimension: 2,
    inputProfile: 'i',
    projectionVersion: 'v',
  });
  const search = (run: () => unknown) => {
    operations++;
    try {
      results.push(`ok:${JSON.stringify(run())}`);
    } catch (e) {
      results.push(`err:${(e as Error).message}`);
    }
  };
  search(() => text.search({ terms: ['secret'], limit: 1 })); // not-ready
  text.put({ id: 'secret-id', revision: 'r1', terms: { body: ['secret'] } });
  text.markReady();
  search(() => text.search({ terms: ['secret'], limit: 1 }));
  search(() => text.search({ terms: ['bad input'], limit: 1 }));
  search(() => vector.search({ vector: new Float32Array([1, 0]), limit: 1 })); // not-ready
  vector.put({ id: 'secret-id', revision: 'r1', vector: new Float32Array([1, 0]) });
  vector.markReady();
  search(() => vector.search({ vector: new Float32Array([1, 0]), limit: 1 }));
  search(() => vector.search({ vector: new Float32Array([1]), limit: 1 }));
  await db.close();
  await flush();
  return { operations, results };
}

const point = (overrides: Partial<Point<string>> = {}): Point<string> => ({
  op: 'gate.run',
  spanId: 'a'.repeat(16),
  startMs: 1,
  durationMs: 2,
  attempt: 1,
  outcome: 'OK',
  ...overrides,
});
const traceId = 'f'.repeat(32);

describe('observe', () => {
  test('OBS-1 每次操作结束恰好上报一条事实，包括被拒绝和被取消的操作', async () => {
    const facts: Fact[] = [];
    const { operations, results } = await exercise((f) => facts.push({ ...f }));
    expect(results).toContain('range:true');
    expect(facts).toHaveLength(operations);
    const summary = facts.map(
      (f) => `${f.op}:${f.outcome}:${f.dispatched}${f.via ? `:${f.via}` : ''}`
    );
    expect(summary).toEqual([
      'gate.run:BUSY:false',
      'gate.run:CANCELLED:false',
      'gate.run:OK:true',
      'gate.run:FAILED:true',
      'gate.run:FAILED:true',
      'gate.run:CLOSED:false',
      'cache.load:OK:true',
      'cache.get:OK:true:loaded',
      'cache.get:OK:true:joined',
      'cache.get:OK:true:hit',
      'cache.load:FAILED:true',
      'cache.get:FAILED:true:loaded',
      'cache.get:CLOSED:false',
      'worker.run:BUSY:false',
      'worker.run:OK:true',
      'worker.run:HANDLER_FAILED:true',
      'worker.run:CLOSED:false',
      'sqlite.atomic:OK:true',
      'sqlite.atomic:FAILED:true',
      'sqlite.atomic:BUSY:false',
      'sqlite.atomic:OUTCOME_UNKNOWN:true',
      'sqlite.atomic:FAILED:false',
      'sqlite.atomic:CLOSED:false',
      'process.run:OK:true',
      'process.run:CANCELLED:false',
      'process.run:CANCELLED:true',
      'process.run:FAILED:false',
      'process.run:FAILED:false',
      'search.text:OK:false',
      'search.text:OK:true',
      'search.text:FAILED:false',
      'search.vector:OK:false',
      'search.vector:OK:true',
      'search.vector:FAILED:false',
    ]);
    // process.run 没有排队，waitMs 恒为 0。
    expect(facts.filter((f) => f.op === 'process.run').map((f) => f.waitMs)).toEqual([
      0, 0, 0, 0, 0,
    ]);
  });

  test('OBS-1 sqlite.atomic 的 waitMs 是取得写锁的耗时，runMs 含回调与提交的耗时', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'alembic-observe-'));
    const path = join(dir, 'db.sqlite');
    const facts: Fact[] = [];
    const connection = openSqlite({
      path,
      mode: 'write',
      create: true,
      busyTimeoutMs: 50,
      onFact: (f) => facts.push({ ...f }),
    });
    let spent = 0;
    connection.atomic(() => {
      const started = performance.now();
      connection.exec('CREATE TABLE t(v BLOB)');
      const add = connection.prepare('INSERT INTO t(v) VALUES (randomblob(1000))');
      for (let i = 0; i < 2000; i++) {
        add.run();
      }
      spent = performance.now() - started;
    });
    const other = openSqlite({ path, mode: 'write', busyTimeoutMs: 0 });
    other.exec('BEGIN IMMEDIATE');
    expect(() => connection.atomic(() => 0)).toThrow(expect.objectContaining({ code: 'BUSY' }));
    other.exec('ROLLBACK');
    await other.close();
    await connection.close();
    rmSync(dir, { recursive: true, force: true });
    expect(facts).toMatchObject([
      { outcome: 'OK', dispatched: true },
      { outcome: 'BUSY', dispatched: false, runMs: 0 },
    ]);
    expect(facts[0]!.runMs).toBeGreaterThanOrEqual(spent);
    expect(facts[1]!.waitMs).toBeGreaterThanOrEqual(50);
  });

  test('OBS-1 取消、加载取消和线程退出各恰好上报一条事实', async () => {
    const facts: string[] = [];
    const onFact = (f: Readonly<Fact>) =>
      facts.push(`${f.op}:${f.outcome}:${f.dispatched}${f.via ? `:${f.via}` : ''}`);

    // Gate：工作开始后调用方取消，工作随之以取消原因结束。
    const gate = createGate({ concurrency: 1, maxPending: 0, onFact });
    const started = new AbortController();
    const running = gate.run(
      (signal) =>
        new Promise((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason))),
      { signal: started.signal }
    );
    started.abort(new Error('cancel'));
    await running.catch(() => {});
    expect(facts.splice(0)).toEqual(['gate.run:CANCELLED:true']);

    // Cache：唯一的等待者取消，加载随之被取消。
    const cache = createCache({
      max: 1,
      ttlMs: 1000,
      load: (_key: string, signal: AbortSignal) =>
        new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
      onFact,
    });
    const leaving = new AbortController();
    const reading = cache.get('a', { signal: leaving.signal });
    await flush();
    leaving.abort(new Error('cancel'));
    await reading.catch(() => {});
    await flush();
    expect(facts.splice(0)).toEqual([
      'cache.get:CANCELLED:true:loaded',
      'cache.load:CANCELLED:true',
    ]);

    // Worker：排队请求被取消；派发后线程退出，排队的请求得到 CLOSED。
    const worker = createWorker<{ kind: string }, unknown>({ entry, capacity: 3, onFact });
    const exiting = worker.run({ kind: 'exit' });
    const queued = new AbortController();
    const cancelled = worker.run({ kind: 'echo' }, { signal: queued.signal });
    const stranded = worker.run({ kind: 'echo' });
    queued.abort(new Error('cancel'));
    await Promise.allSettled([exiting, cancelled, stranded]);
    await worker.close().catch(() => {});
    expect(facts).toEqual([
      'worker.run:CANCELLED:false',
      'worker.run:OUTCOME_UNKNOWN:true',
      'worker.run:CLOSED:false',
    ]);
  });

  test('OBS-1 gate.close 期间 onFact 再次 close 不重复上报', async () => {
    const outcomes: string[] = [];
    const gate = createGate({
      concurrency: 1,
      maxPending: 2,
      onFact: (f) => {
        outcomes.push(f.outcome);
        if (f.outcome === 'CLOSED') {
          void gate.close();
        }
      },
    });
    const hold = defer();
    const running = gate.run(() => hold.promise);
    const queued = [gate.run(() => 1), gate.run(() => 2)];
    const closing = gate.close();
    hold.resolve();
    await Promise.allSettled([running, ...queued, closing]);
    expect(outcomes).toEqual(['CLOSED', 'CLOSED', 'OK']);
  });

  test('OBS-2 事实只含规定字段，不含键、请求内容、返回值或错误文本', async () => {
    const facts: Readonly<Fact>[] = [];
    await exercise((f) => facts.push(f));
    for (const fact of facts) {
      for (const key of Object.keys(fact)) {
        expect(allowed.has(key)).toBe(true);
      }
      expect(fact.waitMs).toBeGreaterThanOrEqual(0);
      expect(fact.runMs).toBeGreaterThanOrEqual(0);
    }
    const text = JSON.stringify(facts);
    for (const leak of ['secret', 'bad key', 'work failed', 'bad input', 'echo']) {
      expect(text).not.toContain(leak);
    }
  });

  test('OBS-3 onFact 抛错不影响操作结果，不传 onFact 时行为相同', async () => {
    const plain = await exercise();
    const throwing = await exercise(() => {
      throw new Error('sink down');
    });
    expect(throwing.results).toEqual(plain.results);
  });

  test('OBS-4 通道只转发白名单字段，未知字段被丢弃，非法标识被拒绝并计数', async () => {
    const written: unknown[] = [];
    const channel = createObservationChannel<string>({
      traceId,
      operations: ['gate.run'],
      maxPending: 10,
      maxRecords: 10,
      write: (r) => {
        written.push(r);
      },
    });
    const extra = { ...point(), key: 'secret', prompt: 'hello' } as Point<string>;
    expect(channel.port.record(extra)).toBe(true);
    expect(channel.port.record(point({ spanId: 'a'.repeat(16) }))).toBe(false); // 重复
    expect(channel.port.record(point({ spanId: 'XYZ' }))).toBe(false);
    expect(channel.port.record(point({ spanId: 'b'.repeat(16), op: 'other' }))).toBe(false);
    expect(channel.port.record(point({ spanId: 'c'.repeat(16), outcome: 'WAT' as never }))).toBe(
      false
    );
    const hostile = new Proxy(point({ spanId: 'd'.repeat(16) }), {
      get() {
        throw new Error('trap');
      },
    });
    expect(channel.port.record(hostile)).toBe(false);
    const report = await channel.close();
    expect(report).toMatchObject({ accepted: 1, delivered: 1, rejected: 5 });
    expect(Object.keys(written[0] as object).sort()).toEqual(
      [
        'attempt',
        'durationMs',
        'op',
        'outcome',
        'seq',
        'spanId',
        'startMs',
        'traceId',
        'version',
      ].sort()
    );
    expect(() =>
      createObservationChannel<string>({
        traceId: 'bad',
        operations: ['x'],
        maxPending: 1,
        maxRecords: 1,
        write: () => {},
      })
    ).toThrow(TypeError);
  });

  test('OBS-5 接收端阻塞时待投递数不超过 maxPending，超出计入 dropped', async () => {
    const blocked = defer();
    let calls = 0;
    const channel = createObservationChannel<string>({
      traceId,
      operations: ['gate.run'],
      maxPending: 2,
      maxRecords: 100,
      write: async () => {
        calls++;
        await blocked.promise;
      },
    });
    const accepted = Array.from({ length: 5 }, (_, i) =>
      channel.port.record(point({ spanId: (i + 1).toString(16).padStart(16, '1') }))
    );
    expect(accepted).toEqual([true, true, false, false, false]);
    await flush();
    expect(calls).toBe(1);
    expect(channel.snapshot()).toMatchObject({ accepted: 2, dropped: 3, delivered: 0 });
    blocked.resolve();
    expect(await channel.close()).toMatchObject({ accepted: 2, delivered: 2, dropped: 3 });
  });

  test('OBS-6 close 停止接纳，等待已接纳记录投递结束，返回最终计数', async () => {
    const release = defer();
    const delivered: number[] = [];
    const channel = createObservationChannel<string>({
      traceId,
      operations: ['gate.run'],
      maxPending: 5,
      maxRecords: 5,
      write: async (r) => {
        await release.promise;
        if (r.seq === 2) {
          throw new Error('sink failed');
        }
        delivered.push(r.seq);
      },
    });
    channel.port.record(point({ spanId: '1'.repeat(16) }));
    channel.port.record(point({ spanId: '2'.repeat(16) }));
    const closing = channel.close();
    expect(channel.close()).toBe(closing);
    expect(channel.port.record(point({ spanId: '3'.repeat(16) }))).toBe(false);
    release.resolve();
    expect(await closing).toEqual({
      accepted: 2,
      delivered: 1,
      failed: 1,
      dropped: 0,
      rejected: 0,
    });
    expect(delivered).toEqual([1]);
  });
});

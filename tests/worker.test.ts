import { isFault } from '@alembic/foundation/fault';
import type { Fact } from '@alembic/foundation/observe';
import { createWorker, type SerialWorker } from '@alembic/foundation-node/worker';
import { afterEach, describe, expect, test } from 'vitest';
import { flush, settledState } from './helpers.ts';

const entry = new URL('./fixtures/worker.mjs', import.meta.url);
type Req = { id?: number; kind: string; body?: unknown; barrier?: SharedArrayBuffer };
const opened: SerialWorker<Req, any>[] = [];

function open(options: { capacity?: number; init?: unknown; onFact?: (f: Fact) => void } = {}) {
  const worker = createWorker<Req, any>({ entry, capacity: options.capacity ?? 4, ...options });
  opened.push(worker);
  return worker;
}

// 让线程阻塞在一个请求里，测试用共享内存决定何时放行，不靠 sleep。
function hold(worker: SerialWorker<Req, any>, signal?: AbortSignal) {
  const barrier = new SharedArrayBuffer(8);
  const cells = new Int32Array(barrier);
  const result = worker.run({ kind: 'hold', barrier }, signal ? { signal } : {});
  const waited = Atomics.waitAsync(cells, 0, 0);
  return {
    result,
    entered: waited.async ? waited.value : Promise.resolve(),
    release() {
      Atomics.store(cells, 1, 1);
      Atomics.notify(cells, 1);
    },
  };
}

afterEach(async () => {
  await Promise.all(opened.splice(0).map((w) => w.terminate()));
});

describe('worker', () => {
  test('WORKER-1 请求按提交顺序逐个执行，容量含运行与排队，超出得到 BUSY', async () => {
    const worker = open({ capacity: 3 });
    const held = hold(worker);
    const a = worker.run({ id: 1, kind: 'echo' });
    const b = worker.run({ id: 2, kind: 'echo' });
    await expect(worker.run({ id: 3, kind: 'echo' })).rejects.toSatisfy((e) => isFault(e, 'BUSY'));
    await held.entered;
    held.release();
    await held.result;
    expect((await a).seen).toEqual([undefined, 1]);
    expect((await b).seen).toEqual([undefined, 1, 2]);
    await worker.close();
  });

  test('WORKER-2 初始化失败时请求得到带原因的 CLOSED，而不是结果未知（原型缺陷回归）', async () => {
    const worker = open({ init: { failInit: true } });
    const results = await Promise.allSettled([
      worker.run({ kind: 'echo' }),
      worker.run({ kind: 'echo' }),
    ]);
    for (const r of results) {
      expect(r.status).toBe('rejected');
      const error = (r as PromiseRejectedResult).reason;
      expect(isFault(error, 'CLOSED')).toBe(true);
      expect(error.effect).toBe('none');
      expect(error.cause).toMatchObject({ message: 'init failed', code: 'E_INIT' });
    }
    const later = await worker.run({ kind: 'echo' }).catch((e) => e);
    expect(isFault(later, 'CLOSED')).toBe(true);
    expect(later.cause).toMatchObject({ message: 'init failed' });
    await expect(worker.close()).rejects.toThrow();
  });

  test('WORKER-3 取消排队请求立即生效，已派发请求得到真实结果', async () => {
    const worker = open();
    const dispatched = new AbortController();
    const held = hold(worker, dispatched.signal);
    await held.entered;
    const queued = new AbortController();
    const waiting = worker.run({ id: 9, kind: 'echo' }, { signal: queued.signal });
    const reason = new Error('cancel');
    queued.abort(reason);
    await expect(waiting).rejects.toBe(reason);
    dispatched.abort();
    const state = settledState(held.result);
    await flush();
    expect(state.done).toBe(false);
    held.release();
    expect(await held.result).toEqual({ released: true });
    // 被取消的请求从未执行。
    expect((await worker.run({ id: 10, kind: 'echo' })).seen).toEqual([undefined, 10]);
  });

  test('WORKER-4 handle 抛错得到 HANDLER_FAILED，cause 含名称、消息和代码，线程继续服务', async () => {
    const worker = open();
    const error = await worker.run({ kind: 'throw' }).catch((e) => e);
    expect(isFault(error, 'HANDLER_FAILED')).toBe(true);
    expect(error.effect).toBe('possible');
    expect(error.cause).toEqual({ name: 'RangeError', message: 'bad input', code: 'E_BAD' });
    expect((await worker.run({ id: 2, kind: 'echo' })).seen).toEqual([undefined, 2]);
    await worker.close();
  });

  test('WORKER-4 代码不是字符串或数字时 cause 省略代码，线程继续服务', async () => {
    const worker = open();
    const error = await worker.run({ kind: 'throwObjectCode' }).catch((e) => e);
    expect(isFault(error, 'HANDLER_FAILED')).toBe(true);
    expect(error.cause).toStrictEqual({ name: 'Error', message: 'object code' });
    const numeric = await worker.run({ kind: 'throwNumericCode' }).catch((e) => e);
    expect(numeric.cause).toStrictEqual({ name: 'Error', message: 'numeric code', code: 7 });
    expect((await worker.run({ id: 3, kind: 'echo' })).seen).toEqual([undefined, undefined, 3]);
    await worker.close();
  });

  test('WORKER-5 派发后线程退出，该请求 OUTCOME_UNKNOWN，排队的 CLOSED', async () => {
    const worker = open();
    const held = hold(worker);
    await held.entered;
    const exit = worker.run({ kind: 'exit' });
    const queued = worker.run({ kind: 'echo' });
    held.release();
    await held.result;
    const error = await exit.catch((e) => e);
    expect(isFault(error, 'OUTCOME_UNKNOWN')).toBe(true);
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.cause.message).toMatch(/code 3/);
    await expect(queued).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
    await expect(worker.run({ kind: 'echo' })).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
  });

  test('WORKER-6 close 处理完已接纳请求再执行 handle 方 close', async () => {
    const marker = new SharedArrayBuffer(4);
    const worker = open({ init: { closeMarker: marker } });
    const held = hold(worker);
    const queued = worker.run({ id: 2, kind: 'echo' });
    const closing = worker.close();
    await expect(worker.run({ kind: 'echo' })).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
    await held.entered;
    held.release();
    expect((await queued).seen).toEqual([undefined, 2]);
    await closing;
    expect(new Int32Array(marker)[0]).toBe(102);
    await worker.close();
  });

  test('WORKER-6 线程异常退出时 close 拒绝', async () => {
    const crashed = open();
    await crashed.run({ kind: 'exit' }).catch(() => {});
    await expect(crashed.close()).rejects.toThrow();
    const badClose = open({ init: { failClose: true } });
    await badClose.run({ kind: 'echo' });
    await expect(badClose.close()).rejects.toThrow();
  });

  test('WORKER-7 terminate 立即终止线程并等待退出，不视为异常', async () => {
    const worker = open();
    const held = hold(worker);
    await held.entered;
    const queued = worker.run({ kind: 'echo' });
    const closing = worker.close();
    await worker.terminate();
    await expect(held.result).rejects.toSatisfy((e) => isFault(e, 'OUTCOME_UNKNOWN'));
    await expect(queued).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
    await expect(closing).resolves.toBeUndefined();
    await expect(worker.close()).resolves.toBeUndefined();
  });

  test('WORKER-8 请求在提交时复制', async () => {
    const worker = open();
    const held = hold(worker);
    const body = { list: [1] };
    const pending = worker.run({ id: 1, kind: 'echo', body });
    body.list.push(2);
    await held.entered;
    held.release();
    expect((await pending).body).toEqual({ list: [1] });
    await expect(worker.run({ kind: 'echo', body: () => 1 })).rejects.toThrow();
    await worker.close();
  });

  test('WORKER-9 handle 返回无法复制的值时线程终止，该请求 OUTCOME_UNKNOWN', async () => {
    for (const kind of ['promise', 'function']) {
      const worker = open();
      const error = await worker.run({ kind }).catch((e) => e);
      expect(isFault(error, 'OUTCOME_UNKNOWN'), kind).toBe(true);
      expect(error.cause, kind).toBeInstanceOf(Error);
      await expect(worker.run({ kind: 'echo' })).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
      await expect(worker.close()).rejects.toThrow();
    }
  });
});

import { AsyncLocalStorage } from 'node:async_hooks';
import { Fault } from '@alembic/foundation/fault';
import type { Fact, FactSink, Outcome } from '@alembic/foundation/observe';

export interface Gate {
  run<T>(
    work: (signal?: AbortSignal) => T | Promise<T>,
    options?: { signal?: AbortSignal }
  ): Promise<T>;
  readonly running: number;
  readonly pending: number;
  close(): Promise<void>;
}

export interface GateOptions {
  concurrency: number;
  maxPending: number;
  onFact?: FactSink;
}

interface Waiting {
  start(): void;
  fail(error: unknown, outcome: Outcome): void;
}

// 自行维护先进先出队列：取消的排队项必须立即让出位置，不能继续占用名额。
export function createGate(options: GateOptions): Gate {
  const { concurrency, maxPending, onFact } = options;
  if (
    !Number.isSafeInteger(concurrency) ||
    concurrency < 1 ||
    !Number.isSafeInteger(maxPending) ||
    maxPending < 0
  ) {
    throw new RangeError('invalid gate capacity');
  }
  const queue = new Set<Waiting>(); // Set 保持插入顺序，删除为 O(1)
  const active = new Set<Promise<void>>(); // 每个运行中的工作一项，工作结束时兑现
  let closing: Promise<void> | undefined;

  const report = (fact: Fact) => {
    try {
      onFact?.(fact);
    } catch {
      // OBS-3：观测失败不能影响操作结果。
    }
  };

  function pump() {
    while (active.size < concurrency && queue.size > 0) {
      const next = queue.values().next().value as Waiting;
      queue.delete(next);
      next.start();
    }
  }

  function run<T>(
    work: (signal?: AbortSignal) => T | Promise<T>,
    options: { signal?: AbortSignal } = {}
  ): Promise<T> {
    const { signal } = options;
    const submitted = performance.now();
    const refuse = (outcome: Outcome, error: unknown) => {
      report({ op: 'gate.run', outcome, dispatched: false, waitMs: 0, runMs: 0 });
      return Promise.reject(error);
    };
    if (closing) {
      return refuse('CLOSED', new Fault('CLOSED', 'gate closed'));
    }
    if (signal?.aborted) {
      return refuse('CANCELLED', signal.reason);
    }
    const free = active.size < concurrency && queue.size === 0;
    if (!free && queue.size >= maxPending) {
      return refuse('BUSY', new Fault('BUSY', 'gate busy'));
    }
    // 工作可能在别的工作结束时才开始，需要恢复提交者的异步上下文。
    const restore = AsyncLocalStorage.snapshot();
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const item: Waiting = {
      start() {
        signal?.removeEventListener('abort', onAbort);
        // GATE-1、GATE-6：先占名额再调用工作，工作同步再次提交或调用 close() 时都能看到它。
        const ended = Promise.withResolvers<void>();
        active.add(ended.promise);
        const began = performance.now();
        const end = (outcome: Outcome) => {
          active.delete(ended.promise);
          ended.resolve();
          report({
            op: 'gate.run',
            outcome,
            dispatched: true,
            waitMs: began - submitted,
            runMs: performance.now() - began,
          });
          pump();
        };
        // GATE-1：名额在工作真正结束时才归还，已开始的工作不因调用方取消提前结束，错误原样交给调用方。
        (async () => restore(() => work(signal)))().then(
          (value) => {
            end('OK');
            resolve(value);
          },
          (error) => {
            end(signal?.aborted ? 'CANCELLED' : 'FAILED');
            reject(error);
          }
        );
      },
      fail(error, outcome) {
        signal?.removeEventListener('abort', onAbort);
        report({
          op: 'gate.run',
          outcome,
          dispatched: false,
          waitMs: performance.now() - submitted,
          runMs: 0,
        });
        reject(error);
      },
    };
    const onAbort = () => {
      if (queue.delete(item)) {
        item.fail(signal?.reason, 'CANCELLED');
      }
    };
    if (free) {
      item.start();
    } else {
      signal?.addEventListener('abort', onAbort, { once: true });
      queue.add(item);
    }
    return promise;
  }

  return {
    run,
    get running() {
      return active.size;
    },
    get pending() {
      return queue.size;
    },
    close() {
      if (!closing) {
        // OBS-1、GATE-6：先标记关闭并取空队列再逐个通知，通知期间重入的 close() 与 run() 都看到已关闭。
        closing = Promise.all(active).then(() => {});
        const waiting = [...queue];
        queue.clear();
        for (const item of waiting) {
          item.fail(new Fault('CLOSED', 'gate closed'), 'CLOSED');
        }
      }
      return closing;
    },
  };
}

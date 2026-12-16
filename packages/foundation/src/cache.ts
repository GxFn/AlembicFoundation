import { Fault } from './fault.js';
import type { Fact, FactSink, Outcome } from './observe.js';

export interface Cache<T> {
  get(key: string, options?: { signal?: AbortSignal }): Promise<T>;
  invalidate(): void;
  close(): Promise<void>;
  readonly size: number;
}

export interface CacheOptions<T> {
  max: number;
  ttlMs: number;
  load(key: string, signal: AbortSignal): T | Promise<T>;
  copy?: (value: T) => T;
  now?: () => number;
  onFact?: FactSink;
}

interface Load<T> {
  readonly key: string;
  readonly controller: AbortController;
  // 每个等待者登记一个关闭回调，close() 时逐个以 CLOSED 结束。
  readonly waiters: Set<() => void>;
  promise: Promise<T>;
}

// 用于可以重新计算、加载没有副作用的值。在途加载与已完成条目分开管理，容量只约束后者。
export function createCache<T>(options: CacheOptions<T>): Cache<T> {
  const { max, ttlMs, load, onFact } = options;
  if (!Number.isSafeInteger(max) || max < 1 || !(ttlMs > 0)) {
    throw new RangeError('invalid cache limits');
  }
  const copy = options.copy ?? ((value: T) => structuredClone(value));
  const now = options.now ?? (() => performance.now());
  const entries = new Map<string, { value: T; expires: number }>();
  const current = new Map<string, Load<T>>(); // 本代次可加入的在途加载
  const loads = new Set<Load<T>>(); // 全部在途加载，含已分离的，供 close() 等待
  let closing: Promise<void> | undefined;

  const report = (fact: Fact) => {
    try {
      onFact?.(fact);
    } catch {
      // OBS-3：观测失败不能影响操作结果。
    }
  };

  function start(key: string): Load<T> {
    const controller = new AbortController();
    const entry: Load<T> = {
      key,
      controller,
      waiters: new Set(),
      promise: Promise.resolve() as never,
    };
    // 先登记再调用 load：load 内部调用 invalidate() 时本次加载也能被正确分离（CACHE-4）。
    current.set(key, entry);
    loads.add(entry);
    const begin = now();
    entry.promise = Promise.resolve().then(() => load(key, controller.signal));
    const end = (outcome: Outcome) => {
      loads.delete(entry);
      report({ op: 'cache.load', outcome, dispatched: true, waitMs: 0, runMs: now() - begin });
    };
    // CACHE-3、CACHE-7：只有未被分离的成功结果入缓存，失败不入缓存。
    entry.promise.then(
      (value) => {
        if (current.get(key) === entry) {
          current.delete(key);
          entries.set(key, { value, expires: now() + ttlMs });
          while (entries.size > max) {
            entries.delete(entries.keys().next().value as string); // CACHE-2：淘汰最久未用
          }
        }
        end('OK');
      },
      () => {
        if (current.get(key) === entry) {
          current.delete(key);
        }
        end(controller.signal.aborted ? 'CANCELLED' : 'FAILED');
      }
    );
    return entry;
  }

  function wait(entry: Load<T>, via: 'joined' | 'loaded', signal: AbortSignal | undefined) {
    const begin = now();
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const settle = (outcome: Outcome, error: unknown, value?: T) => {
        if (settled) {
          return;
        }
        settled = true;
        entry.waiters.delete(onClose);
        signal?.removeEventListener('abort', onAbort);
        report({
          op: 'cache.get',
          outcome,
          dispatched: true,
          waitMs: now() - begin,
          runMs: 0,
          via,
        });
        outcome === 'OK' ? resolve(value as T) : reject(error);
      };
      const onClose = () => settle('CLOSED', new Fault('CLOSED', 'cache closed'));
      const onAbort = () => {
        settle('CANCELLED', signal?.reason);
        // CACHE-5：最后一个等待者离开时取消并分离加载，后来者重新加载。
        if (entry.waiters.size === 0) {
          if (current.get(entry.key) === entry) {
            current.delete(entry.key);
          }
          entry.controller.abort(signal?.reason);
        }
      };
      entry.waiters.add(onClose);
      signal?.addEventListener('abort', onAbort, { once: true });
      // CACHE-6、CACHE-7：每个等待者各自复制；复制或加载失败都交给该等待者。
      entry.promise.then(copy).then(
        (value) => settle('OK', undefined, value),
        (error) => settle('FAILED', error)
      );
    });
  }

  function get(key: string, options: { signal?: AbortSignal } = {}): Promise<T> {
    const { signal } = options;
    const refuse = (outcome: Outcome, error: unknown) => {
      report({ op: 'cache.get', outcome, dispatched: false, waitMs: 0, runMs: 0 });
      return Promise.reject(error);
    };
    if (closing) {
      return refuse('CLOSED', new Fault('CLOSED', 'cache closed'));
    }
    if (signal?.aborted) {
      return refuse('CANCELLED', signal.reason);
    }
    const entry = entries.get(key);
    entries.delete(key);
    if (entry && now() < entry.expires) {
      entries.set(key, entry); // 移到最近使用的一端
      const hit = (outcome: Outcome) =>
        report({ op: 'cache.get', outcome, dispatched: true, waitMs: 0, runMs: 0, via: 'hit' });
      // CACHE-6、OBS-1：命中时复制失败也要以拒绝返回并上报一条事实。
      return Promise.resolve(entry.value)
        .then(copy)
        .then(
          (value) => {
            hit('OK');
            return value;
          },
          (error) => {
            hit('FAILED');
            throw error;
          }
        );
    }
    const joined = current.get(key);
    return joined ? wait(joined, 'joined', signal) : wait(start(key), 'loaded', signal);
  }

  return {
    get,
    invalidate() {
      // CACHE-3：只分离在途加载，不让等待者失败。
      entries.clear();
      current.clear();
    },
    close() {
      if (!closing) {
        // CACHE-8：先标记关闭，通知等待者和取消加载时同步发起的读取也得到 CLOSED。
        const pending = [...loads];
        closing = Promise.allSettled(pending.map((entry) => entry.promise)).then(() => {});
        entries.clear();
        current.clear();
        for (const entry of pending) {
          for (const onClose of [...entry.waiters]) {
            onClose();
          }
          entry.controller.abort(new Fault('CLOSED', 'cache closed'));
        }
      }
      return closing;
    },
    get size() {
      const at = now();
      for (const [key, entry] of entries) {
        if (at >= entry.expires) {
          entries.delete(key); // CACHE-9：过期条目不计入
        }
      }
      return entries.size;
    },
  };
}

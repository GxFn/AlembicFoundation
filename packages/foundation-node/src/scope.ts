import { Fault } from '@alembic/foundation/fault';

export type Phase = 'open' | 'closing' | 'closed';

export interface Scope extends AsyncDisposable {
  readonly phase: Phase;
  readonly signal: AbortSignal;
  child(): Scope;
  run<T>(work: (signal: AbortSignal) => T | Promise<T>): Promise<T>;
  acquire<T>(
    open: (signal: AbortSignal) => T | Promise<T>,
    release: (resource: T) => unknown
  ): Promise<T>;
  defer(release: () => unknown): void;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}

export function createScope(): Scope {
  return makeScope(undefined, () => {});
}

function makeScope(parent: AbortSignal | undefined, detach: () => void): Scope {
  let phase: Phase = 'open';
  const controller = new AbortController();
  // 后代的信号跟随祖先：abort() 只需通知自身，后代自动收到。
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  const children = new Set<Scope>();
  const active = new Set<Promise<unknown>>();
  const releases: (() => unknown)[] = [];
  let closing: Promise<void> | undefined;

  const closed = () => new Fault('CLOSED', 'scope closed');
  const check = () => {
    if (phase !== 'open') {
      throw closed();
    }
  };
  const track = <T>(job: Promise<T>) => {
    active.add(job);
    const done = () => active.delete(job);
    // SCOPE-7：失败只属于调用方，这里只登记结束，不处理错误。
    job.then(done, done);
    return job;
  };

  async function finish(): Promise<void> {
    const errors: unknown[] = [];
    try {
      for (const result of await Promise.allSettled(Array.from(children, (c) => c.close()))) {
        if (result.status === 'rejected') {
          errors.push(result.reason);
        }
      }
      // run() 的失败只属于它的调用方，这里只等待结束，不收集错误。
      await Promise.allSettled(active);
      for (const release of releases.reverse()) {
        try {
          await release();
        } catch (error) {
          // SCOPE-3：单项释放失败不影响其余释放，由 close() 统一报告。
          errors.push(error);
        }
      }
    } finally {
      phase = 'closed';
      detach();
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, 'scope close failed');
    }
  }

  function close(): Promise<void> {
    if (!closing) {
      phase = 'closing';
      // SCOPE-1：finish() 在第一个 await 之前同步关闭全部后代。
      closing = finish();
    }
    return closing;
  }

  return {
    get phase() {
      return phase;
    },
    signal,
    child() {
      check();
      const child: Scope = makeScope(signal, () => children.delete(child));
      children.add(child);
      return child;
    },
    run<T>(work: (signal: AbortSignal) => T | Promise<T>): Promise<T> {
      if (phase !== 'open') {
        return Promise.reject(closed());
      }
      return track((async () => work(signal))());
    },
    acquire<T>(
      open: (signal: AbortSignal) => T | Promise<T>,
      release: (resource: T) => unknown
    ): Promise<T> {
      if (phase !== 'open') {
        return Promise.reject(closed());
      }
      return track(
        (async () => {
          const resource = await open(signal);
          // 打开途中开始关闭时也登记释放；close() 会等本次 acquire 结束后再统一释放。
          releases.push(() => release(resource));
          if (phase !== 'open') {
            throw closed();
          }
          return resource;
        })()
      );
    },
    defer(release: () => unknown) {
      check();
      releases.push(release);
    },
    close,
    abort(reason?: unknown) {
      controller.abort(reason);
      return close();
    },
    [Symbol.asyncDispose]: close,
  };
}

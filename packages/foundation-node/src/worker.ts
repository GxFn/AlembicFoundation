import { parentPort, Worker, workerData } from 'node:worker_threads';
import { Fault } from '@alembic/foundation/fault';
import type { Fact, FactSink, Outcome } from '@alembic/foundation/observe';

export interface SerialWorker<Req, Res> {
  run(request: Req, options?: { signal?: AbortSignal }): Promise<Res>;
  close(): Promise<void>;
  terminate(): Promise<void>;
}

export interface WorkerOptions {
  entry: URL;
  capacity: number;
  init?: unknown;
  env?: Record<string, string>;
  onFact?: FactSink;
}

// 线程逐个处理请求，回复总是对应当前派发的请求，因此协议不需要请求标识。
type Reply<Res> =
  | { ready: true }
  | { value: Res }
  | { error: { name: unknown; message: unknown; code: unknown } };
interface Item<Res> {
  body: unknown;
  submitted: number;
  dispatched?: number;
  settle(outcome: Outcome, error: unknown, value?: Res): void;
}

// 线程只隔离状态和阻塞，不构成权限隔离；入口必须是宿主选定的本地文件。
export function createWorker<Req, Res>(options: WorkerOptions): SerialWorker<Req, Res> {
  const { entry, capacity, init, env, onFact } = options;
  if (!Number.isSafeInteger(capacity) || capacity < 1) {
    throw new RangeError('invalid worker capacity');
  }
  if (entry.protocol !== 'file:') {
    throw new TypeError('worker entry must be a local file URL');
  }
  const thread = new Worker(entry, { workerData: init, env: env ?? {} });
  const queue: Item<Res>[] = [];
  const exited = Promise.withResolvers<void>();
  let active: Item<Res> | undefined;
  let ready = false;
  let accepting = true;
  let ending = false;
  let terminated = false;
  let abnormal = false;
  let failure: unknown; // 线程异常的原因；初始化失败时作为 CLOSED 的 cause

  const report = (fact: Fact) => {
    try {
      onFact?.(fact);
    } catch {
      // OBS-3：观测失败不能影响操作结果。
    }
  };
  const closed = () => new Fault('CLOSED', 'worker closed', { cause: failure });

  // WORKER-2：只在线程就绪后派发，初始化失败时从未执行的请求报为 CLOSED。
  function advance() {
    if (!ready || active || ending) {
      return;
    }
    active = queue.shift();
    if (active) {
      active.dispatched = performance.now();
      thread.postMessage({ body: active.body });
    } else if (!accepting) {
      ending = true;
      thread.postMessage({ end: true });
    }
  }

  thread.on('message', (reply: Reply<Res>) => {
    if ('ready' in reply) {
      ready = true;
    } else {
      const item = active as Item<Res>;
      active = undefined;
      if ('error' in reply) {
        const cause = reply.error;
        item.settle(
          'HANDLER_FAILED',
          new Fault('HANDLER_FAILED', 'worker handler failed', { cause })
        );
      } else {
        item.settle('OK', undefined, reply.value);
      }
    }
    advance();
  });
  thread.on('error', (error) => {
    failure ??= error;
  });
  thread.on('exit', (code) => {
    // WORKER-6、WORKER-7：只有收尾后正常退出或宿主主动终止才不算异常。
    abnormal = !terminated && (failure !== undefined || code !== 0 || !ending);
    accepting = false;
    ending = true;
    failure ??= new Error(`worker exited with code ${code}`);
    active?.settle(
      'OUTCOME_UNKNOWN',
      new Fault('OUTCOME_UNKNOWN', 'worker exited after dispatch', { cause: failure })
    );
    active = undefined;
    for (const item of queue.splice(0)) {
      item.settle('CLOSED', closed());
    }
    exited.resolve();
  });

  function run(request: Req, options: { signal?: AbortSignal } = {}): Promise<Res> {
    const { signal } = options;
    const submitted = performance.now();
    const refuse = (outcome: Outcome, error: unknown) => {
      report({ op: 'worker.run', outcome, dispatched: false, waitMs: 0, runMs: 0 });
      return Promise.reject(error);
    };
    if (!accepting) {
      return refuse('CLOSED', closed());
    }
    if (signal?.aborted) {
      return refuse('CANCELLED', signal.reason);
    }
    if (queue.length + (active ? 1 : 0) >= capacity) {
      return refuse('BUSY', new Fault('BUSY', 'worker busy'));
    }
    let body: unknown;
    try {
      body = structuredClone(request); // WORKER-8：提交时复制
    } catch (error) {
      // WORKER-8、OBS-1：无法复制的请求以拒绝返回并上报一条事实。
      return refuse('FAILED', error);
    }
    const { promise, resolve, reject } = Promise.withResolvers<Res>();
    const item: Item<Res> = {
      body,
      submitted,
      settle(outcome, error, value) {
        signal?.removeEventListener('abort', onAbort);
        const end = performance.now();
        const began = item.dispatched ?? end;
        const dispatched = item.dispatched !== undefined;
        report({
          op: 'worker.run',
          outcome,
          dispatched,
          waitMs: began - submitted,
          runMs: end - began,
        });
        outcome === 'OK' ? resolve(value as Res) : reject(error);
      },
    };
    // WORKER-3：只有排队中的请求能被取消；已派发的请求等待真实结果。
    const onAbort = () => {
      const at = queue.indexOf(item);
      if (at >= 0) {
        queue.splice(at, 1);
        item.settle('CANCELLED', signal?.reason);
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    queue.push(item);
    advance();
    return promise;
  }

  return {
    run,
    async close() {
      accepting = false;
      advance();
      await exited.promise;
      if (abnormal) {
        throw new Error('worker exited abnormally', { cause: failure });
      }
    },
    terminate() {
      accepting = false;
      terminated ||= !abnormal;
      void thread.terminate();
      return exited.promise;
    },
  };
}

// 在线程入口文件中调用。handle 与 close 必须同步；setup 抛错时线程异常退出（WORKER-2）。
export function serveWorker<Init, Req, Res>(
  setup: (init: Init) => { handle(request: Req): Res; close(): void }
): void {
  const port = parentPort!;
  const handler = setup(workerData as Init);
  port.on('message', (message: { body: Req } | { end: true }) => {
    if ('end' in message) {
      handler.close();
      port.close();
      return;
    }
    let value: Res;
    try {
      value = handler.handle(message.body);
    } catch (error) {
      // WORKER-4：handle 抛错转为 HANDLER_FAILED，只带名称、消息和字符串或数字代码，线程继续服务。
      const { name, message: text, code } = Object(error);
      const kept = typeof code === 'string' || typeof code === 'number' ? { code } : {};
      port.postMessage({ error: { name, message: text ?? String(error), ...kept } });
      return;
    }
    port.postMessage({ value }); // WORKER-9：Promise 等无法复制的值在这里抛错，线程终止
  });
  port.postMessage({ ready: true });
}

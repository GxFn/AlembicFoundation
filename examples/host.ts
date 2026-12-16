// 演示宿主装配：一个 Scope 持有共享 Gate、两个项目各自的 Cache 和一个 Worker。
// 观测由宿主显式接入；关闭按“先 close，到期 abort”进行。
import { type Cache, createCache } from '@alembic/foundation/cache';
import { createObservationChannel, type Fact, type RecordV1 } from '@alembic/foundation/observe';
import { createGate } from '@alembic/foundation-node/gate';
import { createScope } from '@alembic/foundation-node/scope';
import { createWorker } from '@alembic/foundation-node/worker';
import type { Lookup } from './worker.ts';

type Op = Fact['op'];

export async function main(deadlineMs = 1000) {
  const records: RecordV1<Op>[] = [];
  const channel = createObservationChannel<Op>({
    traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
    operations: ['gate.run', 'cache.get', 'cache.load', 'worker.run'],
    maxPending: 64,
    maxRecords: 1000,
    write: (record) => {
      records.push(record);
    },
  });
  let span = 0;
  // 模块不生成追踪标识，由宿主在这里补齐后交给通道。
  const onFact = (fact: Readonly<Fact>) => {
    channel.port.record({
      op: fact.op,
      spanId: (++span).toString(16).padStart(16, '0'),
      startMs: Math.floor(Date.now()),
      durationMs: fact.waitMs + fact.runMs,
      attempt: 1,
      outcome: fact.outcome,
      dispatched: fact.dispatched,
    });
  };

  const scope = createScope();
  const gate = createGate({ concurrency: 2, maxPending: 16, onFact });
  scope.defer(() => gate.close());
  const worker = createWorker<Lookup, string>({
    entry: new URL('./worker.ts', import.meta.url),
    capacity: 16,
    init: { prefix: 'idx' },
    onFact,
  });
  scope.defer(() => worker.close());
  // 到期 abort 时立即终止线程，不再等待排队的请求。
  scope.signal.addEventListener('abort', () => void worker.terminate(), { once: true });

  const caches = new Map<string, Cache<string>>();
  for (const project of ['alpha', 'beta']) {
    const cache = createCache<string>({
      max: 100,
      ttlMs: 60_000,
      // 限流只在 Gate：缓存的加载经过共享 Gate 再进入线程。
      load: (key, signal) => gate.run(() => worker.run({ project, key }, { signal }), { signal }),
      onFact,
    });
    // 后登记的先释放：缓存先于 Gate 和 Worker 关闭。
    scope.defer(() => cache.close());
    caches.set(project, cache);
  }

  const answers = await scope.run(() =>
    Promise.all([
      caches.get('alpha')!.get('a'),
      caches.get('alpha')!.get('a'),
      caches.get('beta')!.get('a'),
      caches.get('beta')!.get('b'),
    ])
  );
  caches.get('alpha')!.invalidate(); // 知识事件发生后清缓存
  answers.push(await caches.get('alpha')!.get('a'));

  const closing = scope.close();
  const timer = setTimeout(() => void scope.abort(new Error('shutdown deadline')), deadlineMs);
  try {
    await closing;
  } finally {
    clearTimeout(timer);
  }
  const delivery = await channel.close();
  return { answers, delivery, ops: records.map((r) => `${r.op}:${r.outcome}`) };
}

if (import.meta.main) {
  process.stdout.write(`${JSON.stringify(await main())}\n`);
}

import type { FaultCode } from './fault.js';

export type Outcome = 'OK' | 'FAILED' | 'CANCELLED' | FaultCode;

// 模块上报的操作事实。只含技术字段，不含键、请求内容、返回值或错误文本。
export interface Fact {
  op:
    | 'gate.run'
    | 'cache.get'
    | 'cache.load'
    | 'worker.run'
    | 'sqlite.atomic'
    | 'process.run'
    | 'search.text'
    | 'search.vector';
  outcome: Outcome;
  dispatched: boolean;
  waitMs: number;
  runMs: number;
  via?: 'hit' | 'joined' | 'loaded';
}
export type FactSink = (fact: Readonly<Fact>) => void;

const outcomes: ReadonlySet<string> = new Set<Outcome>([
  'OK',
  'FAILED',
  'CANCELLED',
  'BUSY',
  'CLOSED',
  'HANDLER_FAILED',
  'OUTCOME_UNKNOWN',
]);

// 宿主侧记录：宿主在 onFact 里补上操作名、父子关系和追踪标识后交给通道。
export interface Point<K extends string> {
  op: K;
  spanId: string;
  parentSpanId?: string;
  links?: readonly string[];
  startMs: number;
  durationMs: number;
  attempt: number;
  outcome: Outcome;
  dispatched?: boolean;
  count?: number;
  inputTokens?: number;
  outputTokens?: number;
}
export type RecordV1<K extends string> = Readonly<
  Point<K> & { version: 1; traceId: string; seq: number }
>;
export interface Delivery {
  accepted: number;
  delivered: number;
  failed: number;
  dropped: number;
  rejected: number;
}
export interface ObservationChannel<K extends string> {
  readonly port: { record(point: Point<K>): boolean };
  snapshot(): Readonly<Delivery>;
  close(): Promise<Readonly<Delivery>>;
}

const isId = (x: unknown, n: number): x is string =>
  typeof x === 'string' && x.length === n && /^[a-f0-9]+$/.test(x) && !/^0+$/.test(x);
const isCount = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;

// 单次运行一个实例。容量满时丢弃并计数，不让观测反压业务。
export function createObservationChannel<K extends string>(config: {
  traceId: string;
  operations: readonly K[];
  maxPending: number;
  maxRecords: number;
  write: (record: RecordV1<K>) => void | Promise<void>;
}): ObservationChannel<K> {
  const { traceId, operations, maxPending, maxRecords, write } = config;
  const allow = new Set<string>(operations);
  if (
    !isId(traceId, 32) ||
    allow.size === 0 ||
    [...allow].some((op) => !/^[a-z][a-z0-9_.]{0,63}$/.test(op)) ||
    !isCount(maxPending) ||
    maxPending < 1 ||
    !isCount(maxRecords) ||
    maxRecords < 1
  ) {
    throw new TypeError('invalid observation channel');
  }
  const stats: Delivery = { accepted: 0, delivered: 0, failed: 0, dropped: 0, rejected: 0 };
  const seen = new Set<string>();
  let queue = Promise.resolve();
  let closed: Promise<Readonly<Delivery>> | undefined;
  const snapshot = () => ({ ...stats });
  const reject = () => {
    stats.rejected++;
    return false;
  };

  function record(input: Point<K>): boolean {
    try {
      if (closed) {
        return false;
      }
      // 只读取一次白名单字段，防止 getter 在校验与使用之间返回不同的值。
      const { op, spanId, parentSpanId, links, startMs, durationMs, attempt, outcome } = input;
      const { dispatched, count, inputTokens, outputTokens } = input;
      if (
        !allow.has(op) ||
        !isId(spanId, 16) ||
        seen.has(spanId) ||
        (parentSpanId !== undefined && (!isId(parentSpanId, 16) || parentSpanId === spanId)) ||
        !isCount(startMs) ||
        !Number.isFinite(durationMs) ||
        durationMs < 0 ||
        !isCount(attempt) ||
        attempt < 1 ||
        !outcomes.has(outcome) ||
        (dispatched !== undefined && typeof dispatched !== 'boolean') ||
        [count, inputTokens, outputTokens].some((n) => n !== undefined && !isCount(n))
      ) {
        return reject();
      }
      const refs: string[] = [];
      if (links !== undefined) {
        if (!Array.isArray(links) || links.length > 8) {
          return reject();
        }
        for (const link of links) {
          if (!isId(link, 16) || link === spanId || refs.includes(link)) {
            return reject();
          }
          refs.push(link);
        }
      }
      if (
        stats.accepted >= maxRecords ||
        stats.accepted - stats.delivered - stats.failed >= maxPending
      ) {
        stats.dropped++;
        return false;
      }
      // 重建白名单对象，绝不转发输入对象本身或其中的任意元数据。
      const point: Point<K> = { op, spanId, startMs, durationMs, attempt, outcome };
      if (parentSpanId !== undefined) {
        point.parentSpanId = parentSpanId;
      }
      if (refs.length > 0) {
        point.links = refs;
      }
      if (dispatched !== undefined) {
        point.dispatched = dispatched;
      }
      if (count !== undefined) {
        point.count = count;
      }
      if (inputTokens !== undefined) {
        point.inputTokens = inputTokens;
      }
      if (outputTokens !== undefined) {
        point.outputTokens = outputTokens;
      }
      seen.add(spanId);
      const entry: RecordV1<K> = { ...point, version: 1, traceId, seq: ++stats.accepted };
      queue = queue.then(async () => {
        try {
          await write(entry);
          stats.delivered++;
        } catch {
          // OBS-6：投递失败只计数，最终计数由 close() 返回。
          stats.failed++;
        }
      });
      return true;
    } catch {
      // OBS-4：宿主传入的记录可能是带异常 getter 的代理，拒绝并计数。
      return reject();
    }
  }

  return {
    port: { record },
    snapshot,
    close() {
      closed ??= queue.then(snapshot);
      return closed;
    },
  };
}

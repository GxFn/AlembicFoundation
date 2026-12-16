import type { FaultCode } from './fault.js';
export type Outcome = 'OK' | 'FAILED' | 'CANCELLED' | FaultCode;
export interface Fact {
    op: 'gate.run' | 'cache.get' | 'cache.load' | 'worker.run' | 'sqlite.atomic' | 'process.run' | 'search.text' | 'search.vector';
    outcome: Outcome;
    dispatched: boolean;
    waitMs: number;
    runMs: number;
    via?: 'hit' | 'joined' | 'loaded';
}
export type FactSink = (fact: Readonly<Fact>) => void;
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
export type RecordV1<K extends string> = Readonly<Point<K> & {
    version: 1;
    traceId: string;
    seq: number;
}>;
export interface Delivery {
    accepted: number;
    delivered: number;
    failed: number;
    dropped: number;
    rejected: number;
}
export interface ObservationChannel<K extends string> {
    readonly port: {
        record(point: Point<K>): boolean;
    };
    snapshot(): Readonly<Delivery>;
    close(): Promise<Readonly<Delivery>>;
}
export declare function createObservationChannel<K extends string>(config: {
    traceId: string;
    operations: readonly K[];
    maxPending: number;
    maxRecords: number;
    write: (record: RecordV1<K>) => void | Promise<void>;
}): ObservationChannel<K>;

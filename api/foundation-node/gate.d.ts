import type { FactSink } from '@alembic/foundation/observe';
export interface Gate {
    run<T>(work: (signal?: AbortSignal) => T | Promise<T>, options?: {
        signal?: AbortSignal;
    }): Promise<T>;
    readonly running: number;
    readonly pending: number;
    close(): Promise<void>;
}
export interface GateOptions {
    concurrency: number;
    maxPending: number;
    onFact?: FactSink;
}
export declare function createGate(options: GateOptions): Gate;

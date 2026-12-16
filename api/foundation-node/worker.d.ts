import type { FactSink } from '@alembic/foundation/observe';
export interface SerialWorker<Req, Res> {
    run(request: Req, options?: {
        signal?: AbortSignal;
    }): Promise<Res>;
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
export declare function createWorker<Req, Res>(options: WorkerOptions): SerialWorker<Req, Res>;
export declare function serveWorker<Init, Req, Res>(setup: (init: Init) => {
    handle(request: Req): Res;
    close(): void;
}): void;

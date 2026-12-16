export type Phase = 'open' | 'closing' | 'closed';
export interface Scope extends AsyncDisposable {
    readonly phase: Phase;
    readonly signal: AbortSignal;
    child(): Scope;
    run<T>(work: (signal: AbortSignal) => T | Promise<T>): Promise<T>;
    acquire<T>(open: (signal: AbortSignal) => T | Promise<T>, release: (resource: T) => unknown): Promise<T>;
    defer(release: () => unknown): void;
    close(): Promise<void>;
    abort(reason?: unknown): Promise<void>;
}
export declare function createScope(): Scope;

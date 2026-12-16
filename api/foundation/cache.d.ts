import type { FactSink } from './observe.js';
export interface Cache<T> {
    get(key: string, options?: {
        signal?: AbortSignal;
    }): Promise<T>;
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
export declare function createCache<T>(options: CacheOptions<T>): Cache<T>;

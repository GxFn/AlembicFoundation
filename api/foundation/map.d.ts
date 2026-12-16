export declare function mapBounded<T, R>(values: readonly T[], width: number, fn: (value: T, index: number, signal: AbortSignal) => R | Promise<R>, options?: {
    signal?: AbortSignal;
}): Promise<R[]>;

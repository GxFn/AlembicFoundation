import type { SqliteConnection } from './sqlite.js';
export type JsonValue = null | boolean | number | string | readonly JsonValue[] | {
    readonly [key: string]: JsonValue | undefined;
};
export interface OperationKey {
    scope: string;
    id: string;
    fingerprint: string;
}
export type OnceResult<T> = {
    status: 'applied';
    result: T;
} | {
    status: 'replayed';
    result: T;
} | {
    status: 'conflict';
};
export declare function createReceipts(connection: SqliteConnection): {
    commitOnce<T extends JsonValue | undefined>(key: OperationKey, work: () => T): OnceResult<T>;
    prune(options: {
        scope: string;
        committedBefore: number;
        limit: number;
    }): number;
};

import type { FactSink } from '@alembic/foundation/observe';
export type SqlValue = null | number | bigint | string | Uint8Array;
export type Params = SqlValue[] | [Record<string, SqlValue>];
export interface Statement<Row> {
    get(...params: Params): Row | undefined;
    all(...params: Params): Row[];
    run(...params: Params): {
        changes: number;
        lastInsertRowid: bigint;
    };
}
export interface SqliteConnection {
    readonly path: string;
    readonly readOnly: boolean;
    readonly inTransaction: boolean;
    prepare<Row = Record<string, SqlValue>>(sql: string, options?: {
        bigints?: boolean;
        arrays?: boolean;
    }): Statement<Row>;
    exec(sql: string): void;
    atomic<T>(work: () => T extends PromiseLike<unknown> ? never : T): T;
    read<T>(work: () => T extends PromiseLike<unknown> ? never : T): T;
    dataVersion(): number;
    backup(targetPath: string): Promise<void>;
    close(): Promise<void>;
}
export declare function sqliteErrorCode(error: unknown): number | undefined;
export declare function openSqlite(options: {
    path: string;
    mode: 'read' | 'write';
    create?: boolean;
    busyTimeoutMs: number;
    journalMode?: 'wal' | 'delete';
    onFact?: FactSink;
}): SqliteConnection;

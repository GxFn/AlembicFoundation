import type { FactSink } from '@alembic/foundation/observe';
import type { SqliteConnection } from './sqlite.js';
export interface Hit {
    id: string;
    revision: string;
    score: number;
}
export type SearchResult = {
    status: 'ok';
    hits: Hit[];
    exhausted: boolean;
} | {
    status: 'not-ready';
};
export interface Expected {
    id: string;
    revision: string;
}
export interface IndexInfo<I> {
    id: string;
    identity: I;
    ready: boolean;
    items: number;
}
export interface Index {
    readonly id: string;
    remove(id: string): void;
    markReady(): void;
    verify(expected: Iterable<Expected>): {
        missing: string[];
        stale: string[];
        orphan: string[];
    };
}
export interface TextIdentity<F extends string> {
    fields: readonly F[];
    tokenizerVersion: string;
}
export interface TextIndex<F extends string> extends Index {
    put(doc: {
        id: string;
        revision: string;
        terms: Record<F, readonly string[]>;
    }): void;
    search(query: {
        terms: readonly string[];
        limit: number;
        weights?: Partial<Record<F, number>>;
        among?: ReadonlySet<string>;
    }): SearchResult;
}
export interface TextIndexes {
    use<F extends string>(identity: TextIdentity<F>): TextIndex<F>;
    list(): IndexInfo<TextIdentity<string>>[];
    drop(id: string): void;
}
export interface VectorIdentity {
    provider: string;
    model: string;
    modelRevision: string;
    dimension: number;
    inputProfile: string;
    projectionVersion: string;
}
export interface VectorIndex extends Index {
    put(item: {
        id: string;
        revision: string;
        vector: Float32Array;
    }): void;
    search(query: {
        vector: Float32Array;
        limit: number;
        among?: ReadonlySet<string>;
    }): SearchResult;
}
export interface VectorIndexes {
    use(identity: VectorIdentity): VectorIndex;
    list(): IndexInfo<VectorIdentity>[];
    drop(id: string): void;
}
export declare function openTextIndexes(connection: SqliteConnection, options: {
    name: string;
    onFact?: FactSink;
}): TextIndexes;
export declare function openVectorIndexes(connection: SqliteConnection, options: {
    name: string;
    onFact?: FactSink;
}): VectorIndexes;

import type { JsonValue } from './receipts.js';
import type { SqliteConnection } from './sqlite.js';
export interface JournalRecord<S> {
    readonly key: string;
    readonly host: string;
    readonly instance: string;
    readonly epoch: number;
    readonly version: number;
    readonly finished: boolean;
    readonly state: S;
    readonly createdAt: number;
    readonly updatedAt: number;
}
export interface Holder<S, E> {
    readonly key: string;
    commit(change: {
        state?: S;
        events?: readonly E[];
        finish?: boolean;
    }): {
        status: 'committed';
        version: number;
    } | {
        status: 'stale';
    };
}
export type TakeOver<S, E> = {
    status: 'taken';
    record: JournalRecord<S>;
    holder: Holder<S, E>;
} | {
    status: 'alive' | 'foreign' | 'finished' | 'missing';
};
export type EventPage<E> = {
    status: 'ok';
    events: {
        seq: number;
        at: number;
        data: E;
    }[];
    next: number;
    more: boolean;
} | {
    status: 'reset';
    floor: number;
    head: number;
} | {
    status: 'missing';
};
export interface Journal<S, E> {
    create(key: string, state: S, events?: readonly E[]): Holder<S, E>;
    holding(): Holder<S, E>[];
    get(key: string): JournalRecord<S> | undefined;
    list(options: {
        host?: string;
        finished?: boolean;
        limit: number;
    }): JournalRecord<S>[];
    isOwnerAlive(record: JournalRecord<S>): boolean;
    takeOver(key: string): TakeOver<S, E>;
    events(key: string, options: {
        after: number;
        limit: number;
    }): EventPage<E>;
    prune(options: {
        finishedBefore: number;
        limit: number;
    }): number;
    close(): Promise<void>;
}
export declare function openJournal<S extends JsonValue, E extends JsonValue>(options: {
    connection: SqliteConnection;
    host: string;
    lockDirectory: string;
    maxEvents: number;
}): Journal<S, E>;

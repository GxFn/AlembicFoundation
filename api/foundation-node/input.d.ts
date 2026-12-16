export type ReadOutcome = {
    kind: 'file';
    bytes: Uint8Array;
    digest: `sha256:${string}`;
    size: number;
    mode: number;
} | {
    kind: 'missing';
} | {
    kind: 'refused';
    reason: 'outside-root' | 'not-file' | 'too-large' | 'name-mismatch';
} | {
    kind: 'changed';
};
export type EntryKind = 'file' | 'directory' | 'symlink' | 'other';
export type ListOutcome = {
    kind: 'directory';
    entries: {
        name: string;
        kind: EntryKind;
    }[];
    undecodable: Uint8Array[];
} | {
    kind: 'missing';
} | {
    kind: 'refused';
    reason: 'outside-root' | 'name-mismatch' | 'not-directory';
};
export type StatOutcome = {
    kind: EntryKind;
    size: number;
    mode: number;
} | {
    kind: 'missing';
} | {
    kind: 'refused';
    reason: 'outside-root' | 'name-mismatch';
};
export interface InputRoot {
    readonly path: string;
    readFile(relativePath: string, options: {
        maxBytes: number;
        signal?: AbortSignal;
    }): Promise<ReadOutcome>;
    listDirectory(relativePath: string, options?: {
        signal?: AbortSignal;
    }): Promise<ListOutcome>;
    stat(relativePath: string): Promise<StatOutcome>;
}
export declare function openInputRoot(path: string): Promise<InputRoot>;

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
export interface InputRoot {
    readonly path: string;
    readFile(relativePath: string, options: {
        maxBytes: number;
        signal?: AbortSignal;
    }): Promise<ReadOutcome>;
    listDirectory(relativePath: string, options?: {
        signal?: AbortSignal;
    }): Promise<{
        name: string;
        kind: EntryKind;
    }[] | null>;
    stat(relativePath: string): Promise<{
        kind: EntryKind;
        size: number;
        mode: number;
    } | null>;
}
export declare function openInputRoot(path: string): Promise<InputRoot>;

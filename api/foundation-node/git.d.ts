import { type ProcessEnd } from './process.js';
export interface GitOptions {
    git: string;
    env: Readonly<Record<string, string>>;
    maxOutputBytes: number;
}
export interface Call {
    signal: AbortSignal;
}
export interface PathChange {
    status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';
    path: string;
    oldPath?: string;
    similarity?: number;
}
export interface WorktreeEntry {
    path: string;
    oldPath?: string;
    index: string;
    worktree: string;
    submodule: boolean;
}
export interface PathList<T> {
    entries: T[];
    undecodable: Uint8Array[];
}
interface TreeEntry {
    mode: string;
    type: string;
    oid: string;
    path: string;
}
export interface Repository {
    readonly root: string;
    readonly gitDir: string;
    readonly commonDir: string;
    head(call: Call): Promise<{
        commit: string | null;
        tree: string | null;
        ref: string | null;
    }>;
    worktreeChanges(call: Call): Promise<PathList<WorktreeEntry>>;
    changedBetween(from: string, to: string, call: Call): Promise<PathList<PathChange>>;
    listFiles(which: 'tracked' | 'untracked' | 'ignored', call: Call): Promise<PathList<string>>;
    listTree(tree: string, call: Call): Promise<PathList<TreeEntry>>;
    readBlob(commit: string, path: string, call: Call): Promise<Uint8Array | null>;
    fileDiff(path: string, against: 'worktree' | {
        from: string;
        to: string;
    }, call: Call): Promise<string>;
}
interface GitFailure {
    command: string;
    end: ProcessEnd;
    stderr: string;
}
export declare function gitFailure(error: unknown): GitFailure | undefined;
export declare function openRepository(cwd: string, options: GitOptions & Call): Promise<Repository | null>;
export {};

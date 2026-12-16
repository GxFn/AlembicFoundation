import type { FactSink } from '@alembic/foundation/observe';
export type ProcessEnd = {
    kind: 'exit';
    code: number;
} | {
    kind: 'signal';
    signal: string;
} | {
    kind: 'output-limit';
    stream: 'stdout' | 'stderr';
};
export interface ProcessResult {
    end: ProcessEnd;
    stdout: Uint8Array;
    stderr: Uint8Array;
}
export interface ProcessOptions {
    file: string;
    args: readonly string[];
    cwd: string;
    env: Readonly<Record<string, string>>;
    input?: Uint8Array;
    maxOutputBytes: number;
    signal: AbortSignal;
    onFact?: FactSink;
}
export declare function runProcess(options: ProcessOptions): Promise<ProcessResult>;

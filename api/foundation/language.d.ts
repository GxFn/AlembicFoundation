export type Role = 'call' | 'construct' | 'import' | 'base';
export type DeclarationKind = 'module' | 'class' | 'struct' | 'enum' | 'interface' | 'function' | 'method' | 'constructor' | 'property' | 'variable' | 'type';
export type Unresolved = 'no-target' | 'untyped-receiver' | 'outside-input';
export type Gap = 'unsupported-language' | 'too-large' | 'parse-failed' | 'toolchain-missing' | 'index-missing' | 'index-stale' | 'variant-mismatch' | 'input-changed' | 'tool-failed';
export type ProbeLevel = 'read' | 'tool' | 'compile' | 'project-code';
export interface FileDigest {
    path: string;
    digest: `sha256:${string}`;
}
export interface Span {
    startLine: number;
    startColumn: number;
    endLine: number;
    endColumn: number;
}
export interface Toolchain {
    id: string;
    version: string;
    executable?: string;
    digest?: `sha256:${string}`;
}
export interface AnalysisInput<Variant> {
    root: string;
    files: readonly FileDigest[];
    readRoots: readonly string[];
    variant: Variant;
    toolchain: Toolchain;
    privateDir: string;
    scope?: readonly string[];
    signal: AbortSignal;
}
export interface Declaration {
    key: string;
    name: string;
    kind: DeclarationKind;
    file: string;
    span: Span;
    container?: string;
    signature?: string;
    exported?: boolean;
    body: boolean;
}
export interface Occurrence {
    role: Role;
    file: string;
    span: Span;
    from?: string;
    targets: readonly string[];
    unresolved?: Unresolved;
    dynamic?: boolean;
    receiver?: string;
}
export interface FileCoverage {
    path: string;
    declarations: boolean;
    roles: readonly Role[];
    gap?: Gap;
}
export interface AnalysisResult {
    identity: string;
    adapter: {
        id: string;
        version: string;
    };
    toolchain: Toolchain;
    reads: readonly FileDigest[];
    declarations: readonly Declaration[];
    occurrences: readonly Occurrence[];
    coverage: readonly FileCoverage[];
}
export interface LanguageAdapter<Variant> {
    readonly id: string;
    readonly languages: readonly string[];
    analyze(input: AnalysisInput<Variant>): Promise<AnalysisResult>;
    close(): Promise<void>;
}
export interface ProbeInput {
    root: string;
    allow: readonly ProbeLevel[];
    env: Readonly<Record<string, string>>;
    signal: AbortSignal;
}
export interface ProbeResult<Variant> {
    toolchains: Toolchain[];
    variants: Variant[];
    missing: {
        reason: Gap;
        needs?: ProbeLevel;
    }[];
}

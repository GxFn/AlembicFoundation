// 语言适配器的共用契约，只有类型（决定 L2）。各语言适配器包实现它，Core 只依赖它。
export type Role = 'call' | 'construct' | 'import' | 'base';
export type DeclarationKind =
  | 'module'
  | 'class'
  | 'struct'
  | 'enum'
  | 'interface'
  | 'function'
  | 'method'
  | 'constructor'
  | 'property'
  | 'variable'
  | 'type';
export type Unresolved = 'no-target' | 'untyped-receiver' | 'outside-input';
export type Gap =
  | 'unsupported-language'
  | 'too-large'
  | 'parse-failed'
  | 'toolchain-missing'
  | 'index-missing'
  | 'index-stale'
  | 'variant-mismatch'
  | 'input-changed'
  | 'tool-failed';
export type ProbeLevel = 'read' | 'tool' | 'compile' | 'project-code';

// path 相对 root，正斜杠；digest 是原始字节的 sha256，写法与 /input 相同。
export interface FileDigest {
  path: string;
  digest: `sha256:${string}`;
}
// 行从 1 起；列从 0 起，按 UTF-16 码元。出现的范围是工具解析的名字：
// 调用与构造为被调名字，导入为模块说明符，基类为类型名。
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
  files: readonly FileDigest[]; // 宿主授权并已计算摘要的分析对象
  readRoots: readonly string[]; // 另外允许读取的目录：依赖声明、SDK、已有索引
  variant: Variant; // 由各适配器定义，宿主选定
  toolchain: Toolchain; // 来自 probe()，由宿主确认
  privateDir: string; // 唯一可写位置
  scope?: readonly string[]; // 只输出这些文件的记录，分析仍基于全部 files
  signal: AbortSignal; // 取消与期限都经由它
}
export interface Declaration {
  key: string; // 同一结果内稳定唯一；文件本身为 module，key 为路径
  name: string;
  kind: DeclarationKind;
  file: string;
  span: Span;
  container?: string;
  signature?: string;
  exported?: boolean;
  body: boolean; // 有实现体为真，只有声明为假
}
export interface Occurrence {
  role: Role;
  file: string;
  span: Span;
  from?: string; // 包围它的声明，缺省表示文件级
  targets: readonly string[]; // files 之内的目标，可能不在本结果的 declarations 中
  unresolved?: Unresolved; // targets 为空时必填；非空时出现表示还有输入之外的目标
  dynamic?: boolean; // 工具标为动态派发
  receiver?: string; // 工具给出的接收者类型
}
export interface FileCoverage {
  path: string;
  declarations: boolean;
  roles: readonly Role[];
  gap?: Gap;
}
export interface AnalysisResult {
  identity: string;
  adapter: { id: string; version: string };
  toolchain: Toolchain;
  reads: readonly FileDigest[]; // files 之外实际影响结果的文件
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
  variants: Variant[]; // 可供宿主选择的变体
  missing: { reason: Gap; needs?: ProbeLevel }[];
}

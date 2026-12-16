# 语言分析设计：language 与 lang-*

2026-12-15 · 接口已定稿，待 M4 通过后实现 · 依据见 `docs/research/language.md`

实现时第一步是把第 2、3 节移入 `docs/architecture.md` 第 5 节。本文与研究报告不一致时，以本文为准。

## 1 决定

| 编号 | 决定 | 理由 |
|---|---|---|
| L1 | Foundation 只报告“工具说了什么”。置信度、候选、去重、关系种类都由 Core 决定 | 原则 6 |
| L2 | 共用契约放在 `@alembic/foundation/language`，只有类型，没有运行时代码 | Core 只依赖接口，不依赖任何语言工具 |
| L3 | 每个依赖族一个包：`@alembic/lang-typescript`、`@alembic/lang-apple`，之后按需增加 | 原则 1 |
| L4 | 工具链探测由各适配器包自己导出 `probe()`，**不设集中的 toolchain 模块** | 怎样找到 Xcode 或 tsconfig 是该语言的知识。集中模块每加一种语言都要改 |
| L5 | 适配器是长寿命对象，由宿主创建并关闭。重活在子进程中运行 | TypeScript 语言服务常驻约 0.8 GiB，且部分操作不响应取消，只有终止进程才能保证期限 |
| L6 | `lang-apple` 首版**只读取已有的编译索引**，不自建 | 自建需要编译参数，项目给的参数能加载并执行任意动态库 |
| L7 | Tree-sitter 留在 Core，不迁入 Foundation | 它服务于 Core 内部的 Guard、严格事实和切块，迁移不减少任何代码 |
| L8 | Core 直接删除 CodeGraph。只有当某个项目需要首批之外的语言时，才新建 `@alembic/lang-codegraph` | 277 MiB 依赖不应必装 |

## 2 接口

```ts
// @alembic/foundation/language
type Role = 'call' | 'construct' | 'import' | 'base';
type DeclarationKind = 'module' | 'class' | 'struct' | 'enum' | 'interface' | 'function'
  | 'method' | 'constructor' | 'property' | 'variable' | 'type';
type Unresolved = 'no-target' | 'untyped-receiver' | 'outside-input';
type Gap = 'unsupported-language' | 'too-large' | 'parse-failed' | 'toolchain-missing'
  | 'index-missing' | 'index-stale' | 'variant-mismatch' | 'input-changed' | 'tool-failed';
type ProbeLevel = 'read' | 'tool' | 'compile' | 'project-code';

interface FileDigest { path: string; sha256: string }       // path 相对 root，正斜杠
interface Span { startLine: number; startColumn: number; endLine: number; endColumn: number }
                                                            // 行从 1 起；列从 0 起，按 UTF-16
interface Toolchain { id: string; version: string; executable?: string; sha256?: string }

interface AnalysisInput<Variant> {
  root: string;
  files: readonly FileDigest[];       // 宿主授权并已计算摘要的分析对象
  readRoots: readonly string[];       // 另外允许读取的目录：依赖声明、SDK、已有索引
  variant: Variant;                   // 由各适配器定义，宿主选定
  toolchain: Toolchain;               // 来自 probe()，由宿主确认
  privateDir: string;                 // 唯一可写位置
  scope?: readonly string[];          // 只输出这些文件的记录，分析仍基于全部 files
  signal: AbortSignal;                // 取消与期限都经由它
}
interface Declaration {
  key: string;                        // 同一结果内稳定唯一；文件本身为 module，key 为路径
  name: string; kind: DeclarationKind; file: string; span: Span;
  container?: string; signature?: string; exported?: boolean;
  body: boolean;                      // 有实现体为真，只有声明为假
}
interface Occurrence {
  role: Role; file: string; span: Span;
  from?: string;                      // 包围它的声明，缺省表示文件级
  targets: readonly string[];         // 工具给出的全部目标
  unresolved?: Unresolved;            // targets 为空时必填
  dynamic?: boolean;                  // 工具标为动态派发
  receiver?: string;                  // 工具给出的接收者类型
}
interface FileCoverage { path: string; declarations: boolean; roles: readonly Role[]; gap?: Gap }
interface AnalysisResult {
  identity: string;
  adapter: { id: string; version: string };
  toolchain: Toolchain;
  reads: readonly FileDigest[];       // files 之外实际影响结果的文件
  declarations: readonly Declaration[];
  occurrences: readonly Occurrence[];
  coverage: readonly FileCoverage[];
}
interface LanguageAdapter<Variant> {
  readonly id: string;
  readonly languages: readonly string[];
  analyze(input: AnalysisInput<Variant>): Promise<AnalysisResult>;
  close(): Promise<void>;
}
interface ProbeInput {
  root: string; allow: readonly ProbeLevel[];
  env: Readonly<Record<string, string>>; signal: AbortSignal;
}
interface ProbeResult<Variant> {
  toolchains: Toolchain[];
  variants: Variant[];                // 可供宿主选择的变体
  missing: { reason: Gap; needs?: ProbeLevel }[];
}

// 每个适配器包固定导出两个函数
// @alembic/lang-typescript
interface TypeScriptVariant { tsconfig: string }            // 相对 root
function createTypeScriptAdapter(): LanguageAdapter<TypeScriptVariant>;
function probe(input: ProbeInput): Promise<ProbeResult<TypeScriptVariant>>;
// @alembic/lang-apple
interface AppleVariant { indexStore: string; target: string; outputPrefix?: string }
function createAppleAdapter(): LanguageAdapter<AppleVariant>;
function probe(input: ProbeInput): Promise<ProbeResult<AppleVariant>>;
```

## 3 契约

每个适配器包都必须通过同一套契约测试。测试套件放在 `tests/language-contract.ts`，以适配器和样例项目为参数。

- `LANG-1` `probe()` 与 `analyze()` 只写 `privateDir` 和系统临时目录，项目目录前后完全一致。
- `LANG-2` 没有 `project-code` 授权时，不启动项目内的解释器，不加载项目 `node_modules` 里的编译器，不求值构建清单。
- `LANG-3` `files` 中每个文件在 `coverage` 中恰好出现一次。`roles` 中没有列出的角色表示未知，不表示没有。
- `LANG-4` `targets` 是工具的原始输出，不按可信度过滤，不去重。为空时必须带 `unresolved`。
- `LANG-5` 位置按第 2 节约定。文件内容与摘要不一致时，该文件记为 `input-changed`，不输出它的记录。
- `LANG-6` `identity` 由适配器版本、工具链、`variant`、`files` 与 `reads` 的摘要计算。身份相同则结果相同，各数组按固定顺序排列。
- `LANG-7` 编译索引只使用与 `variant` 匹配的单元。单元比源文件旧，或索引记录的位置上不是该符号的名称时，该文件记为 `index-stale`，不输出它的记录。
- `LANG-8` `signal` 触发后以 `signal.reason` 拒绝，不返回部分结果，返回前相关子进程已经退出。
- `LANG-9` `close()` 可重复调用，结束全部常驻子进程。之后的 `analyze` 得到 `CLOSED`。
- `LANG-10` `probe()` 不执行 `allow` 以外级别的操作。需要更高级别时写入 `missing[].needs`。

路径越出 `root` 等输入错误抛 `TypeError`。工具缺失、崩溃、文件过大写入 `coverage[].gap`，仍返回其余结果。

`LANG-7` 中的名称核对用来弥补索引没有内容摘要的缺陷：切换分支后文件时间可能回退，仅比较时间会漏判。

## 4 次序与准入

| 次序 | 包与语言 | 验收语料 | 开工前必须具备 |
|---|---|---|---|
| 1 | `lang-typescript`：TS、TSX，随后 JS、JSX | 五仓固定快照中 CodeGraph 贡献的 879 条关系与 244 个目标。逐条分类为命中、工具判定不同、缺失，缺失项逐条给出原因。增量样例 | 无 |
| 2 | `lang-apple`：Swift，随后 Objective-C | 调研资料替代原型的 baseline 与 challenge 样例；同一索引中两个变体的单元必须被区分；切换分支后的过期判断 | **用户指定一个真实 Xcode 工程**，验证派生目录索引是否齐全并能按变体区分。不成立时停止，报告用户 |
| 3 | `lang-python`（Pyright） | 工厂返回类型切换、未激活虚拟环境的存根定位 | 验证 Pyright 是否会启动解释器 |
| 4 | `lang-clangd`：非 Apple 的 C、C++ | 增量样例 | 固定使用 `--background-index=false`，编译数据库放在 `privateDir` |
| 5 | `lang-jvm`：Kotlin、Java | JVM 源集切换 | 有 JDK 与 Gradle 的机器，用户同意 `project-code` 级别 |

第 3 至 5 项开工前，由实施者各写一页设计并请用户确认。接口与契约不变，只确定工具、`Variant` 和验收语料。

## 5 Core 的职责

把出现映射为 `calls`、`imports`、`extends`、`implements`；判断置信度与动态派发；决定空结果的解释；决定何时重建、怎样与自有索引合并；维护符号标识。宿主选择根目录与变体，授予探测级别，给出期限，并用 Gate 限制并发。

可删除的现有实现见 `docs/research/language.md` 第 7 节。

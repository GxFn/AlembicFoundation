# 调研：语言分析接口与首批适配器

> 调研材料，其中的阶段编号是旧编号。接口与契约以 `docs/design/language.md` 为准，阶段以 `docs/plan.md` 为准。

2026-12-15 · 只调研，不是实现 · 本机 macOS arm64、Node 26.13.1、Xcode（Swift 6.4.4、Apple Clang 21、iOS Simulator SDK 27.3）

来源标记：**【源码】** 来自五仓当前提交（Alembic a4c5919、AlembicCore 949c76d、AlembicAgent 83c1f4d、AlembicPlugin 2d5e8e1、AlembicDashboard 991f680，工作区干净）；**【实测】** 来自本次脚本（第 9 节），全部在临时目录的手写样例或只读加载上完成；**【历史】** 来自调研资料 `AlembicFoundation-语言分析决策记录.md`、`-宏大未来与残酷现实.md`、`-语言支持与增量.md`、`-移动端与AI优先.md`、`-复用开发环境.md` 及三个原型包，数字未在本次复跑，除非注明“回放”。前提：没有在用的用户和数据，不设过渡层、兼容层或双路并行。

## 1 结论

1. **Foundation 只交付“工具说了什么”，Core 决定“信不信”。** 共用接口是一个长寿命的 `LanguageAdapter`：宿主给出授权文件、变体、工具链、私有目录和取消信号，适配器返回声明、出现位置（调用、构造、导入、基类）、逐文件逐角色的覆盖、未解析原因和结果身份。没有置信度、分档或去重。
2. **首批两种是 TypeScript 与 Swift。** TypeScript 有最大的现成验收集（五仓 879 条、244 个目标），依赖是纯 JS，不碰项目代码；Swift 是 CodeGraph 退出后损失最大的移动端语言（15/15 降到 5/15【历史】），读编译索引只需本机 Xcode 已有的 `libIndexStore`。两个适配器顺带覆盖 JavaScript 与 Objective-C，作为紧随其后的独立验收项。
3. **最大风险是 Apple 编译索引的来源。** 索引存储没有内容摘要和宏信息，只有单元时间与目标三元组，同一个存储里可以同时存在两个变体的单元【实测】。自建索引需要编译参数，而项目给的参数能加载任意动态库【实测】。
4. **探测分四级。** 读文件、调用系统工具、在私有目录运行编译器都不改项目目录【实测】；启动项目解释器（即使加 `-I`）、求值 SwiftPM 清单、使用项目给的编译参数都会执行项目代码，必须单独授权【实测】。clangd 默认会把后台索引写进项目目录【实测】。
5. **可以直接删除** Core 的 CodeGraph 进程、导入规则和必装依赖，以及两个宿主的 `codeGraph` 选项（第 7 节）。CodeGraph 作为可选适配器包实现同一接口。

## 2 消费方清单【源码】

**触发与复用。** 两个宿主各建各的索引，互不复用。

| 宿主 | 触发 | 选项 | 存放 |
|---|---|---|---|
| Alembic 挖掘 | 每次工作流 `catchUpOnStartup`，失败只告警，取消则抛出（`Alembic@a4c5919:lib/recipe-pipeline/generate/execution/AiDimensionPreparation.ts:176`） | `resolveSourceIndexOptions` 只给 `projectRoot`、`projectScopeDescriptor`、`codeGraph.dataRoot`（`Alembic@a4c5919:lib/project-scope/ProjectScopeAnalysis.ts:136-138`） | 主库 `source_graph_*` 四张表 |
| Alembic 图工具 | 每次查询 `ensureIndex`，30 s 内复用；不可用时抛错，不给空结果（`Alembic@a4c5919:lib/tools/ProjectGraphPorts.ts:215-226`） | 同上，与挖掘共用以免互判过期 | 同上 |
| Plugin `alembic_graph` | 每次查询 `ensureIndex`，30 s 复用（`AlembicPlugin@2d5e8e1:lib/service/project-knowledge-context/project/ProjectIndexRelations.ts:55-58`） | 只有 `projectRoot`、`codeGraph.dataRoot`，没有范围描述，身份与主仓不同 | 独立的 `source-index.db` |
| 守护进程 | 文件变化不触达索引，等下一次 `ensureIndex` | — | — |

没有宿主传语言列表、超时或扩展名，全部用 Core 默认值；外部引擎超时默认 120 s（`AlembicCore@949c76d:src/service/source-graph/SourceGraphIndexOptions.ts:94`）。

**下游实际读取的字段**（写入但没人读的见第 7 节）：

| 对象 | 被读字段 | 读取方 |
|---|---|---|
| 符号 | 名称、限定名、种类（滤掉 module）、文件、起止行、签名、容器、是否导出、`metadata.outline/heritage` | `AlembicCore@949c76d:src/service/project-context/relations/projection.ts:84-90`、`Alembic@a4c5919:lib/tools/ProjectGraphPorts.ts:685-692` |
| 关系 | 种类、两端符号与文件、调用位置的行列、`metadata.callKind`（`new`、`jsx` 用于实例化查询）、`resolution.tier` | `AlembicCore@949c76d:src/service/source-graph/SourceGraphQueryService.ts:1236-1272`；默认隐藏 `candidate`（`:1335-1349`） |
| 文件 | 路径、内容摘要前 16 位（引用哈希）、语言、解析状态、`inventoryOnly` | `ProjectRelations.ts:171-173` 由此算 `coverageGaps` |
| 索引状态 | `available`、`freshness`、`coverageGaps`、`externalEngine` | `AlembicCore@949c76d:src/service/project-context/relations/ProjectRelations.ts:1038-1069`；Plugin 把缺口转成 `project-index-coverage-gaps` 诊断（`AlembicPlugin@2d5e8e1:lib/service/project-knowledge-context/project/ProjectGraphProvider.ts:1397`） |

- 关系种类实际只产出 `imports`、`calls`、`extends`、`implements`（`SourceGraphLinker.ts:72-76`、`SourceGraphExternalEdges.ts:345-361`）。查询把四种基类关系合并成上下位类型，因此接口只需一个“基类”角色。
- Core 的位置约定是行从 1 起，列从 0 起、按 UTF-16 计（`AlembicCore@949c76d:src/core/ast/nodeRange.ts:1-12`）。
- 空结果与不可用：没有索引时返回 `query-unavailable`；部分覆盖只靠文件级 `coverageGaps`，**没有“某类关系未覆盖”的表达**（`ProjectRelations.ts:277-288`）。这正是 Swift、ObjC 失去 CodeGraph 后“看起来成功的空结果”的来源【历史】。
- Agent 只透传 `graphRefs` 与索引对象；Dashboard 不消费源码关系。
- Tree-sitter 层除源码图外还被 Guard、严格事实、向量切块、模式识别调用（`AlembicCore@949c76d:src/service/guard/GuardCheckEngine.ts:1267` 等），11 种语法、wasm 共 18 MiB，`web-tree-sitter` 4.4 MiB【实测 du】。
- `src/core/discovery` 的九个发现器只读文件（Gradle、CMake、Package.swift 都是静态解析），Core 全部 `child_process` 调用只有 git 和 CodeGraph 子进程【源码】。

## 3 建议接口

类型放在 `@alembic/foundation/language`（只有类型和纯函数，零依赖）；每个适配器一个包，导出一个创建函数。

```ts
type Role = 'call' | 'construct' | 'import' | 'base';
type DeclarationKind = 'module' | 'class' | 'struct' | 'enum' | 'interface'
  | 'function' | 'method' | 'constructor' | 'property' | 'variable' | 'type';
type Unresolved = 'no-target' | 'untyped-receiver' | 'outside-input';
type Gap = 'unsupported-language' | 'too-large' | 'parse-failed' | 'toolchain-missing'
  | 'index-missing' | 'index-stale' | 'variant-mismatch' | 'input-changed' | 'tool-failed';

interface FileDigest { path: string; sha256: string }     // path 相对 root，正斜杠
interface Span { startLine: number; startColumn: number; endLine: number; endColumn: number }
                                                         // 行从 1 起；列从 0 起，UTF-16
interface Toolchain { id: string; version: string; executable?: string; sha256?: string }

interface AnalysisInput<Variant> {
  root: string;
  files: readonly FileDigest[];      // 宿主授权并已摘要的分析对象
  readRoots: readonly string[];      // 允许另外读取的目录：依赖声明、SDK、已有索引
  variant: Variant;                  // 适配器定义，宿主选定（tsconfig、目标三元组与参数、单元输出路径）
  toolchain: Toolchain;              // 来自探测，宿主确认
  privateDir: string;                // 唯一可写位置：模块缓存、自建索引
  scope?: readonly string[];         // 只输出这些文件的记录，分析仍基于全部 files
  signal: AbortSignal;               // 取消与期限都经它，适配器不设默认期限
}
interface Declaration {
  key: string;                       // 同一身份内稳定唯一：USR 或 TS 合成键；文件本身为 module，key 为路径
  name: string; kind: DeclarationKind; file: string; span: Span;
  container?: string; signature?: string; exported?: boolean;
  body: boolean;                     // 有实现体为 true；只有声明（.h、接口方法、.pyi）为 false
}
interface Occurrence {
  role: Role; file: string; span: Span;
  from?: string;                     // 包围它的声明；缺省表示文件级
  targets: readonly string[];        // 工具原样给出的目标，可多于一个
  unresolved?: Unresolved;           // targets 为空时必填
  dynamic?: boolean;                 // 工具标为动态派发（ObjC 消息、协议见证、虚调用）
  receiver?: string;                 // 工具给出的接收者类型
}
interface FileCoverage { path: string; roles: readonly Role[]; declarations: boolean; gap?: Gap }
interface AnalysisResult {
  identity: string;
  adapter: { id: string; version: string };
  toolchain: Toolchain;
  reads: readonly FileDigest[];      // files 之外实际影响结果的文件
  declarations: readonly Declaration[];
  occurrences: readonly Occurrence[];
  coverage: readonly FileCoverage[];
}
interface LanguageAdapter<Variant> {
  readonly id: string;               // 'typescript'、'apple-index'、'codegraph' …
  readonly languages: readonly string[];
  analyze(input: AnalysisInput<Variant>): Promise<AnalysisResult>;
  close(): Promise<void>;
}
```

```ts
// @alembic/foundation-node/toolchain（只依赖 Node 内置模块，复用 M5 的受控子进程）
type ProbeLevel = 'read' | 'tool' | 'compile' | 'project-code';
function probeToolchain(input: {
  root: string; kind: 'apple' | 'typescript' | 'python' | 'jvm' | 'clang';
  allow: readonly ProbeLevel[]; env: Readonly<Record<string, string>>; signal: AbortSignal;
}): Promise<{ found: Toolchain[]; missing: { reason: Gap; needs?: ProbeLevel }[] }>;
```

**取舍说明**

- 角色只有四个，对应 Core 实际读取的四类关系。`base` 不区分继承、实现与遵循，由 Core 按目标声明的种类映射。
- 不输出置信度、分档、候选标志。`dynamic`、`receiver`、多个 `targets` 是 Core 判断候选所需的原始证据。例如 `id` 接收者的 `flushLocal` 反例：Clang 只指向一个实现，`dynamic` 标志在工具输出里【回放：替代原型 challenge objc，过滤前 1 次误判，过滤后 0】。
- 适配器是长寿命实例，宿主按“根目录 + 变体”创建并负责关闭（原则 4）。`analyze` 每次返回给定输入的完整结果，内部可以复用状态。TS 语言服务在 Core 644 个文件上冷启动全量 7.2 s，改一个文件后只扫该文件 0.33 s，常驻 RSS 约 0.8 GiB【实测】。
- 输入错误（路径越出 root、摘要格式错误）抛 `TypeError`。工具缺失、崩溃、超大文件都写进 `coverage.gap`，仍然返回结果。分析没有外部效果，不使用 `OUTCOME_UNKNOWN`。

## 4 行为契约

- `LANG-1` 适配器和探测只写 `privateDir` 与系统临时目录。项目目录的快照（路径、大小、修改时间、内容摘要）前后一致。
- `LANG-2` 没有 `project-code` 授权时，不启动项目内解释器，不加载项目 `node_modules` 里的编译器，不求值构建清单。来自项目的编译参数只保留白名单（宏、头文件路径、语言标准、目标），其余丢弃。
- `LANG-3` `files` 中每个文件在 `coverage` 中恰好出现一次。`roles` 中没有列出的角色表示未知，不表示零。
- `LANG-4` `targets` 是工具的原始输出。不按可信度过滤，不跨适配器去重；为空时必须带 `unresolved`。
- `LANG-5` 位置按第 3 节的约定。从 UTF-8 字节列（编译索引）转换时，读取的内容必须与 `files` 中的摘要一致，否则该文件记为 `input-changed`。
- `LANG-6` `identity` 是以下内容规范化后的摘要：适配器标识与版本、工具链（标识、版本、可执行文件摘要）、`variant`、`files` 与 `reads` 的摘要。身份相同则结果相同，各数组按固定顺序排列。
- `LANG-7` 编译索引只使用与 `variant` 匹配的单元。变体不明或单元比源文件旧时，记 `variant-mismatch` 或 `index-stale`，不混用。
- `LANG-8` `signal` 触发后以 `signal.reason` 拒绝，不返回部分结果。子进程先发 SIGTERM，宽限期后发 SIGKILL，`analyze` 等它们退出后才返回。
- `LANG-9` `close()` 可重复调用，结束常驻语言服务和子进程。之后的 `analyze` 得到 `CLOSED`。
- `LANG-10` 探测不执行 `allow` 以外级别的操作。需要更高级别时放入 `missing[].needs`，不自动升级。

**进程边界。** TypeScript 在子进程中运行：0.8 GiB 常驻内存不应留在 MCP 宿主里，而且语言服务只在部分操作检查取消令牌（`findReferences` 会，重建程序、诊断、跳转定义不会【实测】），硬期限只能靠终止进程。Apple 读取器是原生小程序，clangd、Pyright 是语言服务器，都在子进程中运行。限流由宿主用 Gate 包住 `analyze`。

## 5 工具链探测分级【实测，除注明外】

所有实验都把 HOME 与 TMPDIR 指向临时目录，并对比项目目录前后快照。

| 级别 | 操作 | 项目目录 | 其他副作用与注意 |
|---|---|---|---|
| read | 读 tsconfig 链与 package.json、`pyvenv.cfg`、`compile_commands.json`、Gradle wrapper 与 `local.properties`、Xcode 派生目录 | 不变 | TS 解析 Core 的配置时读了 23 个依赖包的 package.json，它们属于 `reads` |
| tool | `xcode-select -p`，`xcrun --find/--show-sdk-path/--show-sdk-version`，`swift`、`clang`、`clangd --version`，`/usr/libexec/java_home` | 不变 | PATH 上有 `/usr/bin/java` 但没有 JDK：存根本身不代表可用，不应调用 |
| compile | 用 Alembic 生成的参数运行 `swiftc -typecheck`、`clang -fsyntax-only` 并输出编译索引；用捆绑的 TypeScript 建程序 | 不变 | 极小样例的模块缓存就有 62 MiB，必须放进 `privateDir` |
| compile | clangd，加 `--background-index=false --compile-commands-dir=<私有目录>` | 不变 | 默认参数会在项目里创建 `.cache/clangd/index/*.idx` |
| project-code | 用项目 venv 的解释器查路径 | 不变 | 不加参数、`-I`、`-E -s` 都会执行 `site-packages` 里的 `.pth`，只有 `-S` 不执行 |
| project-code | `swift package dump-package` | 新建 `.build/` | 清单代码被执行；SwiftPM 无视 HOME，写了用户级清单缓存 |
| project-code | 项目给的编译参数含 `-fplugin=` 或 `-Xclang -load` | 不变 | `clang -fsyntax-only` 加载并执行了动态库；同样的参数交给 clangd 没有加载 |
| project-code | 项目 `node_modules` 里的 TypeScript；Gradle 配置阶段与 wrapper；`xcodebuild -showBuildSettings`/解析包依赖 | 未测 | 本机没有 JDK 与 Gradle。按文档与 SwiftPM 的结果推断，都会执行项目代码或联网下载 |

Pyright 用解释器取搜索路径，这一点未在本机验证（没有安装）。结合 `.pth` 的结果，Python 适配器默认应静态读 `pyvenv.cfg` 并推导 `site-packages`，把路径显式交给 Pyright。

## 6 语言、包与次序

依赖族划分（原则 1）。体积来自普通文件合计，【实测 du】或【历史】：

| 包 | 依赖 | 运行方式 | 覆盖 |
|---|---|---|---|
| `@alembic/foundation/language` | 无 | 类型与纯函数 | 契约 |
| `@alembic/foundation-node/toolchain` | Node 内置 | 子进程调用系统工具 | 探测 |
| `@alembic/lang-typescript` | typescript 5.9.3，约 23 MiB | 常驻子进程，捆绑版本 | TS、TSX、JS、JSX |
| `@alembic/lang-apple` | 无 npm 依赖；随包带约 36 KB 的读取程序（arm64 单架构，本次编译），链接 Xcode 自带的 `libIndexStore.dylib`（392 KB） | 每次调用一个子进程 | Swift、ObjC、Apple 上的 C 与 C++ |
| `@alembic/lang-syntax` | web-tree-sitter 4.4 MiB 加语法 18 MiB（从 Core 移出） | 进程内或 Worker | 无工具链时的声明与部分出现 |
| `@alembic/lang-python` | pyright，约 18.7 MiB【历史】 | 常驻子进程 | Python 与 `.pyi` |
| `@alembic/lang-clangd` | 无 npm 依赖，使用系统 clangd（Xcode 版 21 MiB） | 常驻子进程 | 非 Apple 的 C 与 C++ |
| `@alembic/lang-jvm` | 待定（Kotlin LSP 或 JDT LS） | 需要 `project-code` 授权 | Kotlin、Java |
| `@alembic/lang-codegraph` | @colbymchenry/codegraph 1.6.0，约 277 MiB【历史】 | 子进程 | 项目显式选择的其他语言 |

Xcode 只带 `libIndexStore.dylib`，不带 `indexstore.h`。读取程序要自带声明，本次手写了 30 个函数声明即可读出单元与记录【实测】。Node 没有 FFI，所以读取程序必须是独立的原生程序。

| 次序 | 语言 | 理由 | 验收语料 |
|---|---|---|---|
| 1 | TypeScript | 验收集最大；纯 JS；不需要授权 | 五仓固定快照中 CodeGraph 贡献的 879 条关系与 244 个目标，重点是原型仍为空的 10 个目标和未重合的 60 条【历史】；Core `analysis-benchmark` 的 tsNodeNext、tsx、tsMonorepo 三组（自有链接 18/20【历史】）；增量样例【历史】 |
| 2 | Swift | 移动端损失最大；只读已有索引即可工作 | 替代原型 baseline 15 项与 challenge 8 项加 3 个反例【回放通过】；宏切换混编样例，每个配置 4 个调用【本次重新编译并读取，结果一致】；同一存储中两个变体的单元必须被区分 |
| 3 | JavaScript、Objective-C | 与前两个共用适配器，只需补验收 | ObjC baseline 16 与 challenge 8 项（含 `flushLocal` 反例）；增量样例 JS 3/3【历史】 |
| 4 | Python | AI 项目优先；需要处理环境选择 | 工厂返回类型切换 4 步、未激活 venv 的存根定位【历史】 |
| 5 | C、C++ | 先解决 Core 默认不收 `.c/.cpp/.hpp` 的问题 | 增量样例 3/3【历史】 |
| 6 | Kotlin、Java | 依赖 Gradle 授权和 JDK，本机缺失 | JVM 源集切换 5 个调用【历史】；真实 Android 工程未验证 |

## 7 Core 与 Foundation 的界线

| Foundation（不得越界） | Core |
|---|---|
| 运行工具，归一位置与键，报告工具给出的目标、动态标志、接收者 | 把出现映射为 `calls`、`imports`、`extends/implements/conforms`，以及 `callKind` |
| 逐文件逐角色报告覆盖与缺口原因 | 决定空结果怎样解释：“没有调用者”还是“无法确认” |
| 计算结果身份 | 决定何时重建、何时增量、与自有索引怎样合并 |
| 不给置信度、不分档、不去重、不过滤 | `certain/trusted/candidate`、置信数值、动态派发降为候选、依赖注入容器的含义、影响范围 |
| 适配器键（USR、TS 合成键） | 符号标识 `${file}#${qualifiedName}`、与自有符号对齐、冲突裁决、哪些语言可进入默认查询 |

宿主负责选择根目录与变体、授予探测级别、给出期限与并发额度、指定 `privateDir`、决定何时触发。

**可直接删除的现有实现【源码】**（没有用户与数据，不留兼容）：

- Core：`src/infrastructure/analysis/CodeGraphNativeIndex.ts`、`resources/codegraph/native-worker.mjs`、`package.json:327` 的必装依赖。`SourceGraphExternalEdges.ts` 中 CodeGraph 专用的规则（内容哈希比对、按行与名称对齐、语言准入表 `:16-23`）改由 Core 按新接口重写。`SourceGraphIndexOptions.ts` 的 `codeGraph` 选项与组合版本（`:49`、`:133-192`）删除。`ProjectIndexState.externalEngine` 改为按语言、角色的覆盖。`codeGraphSession.ts` 的旧名改名。
- Core 自身的清理候选：从未写入的 `selection_*` 列、恒为假的 `imported`、只写不读的 `provenance_json`、文件上的 `metadata.callSites`。从未产出的边种类 `data_flow`、`owns`、`route_to_handler`、`symbol_to_test`、`depends_on`、`references` 仍在枚举里。
- 宿主：`Alembic@a4c5919:lib/project-scope/ProjectScopeAnalysis.ts:138` 与 `AlembicPlugin@2d5e8e1:lib/service/project-knowledge-context/project/ProjectIndexRelations.ts:56` 的 `codeGraph` 字段，以及 `.asd/codegraph-sessions` 的清理逻辑。Plugin 运行时打包会合并 Core 的依赖（`AlembicPlugin@2d5e8e1:scripts/prepare-codex-runtime-package.mjs:103-112`），删除 Core 依赖后自动移出。

## 8 未验证事项

- 真实 Xcode 工程：派生目录里的索引是否齐全、新鲜，多个 scheme 与配置的单元怎样按输出路径区分。本次只在手写样例中证明同一存储会出现两个变体的单元。
- 判断索引是否过期只能比较单元时间与文件修改时间，索引里没有内容摘要。这对 `git checkout` 后时间回退的情况是否可靠，未验证。
- 不执行项目代码时，自建 Apple 索引的编译参数从哪里来（xcconfig、工程文件静态解析的完整度）。
- Pyright 是否执行解释器；Kotlin、Java 的任何实测；clangd 的 `--query-driver` 会执行哪些程序。
- TS 原型只统计了 Core 全仓的调用点解析率（32,921 个调用点中 10,780 个落到项目内实现体，725 个只有声明，953 个接收者为 any），没有和五仓的 879 条逐条比对。
- 本次 Swift 6.4.4、SDK 27.3 与历史实验的 6.4.2、27.2 不同。回放用的是存档的索引导出，没有用新编译器重建。
- 只在 macOS arm64 上测试。读取程序的通用二进制、签名与公证都未处理。
- 实验副作用：`swift package dump-package` 无视 HOME 变量，更新了本机用户级的 SwiftPM 清单缓存。没有改动任何仓库。

## 9 实验脚本

`docs/research/language-probes/` 只依赖 Node 26.13.1 和 Xcode 命令行工具，参数全部显式传入。

| 文件 | 内容 | 运行 |
|---|---|---|
| `snap.mjs` | 目录快照，用于 `LANG-1` | `node snap.mjs <目录> [跳过的名字,…] [输出文件]` |
| `isread.c` | 手写声明的 libIndexStore 读取器，输出单元和出现 | `xcrun clang -o isread isread.c -L<工具链>/usr/lib -lIndexStore -Wl,-rpath,<工具链>/usr/lib` 后运行 `./isread <索引目录>` |
| `lsp.mjs` | 最小 LSP 客户端（clangd 实验） | `node lsp.mjs <计划.json> <服务器命令…>` |
| `ts-proto.mjs` | TS 调用点解析、单文件重算、取消令牌 | `node ts-proto.mjs <typescript 包目录> <tsconfig>` |
| `plugin-marker.c` | 被加载即写标记的动态库 | 见文件头 |

将来转成正式测试时，`snap.mjs` 对应 `LANG-1`；`isread.c` 加上宏切换与双变体样例对应 `LANG-5`、`LANG-7`；`plugin-marker.c` 与 `.pth` 样例对应 `LANG-2`；`ts-proto.mjs` 的取消部分对应 `LANG-8`。

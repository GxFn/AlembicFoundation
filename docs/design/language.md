# 语言分析设计：language 与 lang-*

2026-12-15 · 接口已定稿 · 依据见 `docs/research/language.md`
2026-12-16 · `language` 与 `lang-typescript` 的接口和契约已移入 `docs/architecture.md` 5.17，本文保留决定、理由与实现要点

本文与研究报告不一致时，以本文为准；与架构文档不一致时，以架构文档为准。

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

`@alembic/foundation/language`、`@alembic/lang-typescript` 与 `@alembic/lang-apple` 的接口都已移入 `architecture.md` 5.17。M6a 把 `FileDigest`、`Toolchain` 的摘要字段改为 `` digest: `sha256:${string}` ``，与 `/input` 的读取结果写法相同（研究报告中是十六进制的 `sha256` 字段），宿主读到的摘要可以直接传入。`lang-apple` 的变体在 M6b 开工时定为：

```ts
interface AppleVariant { indexStore: string; target: string; configuration: string }
```

`indexStore` 是派生目录中 `Index.noindex/DataStore` 的绝对路径，须在 `readRoots` 内；`target` 是去掉系统版本的目标三元组（如 `arm64-apple-ios-simulator`，`macosx` 视为 `macos`）；`configuration` 是单元输出路径中 `<工程>.build` 之后的一段，即 `$(CONFIGURATION)$(EFFECTIVE_PLATFORM_NAME)`（如 `Debug-iphonesimulator`）。原设计中的 `outputPrefix?` 删去：Xcode 把单元的输出路径改写为 `/<工程或包>.build/<配置>/<目标>.build/...`，配置段已经能区分真机与模拟器，输出前缀不再需要。

## 3 契约

`LANG-1` 至 `LANG-10` 已移入 `architecture.md` 5.17；`LANG-11`（返回只含签名字段的普通对象）是 M6a 按 `development.md` 的规则新增的。

## 4 次序与准入

| 次序 | 包与语言 | 验收语料 | 开工前必须具备 |
|---|---|---|---|
| 1 | `lang-typescript`：TS、TSX，随后 JS、JSX | 五仓固定快照中 CodeGraph 贡献的 879 条关系与 244 个目标。逐条分类为命中、工具判定不同、缺失，缺失项逐条给出原因。增量样例 | 无 |
| 2 | `lang-apple`：Swift，随后 Objective-C | 调研资料替代原型的 baseline 与 challenge 样例；同一索引中两个变体的单元必须被区分；切换分支后的过期判断 | **用户指定一个真实 Xcode 工程**，验证派生目录索引是否齐全并能按变体区分。不成立时停止，报告用户。2026-12-16 已具备：用户指定的真实工程（纯 Swift）共 206 个 Swift 源文件，非测试的 150 个在同一索引库中各有一个真机单元与一个模拟器单元，56 个测试文件没有单元；第三方包的源码在工程目录之外 |
| 3 | `lang-python`（Pyright） | 工厂返回类型切换、未激活虚拟环境的存根定位 | 验证 Pyright 是否会启动解释器 |
| 4 | `lang-clangd`：非 Apple 的 C、C++ | 增量样例 | 固定使用 `--background-index=false`，编译数据库放在 `privateDir` |
| 5 | `lang-jvm`：Kotlin、Java | JVM 源集切换 | 有 JDK 与 Gradle 的机器，用户同意 `project-code` 级别 |

第 3 至 5 项开工前，由实施者各写一页设计并请用户确认。接口与契约不变，只确定工具、`Variant` 和验收语料。

## 5 Core 的职责

把出现映射为 `calls`、`imports`、`extends`、`implements`；判断置信度与动态派发；决定空结果的解释；决定何时重建、怎样与自有索引合并；维护符号标识。宿主选择根目录与变体，授予探测级别，给出期限，并用 Gate 限制并发。

可删除的现有实现见 `docs/research/language.md` 第 7 节。

## 6 lang-typescript 实现要点

- **只建 `Program`，不建语言服务。** 分析只需要程序与类型检查器。语言服务会按 tsconfig 的 `plugins` 加载插件，违反 `LANG-2`。语法树按 TypeScript 文档注册表的编译设置键（`getKeyForCompilationSettings`）加内容摘要缓存，复用规则与语言服务相同；只保留最近一次分析用到的。
- **两层读取。** `files` 用 `/input` 读取（根内、名字核对、读取途中被改得到 `changed`），与摘要核对后交给编译器。编译器的主机接口是同步的，`files` 之外的文件用同步读取，每次读取前确认路径与真实路径都在允许的目录内，以 `O_NONBLOCK` 打开、`fstat` 确认是普通文件才读（FIFO 不会阻塞子进程）。经工作区链接到达的 `files` 中的文件按 `files` 对待。
- **子进程边界。** 宿主与子进程之间只有一种请求、一种回复，回复之外的任何结束（崩溃、被终止）都按 `tool-failed` 处理。取消只能靠终止进程：类型检查不响应取消。拒绝与 `close()` 都等子进程退出之后才兑现。宿主死亡时 IPC 断开的事件处理不了（创建程序与遍历都是同步的），子进程改在读文件的回调里与文件之间查看 `process.ppid`。Node 在子进程注册消息监听之前收到的 IPC 消息会排队，不需要就绪握手。
- **回复按行编码。** 子进程把声明与出现编码为数组行，键、路径、名字等字符串放进字符串表只传一次，宿主解码为契约中的对象，同一字符串共用。实测 AlembicCore 全仓：回复由 17 MB 降到 6 MB，宿主首次分析后的常驻内存（RSS）增量由 101 MB 降到 76 MB，结果在宿主堆上占 17 MB。实测中把同样大小的回复分块传送、改用 JSON 序列化，常驻增量都不下降：增量主要来自宿主一次分配大量对象后 V8 与 malloc 没有归还给系统的内存，只有减少分配量才有效。
- **键方案的理由。** 结构声明用限定名而不是位置：只改函数体时键不变，Core 可以跨版本对比。同名声明按源码顺序加 `~N`，与 TypeScript 的声明顺序一致。函数体内的声明没有稳定的限定名，键带名字的行列；只在被某个输出的出现引用时才输出，结果大小随文件数而不是语句数增长。名字与路径中有含义的字符（`#`、`.`、`~`、`@`、`%`）按 `%XX` 转义，键总能无歧义地拆回各部分。`name` 与 `receiver` 给人看，也要存进 SQLite 的文本列（存入时孤立代理项会变成 U+FFFD，两个不同的名字可能变得相同），所以输出前就换成良构字符串；原样的名字由键保留（`%uD800`）。
- **目标的取法。** 先取检查器解析出的签名声明，这是 TypeScript 自己对“这次调用绑定到哪里”的回答；没有签名时（类的隐式构造、非调用位置）退回符号的声明。联合类型的成员调用没有单一签名，输出每个根符号的声明，这是“不过滤、不去重”在 TypeScript 上的含义。
- **typescript 版本。** 用任务默认的 5.9.3：与本仓库开发依赖、五仓快照安装的版本相同，验收结果可以与历史口径直接比较。升级时须重跑第 4 节所列的验收语料，并确认未公开的 `ts.matchFiles` 与 `checker.typeToTypeNode` 的第 4 个参数（内部标志 `DoNotIncludeSymbolChain`，接收者类型的写法依赖它）仍在。

## 7 M6a 验收

2026-12-16，macOS arm64，Node 26.13.1，typescript 5.9.3。实验脚本与逐条明细留在实施时的实验目录，不签入。

**做法。** 语料是 879 条关系与 244 个目标，来自四个仓库的快照：Alembic@a4c5919、AlembicAgent@83c1f4d、AlembicCore@949c76d、AlembicPlugin@2d5e8e1（Dashboard 没有关系）。每仓一次 `analyze()`：`root` 是快照目录；`files` 是原实验索引范围中的 TypeScript 文件，加上 `package.json` 与 `tsconfig.json`（原实验的范围同样包括这两个文件，`package.json` 决定 NodeNext 下的模块格式）；`readRoots` 是该快照的 `node_modules`，Plugin 另加 Core 快照的 `node_modules`（Plugin 的 `paths` 经 `@alembic/core` 的链接指向那里；不加时 Plugin 的分类结果相同）；变体是 `tsconfig.json`。不为 Core、Agent 快照生成 `dist/`（裁定见 `plan.md` 第 6 节）。分类用语料附带的规则：现场的出现覆盖被调名字的起点，目标声明的文件、名字与行对得上为命中。四仓在同一个适配器中依次分析，各用 2.3 至 4.5 秒。按裁定修改之后（`LANG-4` 部分目标在输入之外时也标 `outside-input`，身份计入缺口与运行代码摘要）在最终代码上重跑，879 条的分类与下表相同；记录只有一处变化：Alembic `lib/http/express.d.ts` 中模块扩充的 `import 'express-serve-static-core'` 有目标（本文件里的 `declare module`），同时带 `outside-input`（包自身的声明在 `node_modules`）。第二轮修改（裁定 16–37，见 `plan.md` 第 6 节）之后再在最终代码上重跑，879 条的逐条分类与第一轮完全相同。记录的变化有三类：接收者类型改在出现的位置生成，四仓分别有 511、101、520、1707 处写法改变（模块类型写成相对导入路径；检查器沿用源码中的类型写法，可选属性不再带 `| undefined`），含 root 绝对路径的由 371、1、220、1572 处降为 0；键中名字的特殊字符转义，ES 私有成员 `#x` 的键写成 `%23x`（四仓 245、611、842、168 个声明，以及指向它们的出现），名字含 `.` 的 59 个（如 Core 的 `EXTENSION_PARSER_LANGUAGE.%2Ecjs`，此前与嵌套成员的键无法区分）；下标不是字面量的调用改记 `no-target`（四仓 1、6、3、1 处，如 `this.services[name]()`），它们原先指向的 5 个按需声明不再输出。

| 仓库 | 命中 | 工具判定不同 | 缺失 | 合计 |
|---|---:|---:|---:|---:|
| Alembic | 344 | 5 | 2 | 351 |
| AlembicAgent | 99 | 10 | 0 | 109 |
| AlembicCore | 137 | 13 | 23 | 173 |
| AlembicPlugin | 244 | 0 | 2 | 246 |
| 合计 | **824** | **28** | **27** | 879 |

- **命中方式。** 名字与目标行对上 589 条；指向重载签名 230 条，单独计数；`WikiRecipe` 5 条（ALB-338～342）单独计数：调用名 `toJSON` 与目标名不同，按目标行上同名的声明对齐。
- **只算实现体**（与历史复核同口径）：命中 594，工具判定不同 258，缺失 27。适配器对重载调用只输出解析出的那个重载签名，230 条全部只有一个目标、都是没有实现体的签名，所以在这个口径下都是工具判定不同。
- **与历史对照。** 历史上重合的 819 条全部命中。未重合的 60 条：命中 5（`WikiRecipe`），不同 28，缺失 27。按历史分类：exact 817 条、multiline 2 条、differentName 5 条全部命中；interface 29 条中不同 27、缺失 2；noMethod 21 条中不同 1、缺失 20；unresolved 5 条全部缺失。
- **目标。** 244 个中 227 个至少一条命中，220 个全部命中。
- **与语料自带的类型环境探针一致。** Alembic、Agent、Plugin 三类的条数与探针的“声明中有目标、在别处、无符号”逐项相同；Core 中探针“在别处”的 33 条，这里是不同 13、缺失 20。

**工具判定不同的 28 条。** 27 条解析到本仓库中接口的方法签名（如 `SessionStoreLike`、`RescanLogger`、`VectorIndexReader`，以及 `ToolContextFactory.ts` 中未导出的接口 `ServiceContainer`），都没有实现体，即历史上的 interface 类。AGT-001 解析到 `ContextWindow.ts` 中 `compactL4` 参数类型里的属性 `chatWithTools`（函数类型），键为 `src/agent/context/ContextWindow.ts#chatWithTools@628:6`，按需输出。

**缺失的 27 条。** 都是现场有出现、工具给出空目标。位置是语料记录的调用行。

| 编号 | 位置 | 原因 |
|---|---|---|
| ALB-319 | `Alembic@a4c5919:lib/recipe-pipeline/generate/ColdStartWorkflow.ts:370` | 跨包导入在快照中没有声明（裁定 3）：接收者类型 `WorkflowSkillHooks` 从 `@alembic/core/types` 导入，链接目标没有 `dist/`，工具给出 `untyped-receiver`。被调名字在下一行 |
| ALB-329 | `Alembic@a4c5919:lib/recipe-pipeline/generate/incremental/IncrementalRescanWorkflow.ts:872` | 同上 |
| COR-001 | `AlembicCore@949c76d:src/core/ast/ensureGrammars.ts:77` | `ensureGrammars` 的 `options` 参数声明为 `any`，接收者 `logger` 没有类型：`untyped-receiver` |
| COR-002 | `AlembicCore@949c76d:src/core/ast/ensureGrammars.ts:82` | 同上 |
| COR-003 | `AlembicCore@949c76d:src/core/ast/ensureGrammars.ts:87` | 同上 |
| COR-072 | `AlembicCore@949c76d:src/service/knowledge/RecipePathRewriter.ts:140` | 接收者是 `Logger.getInstance()` 的返回值，推断为 winston 的 `Logger`；方法解析到 `node_modules/winston` 中的声明，不在 `files` 内：`outside-input` |
| COR-077 | `AlembicCore@949c76d:src/service/knowledge/commitKnowledgeWrite.ts:38` | 同上 |
| COR-078 | `AlembicCore@949c76d:src/service/knowledge/commitKnowledgeWrite.ts:54` | 同上 |
| COR-079 | `AlembicCore@949c76d:src/service/knowledge/commitKnowledgeWrite.ts:63` | 同上 |
| COR-080 | `AlembicCore@949c76d:src/service/knowledge/commitKnowledgeWrite.ts:99` | 同上 |
| COR-081 | `AlembicCore@949c76d:src/service/knowledge/persistKnowledgeUpdate.ts:25` | 同上 |
| COR-084 | `AlembicCore@949c76d:src/service/knowledge/validation/candidate/SimilarityService.ts:101` | 同上 |
| COR-085 | `AlembicCore@949c76d:src/service/knowledge/validation/candidate/SimilarityService.ts:111` | 同上 |
| COR-144 | `AlembicCore@949c76d:src/workflows/surfaces/persistence/DimensionCheckpoint.ts:50` | 同上 |
| COR-145 | `AlembicCore@949c76d:src/workflows/surfaces/persistence/DimensionCheckpoint.ts:103` | 同上 |
| COR-152 | `AlembicCore@949c76d:src/workflows/surfaces/persistence/WorkflowReportWriter.ts:72` | 同上 |
| COR-153 | `AlembicCore@949c76d:src/workflows/surfaces/persistence/WorkflowReportWriter.ts:75` | 同上 |
| COR-156 | `AlembicCore@949c76d:src/workflows/surfaces/persistence/WorkflowResultPersistence.ts:95` | 同上 |
| COR-157 | `AlembicCore@949c76d:src/workflows/surfaces/persistence/WorkflowResultPersistence.ts:158` | 同上 |
| COR-159 | `AlembicCore@949c76d:src/workflows/surfaces/persistence/WorkflowSnapshotStore.ts:83` | 同上 |
| COR-160 | `AlembicCore@949c76d:src/workflows/surfaces/persistence/WorkflowSnapshotStore.ts:92` | 同上 |
| COR-161 | `AlembicCore@949c76d:src/workflows/surfaces/planning/dimensions/TierScheduler.ts:105` | 同上 |
| COR-162 | `AlembicCore@949c76d:src/workflows/surfaces/planning/dimensions/TierScheduler.ts:117` | 同上 |
| COR-163 | `AlembicCore@949c76d:src/workflows/surfaces/planning/dimensions/TierScheduler.ts:121` | 同上 |
| COR-164 | `AlembicCore@949c76d:src/workflows/surfaces/planning/dimensions/TierScheduler.ts:158` | 同上 |
| PLG-020 | `AlembicPlugin@2d5e8e1:lib/host-runtime/mcp/handlers/guard.ts:209` | 接收者来自 `McpServiceContainer.get(name: string): any`，没有类型：`untyped-receiver` |
| PLG-021 | `AlembicPlugin@2d5e8e1:lib/host-runtime/mcp/handlers/guard.ts:211` | 同上 |

**宿主内存。** 分析 AlembicCore 全仓（640 个文件）。三个新的宿主进程各测一轮：同一个适配器分析 11 次（首次，加连续 10 次），每次分析后强制 GC，再分别记录持有结果与放下结果时相对基线的增量。宿主基线 RSS 63 MB。

| 进程 | 首次分析的 RSS 增量峰值 | 连续 10 次，持有结果时的 RSS 增量 | `close()` 后的 RSS 增量与堆增量 |
|---|---:|---|---|
| 1 | +71 MB | 107、98、103、105、98、94、101、102、103、94 | +94 MB，+0.9 MB |
| 2 | +71 MB | 90、88、89、89、92、100、103、101、98、101 | +100 MB，+0.9 MB |
| 3 | +75 MB | 93、98、102、88、90、92、98、94、94、86 | +61 MB，+0.9 MB |

- **首次分析**（新宿主，冷启动子进程）用 4.1 至 5.7 秒，RSS 增量峰值不超过 +75 MB，满足“不超过 100 MB”。结果本身在堆上占 16.9 MB；放下结果后堆回到基线（+0.3 MB），RSS 仍为 +70 至 +74 MB。macOS 的物理占用（`footprint`）为 +76 MB。
- **连续分析**每次 2.5 至 3.9 秒。持有结果时的 RSS 增量在 +86 至 +107 MB 之间波动（峰值最高 +108 MB），不随次数上升：三轮连续分析的最后一次分别为 +94、+101、+86 MB。堆的增量逐次相同：持有结果时 17.3 至 17.5 MB，放下后 0.3 至 0.5 MB，没有对象累积。
- **关闭后**堆回到基线、RSS 不回落：这是 V8 与 malloc 没有把释放的内存归还系统，不是存活的对象。`close()` 之后没有子进程残留。
- **对照。** 回复按行编码之前，首次分析的增量是 101 MB；在宿主内直接 `JSON.parse` 同一份结果，RSS 增加 26 至 43 MB。

**第二轮修改后重测。** 做法同上，三个新宿主各 11 次。测量时本机的内存压缩器占用约 6.3 GB，空闲约 37%，进程的页被压缩后 RSS 偏低，这一轮以物理占用（`footprint`，含被压缩的页）为准。宿主基线 RSS 63 MB、物理占用 21 MB。

| 进程 | 首次分析的物理占用增量（RSS 增量峰值） | 连续 10 次，持有结果时的物理占用增量 | `close()` 后的物理占用增量与堆增量 |
|---|---:|---|---|
| 1 | +57 MB（+8 MB） | 94、93、93、91、81、80、76、93、93、93 | +92 MB，+1 MB |
| 2 | +56 MB（+12 MB） | 88、72、76、77、76、69、75、73、74、70 | +69 MB，+1 MB |
| 3 | +56 MB（+12 MB） | 96、75、83、84、80、69、74、74、74、71 | +71 MB，+1 MB |

- 首次分析用 4.6 至 5.8 秒，物理占用增量不超过 +57 MB；连续分析每次 2.8 至 4.3 秒，持有结果时的物理占用增量在 +69 至 +96 MB 之间，不随次数上升。另用一个宿主连续分析 31 次：持有结果时 +69 至 +90 MB，放下结果后的堆增量由 0.4 MB 升到 0.7 MB 后不再增长。
- 重测发现并修正了一处累积：每次分析都在常驻子进程的退出 Promise 上注册回调，回调要到子进程退出才释放，并保留这次的请求。修正前放下结果后的堆增量三轮都由 0.4 MB 逐次升到 1.0 MB；用 5000 个文件的请求放大时每次增长 216 KB，修正后不再增长。

**子进程。** RSS 为 0.7 至 1.6 GB（第二轮重测 0.7 至 1.8 GB），随 GC 时机变化；此前另测过每次分析后在子进程内强制 GC，堆稳定在 276 MB，连续八次不增长。

**增量样例。** 在 Core 源码的副本上冷分析用 3.2 秒；改动两个文件（新增一个导出函数并在另一个文件中调用）后，常驻子进程用 2.3 秒，结果与新启动的子进程完全相同，新调用解析到新函数；改回后结果与最初完全相同。契约测试套件中有一条 `LANG-6` 测试固定这一点。

## 8 M6b 验收

2026-12-16，macOS arm64，Xcode 27.3（27C47），Node 26.13.1。实验脚本与逐条明细留在实施时的实验目录，不签入。2026-12-17 变基到 M6a 定稿之后，以最终代码重跑了下文的样例、混编宏切换与真实工程：命中、反例、缺口、声明与出现的计数和快照结论都与下文相同，真实工程的用时与内存是重跑的数字。

**样例。** 替代原型的 baseline 与 challenge 样例原样写成项目，用 swiftc 与 clang（`arm64-apple-ios17.0`，Objective-C 的头文件目录经 `CPATH` 给出，相当于 Xcode 的头文件映射）编译出与 Xcode 布局相同的索引，再以对应的变体分析一次。按行尾的 `// @名字` 标记找到出现：预期的目标声明在 `targets` 中为命中；反例要求标记行上没有项目内的目标。

| 样例 | 预期 | 命中 | 反例 | 通过 |
|---|---:|---:|---:|---:|
| Swift baseline | 15 | 15 | 2 | 2 |
| Swift challenge | 8 | 8 | 1 | 1 |
| Objective-C baseline | 16 | 16 | 6 | 6 |
| Objective-C challenge（含 `flushLocal` 的 7 条） | 8 | 8 | 2 | 1 |

- Objective-C baseline 中 `category.trimmed` 的目标是类别方法，键用类别名（`Categories/NSString+Validation.m#Validation.trimmed`），语料写作 `NSString.trimmed`，按 5.17 的键规则计为命中。
- 未通过的反例 `idDynamic`：对 `id` 发送 `flushLocal`，两个类都实现了它。clang 把消息解析到 `LiveStore` 的声明，适配器原样输出这两个键（`.h` 与 `.m`），`dynamic` 为真、没有 `receiver`。按 `LANG-4` 目标是工具的原始回答，是否采信由 Core 依据 `dynamic` 与缺少接收者决定（第 1 节决定 L2），适配器不改写。
- 验收中发现并修正两处名字核对：Objective-C 中 `dispatch_once` 是宏，展开出的调用记在宏名的位置，两个文件因此整个记成 `index-stale`，改为接受同一位置上被引用的宏名；真实工程中 `extension TimeInterval` 在索引中名为 `Double`、以泛型参数构造（`T(...)`）时同一位置没有类型引用，改为扩展接受同一位置的类型名、构造在没有类型引用时接受任何标识符（已知限制）。

**混编宏切换。** 调研资料中的 iOS 混编样例（Swift 经桥接头调用 Objective-C，`USE_REMOTE` 决定 `activeStore()` 的返回类型），在同一个索引库中以两个配置分别编译（`USE_REMOTE=0` 与 `1`，Swift 与 clang 都带这个宏）。`probe()` 列出两个变体，各分析一次，`Profile.swift` 中 4 处调用的目标全部正确：`activeStore()` 指向本配置的那份声明（`Stores.h` 第 14 行与 `Stores.m` 第 11 行，或第 12 行与第 9 行），`store.identifier()` 分别指向 `LocalStore.readKey` 与 `RemoteStore.readKey`（Swift 名经 `NS_SWIFT_NAME` 改写），另两处固定接收者的调用两个配置相同。

**变体不混用与切换分支。** 由测试覆盖（`tests/lang-apple.test.ts`）：同一索引库中真机与模拟器各有单元，只属于模拟器的文件在真机变体下记 `index-missing`，同一调用在两个变体下指向不同文件；同一变体中编进两个目标的文件、按两组宏编译的头文件记 `variant-mismatch`。合成的 Git 仓库在分支上改动文件后、编译前记 `index-stale`，编译后输出新位置；切回原分支再次记 `index-stale`，把文件修改时间改回单元之前，名字核对仍然发现位置对不上。

**真实工程。** 用户指定的真实工程（纯 Swift 的 iOS 工程，派生目录中已有 Xcode 编译出的真机与模拟器索引）。只读：工程目录与派生目录都没有运行任何构建或 Git 命令，分析前后对工程目录（16441 个条目）与索引库（6600 个条目）做的快照（类型、权限、大小、修改时间、inode 与内容摘要）完全相同。

- `files` 是工程中全部 206 个 Swift 源文件（不含 5 个 `Package.swift`）。`probe()` 列出两个变体：`arm64-apple-ios` / `Debug-iphoneos` 与 `arm64-apple-ios-simulator` / `Debug-iphonesimulator`。
- 两个变体都是 150 个文件有记录，56 个记 `index-missing`，后者全部是测试文件，索引中没有它们的单元。没有 `index-stale` 与 `variant-mismatch`。
- 两个变体的结果中，声明（3854 个，键相同）与出现（9257 个，位置、角色、目标都相同）完全一致，其中 7102 个出现指向系统框架或工程目录之外的第三方包，记 `outside-input`。两次的身份不同：`reads` 各有 150 个单元（互不相同）与 150 个记录，记录有 131 个是同一个文件（记录按内容命名），19 个不同。
- 用时：每次分析 0.37 至 0.43 秒（读取程序一次运行加宿主解释）。宿主峰值 RSS 从 75 MB 升到 154 至 162 MB，即增加 79 至 87 MB；读取程序读出全部 624 个记录时峰值 RSS 为 11 MB。

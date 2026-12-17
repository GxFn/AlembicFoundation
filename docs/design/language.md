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

`@alembic/foundation/language` 与 `@alembic/lang-typescript` 的接口已移入 `architecture.md` 5.17。`lang-apple` 的接口在 M6b 开始时移入：

```ts
// @alembic/lang-apple
interface AppleVariant { indexStore: string; target: string; outputPrefix?: string }
function createAppleAdapter(): LanguageAdapter<AppleVariant>;
function probe(input: ProbeInput): Promise<ProbeResult<AppleVariant>>;
```

## 3 契约

`LANG-1` 至 `LANG-10` 已移入 `architecture.md` 5.17。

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

## 6 lang-typescript 实现要点

- **只建 `Program`，不建语言服务。** 分析只需要程序与类型检查器。语言服务会按 tsconfig 的 `plugins` 加载插件，违反 `LANG-2`。语法树按 TypeScript 文档注册表的编译设置键（`getKeyForCompilationSettings`）加内容摘要缓存，复用规则与语言服务相同；只保留最近一次分析用到的。
- **两层读取。** `files` 用 `/input` 读取（根内、名字核对、读取途中被改得到 `changed`），与摘要核对后交给编译器。编译器的主机接口是同步的，`files` 之外的文件用同步读取，每次读取前确认路径与真实路径都在允许的目录内。
- **子进程边界。** 宿主与子进程之间只有一种请求、一种回复，回复之外的任何结束（崩溃、被终止）都按 `tool-failed` 处理。取消只能靠终止进程：类型检查不响应取消。Node 在子进程注册消息监听之前收到的 IPC 消息会排队，不需要就绪握手。
- **回复按行编码。** 子进程把声明与出现编码为数组行，键、路径、名字等字符串放进字符串表只传一次，宿主解码为契约中的对象，同一字符串共用。实测 AlembicCore 全仓：回复由 17 MB 降到 6 MB，宿主首次分析后的常驻内存（RSS）增量由 101 MB 降到 76 MB，结果在宿主堆上占 17 MB。实测中把同样大小的回复分块传送、改用 JSON 序列化，常驻增量都不下降：增量主要来自宿主一次分配大量对象后 V8 与 malloc 没有归还给系统的内存，只有减少分配量才有效。
- **键方案的理由。** 结构声明用限定名而不是位置：只改函数体时键不变，Core 可以跨版本对比。同名声明按源码顺序加 `~N`，与 TypeScript 的声明顺序一致。函数体内的声明没有稳定的限定名，键带名字的行列；只在被某个输出的出现引用时才输出，结果大小随文件数而不是语句数增长。
- **目标的取法。** 先取检查器解析出的签名声明，这是 TypeScript 自己对“这次调用绑定到哪里”的回答；没有签名时（类的隐式构造、非调用位置）退回符号的声明。联合类型的成员调用没有单一签名，输出每个根符号的声明，这是“不过滤、不去重”在 TypeScript 上的含义。
- **typescript 版本。** 用任务默认的 5.9.3：与本仓库开发依赖、五仓快照安装的版本相同，验收结果可以与历史口径直接比较。升级时须重跑第 4 节所列的验收语料，并确认未公开的 `ts.matchFiles` 仍在。


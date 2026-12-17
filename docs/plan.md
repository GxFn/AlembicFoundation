# 实施总计划

2026-12-15 · 供 Opus、Codex 和人接手。只需要本仓库的文档，不需要任何对话记录。

项目处于开发期，没有在用的用户和数据。所有工作直接做到最终形态：不写过渡、兼容、双路并行和回退代码。

## 1 阶段总览

| 阶段 | 内容 | 契约定义 | 依赖 | 状态 |
|---|---|---|---|---|
| M1 | 九个基础模块 | `architecture.md` 第 5 节 | 无 | 已完成 |
| M2 | `foundation-node/sqlite`、`/receipts` | `architecture.md` 5.10、5.11 | M1 | 已完成 |
| M3 | `foundation-node/journal` | `architecture.md` 5.16 | M2 | 已完成 |
| M4 | `foundation-node/process`、`/git`、`/input` | `architecture.md` 5.12–5.14 | M1 | 已完成 |
| M5 | `foundation-node/search` | `architecture.md` 5.15 | M2 | 已完成 |
| M6a | `foundation/language`、`@alembic/lang-typescript` | `architecture.md` 5.17 | M4 | 已完成 |
| M6b | `@alembic/lang-apple` | `architecture.md` 5.17 | M6a，且用户指定真实 Xcode 工程 | 实现与验收已合入，收尾见本节末 |
| M7 | 五仓一次性改接，删除旧实现 | `tasks/` | 见第 4 节 | 待开始，需用户授权修改各仓 |

M2 与 M4 可以并行，M3 与 M5 可以并行。并行时各自使用独立分支或工作树，`architecture.md`、`contract.json`、`package.json` 由后完成的一方合并。

Python、C/C++、Kotlin/Java 适配器在 M6b 之后按 `design/language.md` 第 4 节的次序逐个开工，每个开工前需要用户确认。

### 接手时的现状与下一步（2026-12-17）

M1–M6a 已完成，M6b 的 16 个提交（适配器、契约套件的扩展、两轮评审与挑错的修复）已合入 main。后续次序由用户定：先完成 M6b 收尾，再由用户安排 Codex 与 Fable 复核，然后确定版本，最后才是 M7。M7 的任务卡 C4–C7 在定版之前不起草。

**M6b 收尾。** 下面几项做完、`npm run check` 逐提交通过后，状态改为已完成：

1. **Linux。** M6b 只在 macOS 上运行过。读取程序只在 macOS 上编译，lang-apple 的测试在其他平台登记一条跳过。Linux 上的检查要由 CI 确认；本仓库的 CI 只在推送 main、提 PR 或手动触发时运行，推送前先问用户。
2. **lang-typescript 的副本测试。** 裁定 53 把套件中“复制到别处”的比较放宽为“除 `reads` 与 `identity` 外相同，`reads` 相同则 `identity` 相同”。lang-typescript 的副本实测与原结果完全相同，在它自己的测试里补一条副本 `toEqual` 原结果，防止回退。
3. **删去走不到的分支。** lang-apple 的键转义中处理孤立代理项的那一支走不到：名字来自按 UTF-8 解码的读取程序输出，无效字节已是 U+FFFD。按 6.1 删掉它，并在 5.17 的 lang-apple 约定中写明这一点；改坏实验中 A12 因此存活。
4. **认可的做法。** 实现者请确认的另外四项都认可：
   - 套件中 5 个测试与 lang-apple 两个测试的时限改为 60 秒，断言不变，不算放宽；
   - 读不到的文件（EACCES、EPERM）记 `input-changed` 提前到 feat 提交；
   - 已知限制：Xcode 记下的工程路径须是 `root`，或在 `root` 的真实路径之下；
   - 只改测试的提交放在验收记录之后。
5. **裁定者的复核。** 实现者自报的结果是：
   - 每个提交都通过检查；
   - 用户指定的真实工程上两个变体各分析一次，计数与变基前相同；
   - 挑错的 11 条都对应已有裁定；
   - 改坏实验只存活 4 条，都等价或走不到。

   裁定者在最终代码上还要亲自重跑：逐提交检查、真实工程验收（只读）、挑错与评审探针。

**M6 之后。**
- `tests/process.test.ts` 中 PROC-6 有一次偶发失败：负载高时写端在写出字节数文件之前就被终止，单独运行 30 次都通过。M6 之后处理。
- 读取程序只编本机架构。通用二进制与签名在定版时决定（见 5.17 lang-apple 的进程约定与已知限制）。

**接手时必须遵守。**
- 每批推送都先问用户，不接受长期授权。
- 签入内容与提交说明中不出现本机路径、用户名、邮箱，以及用户真实工程的名字、路径、模块名、设备名和代码。
- 本机只有 macOS，进程、描述符、文件系统相关的行为要经 CI 在 Linux 上确认。macOS 上给 `spawn` 传 `uid`，可以让 libuv 走 Linux 的 fork 启动路径，用于在本机复现这类差别。
- 子代理的汇报不是证据。

## 2 每个模块的固定步骤

1. **移入契约。** 每个模块开始时，把设计文档中该模块的接口和编号契约原样移入 `architecture.md` 第 5 节，在 `contract.json` 登记模块、入口、允许的导入、错误码和契约。设计文档随后只保留决定、理由和实现要点。
2. **先写失败测试。** 每个编号至少一条，标题含编号。时序用可控信号，不用固定等待。
3. **实现。** 遵守架构文档第 6 节，尤其是 6.1“防止过度防御”。
4. **跑 `npm run check`，** 再把测试连跑 20 次，全部通过。
5. **独立评审与挑错。** 由没有参与实现的会话执行，角色与要求见 [development.md](development.md) 第 1 节。每个阶段两者都要：M5 实现中就实测到多连接竞争与缓存失效的缺陷，持久化与缓存同样需要挑错。缺陷修复后重跑第 4 步。
6. **更新本文第 1 节的状态，** 在第 6 节登记本阶段的裁定。

一个模块完成后再开始下一个。不提前创建后续模块的空文件、占位接口或开关。

## 3 各阶段的输入、产出、验收与停止条件

### M1 收尾

- **输入**：现有实现、独立评审报告。
- **产出**：评审中已复现的缺陷全部修复，每个缺陷有一条回归测试。
- **验收**：`npm run check` 通过；CI 在 macOS 与 Linux 上都实际跑通（需要用户同意首次推送）。
- 评审缺陷已修复。

### M2 sqlite 与 receipts

- **输入**：`design/storage.md`、`research/sqlite.md`（探测脚本已转成 `tests/sqlite.test.ts`、`tests/receipts.test.ts` 并删除）。
- **产出**：两个子路径；Drizzle 会话适配的对照测试（适配代码不超过 80 行，只用开发依赖）；探测脚本转成测试后删除。
- **验收**：`SQL-*` 与 `ONCE-*` 全部有测试；真实子进程在提交前后被 SIGKILL 时，`ONCE-7` 成立；两个进程争用写锁时 `SQL-8` 成立。
- **停止**：Drizzle 适配在 80 行内做不到，或需要改 Drizzle 源码。这会影响决定 S4，需要用户决定。

### M3 journal

- **输入**：`design/journal.md`、`research/journal.md`。
- **产出**：一个子路径，含真实多进程测试。
- **验收**：`JRN-*` 全部有测试；持有者进程被 SIGKILL 后另一进程能接管；持有者被暂停（SIGSTOP）期间锁文件被外部删除、记录被接管，恢复后的写入得到 `stale`（被 SIGKILL 的进程不会恢复，以此模拟判活失误）；进程被暂停时不被判为死亡；上述测试在 macOS 与 Linux 上都通过。
- **停止**：Linux 上文件锁判活的结果与 macOS 不同。这会推翻 J 系列决定的基础，先报告实测结果。

### M4 process、git、input

- **输入**：`design/runtime.md`、`research/input-git-process.md`。原 `research/m5-probes/` 已转成测试并删除。
- **产出**：三个子路径，按 process、git、input 的次序逐个完成。
- **验收**：`PROC-*`、`GIT-*`、`INPUT-*` 全部有测试；`GIT-1` 对每个方法都做了 `.git` 前后比对；取消后进程表中没有残留。
- **停止**：某个 Git 查询只能用会写入 `.git` 的命令实现；Linux 上进程组清理达不到 `PROC-3`。

### M5 search

- **输入**：`design/search.md`、`research/search.md`。原 `research/search-probes/` 已转成测试并删除。
- **产出**：一个子路径。
- **验收**：`IDX-*`、`FTS-*`、`VEC-*` 全部有测试；10,000 条 1,024 维向量的查询 p50 在开发机上低于 20 ms（用单独脚本测量，不放进 `check`）。
- **停止**：需要引入任何第三方或原生依赖。

### M6a language 与 lang-typescript

- **输入**：`design/language.md`、`research/language.md`，五仓在各任务卡所列提交上的只读快照。
- **产出**：`@alembic/foundation/language`（只有类型）；新包 `packages/lang-typescript`；可复用的适配器契约测试套件。
- **验收**：`LANG-*` 全部有测试；879 条历史关系逐条分类，缺失项各有原因；分析 AlembicCore 全仓时，宿主进程常驻内存不增加 100 MB 以上；关闭后无残留子进程。
- **停止**：接口无法表达 TypeScript 给出的某类事实。先提出接口修改，不在适配器里绕过。

### M6b lang-apple

- **输入**：M6a 的契约测试套件、`research/language-probes/isread.c`、用户指定的真实 Xcode 工程。
- **产出**：新包 `packages/lang-apple`，含原生读取程序源码与构建脚本。
- **验收**：通过同一套契约测试；历史 baseline 与 challenge 样例全部得到预期结果；真实工程上变体能够区分，切换分支后不输出过期位置。
- **停止**：真实工程的索引不全、不能区分变体，或读取程序需要签名公证才能使用。

### M7 五仓改接

按第 4 节执行。**修改任何一个上层仓库之前，都必须得到用户对该仓库的明确授权。**

## 4 五仓改接

每张卡直接替换并删除旧实现。C1 至 C3 的任务卡已写好。C4 至 C8 在对应模块通过后，由实施者按 `tasks/README.md` 的格式写卡，经用户确认后执行，删除清单以研究报告中列出的位置为准。

| 卡 | 内容 | 依赖 | 要删除的旧实现 |
|---|---|---|---|
| [C1](tasks/C1-search-cache.md) | 检索缓存 | M1 | Core `SearchEngine` 自带缓存 |
| [C2](tasks/C2-embedding.md) | 嵌入并发、失败上报 | M1 | 各处并发循环、`batchSync`、provider 内部排队 |
| [C3](tasks/C3-logging.md) | Agent 日志 | M1 | Agent 对 Core 日志的依赖 |
| C4 | 存储连接与事务 | M2 | `research/sqlite.md` 所列 better-sqlite3 连接与各套事务写法。Core 的 Drizzle 会话适配以 `tests/drizzle-session.ts` 为起点，它用到 Drizzle 类型中标为内部的 `mapResultRow`，升级 Drizzle 前先跑对照测试 |
| C5 | 任务记录 | M3 | `research/journal.md` 的可删除清单，包括两个宿主“启动即把他人任务标为失败”的逻辑 |
| C6 | 进程、Git、输入 | M4 | `research/input-git-process.md` 第 6 节。其中第 4 项以 `design/runtime.md` 的 R5 为准：录制与重放留在 Core |
| C7 | 全文与向量 | M5、C4 | `research/search.md` 第 6 节。约 4,350 行自研向量代码、代际文件与激活文件 |
| C8 | 语言分析 | M6a、C6 | `research/language.md` 第 7 节，包括 CodeGraph 依赖 |

C1、C2、C3 互不依赖。C4 先于 C5 与 C7。每张卡的验收都包含目标仓库自己的完整检查，并列出删除的文件与行数。

Core 可以导入两个包中的函数和类型，但不自行创建长寿命资源：数据库连接、线程、Gate、Scope、语言适配器都由宿主创建后传入。

## 5 防止偏离

**机器检查。** `npm run check` 会拦截：未在 `contract.json` 登记的入口、未登记的导入、契约编号与测试不对应、公开接口变化、超出行数预算、没有注明编号的错误捕获、签入本机路径。不得为了通过检查而放宽检查脚本或提高预算；确有必要时，在提交说明中写明理由。

**独立评审必须回答五个问题：**

1. 每条契约是否真的成立？至少挑三分之一，用自己写的探测或改坏实现的方式验证测试会失败。
2. 有没有契约之外的公开行为、参数、导出？
3. 有没有指不出契约编号、也给不出可复现失败的防御代码？
4. 契约要求的错误处理是否被删掉或吞掉？
5. 是否重复实现了别的模块已有的能力？

只有实际复现过的问题才算缺陷。风格意见不阻塞。

**遇到文档没写清的地方**，依次按契约文字、六条原则、最简单的实现来裁定，在第 6 节记一行，然后继续。只有下列情况停下来问用户：

- 要改变已有契约的含义，或推翻设计文档中的某项决定。
- 要新增第三方运行依赖、包或本计划以外的子路径。
- 某阶段的“停止”条件出现。
- 要修改上层仓库、提交、推送、发布，或对外公开内容。

实现中发现更好的设计时，先写明实测依据和影响范围，再请用户决定，不要直接改。

## 6 裁定记录

| 日期 | 模块 | 问题 | 裁定 |
|---|---|---|---|
| 2026-12-15 | cache、gate、worker | 工作或加载自身抛错时，事实记什么 | 一律 `FAILED`，调用方已取消时记 `CANCELLED`。不读取错误里的代码，避免嵌套限流重复计数 |
| 2026-12-15 | search | 历史决策曾要求向量统一使用 USearch | 首版改为零依赖精确计算，依据见 `design/search.md` 第 4 节 |
| 2026-12-15 | input | 录制与重放是否迁入 Foundation | 留在 Core，只迁入安全读取 |
| 2026-12-15 | language | 是否设集中的工具链探测模块 | 不设，由各适配器包导出 `probe()` |
| 2026-12-15 | observe | 未知字段是拒绝还是丢弃 | 丢弃。类型已阻止误传，白名单保证不会写出，`OBS-4` 已改写 |
| 2026-12-15 | context | 是否冻结传入值 | 不冻结、不复制。展开再冻结会丢掉类实例的方法，只读由类型表达，`CTX-1` 已改写 |
| 2026-12-15 | worker | 回复无法复制时怎么办 | 与返回 Promise 合并为 `WORKER-9`，删除专门的 Promise 检查，由复制失败自然触发 |
| 2026-12-15 | map | 回调 `throw undefined` 时首个原因变成 AbortError | 不处理。没有实际调用方会这样做 |
| 2026-12-15 | worker | 错误对象的 getter 会抛错 | 不处理，线程终止即可。代码字段为对象的情形真实存在，按 `WORKER-4` 省略 |
| 2026-12-15 | sqlite | `sqlite.atomic` 事实的字段含义 | 只由最外层上报；`dispatched` 为已取得写锁，`waitMs` 为取锁耗时，`runMs` 为回调加提交。写入架构文档 5.5 |
| 2026-12-15 | sqlite | `SQL-9`“按原错误处理”遇到忙错误怎么办 | delete 日志模式下读者占着共享锁时 `COMMIT` 会忙而事务仍开，回滚后按 `SQL-8` 报 `BUSY`；其余错误原样抛出 |
| 2026-12-15 | sqlite | `create` 用在只读模式、关闭后读 `inTransaction` | `create` 在只读模式下不起作用；`inTransaction` 关闭后与其他成员一样得到 `CLOSED` |
| 2026-12-15 | receipts | 返回值的 JSON 规则 | `undefined` 存 NULL，重放得到 `undefined`；`applied` 与 `replayed` 都返回 JSON 还原后的值（裁定修改：原实现首次返回原值，`Date` 在重放时才变成字符串）；`work` 返回 Promise 时按 `SQL-6` 同理拒绝 |
| 2026-12-15 | receipts | `prune` 的 `limit` 非正整数 | 抛 `RangeError`。SQLite 把负数 LIMIT 当作不限，会违反 `ONCE-8` |
| 2026-12-15 | sqlite | Drizzle 对照测试的类型检查 | drizzle-orm 0.45.2 自带声明在 TS 5.9 下有 70 处错误，只对两份对照文件用 `tsconfig.drizzle.json` 跳过库声明检查。适配用到运行时导出、类型标为 internal 的 `mapResultRow`；Drizzle 的 `behavior` 选项被忽略，事务一律经 `atomic()` |
| 2026-12-15 | process | `process.run` 的事实记什么 | 返回结果一律 `OK`（不论 `end`），取消 `CANCELLED`，无法创建 `FAILED`；`dispatched` 表示进程已创建，`waitMs` 为 0。已写入架构 5.5 |
| 2026-12-15 | process | 如何确认“组内没有存活的进程” | 终止后每 10 ms 查询 `kill(-pid, 0)`，`ESRCH` 视为结束。实测 macOS 上组内只剩僵尸时返回 `EPERM`，同样视为结束（裁定修改：发出 SIGKILL 后不再查询，见下方 `PROC-3` 改写） |
| 2026-12-15 | process | 正常退出后不占输出流的后台组员 | 不清理。`PROC-3` 只约束取消与超限，`PROC-9` 只约束占用输出流的组员 |
| 2026-12-15 | process | `runProcess` 参数不合法时同步抛错 | 改为以 `RangeError` 拒绝，事实记 `FAILED`（被拒绝的调用同样上报，`OBS-1`）；签名写出 `ProcessOptions` |
| 2026-12-15 | process | 脱离进程组的后代占用输出流时调用挂住、取消无效（挑错 p1）；Linux 僵尸组员让查询一直成功 | 改写 `PROC-3`、`PROC-4`、`PROC-9`：终止之后不等输出流关闭，本端管道随即关闭；组在 2 秒内没有结束就发 SIGKILL，之后只等首进程被回收 |
| 2026-12-15 | process | 描述符耗尽时宿主崩溃；`spawn` 同步抛错时没有事实（挑错 p2、p3） | 改写 `PROC-7`：先注册 `error`，没有 stdio 时不挂监听；同步抛错记 `FAILED` 后原样拒绝 |
| 2026-12-15 | process | 超限后仍保留数据块；结果引用共享池（挑错 p4、p9） | `PROC-6` 补充：超限后不再保留输出块，`stdout`、`stderr` 复制进恰好大小的 `Uint8Array` |
| 2026-12-15 | process | 超限后宽限期内仍读取并丢弃输出（p4 变体：约 200 MiB） | `PROC-6` 补充：超限时立即关闭该输出流的本端，不再读取，然后按 `PROC-3` 终止整组。实测超限后读入 0 字节 |
| 2026-12-15 | process | 创建失败时 Node 为子进程建的管道要过几轮到数百轮事件循环才关闭，资源检查偶发看到 | 契约不扩展到管道句柄，不加代码。`PROC-9` 补一句：创建失败时子进程的管道由 Node 随后自行关闭 |
| 2026-12-15 | process | `PROC-6` 的测试在 ubuntu 上读不到 dd 的统计行（`transferred` 为 NaN） | 写出方改成 Node 脚本：忽略 SIGTERM，用 `writeSync(1)` 写满 64 MB 并累加实际写出的字节数，遇到 EPIPE 停下后写进文件。断言不变。推断 dd 是被 SIGPIPE 结束、没有打印统计 |
| 2026-12-16 | process | Linux CI（Node 26.13.1）上写出方没写出字节数文件：本端关闭后它的写入得到的不是 EPIPE | 写出方把 `ECONNRESET` 与 `EPIPE` 同样当作本端已关闭。依据是 Linux af_unix 源码（推断，未在 Linux 上复现）：Node 的 stdio 管道是 Unix 域套接字对，本端关闭时接收队列里还有未读数据，内核给对端记 `ECONNRESET`，正阻塞的写入被唤醒后得到它。是否得到它取决于时序，同一提交在 Node 26.x 的任务上通过 |
| 2026-12-15 | process | macOS 上首进程成为僵尸时的 `EPERM` 分支能否稳定触发 | 能：阻塞事件循环直到首进程成为僵尸再取消，SIGTERM 与 `kill(-pid, 0)` 都得到 `EPERM`。保留并补测试 |
| 2026-12-15 | git | 设计列出的 `-c` 覆盖挡不住过滤器 | 实测 `status`、`diff-index -p` 会运行 `filter.<名>.clean`/`process`，违反 `GIT-3`。先列出 filter 驱动再逐个清空。代价：LFS 过滤器不运行，见 `design/runtime.md` 第 3 节（裁定修改：覆盖改用 `GIT_CONFIG_*` 环境变量传递，见下方） |
| 2026-12-15 | git | 调用方给出的路径与修订 | 全部命令加 `--literal-pathspecs`，修订前加 `--end-of-options`（裁定修改：改用等价的 `GIT_LITERAL_PATHSPECS=1`） |
| 2026-12-15 | git | `.git` 目录内或裸仓库算不算“不在工作树内” | 算，`openRepository` 得到 `null` |
| 2026-12-15 | git | `readBlob` 的路径是目录或子模块 | 返回 `null` |
| 2026-12-15 | git | `gitFailure().command` 的内容 | 只含子命令名，不含参数 |
| 2026-12-15 | git | 宿主 Git 的最低版本 | 2.31（`--path-format`、`GIT_CONFIG_COUNT`、`ls-files --deduplicate`）；部分克隆的防护依赖 `GIT_NO_LAZY_FETCH`（2.45 起及 2.39.4 等安全更新）。写入架构 5.13 |
| 2026-12-15 | git | 部分克隆按需下载对象，写入 `.git/objects/pack` 并运行 `remote.origin.uploadpack`（挑错 g5） | 环境加 `GIT_NO_LAZY_FETCH=1`；`GIT-1` 补充：缺失的对象不下载，需要它们的调用抛错 |
| 2026-12-15 | git | 子模块自己配置的过滤器会运行（评审 p2b）；`submodule.<名>.ignore` 隐藏子模块的提交变化（挑错 g12） | 改写 `GIT-6`：`status`、`diff-index`、`diff-tree` 都带 `--ignore-submodules=dirty`，只报告子模块所指提交的变化 |
| 2026-12-15 | git | 驱动名含 `=` 时 `-c` 覆盖失效（评审 p3） | 所有配置覆盖改用 `GIT_CONFIG_COUNT`、`GIT_CONFIG_KEY_<n>`、`GIT_CONFIG_VALUE_<n>`；`--no-optional-locks`、`--literal-pathspecs` 改用等价的环境变量，隔离只有一种机制 |
| 2026-12-15 | git | `status.showStash` 的 `# stash` 头部行被当成条目（挑错 g1） | 解析器跳过以 `#` 开头的头部行 |
| 2026-12-15 | git | 改变补丁格式的 diff 配置（挑错 g3） | 逐项实测，固定 `diff.suppressBlankEmpty=false`、`diff.indentHeuristic=true`、`core.bigFileThreshold=512m`；`core.abbrev` 属于内容，不固定。清单见 `design/runtime.md` 第 3 节 |
| 2026-12-15 | git | `renameLimit` 配置把改名拆成删除加新增（挑错 g2） | 改写 `GIT-5`：`diff.renameLimit`、`status.renameLimit` 固定为 1000 |
| 2026-12-15 | git | `readBlob('d/')`、`readBlob('.')` 返回别的文件（挑错 g6） | `GIT-8` 补充：只读取路径逐字节相同的条目；结果与 `undecodable` 独占缓冲区 |
| 2026-12-15 | git | 改名一侧无法解码时另一侧丢失（挑错 g7） | `GIT-4` 补充：两个原始路径都放进 `undecodable` |
| 2026-12-15 | git | 分支指向缺失的对象时被当成尚无提交（评审 p7） | `GIT-7` 补充：只有分支引用不存在才是尚无提交。先 `rev-parse -q --verify HEAD`，再不带 `-q` 取 `HEAD^{commit}`。实测引用文件的内容不是对象名时，Git 视同引用不存在 |
| 2026-12-15 | git | 冲突中的路径在 `listFiles('tracked')` 里重复（挑错 g13）；`listFiles('ignored')` 展开被忽略的目录 | `--deduplicate`；`--directory`，并跳过实测仍会列出的目录内文件 |
| 2026-12-15 | git | 仓库根的路径含换行时 `openRepository` 抛 ENOENT（挑错 g8） | 三个目录分开查询。`--path-format=absolute` 已给出真实路径，去掉 `realpath`，git 不再导入 `node:fs/promises` |
| 2026-12-15 | git | 无作用的覆盖（按 6.1 删除） | 删去 `core.untrackedCache`、`color.ui`、`diff.noprefix`、`diff.relative`、`log.showSignature` 的覆盖与 `--no-ext-diff`、`--no-textconv`、`--no-color`；`GIT_TERMINAL_PROMPT=0` 找不到起作用的场景，删去；`LC_ALL=C` 是按英文解析 stderr 的前提，保留 |
| 2026-12-15 | git | 以 `/` 结尾的条目（嵌套仓库、被忽略的目录）交给 input 时得到 `TypeError`（挑错 g9） | `GIT-6` 补充：这类条目是目录，不能交给 `readFile`；需要读取时去掉结尾的 `/` 再交给 `listDirectory` |
| 2026-12-15 | git | 引用文件的内容不是对象名；改名候选超过 1000 个 | 写进 5.13 的已知限制，不加测试：前者 Git 视同引用不存在，得到“尚无提交”；后者只检测内容完全相同的改名，是 Git 本身的行为 |
| 2026-12-15 | git | `listFiles('ignored')` 是否改用 `--no-empty-directory` 或 `status --ignored=traditional` 去掉空目录 | 维持 `ls-files --directory` 加按前缀跳过，代码不动。实测 `--no-empty-directory` 会丢掉含有不被忽略内容的未跟踪目录里被忽略的文件与目录（新建包的 `node_modules/`）。`GIT-6` 按实测写明折叠规则，被忽略的空目录也列一项，每种情形一条测试 |
| 2026-12-15 | git | `undecodable` 的顺序 | 按条目在 Git 输出中的先后排列，不另排序，不加代码（`GIT-4`）。改名条目的两个原始路径先新后旧，与 `path`、`oldPath` 一致：`changedBetween` 中 `diff-tree` 先输出旧路径，这一处与原始输出的次序不同，已有测试固定 |
| 2026-12-15 | git、input | 架构第 7 节列出的允许导入多于实际所需 | 只登记实际使用的：git 不用 `node:path`，input 不用 `node:fs`、`node:path`（常量取自 `node:fs/promises`） |
| 2026-12-15 | input | `listDirectory`、`stat` 遇到根外或名字不符的路径 | 返回 `null`，不读取根外内容（裁定修改：改为如实区分的结果，见下方） |
| 2026-12-15 | input | `mode` 含不含类型位 | 只含权限位（`& 0o7777`），类型由 `kind` 表达 |
| 2026-12-15 | input | 读取途中被替换是否需要读后再查路径 | 不需要。替换或删除会改变旧 inode 的 ctime，比对 fstat 的 ctime 已能发现 |
| 2026-12-15 | sqlite | 关闭前准备好的语句，关闭后调用 `run()` 得到 node 的 `ERR_INVALID_STATE` | 与其他调用一样得到 `CLOSED`：先检查连接，再设语句选项（`SQL-10`） |
| 2026-12-15 | sqlite | 切换日志模式时 SQLite 不调用忙等待：两个进程同时首次打开新库、delete 切换到 WAL 时立即以原始错误码 5 失败 | `openSqlite()` 在 `busyTimeoutMs` 内每 5 ms 重试，超时关闭连接并得到 `BUSY`（`SQL-8` 改写）。`':memory:'` 的日志模式固定为 `memory`，`journalMode` 不起作用（`SQL-2`） |
| 2026-12-15 | sqlite | `backup()` 在来源连接处于写事务时以错误码 0 拒绝、留下 0 字节文件；并发写入时约四成失败；备份在途时 `close()` 先兑现而底层连接仍开 | 备份用自己的只读连接复制某一时刻已提交的完整内容，读锁超时得到 `BUSY`，先写临时文件再改名，失败时目标保持原状，`':memory:'` 以 `TypeError` 拒绝；`close()` 开始时释放本连接的锁，等进行中的备份结束才兑现（`SQL-12`、`SQL-10` 改写；导入增加 `node:fs/promises`） |
| 2026-12-15 | sqlite | 回调关闭连接后正常返回，`atomic()` 抛 `CLOSED`，事实却记 `FAILED` | 模块自己判定的 `CLOSED` 事实记 `CLOSED`（5.5） |
| 2026-12-15 | sqlite | 在 `exec('BEGIN')` 开启的事务中调用最外层 `atomic()` 被当作嵌套，不上报事实 | 抛 `TypeError`，`atomic()` 是唯一的事务入口；按 `OBS-1` 上报一条 `FAILED`、`dispatched` 为假的事实（`SQL-5`）。是否嵌套改由正在执行的 `atomic()` 回调层数判断 |
| 2026-12-15 | sqlite | SQLite 在回调中自动回滚（磁盘已满、`RAISE(ROLLBACK)`）后回调吞掉错误继续写，后续写入与凭据以自动提交落盘，重提得到 `replayed` 而业务行不全 | 新增 `SQL-13`：处于 `atomic()` 回调中而事务已不在时，语句不执行并抛 `OUTCOME_UNKNOWN`，直到最外层返回；receipts 不需要自己的检查 |
| 2026-12-15 | sqlite | 回调结束时事务已不在却原样抛出 SQLite 错误；嵌套回调释放了保存点时得到 “no such savepoint”，或静默释放外层的同名保存点 | `SQL-9` 改写：回调结束或提交时事务已不在、或提交失败无法确认结果，得到 `OUTCOME_UNKNOWN`，原错误为 `cause`；嵌套保存点同样适用，保存点按层编号。5.5 补写：内层故障从外层回调抛出时按回调抛错处理 |
| 2026-12-15 | sqlite | 最外层“回调自行结束了事务”的单独检查与提交失败分支重复（挑错变异 S08 存活） | 按 6.1 合并为一处：回调正常返回后直接提交，提交与回滚都失败即得到 `OUTCOME_UNKNOWN` |
| 2026-12-15 | sqlite | `atomic()` 的签名接受返回 Promise 的回调，错误只在运行时出现 | 签名改为 `atomic<T>(work: () => T extends PromiseLike<unknown> ? never : T): T`，运行时行为不变；被丢弃的 Promise 之后执行的语句不在事务内，属于调用方错误（`SQL-6`）。泛型转发的调用方须带上同样的约束或在边界断言 |
| 2026-12-15 | sqlite | `SQL-1` 写“只读连接任何写入都失败”，而临时表可以写；以 `write` 打开操作系统只读的文件时 `readOnly` 的含义；`atomic()` 之外的写入如何报错 | `SQL-1` 改为连接不改动数据库文件（临时表不属于数据库文件），`readOnly` 表示打开时请求的模式；5.10 补写 `atomic()` 之外的语句自动提交、错误原样抛出且可能已生效；孤立代理项、只读文件、备份中被杀列为已知限制 |
| 2026-12-15 | receipts | 标识或指纹含孤立代理项时，`node:sqlite` 把它们都替换为 U+FFFD，得到错误的 `conflict` 或别人的 `replayed` | 新增 `ONCE-9`：`scope`、`id`、`fingerprint` 不是良构的 UTF-16（`isWellFormed()` 为假）时抛 `TypeError`，不执行 `work` |
| 2026-12-15 | receipts | `commitOnce<T>` 接受任何返回值，Date、函数、bigint 等经 JSON 保存后变形或抛错，只在运行时暴露 | 导出 `JsonValue`，`commitOnce<T extends JsonValue \| undefined>`；`ONCE-2` 写明经 `JSON.stringify` 保存、`JSON.parse` 还原，`undefined` 还原为 `undefined`，非有限数还原为 `null`；`ONCE-4` 改为 `work` 或 `JSON.stringify` 抛错时一起撤销。运行时对返回 Promise 的拒绝保留 |
| 2026-12-15 | receipts | `prune()` 的时间界、删除顺序与时间单位没有写明；凭据表能否由宿主读写、`createReceipts` 是否取锁、`work` 中同一标识重入时会怎样 | `ONCE-8` 补写删除 `committed_at` 早于 `committedBefore` 的凭据，从最早的开始，两者都是 `Date.now()` 毫秒数；5.11 补写表归 Foundation、宿主不直接读写，`createReceipts` 取一次写锁、超时得到 `BUSY`，重入属于调用方错误（违反唯一约束，全部回滚） |
| 2026-12-15 | sqlite | 备份改用独立连接后，`close()` 中的显式 `ROLLBACK` 是否还需要 | 删除（按 6.1，以实测为准）：删掉后全部测试与复现脚本的结果不变，SQLite 关闭连接时回滚未结束的事务，`SQL-10` 的“先回滚”由此成立。显式回滚只在同一连接上做备份时有区别（评审 p9），现在备份不用本连接 |
| 2026-12-15 | sqlite | 测试缺口：提交因 I/O 错误失败而事务已被 SQLite 结束；嵌套回调自行释放保存点或提交；同一条 SQL 用不同选项准备；`run()` 之后的读取方式；三层嵌套中间层抛错 | 补测试（`SQL-9`、`SQL-4`、`SQL-5`），每条先把实现改坏确认能发现。I/O 错误由子进程在 `ulimit -f` 下提交触发。保存点按层编号后，漏掉 `RELEASE` 由 `SQL-9` 的嵌套释放测试发现，三层嵌套测试只在同名时发现 |
| 2026-12-15 | sqlite、observe | 测试缺口：`sqlite.atomic` 不在 `OBS-1`、`OBS-3` 的测试中，`onFact` 抛错不隔离、关闭后不上报、`waitMs` 与 `runMs` 报 0 都发现不了 | `tests/observe.test.ts` 的 `exercise()` 纳入 `sqlite.atomic` 的成功、回调抛错、写锁忙、回调自行提交、被 `SQL-5` 拒绝、关闭后调用；补测试：`runMs` 不小于回调自身的耗时，写锁忙时 `waitMs` 不小于 `busyTimeoutMs` |
| 2026-12-15 | receipts | 测试缺口：`ONCE-8` 的边界没有测试，`<` 改成 `<=`、倒序删除、提交时间写 0、不看提交时间都发现不了 | 补测试：用假的 `Date` 让提交时间的先后与标识的字母序不同，四种改坏都会被发现。去掉 `ORDER BY` 仍发现不了：`(scope, committed_at)` 索引让扫描本来就从最早的开始，`ORDER BY` 保证这一点不依赖查询计划 |
| 2026-12-15 | sqlite | `SQL-7` 与 `SQL-9` 重叠：回调里的 SQLite 错误让事务自动回滚时，得到的是 `OUTCOME_UNKNOWN` 而不是原样抛出 | `SQL-7` 限定为事务仍在时：回调抛错且事务仍在，回滚并原样抛出；事务已被结束的，按 `SQL-9` 处理 |
| 2026-12-15 | sqlite | 内层的 `OUTCOME_UNKNOWN` 经外层回调原样抛出，而外层事务仍在、回滚成功 | 调用方拿到的仍是 `OUTCOME_UNKNOWN`，这是保守的结果，不做转换（5.5） |
| 2026-12-15 | sqlite | 已知限制写“以 `write` 打开操作系统只读的文件，WAL 模式在打开时失败”，而文件本来就是 WAL 时打开成功 | 改为：需要切换日志模式的在打开时失败；不需要切换的打开成功，写入时得到 SQLite 只读错误（扩展错误码 8） |
| 2026-12-15 | sqlite | delete 日志模式下备份进行中时，其他连接的提交怎样 | 写进已知限制：提交会等待，超过 `busyTimeoutMs` 得到 `BUSY`。实测：另一进程等到备份结束后提交成功，锁等待时间短于备份时得到 `BUSY`；同一线程上的提交（本连接或另一连接）在备份兑现前必然等满 `busyTimeoutMs`，库再小也一样 |
| 2026-12-15 | receipts | `JsonValue` 不接受没有索引签名的 `interface`，泛型转发 `commitOnce` 的调用方类型检查失败 | 5.11 写明：没有索引签名的 `interface` 不能直接作为 `T`，请用 `type` 别名；泛型转发时带上同样的约束 |
| 2026-12-15 | sqlite | node:sqlite 把 `file:` 开头的字符串当作 URI：`file:x.db?mode=memory` 打开内存库、不建文件，`file:plain.db` 建出 `plain.db`；备份目标同样受影响 | `path` 永远按文件路径解释，`file:` 开头的也按普通文件名处理，`':memory:'` 保持原义（`SQL-1`）；备份的目标路径同样如此 |
| 2026-12-15 | sqlite、receipts | 测试缺口：回调返回不是 Promise 的 thenable（挑错变异 S40）、`prune` 不经过 `atomic()`（R09）、凭据主键含指纹（R13）都发现不了 | 补测试：`SQL-6`、`ONCE-4` 的 thenable 同样抛 `TypeError`；`ONCE-8` 补写删除在 `atomic()` 中执行，等写锁超过 `busyTimeoutMs` 得到 `BUSY`；在 `work` 中以同一标识、另一指纹重入时外层同样违反唯一约束、全部回滚，再次提交得到 `applied`（编号沿用 `ONCE-5`，这条规则写在 5.11 列表后的段落中） |
| 2026-12-15 | sqlite | 搜索在自动提交下逐条读取，另一线程删除并重建索引时语句之间看到不同的结构：M5 实测 13.3 万次搜索中 1,140 次抛 `no such table` | 新增 `SQL-14` `read()`：不在事务中时用延迟的 `BEGIN` 开读事务，回调中的读取看到同一时刻已提交的内容，结束时提交，回调抛错或提交失败时回滚并原样抛出；已在事务中时直接执行；类型与运行时都拒绝返回 Promise 的回调；关闭后 `CLOSED`；不上报事实；读事务中的写入由 SQLite 决定是否升级，应改用 `atomic()` |
| 2026-12-15 | input | `listDirectory`、`stat` 用 `null` 混同不存在与拒绝 | 改为 `ListOutcome`、`StatOutcome`，如实区分 `missing` 与 `refused`；名字严格按 UTF-8 解码，无法解码的原始名字放进 `undecodable`。写入架构 5.14 |
| 2026-12-15 | input | 磁盘上为 NFD 的名字，Git 以 NFC 报告，读取得到 `name-mismatch`（评审 p9、挑错 g9） | 改写 `INPUT-3`：NFC 规范化后相同即视为同名，大小写不同仍得到 `name-mismatch`。改为按字面路径逐段 `readdir` 核对，不再逐段 `realpath` |
| 2026-12-15 | input | 定位之后、打开之前路径被删或被换成链接时抛 `ENOENT`、`ELOOP` 或得到 `not-file`（评审 p13、p14） | 改写 `INPUT-6`：定位之后的 `ENOENT`、`ENOTDIR`、`ELOOP` 与类型变化得到 `changed`，`stat`、`listDirectory` 得到 `missing`。`realpath` 的 `EINVAL` 实测只来自 macOS 上并发把符号链接换成普通文件，`readFile` 归入 `changed`，`stat`、`listDirectory` 原样抛出。见 `design/runtime.md` 第 4 节 |
| 2026-12-15 | input | 根为 `/` 时所有路径都在根外（挑错 i1） | 根内路径的前缀是根加 `/`，根是 `/` 时就是 `/` |
| 2026-12-15 | input | `maxBytes` 不合法只在文件存在时抛错；已取消的 `signal` 遇到空文件或不存在的路径被忽略（挑错 i3） | `maxBytes` 须为非负安全整数，否则在访问文件系统之前以 `RangeError` 拒绝；`readFile`、`listDirectory` 在开始时和每次 IO 之前检查 `signal` |
| 2026-12-15 | input | `openInputRoot` 的路径不是目录 | 以系统错误拒绝（`opendir` 得到 `ENOTDIR`） |
| 2026-12-15 | input | 读取前后比较的字段（按 6.1 删除） | 删去 `mtime`：改变它的操作都会改变 ctime。`size` 保留：Linux 粗粒度时间下能发现同一时间刻内长度变化的写入。读到末尾仍不够大小直接得到 `changed`（原为停止读取，再由 `size` 比对发现） |
| 2026-12-15 | input | 检查与打开之间中间目录被换成指向根外的链接（挑错 i2） | 写入已知限制，不修。防住它需要逐段 `openat`，Node 不提供 |
| 2026-12-15 | input | 定位之后中间某段被换成文件时 `listDirectory` 得到 `not-directory` | 路径中间某一段存在但不是目录时三个方法都得到 `missing`（`readFile` 在定位之后遇到的按 `INPUT-6` 得到 `changed`）；`not-directory` 只用于最后一段存在且不是目录，`readdir` 报 `ENOTDIR` 时再 `lstat` 一次区分 |
| 2026-12-15 | input | `undecodable` 的顺序；并发替换时 `stat`、`listDirectory` 的 `EINVAL` | 写进 `INPUT-8`：按字节序排列。`EINVAL` 写进 5.14 的已知限制 |
| 2026-12-15 | input | Linux CI（ext4）上 FIFO 复用刚释放的 inode 号：打开后只比 `dev`、`ino` 通过，FIFO 被当成空文件返回（`INPUT-6`） | 打开后的 fstat 不是普通文件、或与打开前 lstat 的 ctime 不同，都得到 `changed`。inode 号被复用且新文件建在同一时间刻内时仍可能发现不了，写进已知限制。macOS 上改写打开所得 FileHandle 的 `stat` 确定地复现 |
| 2026-12-15 | search | 设计稿的分词类别 `L* M* N* P* S* Co` | 实测会切开零宽连接符组成的表情、软连字符、零宽空格、词连接符和 U+180E，违反 `FTS-1`。改为 `L* M* N* P* S* Z* C*`，只以 U+0020 分隔 |
| 2026-12-15 | search | 设计稿的“向量存归一化后的 float32” | 近似重复的向量上，300 次查询有 151 次前 10 名与双精度暴力计算不一致，违反 `VEC-2`。改存原始 float32 与双精度范数，300 次全部一致 |
| 2026-12-15 | search | 矩阵缓存只看 `version` | `drop` 后用同一身份重建，`version` 重新计数，旧矩阵会被误用。登记行加自增的 `serial`，缓存以 `serial` 与 `version` 为键 |
| 2026-12-15 | search | `limit` 不是正整数 | 抛 `RangeError`，与 `prune` 相同。SQLite 把负数 LIMIT 当作不限，会违反 `IDX-4` |
| 2026-12-15 | search | 查询词元是否校验 | 与写入相同，按 `FTS-1` 的规则抛 `TypeError`。含空格的词元加引号后成为短语查询，会违反 `FTS-2`。已写入 `FTS-1` |
| 2026-12-15 | search | 参数校验、就绪检查与空词元的先后 | 先校验参数，再检查就绪；就绪后空词元列表才直接返回空结果 |
| 2026-12-15 | search | `search.text`、`search.vector` 事实的字段含义 | 返回结果记 `OK`（包括 `not-ready`），抛错记 `FAILED`；`dispatched` 为参数有效且已就绪，`waitMs` 为 0，`runMs` 为整个调用。已写入架构 5.5 |
| 2026-12-15 | search | 架构第 7 节列出的 `/fault` | 没有用到，只登记 `node:crypto` |
| 2026-12-15 | search | “同分按 `id` 升序”用哪种次序 | SQLite 的 BINARY 次序，即 Unicode 码点次序，全文与向量一致。已写入 `IDX-5` |
| 2026-12-15 | search | 含孤立代理项或 U+0000 的 `id`、`revision`、词元 | 不转义，在入口拒绝。`id`、`revision` 不是良构的 UTF-16 时 `put`、`remove` 抛 `TypeError`（新增 `IDX-9`）；词元另拒绝 U+0000（`FTS-1`），查询词元同一规则。与 receipts 的 `ONCE-9` 同一机制，规则见 `development.md` 第 2 节 |
| 2026-12-15 | search | 身份的规范化 JSON | 只取接口列出的字段，键按字母序，`fields` 保持调用方次序 |
| 2026-12-15 | search | `verify` 的次序；未登记的索引上 `remove` 与 `verify` | `missing`、`stale` 按 `expected` 的次序，`orphan` 按 `id` 升序；未登记时 `remove` 不做任何事，`verify` 报全部缺失 |
| 2026-12-15 | search | `drop` 收到未登记的 id | 不做任何事，也不拼进 SQL |
| 2026-12-15 | search | 测试缺口：顶层写入不经过 `atomic()`、向量单独 `remove` 不递增 `version`、未登记时 `remove` 不检查、登记表不用 `AUTOINCREMENT`、空词元先于就绪检查、权重 0 当作 1、`orphan` 倒序都发现不了（评审与挑错的变异） | 补测试（`IDX-1`、`IDX-2`、`IDX-3`、`IDX-6`、`IDX-7`、`IDX-8`、`FTS-3`），每条先把实现改坏确认能发现。`IDX-7` 写明 `missing`、`stale` 按 `expected` 的次序，`orphan` 按 `id` 升序 |
| 2026-12-15 | search | 新身份的第一次 `put` 在内层 `atomic()` 回滚，或对已提交的身份在内层先 `drop` 再 `put` 后回滚：同一外层事务之后的 `SAVEPOINT` 与 `COMMIT` 都失败，业务写入全部丢失（评审 p4、挑错 sqlite-vtab-drop-recreate，只用 `node:sqlite` 即可复现，FTS4 同样如此） | 建表后先开关一次空保存点再写入，注释写明 `IDX-3` 与复现。`IDX-3` 补写内层回滚后外层照常写入与提交，测试覆盖两种情形、外层直接提交与三层中间层回滚，断言业务表的行保留 |
| 2026-12-15 | search | 另一线程反复删除并重建索引时，`search`、`list`、`verify` 在语句之间看到不同的结构，抛 `no such table` 或 `vtable constructor failed`（M5 实测 13.3 万次搜索中 1,140 次；挑错 multiproc 中 `list`、`verify` 同样如此） | 三者各自在 `read()`（`SQL-14`）中读取；`IDX-6` 改写为看到某一时刻的完整索引，删去 5.15 的这条已知限制，改记 delete 日志模式下读取期间其他连接的提交会等待。矩阵缓存：调用前连接不在事务中时留下，已在调用方的事务中时不留下 |
| 2026-12-15 | search | 重读向量矩阵时旧矩阵仍被引用，峰值约为矩阵的三倍 | 重读前先放掉旧矩阵，峰值回到约两倍（实测 3.01 倍降到 2.00 倍）；5.15 的已知限制同步改写。矩阵不经公开接口可见，没有单元测试，以探测脚本的测量为准 |
| 2026-12-15 | search | `among` 的方法在搜索途中被调用：全文在读取登记行之后才迭代，迭代器里 `drop` 得到 `no such table`；向量逐行调用 `has`，在 `has` 里删除并重建索引不影响本次结果（挑错 reentry） | `among` 在读取索引之前完整读出一次，只迭代一次，不调用 `has`，之后对它的修改不影响本次搜索；在它的方法里修改同一索引，等同于在搜索之前修改。写进 `IDX-4` |
| 2026-12-15 | search | 会让 SQLite 出错的 `name` 与身份要等到第一次写入或搜索才得到原始错误：`sqlite` 或 `sqlite_` 开头的名字、空的 `fields`、1,000 个以上的字段；重复字段；`dimension` 为 0、`NaN`、`Infinity` 时也能 `use()`，`NaN` 与 `Infinity` 得到同一个 id（评审 p1、挑错 name-reserved、doc-gaps） | 新增 `IDX-10`：在入口校验，`name` 与 `fields` 不合规时抛 `TypeError`，`fields` 为 1 到 999 个互不相同的名字；`dimension` 不是正的安全整数时抛 `RangeError` |
| 2026-12-15 | search | FTS5 把超过 32,768 字节的词元截断，写入与查询都是，前缀相同的不同词元混同（评审 p10、挑错 long-token）；`FTS-1` 的“空白”用 JavaScript 的 `\s`，拒绝了不是空白的 U+FEFF、放过了是空白的 U+0085（挑错 doc-gaps） | `FTS-1`：词元的 UTF-8 编码超过 32,768 字节时抛 `TypeError`，不写入，查询词元同样；空白按 Unicode 的 `White_Space` 属性。上限按调用方给出的词元计算，折叠后变长的字符（如 U+023A）仍可能在折叠后超限被截断，上限随后改为 21,845 字节（见下一行） |
| 2026-12-15 | search | 词元上限 32,768 字节按调用方给出的词元计算，FTS5 截断的却是折叠之后的结果：12,000 个 U+023A 加 `x` 与加 `y`（24,001 字节）实测混同 | 上限改为 21,845 字节，即 32,768 的三分之二：逐个码点实测，折叠后变长的只有 U+023A、U+023E（2 字节变 3 字节），最大 1.5 倍。超过的在入口抛 `TypeError`，删去 5.15 对应的已知限制 |
| 2026-12-15 | search | `weights` 读到继承的属性：字段名与 `Object.prototype` 的成员同名而 `weights` 没有给出时搜索抛 SQLite 的错误；`NaN`、`Infinity`、负数的权重让分数为 0、`null` 或倒序（评审 p1、挑错 weights） | `FTS-3`：只取自有属性（`Object.hasOwn`），取到的值须为有限的非负数，否则抛 `RangeError`，没有自有属性时为 1。有限但极大的权重（1e308）仍让分数溢出为 `null`，上限随后定为 1,000,000（见下一行） |
| 2026-12-15 | search | 有限但极大的权重让 BM25 的中间值溢出，`weights` 取 1e308 时 `score` 为 `null` | 权重上限定为 1,000,000（含），超过时抛 `RangeError`；`FTS-3` 写明 `score` 因此始终是有限数，删去 5.15 对应的已知限制 |
| 2026-12-15 | search | `use()` 的参数与返回的对象是否复制：去掉 `fields` 的复制、去掉全文命中行对象的复制，测试都发现不了（评审 Q3） | 两处复制都保留。`IDX-1` 写明 `use()` 的参数在调用时复制，之后调用方修改原对象不影响索引；新增 `IDX-11`：`search`、`list`、`verify` 返回的对象归调用方所有，调用方修改它们不影响之后的结果。各补一条测试。全文命中行对象不复制时 `IDX-11` 仍成立（`node:sqlite` 每次返回新的行对象，区别只在原型为 `null`），这条变异测不出，待定（2026-12-16 裁定为必须复制，见后） |
| 2026-12-15 | search | `verify` 的 `expected` 中 `id` 重复时，缺失报两次，过期与否可能前后矛盾（挑错 doc-gaps） | 抛 `TypeError`，写进 `IDX-7` |
| 2026-12-15 | search | `VEC-2` 要求前 `limit` 条与双精度暴力计算一致，做不到：数学上同分的向量（同向不同长度）两种计算各差 1 ulp，先后不同（评审 p11、挑错 ties） | `VEC-2` 写明计算方法与误差界：每条 `score` 与暴力计算之差不超过 (d + 2) · 2⁻⁵¹，由舍入误差分析得出、实测最大为该界的 0.20 倍；暴力计算中分数差超过 2ε 的两条先后与之相同，否则不作保证。测试按此断言，实现不变 |
| 2026-12-15 | search | 标准用法第 3 步分开调用 `verify` 与 `markReady`，另一个宿主在两步之间 `drop` 并开始写入时，不完整的索引被标成就绪（挑错 verify-markready-race）；第 4 步“不再使用的身份”没有说由谁判定；每次请求重新 `use()` 会让每次搜索都重读矩阵，文档没有提醒（挑错 use-per-search，5.7 ms 变 31.5 ms） | 改 5.15 标准用法：`verify` 与 `markReady` 放进同一个 `atomic()`；不再使用的身份由宿主判定；`use()` 返回的对象各自缓存矩阵，应长期持有。只改文档，实现不变 |
| 2026-12-16 | search | 全文命中的行对象是否必须复制（评审 Q3 的遗留：不复制时只有原型不同） | 必须复制。公开接口返回普通对象：原型为 `Object.prototype`，只含签名中的字段，归调用方所有。`node:sqlite` 的行对象原型为 `null`，调用它的 `hasOwnProperty`、放进模板字符串、传给 `String()` 都会抛错；这是公开接口统一的要求，不是 AGENTS.md 第 4 条所说的防御性复制。`IDX-11` 写明，测试断言 `search`、`list`、`verify` 返回的每一层对象的原型与自有键，不复制行对象的变异被发现。`docs/development.md` 第 2 节加为通用规则。已在 main 上的 receipts 返回的都是新建的对象，不需要改 |
| 2026-12-16 | sqlite | 普通对象的规则是否也管 `/sqlite` 的 `Statement`：`get()`、`all()` 原样返回 node:sqlite 的行对象，原型为 `null` | 不管，保留行对象，不复制。行对象的键是调用方 SQL 的列名，是任意数据；原型为 `null`，`constructor`、`hasOwnProperty`、`__proto__` 这样的列名才不会与 `Object.prototype` 上的名字冲突，这也是 node:sqlite 这样设计的原因（逐个赋值复制时 `__proto__` 列会丢失）。`SQL-4` 写明并补一条测试；`docs/development.md` 的规则改为只管字段由签名规定的返回对象，其他模块不得把这种行对象直接交给调用方 |
| 2026-12-15 | journal | `S`、`E` 的类型；入口参数不合法 | `S`、`E` 限定为 JSON 值，只做类型导入，复用 /receipts 的 `JsonValue`。`key`、`host` 不是非空的良构字符串抛 `TypeError`，`maxEvents`、`limit` 不是正的安全整数、`after` 不是非负安全整数抛 `RangeError`，新增 `JRN-14`。孤立代理项会被 node:sqlite 换成 U+FFFD，不同的键落到同一条记录上 |
| 2026-12-15 | journal | 事务、只读连接与关闭 | 写入都在 `atomic()` 中，一次调用的多条读取在 `read()` 中（`SQL-14`）。只读连接上 `create()`、`takeOver()` 抛 `TypeError`，`prune()` 同样（实现时补充：只读连接没有存活标记，也不能删除）；`close()` 不关闭宿主的连接。改写 `JRN-11`、`JRN-13` |
| 2026-12-15 | journal | 设计第 4 节“以零等待尝试取得独占事务”判活 | 改为只读、零等待读取锁文件，只取共享锁（`JRN-6`）。实测（macOS）4 个进程各对同一个已退出实例判活 2000 次，独占方式各有 1681～1718 次误判为存活，共享方式为 0 |
| 2026-12-15 | journal | 锁文件的日志模式与删除 | 锁连接用 `journal_mode = MEMORY`：默认模式会留下 512 字节的 `-journal` 文件。设计写的“判活时删除残留锁文件”改为 `takeOver()` 成功时删除原实例的文件、`close()` 删除自己的，`isOwnerAlive()` 不删除：它对只读连接同样可用，记录可能由调用方传入 |
| 2026-12-15 | journal | 锁目录的路径 | 打开时 `path.resolve` 为绝对路径，按文件路径解释，与 `SQL-1` 相同；node:sqlite 只把 `file:` 开头的字符串当作 URI，不需要 `node:url`。只为可写实例创建目录，先建表再建锁文件，建表得到 `BUSY` 时不留锁 |
| 2026-12-15 | journal | 设计没写到的数据规则 | `version` 从 1 开始，`stale` 不加；接管只改变 `instance`、`epoch`；`list()` 从新到旧；`prune()` 按结束那次提交的 `updatedAt` 从早到晚；已存在的键（含已结束）`create()` 抛唯一约束错误 2067。持有者绑定自增 `id` 与代次，清理后用同一个键重建的是新记录，旧持有者得到 `stale`，读取方旧游标不晚于新的最新序号时不会 `reset`（写入已知限制）（裁定修改：持有者改为绑定租约，见下方） |
| 2026-12-15 | journal | 计划验收“原持有者恢复后的写入得到 `stale`” | 被 SIGKILL 的进程不会恢复。改用 SIGSTOP 暂停持有者、外部删除它的锁文件（已知限制中的情形）、接管、SIGCONT，原持有者提交得到 `stale`（`JRN-2`）；SIGKILL 后接管由 `JRN-5` 的四进程竞争覆盖 |
| 2026-12-15 | journal | 是否新增 `Fact.op` | 不新增。设计的接口没有 `onFact`；写入经宿主的连接，由 `sqlite.atomic` 上报，读取按 `SQL-14` 不上报 |
| 2026-12-15 | journal | Linux 上文件锁判活是否与 macOS 一致（M3 停止条件） | 本机只有 macOS，判活与接管的测试写成两个平台都能运行，Linux 结果以推送后的 CI 为准 |
| 2026-12-16 | journal | 取得所在的事务回滚后，留下的持有者仍能提交：回滚的插入不占用 `id`，下一条新记录复用同一个 `id` 与代次；回滚的接管让另一实例随后得到相同代次（评审 D1，挑错 01、02） | 每次取得（`create`、`takeOver`）写入随机租约，提交条件为 `id`、租约与未结束；`epoch` 保留给读取方。改写 `JRN-2`：回滚后留下的持有者得到 `stale`，同一实例重新取得也一样。不再需要 `id` 不复用，去掉 `AUTOINCREMENT`。p1b、p5 转成测试 |
| 2026-12-16 | journal | 锁目录对判活方不可检索时，`existsSync` 把 `EACCES` 当作不存在，存活的实例被判为已退出并被接管（评审 D2、p3，挑错 06） | 只有 `stat` 得到 `ENOENT` 才判为已退出，其余错误原样抛出，`takeOver()` 随之不改写记录；改正 5.16“读不到即存活”的措辞。补测试：锁目录无权检索时判活与接管抛 `EACCES`，锁文件不可读时抛错误码 14，不是 SQLite 库时抛错误码 26（评审改坏 M16、M17） |
| 2026-12-16 | journal | 在外层 `atomic()` 中 `openJournal`，外层回滚后表消失、journal 不可用（挑错 08） | 新增 `JRN-15`：可写连接已在事务中时 `openJournal` 抛 `TypeError`，不建表、不建锁文件；只读连接不受限制 |
| 2026-12-16 | journal | `lockDirectory: ''` 落到当前工作目录；锁目录过长时建表、建目录之后才在 SQLite 打开锁文件时失败；`prune({ finishedBefore: NaN })` 什么都不删也不报错（评审、挑错） | `JRN-14` 增加三条入口检查：`lockDirectory` 为空串抛 `TypeError`；锁文件绝对路径超过 504 字节、`finishedBefore` 不是有限数抛 `RangeError`，都在任何写入之前。上限是 504 而不是 512：`sqlite/sqlite@version-3.54.1:src/os_unix.c:180` 把 `MAX_PATHNAME` 定为 512，`sqlite/sqlite@version-3.54.1:src/pager.c:4864` 在 `nPathname+8 > mxPathname` 时返回 `SQLITE_CANTOPEN`，8 字节留给 `-journal` 后缀；实测 504 字节能打开，505 字节不能。SQLite 比较的是展开符号链接后的路径，入口检查用调用方给的路径，两个方向的差别写进 5.16 的已知限制 |
| 2026-12-16 | journal | 改坏实验中没有测试发现的改动：评审 M51（本进程用普通文件接口打开再关闭锁文件）、M38（close 不关锁连接）、M25（`more` 改为本页已满）、M11（接管拆成两个事务，原竞争测试只有一轮，时有时无）；挑错 M7（`prune` 不在 `atomic()` 中）、M37（判活删除锁文件）、M31（判活不关探测连接）、M22b（判活取独占锁） | 补测试：持有者所在进程自己判活后另一个进程判活仍为存活；反复打开、判活、关闭后描述符数不增长；恰好剩 `limit` 条时 `more` 为假；30 条记录逐条四进程同时接管；四种写入等写锁超时得到 `BUSY` 且不写入；判活不删除锁文件；另一连接持有共享锁时判活仍得到已退出。M16、M17 随 D2 的测试补上 |
| 2026-12-16 | journal | 公开接口返回什么样的对象（裁定者新增，M5 同样执行） | 新增 `JRN-16`：返回的记录、事件页、事件、持有者与 `commit()`、`takeOver()` 的结果都是原型为 `Object.prototype`、只含签名字段的普通对象，列表是普通数组；`node:sqlite` 的行对象原型为 `null`，不直接返回。实现已满足，补测试断言原型与字段集合 |
| 2026-12-16 | sqlite | 等待写锁的连接在另一连接不停提交时等满 `busyTimeoutMs` 得到 `BUSY`（M3 实现时 JRN-8 并发测试偶发失败）；只读连接读取 WAL 库时建出 `-wal`、`-shm`，库所在目录只读时读取抛 1544（挑错 09、25） | 都是 SQLite 自身的行为，不改实现，写进 5.10 已知限制。`JRN-11` 措辞限定为 journal 不建表、不建锁文件，并指向 5.10 |
| 2026-12-16 | journal | 锁目录在运行中变为不可写时，`close()` 以 `EACCES` 拒绝，锁已释放、锁文件留下（挑错 12） | 行为如实保留，`JRN-13` 写明先关闭锁连接、释放存活标记，再删除锁文件；删除失败以该错误拒绝，此时存活标记已经释放。补测试 |
| 2026-12-16 | journal | 5.16 没写清楚的行为（评审裁定 4） | 写明：事件页 `more`、`floor`、`head` 的含义与从 `floor - 1` 续读；`takeOver()` 结果的判定次序；读取等锁超时原样抛 SQLite 忙错误、写入得到 `BUSY`；`OUTCOME_UNKNOWN` 时用 `get().version` 或 `holding()` 确认；`openJournal` 总要取一次写锁；读取其他宿主种类的记录时 `S`、`E` 只是调用方的断言；各宿主锁目录不一致的后果 |
| 2026-12-16 | journal | 持有者所在的进程用普通文件接口打开再关闭自己的锁文件，POSIX 锁随之全部释放，另一进程把存活实例判为已退出并接管（挑错 05） | 不改锁机制：Node 自带的 SQLite 只在 macOS 上提供 `unix-flock`。写进 5.16 已知限制，用法要求锁目录不得放在宿主会读取、复制或用 `/input` 扫描的目录中；被误接管的实例之后得到 `stale`，数据不会损坏 |
| 2026-12-16 | journal | 时钟回拨、关闭次序（挑错裁定 12）；清理后复用键、被强制终止的实例留下锁文件（实现者提出的问题） | 写进 5.16 已知限制：时钟回拨时 `updatedAt` 可能小于 `createdAt`、事件 `at` 不单调、`prune()` 次序与真实结束次序不同；宿主先关闭 journal 再关闭连接；键不应在清理后复用；不扫描目录清理锁文件及其原因。计划 M3 的验收改为用 SIGSTOP 加外部删除锁文件模拟判活失误 |
| 2026-12-16 | 仓库 | LICENSE 的版权人 | 用户指定为作者本人的姓名。它与本机用户名相同，所以 `scripts/privacy.mjs` 对 `LICENSE` 不查用户名，其他规则照常 |
| 2026-12-16 | language | `WikiRecipe` 的 5 条（ALB-338～342）怎样计 | 按语料规则记命中，单独计数（调用名与目标名不同，按目标行上同名的声明对齐） |
| 2026-12-16 | language | 指向重载签名算不算命中 | 记命中，单独计数（230 条）；另给只算实现体的数字（命中 594）。TypeScript 对重载调用只给出解析出的重载签名，适配器原样输出，不补实现体，写入 5.17 |
| 2026-12-16 | language | 是否为 Core、Agent 快照生成 `dist/` | 不生成。ALB-319、ALB-329 记缺失，原因是跨包导入在快照中没有声明。验收结果见 `design/language.md` 第 7 节 |
| 2026-12-16 | language | `Occurrence.span` 取什么范围 | 工具解析的名字：调用与构造为被调名字，导入为模块说明符，基类为类型名。写入 `Span` 的注释与 `LANG-5` |
| 2026-12-16 | language | 宿主内存的验收看哪个数（原记录只给了连续五次的波动） | 首次分析（新宿主、冷子进程）的 RSS 增量不超过 100 MB；同一适配器连续分析 10 次，逐次记录增量，不随次数增长。`close()` 后堆回到基线、RSS 不回落，是 V8 与 malloc 没有归还。数字见 `design/language.md` 第 7 节 |
| 2026-12-16 | language | 返回的对象归谁所有，同一结果内的数组能否共用（实现中各文件的 `coverage[].roles` 是同一个数组） | `LANG-11` 补写：每次 `analyze()`、`probe()` 返回调用方拥有的新对象，修改它们不影响以后的结果；`analyze()` 结果内的数组可以共用，类型为 `readonly`，不为此复制 |
| 2026-12-16 | language | 没有 `read` 授权时 `probe()` 给什么 | 认可实现：`missing` 记 `variant-mismatch`，`needs` 为 `read` |
| 2026-12-16 | language | `readRoots` 在 root 之外时，`reads` 的路径怎样写 | 认可实现：相对 root，以 `../` 开头 |
| 2026-12-16 | language | 工具给出的目标一部分在输入之外时，只留输入内的目标、不作标记 | `targets` 只含输入内的目标，同时带 `unresolved: 'outside-input'`；`LANG-4` 写明非空 `targets` 带 `unresolved` 的含义 |
| 2026-12-16 | language | 子进程崩溃、读取时内容已变的结果与正常结果身份相同（原 5.17 已知限制：宿主不应缓存） | `LANG-6` 不留例外：身份计入各文件的缺口（`path` 与 `gap`，按路径排序），删去这条已知限制。计入全部缺口而不只这两种：Apple 适配器的 `index-stale` 取决于文件时间，不在摘要中；其余缺口由输入决定，计入无害 |
| 2026-12-16 | language | `scope` 之外文件的声明是否输出 | 不输出。`LANG-3`、`LANG-4` 写明：出现的 `targets` 可以指向结果中没有的声明 |
| 2026-12-16 | language | 用 TypeScript 未公开的 `ts.matchFiles` 求 `include`、`exclude` | 认可；升级 `typescript` 时须确认它仍在（5.17 已知限制、`design/language.md` 第 6 节） |
| 2026-12-16 | language | 验收的输入怎样取 | 认可实现的取法，写进验收记录（`design/language.md` 第 7 节） |
| 2026-12-16 | language | 行为修正没有改版本号时身份不变 | 身份计入适配器自身运行代码的摘要（本包 `dist` 下各 `.js` 文件），创建适配器时计算一次，写入 `LANG-6`（裁定修改：扩大到传递导入的本仓库模块，见下方） |
| 2026-12-16 | language | 契约测试的标题用中文还是英文 | 中文，与仓库其余模块一致 |
| 2026-12-16 | language | 接收者类型中的模块类型写成 root 下的绝对路径，结果随 root 的位置变化（评审 p01、p01b；Core 快照 220 处） | `LANG-6` 补写：结果不随 root 的位置变化，不含 root 与 readRoots 的绝对路径。裁定的写法是 `typeToString(type, 出现所在的节点, flags)`；实施时实测这样 Core 快照仍有 27 处、Alembic 2 处，且名字会加上限定。实现改用 `typeToTypeNode` 未公开的第 4 个参数（内部标志 `DoNotIncludeSymbolChain`），在出现的位置生成，模块写成相对出现位置的导入路径，四仓为 0；写进 5.17 已知限制。复核：有条件认可，条件是去掉这个参数时有测试失败（实测两条失败），注释写明它在 typescript 5.9.3 中是内部枚举 `InternalNodeBuilderFlags.DoNotIncludeSymbolChain`（4）；名字加限定只在公开写法下出现 |
| 2026-12-16 | language | 结果随 `files`、`scope` 的顺序变化（评审 p02、p03） | 复制输入时按路径排序 `files` 与 `scope`，子进程按这个顺序遍历，`targets` 按键排序；`LANG-6` 写明与顺序无关。只分析 `scope` 时联合成员的写法顺序可能与全量分析不同，写进 5.17 已知限制 |
| 2026-12-16 | language | 调用之后修改输入会影响正在进行的分析 | 调用时复制输入（`LANG-6`） |
| 2026-12-16 | language | 摘要的写法与 `/input` 不同，照搬 `/input` 的摘要时每个文件都记 `input-changed`（评审 p09） | `FileDigest` 的字段改为 `digest`，与 `/input` 同为 `sha256:` 加 64 位小写十六进制；`Toolchain.digest` 同；写法不对抛 `TypeError` |
| 2026-12-16 | language | 拒绝或 `close()` 兑现时子进程可能还没退出（评审改坏实验 abort-no-wait、close-no-wait 存活） | 子进程退出后才移出集合；`LANG-8`、`LANG-9` 写明兑现时本适配器启动的子进程都已退出；契约套件按进程号检查，`ESRCH` 才算退出 |
| 2026-12-16 | language | 同一轮里先 `close()` 再取消时得到 `CLOSED` 而不是取消的原因 | 取消优先：signal 已触发时一律以 `signal.reason` 拒绝（`LANG-8`） |
| 2026-12-16 | language | 子进程无法启动（`EMFILE`）时以 `TypeError` 拒绝 | 以启动的错误原样拒绝 |
| 2026-12-16 | language | 宿主被杀后正在分析的子进程还要运行数秒 | 子进程在读文件的回调里与文件之间查看 `process.ppid`，变了立即退出；Core 上宿主被 SIGKILL 后子进程 13 至 106 ms 内退出（不检查时 1.9 至 4.1 秒）。写进 5.17 |
| 2026-12-16 | language | `files` 之外的 FIFO 使子进程永远阻塞（挑错） | `files` 之外的文件以 `O_NONBLOCK` 打开、`fstat` 之后再读，只读普通文件，其余视为不存在；tsconfig 因此记 `variant-mismatch`。写进 5.17 |
| 2026-12-16 | language | 路径含 NUL 或不是良构字符串、`scope` 有重复时不报输入错误 | 抛 `TypeError`；读不到、不是普通文件或内容与摘要不符都记 `input-changed`（`LANG-5`） |
| 2026-12-16 | language | 行列的定义（单独的 CR、U+2028、BOM、无效的 UTF-8） | `LANG-5` 写明：只有 LF 是换行（CRLF 的 CR 属于换行），开头的 BOM 不计，文件按 UTF-8 解码、无效字节换成 U+FFFD；TypeScript 适配器自己计算行列 |
| 2026-12-16 | language | 下标不是字面量的调用给出了目标 | 按 5.17 原文：`targets` 为空，记 `no-target` |
| 2026-12-16 | language | 递归遍历在长表达式上栈溢出；遍历失败的文件留下按需声明 | 遍历用显式的栈；按需声明遍历成功后才并入；5.17 写明 `targets` 可以指向结果中没有的声明的三种情形；不输出记录的文件中的目标照常有键、不记 `outside-input`；TypeScript 自身在极深嵌套上的溢出深度写进已知限制 |
| 2026-12-16 | language | 没有返回类型时 `signature` 止于参数后注释里的右括号 | 用右括号记号的结束位置 |
| 2026-12-16 | language | 名字含 `~`、`.`、`#` 等字符时键与重载、嵌套的键相同 | 名字中的 `%`、`#`、`.`、`~`、`@` 写成 `%25`、`%23`、`%2E`、`%7E`、`%40`，孤立代理项写成 `%uD800` 的形式；路径中的 `%`、`#` 同样转义。键的写法移到 5.17 的公共部分，`lang-apple` 同样适用 |
| 2026-12-16 | language | `export =` 导出的实体 `exported` 为假 | 算导出 |
| 2026-12-16 | language | 经 readRoots 中的工作区链接到达 `files` 中的文件时读不到（评审 O2） | 按 `files` 中的那个文件对待：用核对过摘要的内容，不记入 `reads`；monorepo 的跨包关系由此可用 |
| 2026-12-16 | language | root 下有一个没有权限的目录时整个 `probe()` 失败 | 跳过 `EACCES`、`EPERM` 的目录，其他错误原样抛出：分析同样读不了其中的文件，跳过不会丢掉可用的变体。写进 5.17 |
| 2026-12-16 | language | 空闲子进程被外部终止、tsconfig 的 `references`、构造的目标、子进程的资源与宿主要求没有写明 | 只改文档（5.17）：前者全部记 `tool-failed`；`references` 被忽略；构造的目标可能是基类的构造函数；子进程的堆与栈用 Node 默认值；宿主必须是 Node 本身，Electron、VS Code 扩展宿主、Node SEA 在 M7 改接时按宿主确认 |
| 2026-12-16 | language | 运行代码的摘要不含子进程加载的其他包（`/input` 的实现） | 扩大到本包 `dist` 下各 `.js` 文件经相对路径与 `@alembic` 包名传递导入的模块；只取内容摘要并排序，与安装位置无关（`LANG-6`、5.17）。同时认可：`LANG-6` 保留 `scope` 与固定顺序；契约套件对 subject 的两项新要求；多次启动子进程的测试时限 60 秒 |
| 2026-12-16 | language | 评审中存活的改坏实验 | 补测试（角色、`declare` 的 `body`、`extends` 出错、越界读取、遍历失败、语法树缓存与编译设置）；移到当前代码后，除只影响内存的 ast-cache-not-pruned 外都被杀 |
| 2026-12-16 | language | 子进程的回复是否校验 | 不校验：子进程是本包自己的代码（AGENTS.md 第 3 条） |
| 2026-12-16 | language | 常驻子进程上每次分析都在退出 Promise 上留下回调，宿主内存随分析次数增长（验收重测时发现） | 认可修正：每个子进程只登记一次退出处理，分析结束时清掉 |
| 2026-12-16 | language | `name` 中可能有孤立代理项（键已按上面转义） | `name` 与 `receiver` 必须是良构字符串，孤立代理项换成 U+FFFD（`toWellFormed()`）；需要区分原样的名字时用键；`signature` 与位置来自解码后的文字，不必处理。写进 5.17 共用部分，`lang-apple` 同样遵守 |
| 2026-12-16 | language | tsconfig 的 `extends` 链极深时全部文件记 `tool-failed`、`reads` 为空 | TypeScript 自身溢出，写进 5.17 已知限制，注明实测层数 |
| 2026-12-16 | language | `lang-apple` 的变体怎样表示 | `{ indexStore, target, configuration }`：`indexStore` 是 DataStore 的绝对路径，不在 `readRoots` 内时 `TypeError`；`target` 是去掉系统版本的三元组，`macosx` 视为 `macos`，保留环境段；`configuration` 是输出路径中 `<工程>.build` 之后的一段。删去 `outputPrefix?` |
| 2026-12-16 | language | `lang-apple` 的读取程序怎样实现 | C 程序，手写 libIndexStore 的声明，运行时 `dlopen` 工具链指向的动态库，构建时不链接 Xcode 路径。`npm run build` 只在 macOS 上用 `xcrun clang` 编译，产物不签入、随包发布。每次分析启动一次，只读打开索引，不调用清理、监听等写入或常驻的接口 |
| 2026-12-16 | language | `lang-apple` 的探测分级 | `read`：开发者目录、工具链与版本、默认派生目录中 `WorkspacePath` 在 `root` 内的索引库；`tool`：运行读取程序列出变体。没有 `tool` 时 `missing` 为 `variant-mismatch`、`needs: 'tool'`。自定义派生目录位置首版不支持 |
| 2026-12-16 | language | `lang-apple` 怎样选择单元与判断过期 | 只用与变体匹配、主文件在 `files` 中的单元；没有记 `index-missing`，多个记 `variant-mismatch`；头文件取匹配单元依赖中的记录，不同记录记 `variant-mismatch`；单元比源文件旧或名字核对不符记 `index-stale`；列由 UTF-8 字节换算为 UTF-16 |
| 2026-12-16 | language | `lang-apple` 的 `reads`、身份、目标与语言 | `reads` 是读到的单元与记录，路径相对 `root`；身份按新的 `LANG-6`；目标为 USR 在 `files` 中的声明的键，全在外时 `outside-input`；`.swift`、`.m`、`.h` 输出记录，`.mm`、C、C++ 记 `unsupported-language`；键的形状与 lang-typescript 一致，`exported`、`signature` 不给 |
| 2026-12-17 | language、process | CI 在 Linux 上发现：子进程在建好管道之后、exec 之前因描述符耗尽失败时，Node 对 `EMFILE` 提前返回，不关闭管道的宿主一端，EMFILE 测试按数量放回描述符时抛错 | 是 Node 的行为，这些句柄经公开接口拿不到，不绕过：写进 5.12、5.17 已知限制；测试每轮之后重新占满描述符，子宿主失败时给出标准错误 |
| 2026-12-17 | language | 契约套件要求项目复制到别处后结果与原来完全相同；读取编译索引的适配器做不到：编译器生成的单元含项目的绝对路径，复制后重新生成的索引是不同的 `reads`，身份随之不同（M6b 实施时发现，声明、出现与覆盖都相同） | 改为通用规则，不按适配器区分：经符号链接到达时结果完全相同；复制到别处时除 `reads` 与 `identity` 外相同，`reads` 相同则 `identity` 相同（`reads` 按路径加摘要的数组比较）；两种情形都不含各自的 root、readRoots 及其真实路径。`LANG-6` 与 `contract.json` 同步改写。lang-typescript 在副本中的 `reads` 相同，仍是完整比较 |
| 2026-12-17 | language | 契约套件要求 `sites.partial`（工具给出的目标一部分在 `files` 之外），lang-apple 只读 `files` 中文件的记录，看不到 `files` 之外同一 USR 的声明 | 套件中 `sites.partial` 改为可选，适配器看不到时省略，lang-typescript 继续提供。lang-apple 保留现有约定（`targets` 非空时不带 `outside-input`），5.17 写准原因，测试固定。不改为读匹配单元在 `files` 之外的非系统记录：第三方头文件多的工程每次分析可能多读上千条记录，没有实测；收益只是 C 与 Objective-C 跨头文件重复声明时多一个标记。实测 Swift 生成的 `-Swift.h` 的记录中没有 `@objc` 类与成员的声明，Objective-C 经它的引用与 Swift 的声明是同一个 USR，所以它不作为约定中的例子 |

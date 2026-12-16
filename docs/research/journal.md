# foundation-node/journal 需求输入

> 调研材料，其中的阶段编号是旧编号。接口与契约以 `docs/design/journal.md` 为准，阶段以 `docs/plan.md` 为准。

2026-12-15 · 盘点五仓中任务记录、过程事件、会话与恢复的真实用法，作为 M4 的需求输入。本文只写需求，不设计接口，接口由架构侧确定。

基线提交：Alembic@a4c5919、AlembicCore@949c76d、AlembicAgent@83c1f4d、AlembicPlugin@2d5e8e1、AlembicDashboard@991f680。下文引用省略提交号，行号均以这些提交为准。“消费者”只统计 src、lib、bin 下的代码，不含测试。

## 1 现状盘点

### 任务记录

| 动作 | 谁 | 位置 |
|---|---|---|
| 创建（daemon） | 主仓 `createDaemonJob`，经 HTTP `POST /jobs/bootstrap|rescan` 或 Dashboard 操作触发 | Alembic:lib/daemon/jobs/DaemonJobRunner.ts:62；lib/http/routes/jobs.ts:289、314；lib/tools/adapters/DashboardOperations.ts:200、256 |
| 创建（插件） | `PluginJobStore.create`，任务在一次 MCP 调用内同步执行 | AlembicPlugin:lib/host-runtime/jobs/PluginJobStore.ts:46；lib/host-runtime/mcp/HostMcpServer.ts:818-866 |
| 更新 | `markRunning`、`complete`、`fail`、`cancel`，都是先读再写，没有锁 | AlembicCore:src/daemon/JobStore.ts:154-248；PluginJobStore.ts:112-145 |
| 存储 | 两个宿主写同一个 `<runtimeDir>/jobs/<id>.json`，用临时文件加 rename 写入 | JobStore.ts:264-270；PluginJobStore.ts:147-153 |
| 列举 | 主仓 GET /jobs、项目运行状态汇总；插件 `readJob`、`KnowledgeState` | jobs.ts:175；Alembic:lib/daemon/runtime/ProjectRuntimeControl.ts:876；HostMcpServer.ts:871；AlembicPlugin:lib/service/knowledge/KnowledgeState.ts:333 |
| 重启与关闭 | daemon 启动和关闭时把目录内**所有**活动任务标为失败，包括插件的任务 | Alembic:bin/daemon-server.ts:94、203 → DaemonJobRunner.ts:572 → JobStore.ts:201 |
| 清理 | 插件 cleanup 递归删除整个 jobs 目录 | HostMcpServer.ts:729、751 |

插件没有任何重启或关闭收尾。进程退出后，记录会一直停在 running。插件的 MCP 工具有软超时：重档 600 s，到时后底层工作被放弃（HostMcpServer.ts:74-75、304）。

### 过程事件与展示快照

- 事件只保存在 daemon 内存中，每个任务最多 240 条，全局最多 2400 条，超出后丢掉最旧的（Alembic:lib/daemon/observability/JobProcessEventRecorder.ts:14-15、72-74、168-170、227-259）。每个任务的序号从 1 开始递增，事件 ID 是 `${jobId}_process_NNNN`（同文件 217-225、269-272）。daemon 重启后，事件、序号和 ID 都会从头再来。
- 写入顺序是：先写任务 JSON，再记内存事件，再刷新快照。三步分开执行，任何一步失败都不会撤销前面的步骤（DaemonJobRunner.ts:211-242、258-281）。记录事件的辅助函数会吞掉所有异常（Alembic:lib/daemon/jobs/DaemonJobWorkflowHelpers.ts:85-97）。
- 重启和关闭时把任务标为失败，既不记录事件，也不刷新快照（DaemonJobRunner.ts:572-591），快照会一直保留旧状态。
- 展示快照存放在 `<dataRoot>/.asd/job-display-snapshots/<jobId>/snapshot.json`，每来一个事件就整文件重写一次，而且直接写原文件，不经过临时文件和 rename（Alembic:lib/daemon/observability/JobDisplaySnapshotStore.ts:104-110）。快照包含隐藏事件（同文件 92-96）。
- Dashboard 续读：首次加载不带游标；之后用本地缓存中最大的 `sequence` 作为 `afterSequence`；断线重连时重新拉取；任务进行中每 5 s 轮询一次（AlembicDashboard:src/hooks/useJobProcessEvents.ts:82-100、151-168）。本地缓存最多 40 个任务、每个任务 120 条事件、保留 6 小时（AlembicDashboard:src/utils/JobProcessEvents.ts:4-6），按 `eventId` 合并。服务端返回的 `nextSequence` 没有被使用。**daemon 重启后，缓存里的游标比服务端现有的所有序号都大，Dashboard 再也拉不到新事件；而重新出现的同名事件 ID 会覆盖缓存中的旧事件。**
- 实时推送：socket.io 的 `job:process-event` 发到 `notifications` 房间，所有客户端都会收到所有任务的事件（Alembic:lib/infrastructure/realtime/RealtimeService.ts:139-144）。
- 插件和 Agent 都不记录、也不读取过程事件。

### 会话与恢复

- bootstrap 会话只存在于 `GenerateTaskManager` 的内存中，同一时间只有一个。启动新会话会中止旧会话（Alembic:lib/recipe-pipeline/generate/runtime/GenerateTaskManager.ts:230、262-267）。daemon 重启后会话丢失。
- 任务与会话的关联：执行中把会话 ID 写入 `job.bootstrapSessionId`，会话完成时把结果写入 `result.finalSession`（DaemonJobRunner.ts:169-208、935-1036）。查询时，没有会话 ID 的运行中任务按时间和当前会话匹配（jobs.ts:519-540）。取消任务时按会话 ID 匹配当前会话（DaemonJobRunner.ts:352-381）。
- 增量 bootstrap 的“恢复会话记忆”路径实际不会执行：`restoredEpisodic` 在所有赋值处都是 `null`（Alembic:lib/project-facts/ProjectContextWorkflowFacts.ts:832、854、865），所以 RuntimeInitializer.ts:92、129-130 的恢复分支永远不会走到。
- Agent 的检查点文件链已经删除（AlembicAgent:src/agent/memory/SessionStore.ts:20、698）。Agent 自己的落盘使用临时文件加 rename（src/agent/context/ConversationStore.ts:500-501）。

### 实际被读取的字段

- **任务记录。** Dashboard 读取：`id`、`status`、`kind`、`source`、`request`、`result`、`error`、`projectId`、`bootstrapSessionId`、`createdAt`、`updatedAt`、`startedAt`、`completedAt`。插件 `OnboardingContract` 读取：`channelId`、`createdByTool`（AlembicPlugin:lib/host-runtime/status/OnboardingContract.ts:255-256）。主仓状态汇总读取：`id`、`status`、`updatedAt`。
- **事件。** Dashboard 读取：`eventId`、`jobId`、`sequence`、`kind`、`title`、`summary`、`content`、`metadata`、`phase`、`severity`、`artifactRefs`、`dimensionId`、`targetName`、`timestamp`。

## 2 技术保证与业务规则的划分

**技术保证（journal 负责）**：记录归属、持有者代次与接管、条件写入、状态与事件同事务、可续读游标、有界保留与清理、原子落盘、只读打开不产生副作用。

**业务规则（留在 Core 或宿主）**：任务种类与状态集合、状态迁移表（JobStore.ts:77-83）、进度与摘要文案、会话匹配规则、事件可见性与开发者视图、展示快照的组成、哪些事件是 transient（AlembicCore:src/daemon/JobProcessEventContracts.ts:279-287）、Dashboard 本地缓存策略。journal 只负责执行“只写入预期版本”这类条件，不知道 queued、running 的含义。

## 3 需求

每条需求后面依次是依据和验收场景。

**J1 归属**
- 需求：每条记录有唯一的持有者身份，只有持有者能修改或收尾它。其他进程可以读取，但写入会被拒绝，并被告知“不归你管”。
- 依据：两个宿主共用同一目录，daemon 重启会把插件任务标为失败，主仓的取消请求能改插件任务（JobStore.ts:201；jobs.ts:440）。
- 验收：daemon 与插件各有一个运行中的任务。daemon 执行“收尾我的活动任务”后，插件任务的记录和事件逐字节不变；插件随后写入完成状态成功。

**J2 持有者代次与接管**
- 需求：持有者失效能被可靠判定，不依赖进程号。新持有者接管时代次加一。旧代次之后的任何写入都被拒绝，即使它晚到。
- 依据：插件进程退出后记录永远停在 running（PluginJobStore 没有收尾路径）。进程号会被复用，跨容器时也没有意义。
- 验收：进程 A 持有任务后被 SIGKILL，进程 B 接管并写入失败状态，然后用 A 的旧代次提交完成状态，结果被拒绝，记录保持 B 写入的状态。

**J3 条件写入**
- 需求：写入时携带预期版本，版本不符就拒绝，并返回当前版本。同一个键在多个进程并发写入时，最终只有一次成功。
- 依据：`update` 先读再写，没有锁（JobStore.ts:222-247）。调研实验中，两个进程交错执行时 16/16 次覆盖了对方已经落盘的终态（见 AlembicFoundation-五仓实验明细.md 第 1 节实验 B）。
- 验收：四个进程同时把同一条 running 记录改为不同的终态，恰好一个成功，其余三个得到版本冲突，最终记录与成功的那次一致。

**J4 状态与事件同事务**
- 需求：状态变化和对应的事件一起提交，要么都可见，要么都不可见。收尾（中断、关闭）也必须产生事件。
- 依据：三步分开写，事件只在内存中，中断时没有事件（DaemonJobRunner.ts:211-242、572-591）。
- 验收：在“写状态”和“写事件”之间注入进程退出，重新打开后，要么状态与事件都是新的，要么都是旧的。中断收尾后，读取事件流能看到对应的中断事件。

**J5 可续读游标**
- 需求：事件序号持久化并单调递增，重启后不回退。游标失效（数据被裁剪、记录被重建）时，读取方会得到明确的“游标失效”结果，而不是一个空列表。
- 依据：重启后序号从 1 开始，事件 ID 重复；Dashboard 的游标因此卡住（JobProcessEventRecorder.ts:217-225、269-272；useJobProcessEvents.ts:100）。
- 验收：写入 10 条事件，读取方记下游标 10，然后重启进程再写 1 条，用游标 10 读取恰好得到第 11 条。另一个场景：用一个早于保留下限的游标读取，得到“游标失效”，而不是空列表。

**J6 有界保留与清理**
- 需求：事件保留数量有上限，超出时裁剪最旧的事件，并能报告当前保留的最小序号。清理只删除调用方自己持有的终态记录，不能删除别人的记录或整个存储。
- 依据：现在用 240/2400 条在内存中裁剪；插件 cleanup 直接删除整个目录（JobProcessEventRecorder.ts:14-15；HostMcpServer.ts:751）。
- 验收：某任务写入 300 条事件、上限为 240 时，最小序号为 61，用游标 0 读取得到“游标失效”。插件执行清理后，daemon 的记录和事件仍在。

**J7 原子落盘与损坏可见**
- 需求：任何一次提交在进程崩溃后要么完整可见，要么完全不可见。存储损坏时报错，而不是当作不存在。
- 依据：快照直接写原文件（JobDisplaySnapshotStore.ts:104-110）；JobStore 遇到解析失败返回 null，列举时被静默跳过（JobStore.ts:131-136、146-147）。
- 验收：在提交前后分别 SIGKILL 写入进程，重新打开后分别读到完整的旧状态和完整的新状态，完整性检查通过。人为截断存储文件后，打开时报告损坏。

**J8 只读打开不产生副作用**
- 需求：以只读方式打开时，不创建目录或文件，也不做迁移。
- 依据：插件要求读取时不能在用户仓库里留下 `.asd/jobs` 目录（PluginJobStore.ts:41），而 Core JobStore 的构造函数会创建目录（JobStore.ts:97）。
- 验收：对一个不存在的存储路径只读打开并列举，得到空结果，路径仍然不存在。

**J9 关闭**
- 需求：持有者关闭时，能在一次提交内把自己仍处于活动状态的记录全部收尾，并写入相应事件。重复调用关闭是幂等的。
- 依据：daemon 关闭时有收尾（daemon-server.ts:203），插件没有。
- 验收：持有 3 个活动任务的进程调用两次关闭，3 条记录各自恰好有一个关闭事件，其他持有者的记录不受影响。

## 4 改接时应直接删除

以下各项在五仓中都没有消费者，或者是只为旧实现存在的冗余。

- **任务记录字段。**
  - `actor`、`client`：Core 定义并写入，但没有读取方；主仓也不传入（JobStore.ts:28-33、107-109；DaemonJobRunner.ts:64-68）。
  - `sessionId`：插件写入，`KnowledgeState` 把它原样复制进摘要，但摘要中的这个字段没有读取方（KnowledgeState.ts:383-387）。
- **类与方法。**
  - `JobProcessEventRecorder.ingest()`：没有调用方。
  - `resetJob`：只在任务刚创建后调用，而此时任务 ID 必然是新的，调用没有效果（DaemonJobRunner.ts:74）。
  - 插件注册的 Core `JobStore` 单例：没有任何 `get('jobStore')` 调用（AlembicPlugin:lib/injection/modules/InfraModule.ts:80）。
  - `restoreBootstrapSessionStore` 恢复分支：见第 1 节。
  - 改接后，`PluginJobStore` 与 `JobStore.markActiveInterrupted` 都由 journal 取代。
- **响应字段。**
  - `diagnostics.broadcastFailures`：Dashboard 不读。
  - POST 响应中的 `eventsUrl`：jobs.ts:307、332 会发送，Dashboard 只声明了类型，没有读取（AlembicDashboard:src/api/jobs.ts:375）。
- **事件。**
  - `bootstrap:ai-unavailable`：有发送方（Alembic:lib/recipe-pipeline/generate/execution/AiDimensionPreparation.ts:240），没有任何订阅方，daemon 的注释也明确说不订阅（DaemonJobRunner.ts:53）。
  - socket.io 上的原始 `bootstrap:process-events`：会广播给所有客户端，但 Dashboard 不监听，而且绕过了事件可见性过滤（GenerateTaskManager.ts:664-686）。
  - 主仓 `GenerateEventEmitter.emitAllComplete`：在主仓中没有调用方。插件里同名的方法有调用方，予以保留。
- **Core 契约导出。** 过程事件和展示快照契约中，大部分常量、守卫函数和类型只在定义它们的文件内使用，例如 `JOB_PROCESS_EVENT_CONTRACT_VERSION` 以及除 `normalizeJobProcessEvent` 之外的 `is*`、`normalize*` 函数。Dashboard 没有导入这些类型，而是自己重新声明了一份同名类型。改接时以实际导入为准逐个删除。

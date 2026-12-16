# C2 嵌入并发、失败上报与索引缺口

修改 AlembicCore（主体）、Alembic 和 AlembicPlugin（装配共享 Gate）。三个仓库分别提交，需要同时获得授权。

## 目标与用户影响

已复现（JSON 与 HNSW 两种真实向量库结果相同）：

- 嵌入服务繁忙时，索引管线把 chunk 以空向量写入，`errors` 为 0，报告看起来一切正常。
- 服务恢复后，增量重跑因文件哈希未变而跳过这些 chunk，这些文件在语义检索中一直没有命中，只有 `force` 能修复。
- 繁忙时，一批 32 条的请求会被拆成 1+32 次逐条重试，在服务最忙时放大负载。
- 两个并发索引任务各自建立并发限制，实际并发是配置值的两倍。查询嵌入和 RecipeRegion 嵌入完全不受限制。

改完后：失败如实计入报告，失败的文件不写入；下一次增量运行会补上；繁忙错误直接上报，不拆成逐条请求；同一嵌入服务的所有调用共用一个 Gate。

## 前置条件

- Foundation M1 通过。
- 三个仓库已按 README.md 的方式通过 `file:` 引用 Foundation：Core 引用 `@alembic/foundation`，两个宿主引用 `@alembic/foundation-node`。
- 已授权修改 AlembicCore、Alembic、AlembicPlugin。基线为 AlembicCore@949c76d、Alembic@a4c5919、AlembicPlugin@2d5e8e1。

## 现状（已核对）

- AlembicCore@949c76d:src/infrastructure/vector/BatchEmbedder.ts:93：每次调用 `embedAll` 都新建 `createLimit(maxConcurrency)`。两次并发调用时峰值为 4，配置为 2。
- 同文件 148-160：任何异常都降级为逐条重试，逐条失败的异常被吞掉（142-144、156-158）。失败的 id 只是不出现在返回的 Map 里。
- AlembicCore@949c76d:src/infrastructure/vector/IndexingPipeline.ts:441-455：`embedAll` 抛出的异常被 `catch {}` 吞掉。462 行 `vectorMap.get(c.id) || []` 把缺失的向量写成空数组，`errors` 不变。
- 同文件 244-262：增量跳过只比较 `sourceHash`、`totalChunks` 和 chunk 序号，不看向量是否为空。315-323：`preservedVector` 只检查 `Array.isArray`，空数组也会被保留。
- AlembicCore@949c76d:src/service/vector/VectorService.ts:676-723 `batchSync`：属于**同类缺陷**。provider 返回的向量少于文本时，706 行 `vectors[i] || []` 写入空向量，`added` 仍按全部条目计数，`errors` 为空（已隔离实测：2 条输入只返回 1 个向量时，`added: 2`、`errors: []`，第二条的向量为 `[]`）。整批抛错时会计入 `errors` 并且不写入。它在五仓中**没有生产调用方**，只有 AlembicCore 与 AlembicPlugin 的 `VectorService.test.ts` 在用。更关键的是，它写入的是 `entry_*` 向量，而 SyncCoordinator 对账时会把所有 `entry_*` 向量当作已退休的旧格式删除（AlembicCore@949c76d:src/service/vector/SyncCoordinator.ts:323-329、575），因此它的产物既不会被修复，也不会被保留。结论：缺陷类型相同，但正确的处理是删除它，见下文第 4 条。
- 不经过 BatchEmbedder 的嵌入入口：查询 `embedQuery`（VectorService.ts:360、433）、RecipeRegionVectorIndex.ts:582。
- `embedAll` 的消费者只有 IndexingPipeline。`run()` 的统计结果经 VectorService.fullBuild、incrementalUpdate（VectorService.ts:192、223，`BuildResult` 定义在 62 行）传到：Alembic@a4c5919:lib/tools/adapters/DashboardOperations.ts:165、lib/cli/SetupService.ts:781、bin/cli.ts:1951、1976；AlembicPlugin@2d5e8e1:lib/cli/SetupService.ts:846。没有消费者按 `errors > 0` 分支。
- 嵌入 provider 的装配位置：Alembic@a4c5919:lib/injection/modules/KnowledgeRetrievalModule.ts:88（indexingPipeline）及 VectorModule；AlembicPlugin@2d5e8e1:lib/injection/modules/KnowledgeRetrievalModule.ts:119、VectorModule.ts:118。
- 主仓的 provider 来自 AlembicAgent。其 ReliabilityController 自带一层不限长度的排队（AlembicAgent@83c1f4d:src/ai/shared/reliability.ts:163-178），熔断时抛 `code: 'CIRCUIT_OPEN'`。

复现（在 AlembicFoundation 根目录执行）：

- `node docs/tasks/repro/m2b-pipeline-gap.mjs ..`：基线下 busy 一行为 `errors: 0, emptyVectors: 2`，恢复后的增量运行为 `attempts: 0, skipped: 2, emptyVectors: 2`。
- `node docs/tasks/repro/m2b-embedder.mjs ..`：基线为 `peakWithTwoCalls: 4`、`busyBatchOf32.providerCalls: 33, threw: false`。

## 改动方案

**1. BatchEmbedder（Core）**

- 删除 `createLimit`，改用 `mapBounded(batches, width, fn, { signal })`。宽度仍按原来的顺序取值：options、provider 提示、默认 2。宽度只控制本次调用把批次分发出去的节奏，跨调用的共享额度由宿主的 Gate 负责。按 MAP-2，任一批次失败后不再发出新批次。
- `#embedBatch` 的 catch：`isFault(err)`（BUSY、CLOSED 等）、`code === 'CIRCUIT_OPEN'`、`name === 'AbortError'` 时直接重新抛出，不进入逐条重试。其他错误保留逐条降级，因为只支持单条请求的旧 provider 依赖它（test/EmbeddingPort.test.ts:122）。
- 逐条失败不再吞掉：失败的 id 不放进结果，失败数和错误码用一条 debug 日志汇总。
- `embedAll` 因此可能拒绝。唯一的消费者 IndexingPipeline 在下一条处理。

**2. IndexingPipeline（Core）**

- 删除 452-454 行的空 catch。`embedAll` 拒绝时，`toEmbed` 全部视为失败。
- 有 embedder 时，凡是 `toEmbed` 中拿不到向量的 chunk，把它所属的 `sourcePath` 记为失败文件。写入时跳过失败文件的全部 chunk，并跳过这些文件的 stale 清理。以文件为单位，是为了避免同一文件的新旧 chunk 混在一起。
- `stats.errors += 失败文件数`，并在 stats 中新增 `embedFailed`（chunk 数）。`BuildResult` 增加 `embedFailed`，fullBuild 与 incrementalUpdate 透传。写一条 warn 日志，包含失败文件数、chunk 数和错误码，不含文本内容。
- 补齐空向量：有 embedder 时，244 行的跳过条件增加“该文件所有 owned chunk 的向量都非空”；`preservedVector` 要求 `vector.length > 0`。哈希没变只说明内容没变，不能说明上次嵌入成功。
- 没有 embedder（关键词索引模式）时照常写空向量，这是 VectorPipeline.test.ts:505-515 覆盖的合法行为。

**3. 宿主共享 Gate（Alembic、AlembicPlugin）**

- 在装配嵌入 provider 的位置，为每个嵌入服务创建一个 `createGate({ concurrency, maxPending })`。`concurrency` 取 provider 的容量提示（默认 2）。`maxPending` 由宿主定，建议为 `concurrency × 4`。
- 用这个 Gate 包装 provider 的 `embedDocuments` 和 `embedQuery`，把包装后的端口同时交给 IndexingPipeline、VectorService 和 RecipeRegionVectorIndex。之后任何嵌入调用都只能拿到包装后的端口。
- Core 侧只声明一个只含 `run` 的结构接口来接收端口，不导入 foundation-node。
- 宿主关闭时调用 `gate.close()`，并纳入现有的 shutdown 注册。

**4. batchSync（Core）**

删除 `VectorService.batchSync` 以及它只为自己使用的私有辅助代码，删除 AlembicCore 与 AlembicPlugin 测试中对应的 describe 块。删除前用 `grep -rn batchSync` 扫描五仓的 src、lib、bin 和 scripts，确认没有引用，并把扫描结果写入交付。

## 允许改动的文件

- AlembicCore：`src/infrastructure/vector/BatchEmbedder.ts`、`src/infrastructure/vector/IndexingPipeline.ts`、`src/service/vector/VectorService.ts`、`test/VectorPipeline.test.ts`、`test/EmbeddingPort.test.ts`、`test/Ad5FoundationalUpgrades.test.ts`、`test/VectorService.test.ts`。
- Alembic：`lib/injection/modules/KnowledgeRetrievalModule.ts`、`lib/injection/modules/VectorModule.ts`、新的装配辅助文件 `lib/injection/modules/EmbeddingGate.ts`、对应的单元测试。
- AlembicPlugin：`lib/injection/modules/KnowledgeRetrievalModule.ts`、`lib/injection/modules/VectorModule.ts`、`lib/injection/modules/EmbeddingGate.ts`（新）、`test/unit/VectorService.test.ts`（仅删除 batchSync 用例）和新的单元测试。

## 先写的失败测试

Core，`test/VectorPipeline.test.ts`，JSON 与 HNSW 两种库各跑一遍：

1. provider 对所有调用抛 `new Fault('BUSY')`：`run()` 返回 `errors >= 1`、`embedFailed === 2`，库中没有这两个文件的 chunk，provider 只被调用一次。基线为 3 次调用、errors 0、两个空向量。
2. 接着 provider 恢复，跑不带 force 的增量：`embedded === 2`，库中没有空向量。基线为 skipped 2、空向量 2。
3. 预置一个哈希正确但 `vector: []` 的 chunk：有 embedder 时增量运行会补上向量；没有 embedder 时保持跳过。
4. provider 只对一条抛普通错误：该条所在的文件不写入并计入 errors，其他文件正常写入。

Core，`test/EmbeddingPort.test.ts`：BUSY、CLOSED、CIRCUIT_OPEN 时 `embedAll` 拒绝，调用次数等于已分发的批次数；普通错误仍逐条降级（保留 122 行用例）。

Core：`batchSync` 删除后，`npm run lint:public-api-boundary` 与 `npm run smoke:public-api` 仍然通过（这两项包含在 `npm run check` 中）。

宿主（两仓各一条）：两个 IndexingPipeline 并发运行，再加一个查询嵌入，provider 的同时在途数不超过 Gate 的 `concurrency`。超过 `maxPending` 的批次得到 BUSY，并体现在 `run()` 的 `errors` 中，不会触发逐条重试。

## 验收命令

已在各仓 package.json 核实存在：

- AlembicCore：`npx vitest run test/VectorPipeline.test.ts test/EmbeddingPort.test.ts test/Ad5FoundationalUpgrades.test.ts test/VectorService.test.ts`、`npm run check`、`npm run release:check`。
- Alembic：`npm run build:check`、`npm run test:unit`、`npm run lint`。
- AlembicPlugin：`npm run build:check`、`npm run test:unit`、`npm run check`。
- 复现脚本（重新构建后）：busy 一行 `errors >= 1` 且 `attempts: 1`；增量一行 `emptyVectors: 0`；`peakWithTwoCalls` 不超过 2（经过宿主 Gate 的场景以宿主测试为准）。

## 停止条件

- 发现四仓之外有 `embedAll`、`BatchEmbedder` 或 `batchSync` 的消费者。
- 需要修改 VectorStore 接口或持久化格式。
- 补齐空向量的逻辑导致没有 embedder 的项目每次运行都重写全部 chunk。
- 宿主的 Gate 与 Agent provider 内部的排队相互影响，导致测试结果不稳定（见待决问题 2）。
- 现有测试必须放宽断言才能通过。

## 已定事项

- 限流只在 Gate（架构原则 2）。主仓 Agent provider 内部对嵌入调用的排队（AlembicAgent@83c1f4d:src/ai 下 reliability.ts:163-178）在本卡内一并删除，不另开卡，也不改成“不限并发”的配置。聊天等其他调用的排队不在本卡范围。

# 全文与向量检索调研：foundation-node/fts 与 @alembic/foundation-vector

> 调研材料，其中的阶段编号是旧编号。接口与契约以 `docs/design/search.md` 为准，阶段以 `docs/plan.md` 为准。

2026-12-15 · 只调研，不是实现 · 本机 macOS arm64、Node 26.13.1、SQLite 3.54.1、usearch 2.26.5 · 前提：开发期，无旧数据、无过渡

来源标记：**【源码】** 来自 AlembicCore@949c76d、Alembic@a4c5919、AlembicPlugin@2d5e8e1；**【实测】** 来自本次脚本（第 7 节）；**【历史】** 来自 `AlembicFoundation-存储与检索决策及实验.md`、`AlembicFoundation-存储与检索决策记录.md`，未复跑。接口建在 `docs/design/storage.md` 定稿的 `SqliteConnection` 之上。

## 1 结论与建议接口

1. 现有向量检索约 4,350 行自研技术代码（HNSW、SQ8、`.asvec` 二进制、WAL、JSON 适配器、迁移、元数据过滤），都可以由 SQLite 存原向量加 USearch 计算取代。领域判断（可见性、投影、排序、降级）集中在另外几处，不受影响。【源码】
2. 当前**没有 FTS5**。关键词路径是内存加权打分器加 `LIKE` 扫描。Core 已有中文二元切分与驼峰拆分的分词器，FTS5 只需原样保存 Core 给出的词元。`unicode61 remove_diacritics 0` 对中文二元词、驼峰拆分结果逐个保留，无需自定义分词器。【源码】【实测】
3. 过滤必须先于截断。现有 HNSW 适配器先取 `topK*3` 再过滤（AlembicCore@949c76d:src/infrastructure/vector/HnswVectorAdapter.ts:499）。FTS5 用 `MATCH` 加 `JOIN` 过滤列再 `ORDER BY … LIMIT`，2 万篇中目标范围占 1% 时取满 10 条；“先取前 50 再过滤”得到 0 条。向量小范围用 SQL 过滤后的子集做精确搜索，与暴力计算结果一致。【实测】
4. USearch 的 Node 绑定**没有过滤搜索、不校验文件、加载时用文件里的维度和度量覆盖构造参数**。它还接受长度为维度整数倍的向量并把它拆成多条。零向量在余弦度量下距离为 0，排第一；含 `Infinity` 的向量距离为 `-Infinity`，同样排第一。这些都必须在 Foundation 这一层拦住。【实测】
5. 空间身份与激活指针放进 SQLite。现在 Alembic 与 Plugin 各有一套激活文件，路径不同（Alembic@a4c5919:lib/service/vector/RecipeVectorGenerationRuntime.ts:200-203 对 AlembicPlugin@2d5e8e1:lib/recipe-pipeline/vector/recipe-vector-generation-runtime.ts:20-23），这是两宿主看到不同“当前代”的来源。【源码】

```ts
// @alembic/foundation-node/fts  —— 只依赖 /sqlite
interface TextIndexSchema<F extends string, K extends string> {
  name: string;                       // 表名前缀
  fields: readonly F[];               // 可检索字段，如 trigger、title、content
  filters: readonly K[];              // 可过滤列，如 lifecycle、kind、dimension
  tokenizerVersion: string;           // Core 分词器版本
}
function openTextIndex<F extends string, K extends string>(connection: SqliteConnection,
  schema: TextIndexSchema<F, K>, options?: { rebuild?: boolean; onFact?: FactSink }): TextIndex<F, K>;
interface TextIndex<F extends string, K extends string> {
  put(doc: { id: string; revision: string;
    terms: Record<F, readonly string[]>; filters: Record<K, string> }): void;
  remove(id: string): void;
  search(query: { terms: readonly string[]; limit: number;
    weights?: Partial<Record<F, number>>; filter?: Partial<Record<K, readonly string[]>> }):
    { hits: { id: string; revision: string; score: number }[]; exhausted: boolean };
  verify(expected: Iterable<{ id: string; revision: string }>):
    { missing: string[]; stale: string[]; orphan: string[]; internal: 'ok' | 'corrupt' };
}

// @alembic/foundation-vector  —— 依赖 usearch 与 foundation-node/sqlite
interface SpaceIdentity {
  provider: string; model: string; modelRevision: string;  // 宿主给出
  dimension: number;
  inputProfile: string;       // 指令前缀、文档模板等，宿主或 Core 给出的不透明串
  projectionVersion: string;  // Core 的投影版本
}
function openVectorIndex<K extends string>(connection: SqliteConnection, options: {
  name: string; filters: readonly K[]; annDirectory?: string; onFact?: FactSink;
}): VectorIndex<K>;
interface VectorIndex<K extends string> {
  createSpace(identity: SpaceIdentity): VectorSpace<K>;     // 已存在同一身份则返回它
  space(identity: SpaceIdentity): VectorSpace<K> | undefined;
  activate(spaceId: string): void;                           // 原子切换当前空间
  active(): { spaceId: string; identity: SpaceIdentity } | undefined;
  dropSpace(spaceId: string): void;
}
interface VectorSpace<K extends string> {
  readonly id: string;                 // 身份规范化 JSON 的 sha256
  readonly version: number;            // 每次写入加 1
  put(item: { id: string; revision: string; vector: Float32Array; filters: Record<K, string> }): void;
  remove(id: string): void;
  loadSnapshot(): VectorSnapshot<K>;
  buildAnn(): { file: string; items: number };               // 重活，宿主放进 /worker
  verify(expected: Iterable<{ id: string; revision: string }>):
    { missing: string[]; stale: string[]; orphan: string[]; ann: AnnState };
}
type AnnState = 'current' | 'missing' | 'stale' | 'corrupt';
interface VectorSnapshot<K extends string> {
  readonly version: number;
  search(query: { identity: SpaceIdentity; vector: Float32Array; limit: number;
    filter?: Partial<Record<K, readonly string[]>>; exactLimit: number }): VectorResult;
  close(): void;
}
type VectorResult =
  | { status: 'ok'; strategy: 'exact' | 'ann'; stale: boolean; exhausted: boolean;
      hits: { id: string; revision: string; score: number }[] }
  | { status: 'space-mismatch'; spaceId: string }
  | { status: 'ann-unavailable'; reason: Exclude<AnnState, 'current'> };
```

FTS 契约：

- `FTS-1` 首次打开时创建文档表、FTS5 表与元数据表。已存在且字段、过滤列、分词版本一致时原样打开。不一致时打开失败并给出两边的模式；`rebuild: true` 在一次 `atomic` 内清空重建。
- `FTS-2` 每个词元原样成为一个索引词。只接受由 Unicode 字母或数字组成的非空词元，其余抛 `TypeError`，避免 FTS5 再次切分。大小写按 Unicode 折叠。
- `FTS-3` `put` 整体替换同一 `id` 的旧词元、修订与过滤值，`remove` 删除。两者都经过 `atomic`，与调用方同一事务中的业务写入一起提交或回滚。
- `FTS-4` 查询词元逐个转义，任何词元都不会被当作 FTS5 语法。词元为空时不执行查询，返回空结果且 `exhausted` 为真。
- `FTS-5` 过滤在排序截断之前执行。结果都满足过滤；满足过滤的命中不少于 `limit` 时，返回恰好 `limit` 条。
- `FTS-6` `score` 为 `-bm25`，越大越好，只在同一次查询内可比较；同分按 `id` 升序。
- `FTS-7` `exhausted` 为真，表示满足条件的命中已全部返回。
- `FTS-8` `verify` 按 `id` 与 `revision` 给出缺失、过期、孤儿，并运行 FTS5 内部完整性检查。它不修复。

VEC 契约：

- `VEC-1` 空间 `id` 由身份的规范化 JSON 计算，身份创建后不可变。归一化固定为 L2，度量固定为内积（即余弦），存储固定 float32。
- `VEC-2` 写入的向量长度必须等于 `dimension`，分量全部有限，范数大于 0，否则抛 `TypeError` 且不写入。存入的是归一化后的向量。
- `VEC-3` 读写都经由空间句柄。不同空间的条目不会出现在同一结果中。
- `VEC-4` `put`、`remove` 经过 `atomic`，与业务写入同事务；每次提交使 `version` 加 1。
- `VEC-5` `activate` 在一次事务内切换当前空间。`search` 的 `identity` 与快照所属空间不同时返回 `space-mismatch`，不返回任何命中。
- `VEC-6` 过滤后的子集不超过 `exactLimit` 时用精确搜索，过滤先于截断，结果与暴力内积一致，`limit` 大于子集时返回全部。
- `VEC-7` 子集超过 `exactLimit` 时用 ANN。候选窗口逐次扩大，直到取满 `limit` 条满足过滤的命中或覆盖全部条目。ANN 状态不是 `current` 时返回 `ann-unavailable` 和原因，不退化为空结果。
- `VEC-8` `buildAnn` 从 SQLite 全量构建，先写临时文件再改名。构建记录文件 sha256、条目数、维度与构建时的 `version`。加载时任一项不符即为 `corrupt` 或 `stale`，不使用该文件。
- `VEC-9` 快照的 `version` 落后于空间时，结果带 `stale: true`，仍返回快照内的结果。
- `VEC-10` `score` 为归一化向量内积，越大越好；同分按 `id` 升序。`close()` 可重复调用，之后的搜索得到 `CLOSED`。

## 2 用法清单【源码】

| 主题 | 现状（引用为主要位置） | 性质 |
|---|---|---|
| 读写接口 | `VectorStore` 的 `upsert/batchUpsert/remove/getById/searchVector/searchByFilter/listIds/clear/getStats`（AlembicCore@949c76d:src/infrastructure/vector/VectorStore.ts:8-95），收窄为读写两个端口（AlembicCore@949c76d:src/service/vector/VectorIndexPorts.ts:18-35）。`searchVector` 的调用方是 `AlembicCore@949c76d:src/service/search/KnowledgeRetrieval.ts:191`、`AlembicCore@949c76d:src/service/vector/VectorService.ts:363,502`、`AlembicCore@949c76d:src/service/vector/RecipeRegionVectorIndex.ts:896`；`batchUpsert`、`remove` 来自 `IndexingPipeline`、`SyncCoordinator`、`RecipeRegionVectorIndex`、`RecipeVectorGeneration` | 技术 |
| 过滤字段 | `type/category/language/module/regionClass/recipeId/dimensionId/knowledgeType/kind`，以及 `sourcePath` 子串、`tags` 任一、`deprecated`（AlembicCore@949c76d:src/infrastructure/vector/VectorMetadataFilter.ts:1-70）；Plugin 只读读取器复制了一份（AlembicPlugin@2d5e8e1:lib/host-runtime/mcp/host/read-only-hnsw-vector-reader.ts:141-187） | 执行是技术；用哪些字段是领域 |
| 过滤时机 | HNSW 先取 `topK*3` 再过滤，不足时全图重试（AlembicCore@949c76d:src/infrastructure/vector/HnswVectorAdapter.ts:499,546）；JSON 适配器先过滤再算分（AlembicCore@949c76d:src/infrastructure/vector/JsonVectorAdapter.ts:113-126）；Plugin 带过滤时把候选数设为全图（AlembicPlugin@2d5e8e1:lib/host-runtime/mcp/host/read-only-hnsw-vector-reader.ts:72-96）；Core 另以窗口加倍补偿可见性过滤（AlembicCore@949c76d:src/service/search/KnowledgeRetrieval.ts:463-525） | 前三项技术，窗口策略领域 |
| 代际切换 | 清单含 provider、model、dimension、formatProfile、normalization、corpusFingerprint、manifestHash、expectedIds、status（AlembicCore@949c76d:src/service/vector/RecipeVectorGeneration.ts:19-45）；影子构建、校验、比较后激活（AlembicCore@949c76d:src/service/vector/RecipeVectorGeneration.ts:127-270）；检查结果分 missing、orphan、stale、duplicate、hashMismatch、dimensionMismatch（AlembicCore@949c76d:src/service/vector/RecipeVectorGeneration.ts:47-59） | 清单字段与“是否可发布”是领域；影子、原子激活、一致性检查是技术 |
| 持久化文件 | `.asd/context/index/vector_index.asvec`（HNSW 加 SQ8 加元数据），旁挂 `vector_index.wal`；`vector_index.json`；代际目录与 `manifest.json`、激活文件（Alembic 与 Plugin 路径不同，见第 1 节第 5 条）。JSON 适配器直接 `writeFileSync`（AlembicCore@949c76d:src/infrastructure/vector/JsonVectorAdapter.ts:272-279） | 技术 |
| 谁触发重建 | Alembic CLI `embed`（Alembic@a4c5919:bin/cli.ts:1893）、安装、Dashboard、守护进程 `/recipe-index-generation`（Alembic@a4c5919:lib/http/routes/commands.ts:52-84）、启动阶段、流水线消费者、编辑事件防抖 2 s 同步；Plugin 的知识重扫与 `rebuild:local-knowledge-indexes` 脚本也会写（AlembicPlugin@2d5e8e1:scripts/rebuild-local-knowledge-indexes.mjs:195,228）。只读 MCP 路径复制快照到临时目录，不写项目文件 | 调度归宿主 |
| 降级原因 | 生产方：`AlembicCore@949c76d:src/service/search/KnowledgeRetrieval.ts:140-214`、`AlembicCore@949c76d:src/service/search/SearchEngine.ts:178`、`AlembicCore@949c76d:src/service/vector/VectorService.ts:429-447`、`Alembic@a4c5919:lib/service/vector/ProfiledVectorService.ts:7`（`embedding-profile-migration-required` 等）；消费方：Alembic HTTP 的 `degraded/degradedReason`（Alembic@a4c5919:lib/http/routes/search.ts:379-413）、Plugin MCP 输出（AlembicPlugin@2d5e8e1:lib/host-runtime/mcp/handlers/search.ts:251-263） | 领域 |
| 关键词 | 内存加权打分器，权重 trigger 5、title 3、tags 2、description 1.5、content 1，不是 BM25（AlembicCore@949c76d:src/service/search/FieldWeightedScorer.ts:21-26）；`LIKE` 扫描（AlembicCore@949c76d:src/repository/knowledge/KnowledgeRepositoryImpl.ts:1360-1388）；两个向量适配器里还有子串关键词搜索 | 打分执行技术，权重领域 |
| 分词 | 驼峰拆分、小写、停用词、中文单字加二元加整段（AlembicCore@949c76d:src/service/search/tokenizer.ts:155-201） | 领域 |
| 融合 | 加权 RRF，k=60（AlembicCore@949c76d:src/service/search/KnowledgeRetrieval.ts:360；AlembicCore@949c76d:src/service/search/HybridRetriever.ts:47-68）；守护进程走旧的 `hybridSearch` 路径，Plugin MCP 走 `KnowledgeRetrievalPolicy` | 领域 |
| 嵌入配置 | Alembic 固定 `qwen3-embedding` 尺寸与维度（Alembic@a4c5919:lib/injection/EmbeddingProvider.ts:180-198）；Plugin 默认不带尺寸（AlembicPlugin@2d5e8e1:lib/recipe-pipeline/vector/LocalEmbedding.ts:25-34） | 宿主 |

## 3 实测差异

**FTS5**（`fts-probe.mjs`）【实测】

| 项 | 结果 | 结论 |
|---|---|---|
| 预分词词元 `网络 络请 网络请求 url session urlsession café Ünïcode` | `unicode61 remove_diacritics 0` 逐个保留并转小写；默认 `unicode61` 把 café 变成 cafe；`ascii` 不折叠非 ASCII 大小写 | 用 `unicode61 remove_diacritics 0` |
| 未转义的查询 | `a-b` 报“no such column: b”，`say "hi` 报 unterminated string，空串报语法错，`net*`、`body:网络` 被当成语法 | `FTS-4` 逐词加引号；空查询不下发 |
| 外部内容表，主表更新后未同步 | 搜旧词仍命中，且返回的是新正文；`integrity-check` 报 errcode 267 | 预分词文本与主表正文不同，外部内容表不适用 |
| 无内容表 | 不带 `contentless_delete=1` 时不能删除；带上后按 rowid 删除再插入正确；列值与 `highlight` 都读不到；内部完整性检查可用 | 选 `content='', contentless_delete=1`，另设文档表存 `id`、`revision`、过滤列 |
| 过滤先于截断，2 万篇，目标 1% 且分数偏低 | `MATCH` 联文档表过滤再排序截断：10 条，约 2 ms；先取 50 再过滤：0 条；`rowid IN (子查询)`：10 条但约 84 ms | `FTS-5` 用联表写法 |
| 同事务 | 主表、文档表、FTS 同一事务回滚后三者皆空 | `FTS-3` |
| 过期发现 | 一条联表查询同时给出 stale、missing、orphan | `FTS-8` |

**USearch 2.26.5**（`vec-probe.mjs`、`load-probe.mjs`）【实测】

| 项 | 结果 |
|---|---|
| 安装 | `npm install usearch`：依赖 4 个小包。npm 11 默认不运行安装脚本，但运行时由 node-gyp-build 找到预编译文件，加载成功。Worker 内可加载。`--no-addons` 下失败 |
| 体积与平台 | 解包 25 MB：预编译 11 MB（darwin arm64+x64 通用 2.2 MB、linux-x64 4.5 MB、linux-arm64 2.0 MB、win32-x64 2.7 MB），随包的 numkong 源码 13 MB。N-API，不随 Node ABI 变化。没有 win32-arm64 与 musl；linux 版需要 GLIBC 2.34、GLIBCXX 3.4.29。macOS 版只有 ad-hoc 签名 |
| 许可证 | usearch 与随包 numkong 都是 Apache-2.0 |
| 精确搜索 | `exactSearch(dataset, query, dim, k, 'ip')` 与暴力内积前 5 一致，距离为 `1 - dot`；在 SQL 过滤出的子集上搜索，返回子集行号，映射后与暴力一致；`k` 大于条目数时**抛错** |
| HNSW | 1,024 维随机单位向量 2,000 条，默认参数 recall@10 为 368/500（随机数据偏难，【历史】真实源码摘要 837/840）；10,000 条构建约 6.9 s，查询约 0.74 ms；同规模精确搜索约 2.1 ms |
| 过滤 | Node 绑定只有 `add/search/remove/contains/count/size/save/load/view`，**没有过滤谓词** |
| 键 | 64 位无符号 bigint，2^63+5 可用；重复键抛错；`remove` 后 `contains` 为假，但 `size()` 不减 |
| 维度不符 | 查询长度不是维度倍数时抛错；**长度为维度 2 倍时被拆成两条向量**（单键时报重复键） |
| 零向量 | 余弦度量下零查询对零向量距离为 0，排第一 |
| 非有限值 | NaN、Infinity 都能写入；含 Infinity 的条目距离为 `-Infinity`，排第一；NaN 查询返回 NaN 距离 |
| 保存与加载 | 2,001 条 1,024 维文件 8.49 MB（原向量 8.19 MB）；往返结果一致。以 512 维或 L2 度量构造的索引加载该文件后，维度与度量**被文件覆盖**，无报错 |
| 损坏文件 | 不存在、截断、全垃圾、空文件都抛 `TypeError`（“Failed to read vectors”等）；**尾部翻转 1,000 字节后正常加载，无任何提示** |
| `view` | 内存映射只读，写入报“Can't add to an immutable index”；文件被改名替换后继续使用旧映射 |
| 从 SQLite 取向量 | 1 万条 1,024 维整表读出拼矩阵约 158 ms，精确搜索约 3 ms；过滤到 1 千条读出约 7 ms | 

由此：维度、有限值、范数在写入前检查（`VEC-2`）；查询数 `min(limit, n)`；ANN 文件的身份、sha256、条目数记在 SQLite（`VEC-8`）；整表搜索用常驻快照（`VEC-9`），小范围可直接从 SQL 读子集。

## 4 空间身份与一致性

**身份字段**：provider、model、modelRevision（模型摘要或版本，现清单缺这一项）、dimension、inputProfile（对应现有 formatProfile 与指令模板）、projectionVersion（对应现有 projectionSchemaVersion）。归一化与度量由 Foundation 固定，不再作为字段。corpusFingerprint、expectedIds 描述的是内容而不是空间，由 `verify` 的输入表达，不进身份。

**表结构（建议）**：`<name>_space(space_id PK, identity_json, created_at)`、`<name>_active(singleton PK, space_id)`、`<name>_item(rowid INTEGER PK, space_id, item_id, revision, vector BLOB, 过滤列…, UNIQUE(space_id, item_id))`、`<name>_ann(space_id PK, file, sha256, items, dimension, built_version)`、`<name>_meta(space_id PK, version)`。USearch 的键用 `rowid`。

**混用如何被阻止**：写入只能经由某个空间句柄，长度不符直接拒绝；查询必须带调用方当前嵌入器的身份，和快照空间不同即返回 `space-mismatch`（取代现在的 `EMBEDDING_PROFILE_MIGRATION_REQUIRED` 抛错，Alembic@a4c5919:lib/service/vector/RecipeVectorGenerationRuntime.ts:645-692）；ANN 文件不自带元数据，加载后必须比较 `dimensions()` 与记录值。维度相同、模型不同的混用只能靠身份比较发现，数值上无法识别。

**不一致怎样发现**：

| 不一致 | 发现方法 |
|---|---|
| 原向量缺失、过期、多余 | `verify` 按 `id`、`revision` 对照调用方给出的期望集合 |
| ANN 落后于原向量 | `built_version` 小于空间 `version` |
| ANN 文件被改或损坏 | sha256 不符；加载报错；加载后维度或条目数不符 |
| 快照落后 | 快照 `version` 小于空间 `version`，结果带 `stale` |
| 两宿主看到不同当前代 | 激活指针只在 SQLite 一处，随库事务可见 |

## 5 Core 与 Foundation 的界线

| Foundation | Core | 宿主 |
|---|---|---|
| FTS5 建表、写入、转义、带过滤的 bm25 候选、一致性检查 | 分词与分词版本、哪些字段入索引、字段权重、投影文本 | 何时重建，重建放进 Worker |
| 原向量存储、身份校验、归一化、精确与 ANN 搜索、ANN 文件构建与校验、激活指针 | 哪些知识可见（孤儿、废弃、范围）、区域到 Recipe 的聚合、RRF 与权重、窗口策略、是否发布新空间、降级与对外原因 | 选模型和 `exactLimit` 预算、ANN 文件目录、调度、把降级原因展示给用户 |

Foundation 返回 `status`、`strategy`、`stale`、`exhausted`，不自行降级到关键词，也不自行重建。

## 6 可直接删除的现有实现【源码】

- **Core `src/infrastructure/vector/`**：
  - `HnswIndex.ts`（749 行）、`ScalarQuantizer.ts`（204）、`BinaryPersistence.ts`（554）、`AsyncPersistence.ts`（403）、`JsonVectorAdapter.ts`（286）、`VectorMigration.ts`（124）。
  - `HnswVectorAdapter.ts`（1,032）中除调用新接口外的部分。
  - `VectorMetadataFilter.ts`（70，改为 SQL 过滤列）、`VectorStore.ts`（95）。
- **Plugin**：`read-only-hnsw-vector-reader.ts`（196）、`read-only-json-vector-reader.ts`（126），以及只读快照中复制 `.asvec` 的部分。只读路径改为只读打开 SQLite，并对 ANN 文件使用 `view`。
- **两宿主的代际文件路由**：Alembic `RecipeVectorGenerationRuntime.ts` 与 Plugin `recipe-vector-generation-runtime.ts` 中的激活文件、锁文件、清单落盘部分，由 `activate` 取代。
- **两个适配器内的子串关键词搜索**，以及 `SearchEngine` 的 `LIKE` 回退。
- **`FieldWeightedScorer` 的倒排与打分执行部分**。权重表随 Core 保留，作为 `weights` 传入。
- **保留**：Core 分词器、`KnowledgeTruthProjector` 与检索策略、RRF、清单中的内容指纹逻辑、嵌入提供方与批量嵌入、切块。

## 7 未验证事项与脚本

未验证：
- HNSW 参数（connectivity、expansion）对真实 Recipe 的召回与构建时间。
- 1 万条以上的规模，以及 `exactLimit` 的取值。
- Linux、Windows 预编译文件的实际加载；ad-hoc 签名在桌面宿主加固运行时下能否加载（【历史】better-sqlite3 曾在此被拒）。
- `view` 与 sha256 校验之间文件被替换的时间差。
- 多线程 `add` 的确定性。
- FTS5 在真实 Recipe 上的命中率与 `FieldWeightedScorer` 的逐条对比（【历史】有 60 问的分词 FTS5 对照，未复跑）。
- Core 分词器输出是否全部满足 `FTS-2` 的字符要求。
- 无内容表读不到原文，`snippet` 与高亮须由 Core 自己从主表生成。

`docs/research/search-probes/` 下的 3 个脚本都把文件写在 `PROBE_DIR`（缺省为新建的系统临时目录）：
- `node fts-probe.mjs`：FTS5 分词器、转义、表形态、过滤先于截断、同事务与过期发现。
- `node vec-probe.mjs <目录>` 与 `node load-probe.mjs <目录>`：其中 `<目录>` 先执行 `npm install usearch@2.26.5 --prefix <目录>`。前者测 USearch 精确搜索、HNSW、键、维度、零向量与非有限值、保存加载、损坏文件、`view`、性能与 Worker；后者测从 SQLite 读出向量再搜索的成本。

将来转为正式测试时，`fts-probe` 对应 `FTS-2` 至 `FTS-8`，`vec-probe` 对应 `VEC-2`、`VEC-6` 至 `VEC-8` 的底层前提。

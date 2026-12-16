# 检索模块设计：search

2026-12-15 · 已定稿，待 M2 通过后实现 · 依据见 `docs/research/search.md` 与本文第 4 节实测

实现时第一步是把第 2、3 节移入 `docs/architecture.md` 第 5 节，之后以架构文档为准。本文与研究报告不一致时，以本文为准。

## 1 决定

| 编号 | 决定 | 理由 |
|---|---|---|
| X1 | 全文与向量放进同一个子路径 `foundation-node/search`，零第三方依赖 | 两者的身份、就绪、核对、删除规则完全相同，只实现一次 |
| X2 | 向量只做精确计算，**不引入 USearch，不做近似索引** | 现有规模（1,446 个区域）p50 1.2 ms，11,568 条 8.8 ms，远低于生成查询向量的 28–44 ms。USearch 带来 25 MB 原生包，且会接受错误维度、把零向量和 Infinity 排第一、加载尾部损坏的文件 |
| X3 | 索引按**身份**区分，同一名称下可以并存多个身份，各自有“就绪”标记。没有“当前激活”指针 | 两个宿主可能使用不同模型或不同 Core 版本。各用各的身份，互不覆盖，也不需要切换动作 |
| X4 | 未就绪时搜索返回 `not-ready`，不返回空结果 | 原则 6。现在的缺陷正是把“没建好”表现成“没有结果” |
| X5 | 索引里不复制过滤列。Core 用 `among` 传入允许的 id 集合 | 可见性、生命周期、标签以主表为准。复制一份会过期，也让每个新过滤条件都要改索引结构 |
| X6 | 原向量与倒排都在调用方的业务库里，写入经过 `atomic()` | 业务写入与索引同时提交或同时回滚，不需要预写日志、代际目录和清单文件 |
| X7 | 内容变化后整体重读向量，不做增量刷新 | 11,568 条重读约 32 ms。增量刷新要处理删除与回滚，目前没有收益 |

## 2 接口

运行时只导入 `node:crypto` 与 `/fault`。`SqliteConnection` 只导入类型。

```ts
interface Hit { id: string; revision: string; score: number }
type SearchResult =
  | { status: 'ok'; hits: Hit[]; exhausted: boolean }
  | { status: 'not-ready' };
interface Expected { id: string; revision: string }
interface IndexInfo<I> { id: string; identity: I; ready: boolean; items: number }

interface Index {
  readonly id: string;                        // 身份规范化 JSON 的 sha256，取前 16 个十六进制字符
  remove(id: string): void;
  markReady(): void;
  verify(expected: Iterable<Expected>): { missing: string[]; stale: string[]; orphan: string[] };
}

// 全文
interface TextIdentity<F extends string> { fields: readonly F[]; tokenizerVersion: string }
interface TextIndex<F extends string> extends Index {
  put(doc: { id: string; revision: string; terms: Record<F, readonly string[]> }): void;
  search(query: {
    terms: readonly string[];                 // 任一词元命中即为候选
    limit: number;
    weights?: Partial<Record<F, number>>;     // 缺省 1
    among?: ReadonlySet<string>;              // 允许返回的 id，缺省不限制
  }): SearchResult;
}
interface TextIndexes {
  use<F extends string>(identity: TextIdentity<F>): TextIndex<F>;
  list(): IndexInfo<TextIdentity<string>>[];
  drop(id: string): void;
}
function openTextIndexes(connection: SqliteConnection,
  options: { name: string; onFact?: FactSink }): TextIndexes;

// 向量
interface VectorIdentity {
  provider: string; model: string;
  modelRevision: string;                      // 模型摘要或版本，宿主给出
  dimension: number;
  inputProfile: string;                       // 指令前缀与文档模板的版本串
  projectionVersion: string;                  // Core 的投影版本
}
interface VectorIndex extends Index {
  put(item: { id: string; revision: string; vector: Float32Array }): void;
  search(query: { vector: Float32Array; limit: number; among?: ReadonlySet<string> }): SearchResult;
}
interface VectorIndexes {
  use(identity: VectorIdentity): VectorIndex;
  list(): IndexInfo<VectorIdentity>[];
  drop(id: string): void;
}
function openVectorIndexes(connection: SqliteConnection,
  options: { name: string; onFact?: FactSink }): VectorIndexes;
```

`name` 是表名前缀，只允许 `[a-z][a-z0-9_]*`。每次 `search` 上报一条事实，`op` 为 `search.text` 或 `search.vector`，由宿主据此观察耗时。

## 3 契约

共同部分：

- `IDX-1` 身份相同得到同一个索引，身份不同则内容互不可见。`use()` 不写库，第一次 `put` 或 `markReady` 时才建表和登记。
- `IDX-2` 没有 `markReady` 的索引，`search` 返回 `not-ready`。只读连接上索引尚不存在时也是如此；其他连接建好并标记后，同一个对象的下一次搜索即可使用。
- `IDX-3` `put` 整体替换同一 `id` 的旧内容。`put`、`remove`、`markReady`、`drop` 都经过 `atomic()`，随调用方的外层事务一起提交或回滚。
- `IDX-4` `among` 在排序截断之前生效。满足条件的命中不少于 `limit` 时，恰好返回 `limit` 条。
- `IDX-5` `score` 越大越好，只在同一次查询内可比较，同分按 `id` 升序。`exhausted` 为真表示满足条件的命中已全部返回。
- `IDX-6` 搜索反映调用时本连接可见的内容，包括当前事务中尚未提交的写入。事务回滚后，再次搜索不会看到已撤销的内容。
- `IDX-7` `verify` 按 `id` 与 `revision` 给出缺失、过期和多余项，不修复。
- `IDX-8` `drop` 删除该索引的全部数据与登记，其他索引不受影响。之后用同一身份搜索得到 `not-ready`。

全文：

- `FTS-1` 每个词元原样成为一个索引词，不再切分，大小写按 Unicode 折叠，重音保留。`my_func`、`c++`、中文二元词都能按原样命中。词元为空或含空白时抛 `TypeError`，不写入。
- `FTS-2` 查询词元不会被当作查询语法。词元列表为空时返回空结果，`exhausted` 为真。
- `FTS-3` 排序使用按字段加权的 BM25。

向量：

- `VEC-1` 写入与查询的向量长度必须等于 `dimension`，分量全部有限，范数大于 0，否则抛 `TypeError`，不写入。
- `VEC-2` `score` 为余弦相似度，前 `limit` 条与双精度暴力计算一致。

### 实现要点

- FTS5 表使用 `content=''`、`contentless_delete=1`、`tokenize="unicode61 remove_diacritics 0 categories 'L* M* N* P* S* Co'"`。另设文档表保存 `rowid`、`id`、`revision`。查询词元用双引号包裹，内部双引号加倍，以 `OR` 连接。
- 全文的 `among` 以 JSON 数组传给 `json_each`，用 `d.id IN (SELECT value FROM json_each(?))` 联表过滤。
- 向量存归一化后的 float32。索引对象在内存里保留一份矩阵，登记表的 `version` 每次写入加 1。搜索先读 `version` 与 `ready`，有变化才重读整表。
- **连接处于事务中时，重读的矩阵用完即弃。** 否则回滚后 `version` 会退回并被下一次写入重新使用，旧矩阵会被误认为最新。`IDX-6` 的测试必须覆盖这一情形。
- 搜索是同步计算。条目很多时，由宿主把连接和索引放进 `/worker`。

### 标准用法

1. Core 按当前分词版本与嵌入配置调用 `use()`。
2. 日常写入：在同一个 `atomic()` 里写主表与 `put`。向量在事务外先算好，事务内核对 `revision` 未变再 `put`。
3. 得到 `not-ready`：Core 决定降级并给出原因。宿主调度重建：分批在 `atomic()` 里读主表并 `put`，然后 `verify`，无差异后 `markReady`。
4. 不再使用的身份由宿主用 `list()` 找出并 `drop()`。

Core 保留分词、投影文本、字段权重、可见性、RRF 融合和降级原因。Foundation 不自行降级，也不自行重建。

## 4 实测依据（macOS arm64，Node 26.13.1）

| 向量条数 × 1,024 维 | 查询 p50 / p95 | 从 SQLite 载入 | 内存 |
|---|---|---|---|
| 1,446 | 1.2 / 3.0 ms | 7 ms | 6 MiB |
| 11,568 | 8.8 / 10.9 ms | 32 ms | 45 MiB |
| 30,000 | 25.8 / 32.3 ms | 96 ms | 117 MiB |

| 全文文档数 | `among` 1% | `among` 100% | 不过滤 |
|---|---|---|---|
| 2,000 | 0.2 ms | 1.8 ms | 0.9 ms |
| 20,000 | 2.4 ms | 20.8 ms | 9.4 ms |

全文数据取全部文档都命中的最坏查询。数据为随机生成，只说明计算耗时，不说明检索质量。

**何时重新考虑近似索引**：真实语料上 `search.vector` 的 p95 超出宿主预算。届时新增独立包 `@alembic/foundation-vector`，实现同一个 `VectorIndex` 接口，并先解决研究报告第 3 节列出的 USearch 问题。这是架构变更，需要用户同意。

## 5 验收重点

- 两个连接并发：一个写入并标记就绪，另一个只读连接的同一对象随后可搜索。
- 事务中写入、搜索、回滚、再次写入不同内容，搜索结果始终正确（`IDX-6`）。
- 用 `among` 排除高分项后，仍能取满 `limit`。
- 把 `docs/research/search-probes/fts-probe.mjs` 中仍适用的断言转成正式测试，然后删除 `search-probes/`。USearch 的两个脚本直接删除，结论保留在研究报告中。

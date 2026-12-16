# 调研：foundation-node/sqlite

> 调研材料，其中的阶段编号是旧编号。接口与契约以 `docs/design/storage.md` 为准，阶段以 `docs/plan.md` 为准。

2026-12-15 · 只调研，不是实现 · 本机 macOS arm64、Node 26.13.1、内置 SQLite 3.54.1

来源标记：**【源码】** 来自四仓当前提交（Alembic a4c5919、AlembicCore 949c76d、AlembicAgent 83c1f4d、AlembicPlugin 2d5e8e1，工作区干净）；**【实测】** 来自本次脚本（见第 7 节），better-sqlite3 对照用 AlembicCore 已安装的 12.10.0，以只读方式加载；**【历史】** 来自调研资料 `AlembicFoundation-存储与检索决策及实验.md`、`AlembicFoundation-存储与检索决策记录.md`、`AlembicFoundation-五仓实验明细.md`、`AlembicFoundation-Node26.13.1-影响与实验.md`，未在本次复跑。引用格式为 `仓库@短提交:相对路径:行号`。

## 1 结论与建议接口

1. 四仓生产代码只用到 better-sqlite3 的一小部分：打开选项、pragma、`prepare().get/all/run`、`exec`、`transaction()`（含一处 `.immediate()`）、实例 `backup()`、`data_version`、按 `code` 判 busy。没有 `iterate`、`pluck`、`safeIntegers`、自定义函数、扩展加载、FTS5。【源码】
2. 嵌套事务是真实需求而且现在靠隐式行为：Drizzle 0.45.2 的 `db.transaction` 直接调用 better-sqlite3 的 `transaction()`，后者在已有事务时自动改用保存点。Agent 的 consolidate→compact、Core 的工作单元都依赖这一点。node:sqlite 没有事务辅助，必须由 Foundation 补上。【源码】【实测】
3. node:sqlite 有两处会违反原则 3 的行为：`run()` 在 rowid 超出安全整数时**写入已生效后**抛 `RangeError`；DEFERRED 事务先读后写遇到写锁时**不等待** busy_timeout，立即报 BUSY。接口因此固定为：`lastInsertRowid` 一律返回 bigint，写事务一律 `BEGIN IMMEDIATE`。【实测】
4. 操作凭据按“同一事务内先查凭据、再执行业务、再写凭据”实现即可。提交前被杀、提交后回执前被杀、重复提交、指纹冲突、四进程竞争五类实验全部符合预期，连续 6 轮没有重复执行。【实测】
5. 可以先迁的是只读调用和不经 Drizzle 的独立调用；Core 主库和源码索引库被 Drizzle 驱动卡住（0.45.2 没有 node:sqlite 适配器）。【源码】【历史】

```ts
// @alembic/foundation-node/sqlite（建议；运行时只导入 node:sqlite 与 /fault）
type SqlValue = null | number | bigint | string | Uint8Array;
type Row = Record<string, SqlValue>;            // 原型为 null
type Params = SqlValue[] | [Record<string, SqlValue>];

interface SqliteStatement {
  get<T = Row>(...params: Params): T | undefined;
  all<T = Row>(...params: Params): T[];
  run(...params: Params): { changes: number; lastInsertRowid: bigint };
}
interface SqliteConnection {
  readonly path: string;
  readonly readOnly: boolean;
  readonly inTransaction: boolean;
  prepare(sql: string, options?: { bigints?: boolean }): SqliteStatement; // 每连接有界缓存
  exec(sql: string): void;
  atomic<T>(work: () => T): T;                    // 同步回调；顶层 IMMEDIATE，嵌套保存点
  dataVersion(): number;
  backup(targetPath: string): Promise<void>;
  close(): Promise<void>;
}
function openSqlite(options: {
  path: string;
  mode: 'read' | 'write';
  create?: boolean;            // 仅 write；默认 false，文件必须已存在
  busyTimeoutMs: number;       // 必填，Foundation 不给默认值
  journal?: 'wal' | 'keep';    // 仅 write；默认 'keep'
  statementCacheSize?: number; // 默认 128，对齐 Core 现值
  onFact?: FactSink;
}): SqliteConnection;
function sqliteErrorCode(error: unknown): number | undefined; // 扩展码，如 2067
function isSqliteBusy(error: unknown): boolean;               // (errcode & 0xff) === 5

// 操作凭据
interface OperationKey { scope: string; id: string; fingerprint: string }
type OnceOutcome<T> =
  | { status: 'applied'; result: T }
  | { status: 'replayed'; result: T }
  | { status: 'conflict'; storedFingerprint: string };
function ensureOperationReceipts(conn: SqliteConnection): void;
function commitOnce<T>(conn: SqliteConnection, key: OperationKey, work: () => T): OnceOutcome<T>;
function pruneOperationReceipts(conn: SqliteConnection,
  options: { scope: string; committedBefore: number; limit: number }): number;
```

行为契约（编号供将来写入架构文档第 5 节）：

- `SQL-1` `mode: 'read'` 以只读打开，文件不存在时失败且不创建文件；任何写入失败（errcode 8）。`mode: 'write'` 且 `create` 为假时，文件不存在则失败且不创建（用 `file:` URI 的 `mode=rw`，没有先查再开的时间差）。
- `SQL-2` 打开后连接已设置 `busyTimeoutMs`、`foreign_keys = ON`；`journal: 'wal'` 时设 WAL，`'keep'` 不改动现有日志模式。打开途中任一步失败，连接已关闭再抛错。
- `SQL-3` `run()` 的 `lastInsertRowid` 总是 bigint，`changes` 是 number。读取默认得到 number，超出安全整数时抛错；`bigints: true` 的语句读出 bigint。
- `SQL-4` `atomic` 在无事务时用 `BEGIN IMMEDIATE`，在事务中用保存点。外层回滚会撤销已释放的内层。
- `SQL-5` 回调是 async 函数或返回 thenable 时，回滚并抛 `TypeError`，不提交。
- `SQL-6` 取写锁超时得到 `BUSY`（effect none），本次什么也没写。回调抛错时回滚，原样抛出该错误，effect 为 none。
- `SQL-7` `COMMIT` 失败而事务已结束得到 `OUTCOME_UNKNOWN`；事务仍打开则回滚，按 `SQL-6` 处理。回调内事务被自行 `COMMIT`/`ROLLBACK` 而回调未抛错，得到 `OUTCOME_UNKNOWN`。
- `SQL-8` `close()` 可重复调用。关闭后任何调用得到 `CLOSED`。关闭时若有未结束的事务，先回滚，`close()` 以说明原因的错误拒绝，连接仍已关闭。
- `SQL-9` 语句缓存按连接、按 SQL 文本、有容量上限，关闭连接后全部失效。不提供 `iterate`。
- `SQL-10` `dataVersion()` 在本连接提交后不变，其他连接提交后改变。
- `SQL-11` `backup()` 生成可独立打开、`integrity_check` 为 ok 的副本，源连接可以是只读的。
- `SQL-12` `commitOnce` 首次提交：执行 `work`，结果与凭据在同一事务提交，得到 `applied`。同标识同指纹：不执行 `work`，得到 `replayed` 和首次存下的结果。同标识异指纹：不执行 `work`，得到 `conflict`。
- `SQL-13` `work` 抛错或结果无法 JSON 序列化时，业务写入与凭据一起撤销，同一标识可以重新提交。在外层 `atomic` 中调用时，凭据随外层提交或回滚。
- `SQL-14` 两个连接同时提交同一标识，恰好一个 `applied`；其余在锁等待内得到 `replayed` 或 `conflict`，超出等待得到 `BUSY` 并可重提。
- `SQL-15` `pruneOperationReceipts` 每次最多删 `limit` 条早于阈值的凭据。被删除的标识再次提交会被当作首次并再次执行。

## 2 能力对照表

生产代码指 `src`、`lib`、`bin`、`resources`、`scripts`，测试指 `test`。全部【源码】，node:sqlite 一列除注明外为【实测】。

| 能力 | 生产调用（文件:行） | node:sqlite 等价与差异 |
|---|---|---|
| 只读打开且文件必须存在 | `AlembicPlugin@2d5e8e1:lib/host-runtime/mcp/host/read-only-search-executor.ts:65`、`AlembicPlugin@2d5e8e1:lib/host-runtime/mcp/host/read-only-code-guard-executor.ts:47`、`AlembicPlugin@2d5e8e1:lib/host-runtime/mcp/host/read-only-prime-executor.ts:47`、`AlembicPlugin@2d5e8e1:lib/host-runtime/mcp/host/read-only-recipe-map-executor.ts:44`、`AlembicPlugin@2d5e8e1:lib/infrastructure/database/SqliteDatabaseAccess.ts:312`、`AlembicPlugin@2d5e8e1:lib/repository/skills/ProjectSkillKnowledgeRepository.ts:35,77`、`Alembic@a4c5919:lib/infrastructure/database/StrictResetDatabaseAdapter.ts:43,68,110`、`Alembic@a4c5919:lib/recipe-pipeline/generate/strict/StrictExternalSetupRecovery.ts:2563`；`AlembicCore@949c76d:resources/codegraph/native-worker.mjs:35` 已在用 node:sqlite | `readOnly: true`。文件不存在报 errcode 14，不建文件。better-sqlite3 报 `SQLITE_CANTOPEN` |
| 读写打开且必须存在 | `AlembicPlugin@2d5e8e1:lib/repository/guard/RequestScopedGuardMaintenance.ts:31`、`Alembic@a4c5919:lib/infrastructure/database/StrictResetDatabaseAdapter.ts:49` | 无 `fileMustExist`。`file:…?mode=rw` 不存在时报 14 且不建文件 |
| `verbose` 打开选项 | `AlembicCore@949c76d:src/infrastructure/database/DatabaseConnection.ts:256` | 无等价，需在 `prepare` 包装处记录 |
| pragma 设置 | WAL、外键、`busy_timeout = 3000`：`AlembicCore@949c76d:src/infrastructure/database/DatabaseConnection.ts:275-277`、`AlembicCore@949c76d:src/infrastructure/database/SourceIndexDatabase.ts:34-36`；外键与超时：`AlembicPlugin@2d5e8e1:lib/repository/guard/RequestScopedGuardMaintenance.ts:33-34`；`query_only`：`AlembicPlugin@2d5e8e1:lib/host-runtime/mcp/host/read-only-search-executor.ts:68` 等四个只读执行器；`journal_mode = DELETE`：`Alembic@a4c5919:lib/infrastructure/database/StrictResetDatabaseAdapter.ts:51` | 无 `pragma()`，改用 `exec` 或 `prepare().get()`。busy 超时默认 0（better-sqlite3 为 5000），可用 `timeout` 选项。两者默认都开外键 |
| pragma 查询 | `integrity_check`、`foreign_key_check`：`Alembic@a4c5919:lib/infrastructure/database/StrictResetDatabaseAdapter.ts:53-54,71-72,113`、`AlembicCore@949c76d:src/service/production/ProductionPersistenceContracts.ts:363-366,498-501,2450-2453`；`wal_checkpoint`：`Alembic@a4c5919:lib/Bootstrap.ts:338`、`AlembicPlugin@2d5e8e1:lib/bootstrap.ts:217`、`AlembicCore@949c76d:src/service/production/ProductionPersistenceContracts.ts:2428`；`table_info`：`AlembicPlugin@2d5e8e1:lib/repository/recipe-map/ReadOnlyRecipeMapServices.ts:190`、`AlembicCore@949c76d:src/infrastructure/database/migrations/011_guard_violations_attribution.ts:17`、`AlembicAgent@83c1f4d:src/agent/memory/MemoryStore.ts:1021` | `prepare('PRAGMA …').get()/all()` 行为一致；`{ simple: true }` 改取首列 |
| `prepare` 的 get/all/run | 直接调用 `.prepare(` 的行数：Alembic `lib` 39、Core `src` 30、Plugin `lib` 28、Agent `src` 23；Drizzle 内部经 drizzle-orm 0.45.2 `better-sqlite3/session.js:72-106` | 等价。行对象原型为 null，BLOB 为 Uint8Array（better-sqlite3 为 Buffer），可绑定 boolean（better-sqlite3 抛 TypeError），无行时都返回 undefined |
| `iterate`、`pluck`、`raw` | 生产与测试都没有直接调用；`raw()` 只在 drizzle-orm 0.45.2 `better-sqlite3/session.js:94,106` | `iterate` 有；无 `pluck`；`raw` 对应 `setReturnArrays(true)` |
| 事务与嵌套 | better-sqlite3 `transaction()`：`AlembicCore@949c76d:src/infrastructure/database/DatabaseConnection.ts:343,352`（迁移）、`AlembicCore@949c76d:src/repository/knowledge/KnowledgeRepositoryImpl.ts:255-269`（`.immediate()`，唯一一处）、`Alembic@a4c5919:lib/infrastructure/database/StrictResetDatabaseAdapter.ts:26`、`AlembicAgent@83c1f4d:src/agent/memory/MemoryStore.ts:467,861`、`AlembicAgent@83c1f4d:src/agent/memory/MemoryConsolidator.ts:323`（外层事务内调用 `compact()` 的内层事务）。Drizzle `transaction`：Core 13 处，如 `AlembicCore@949c76d:src/repository/base/RepositoryBase.ts:55`、`AlembicCore@949c76d:src/repository/knowledge/KnowledgeUnitOfWork.ts:130`、`AlembicCore@949c76d:src/service/guard/ViolationsStore.ts:284`；`tx.transaction` 0 处 | 无事务辅助，只有 `isTransaction` 和 SQL。drizzle-orm 0.45.2 `better-sqlite3/session.js:37-40` 把事务交给 better-sqlite3，后者 12.10.0 `lib/methods/transaction.js:54` 见已有事务就改用保存点，因此现有嵌套是隐式成立的 |
| `exec` 多语句 | Core 迁移目录 30 处；`AlembicPlugin@2d5e8e1:lib/infrastructure/database/SqliteDatabaseAccess.ts:265` 清表 | 等价 |
| BigInt | 无 `safeIntegers`；`lastInsertRowid` 只出现在结构类型 `AlembicAgent@83c1f4d:src/agent/memory/MemoryStore.ts:51`、`Alembic@a4c5919:lib/recipe-pipeline/generate/completion/CompletionTypes.ts:56`；`AlembicAgent@83c1f4d:src/agent/memory/MemoryStore.ts:999` 防御性接受 bigint | 见第 3 节第 1 条 |
| 自定义函数、扩展加载 | 无 | `function`/`aggregate` 可用；扩展默认禁止（`ERR_INVALID_STATE`），需 `allowExtension` |
| backup | `Alembic@a4c5919:lib/infrastructure/database/StrictResetDatabaseAdapter.ts:45,109`（实例方法） | 模块级 `backup(db, path)` 返回页数。只读源连接可用；源上另有连接持写锁时也成功；副本保留 WAL 头 |
| FTS5 | 生产无（检索资料中为规划） | 内置可用 |
| 错误码判断 | `AlembicCore@949c76d:src/infrastructure/database/DatabaseConnection.ts:166-171` 按字符串 `SQLITE_BUSY*` 判断，调用方 `AlembicCore@949c76d:src/repository/knowledge/KnowledgeUnitOfWork.ts:146`、`AlembicCore@949c76d:src/service/knowledge/commitKnowledgeWrite.ts:97`；`AlembicPlugin@2d5e8e1:lib/infrastructure/database/SqliteDatabaseAccess.ts:269` 按消息 `no such table` 判断；测试 `AlembicCore@949c76d:test/FailureSemanticsCO3.test.ts:111` 伪造 `code: 'SQLITE_BUSY'` | 错误 `code` 恒为 `ERR_SQLITE_ERROR`，数值扩展码在 `errcode`，`errstr` 为类别文字。现有识别器会漏判（【历史】已指出，本次复现）。消息文字相同 |
| `data_version` | `Alembic@a4c5919:lib/infrastructure/cache/CacheCoordinator.ts:96` | 行为相同：本连接提交不变，他连接提交递增，只读连接也能看到 |
| 打开状态、关闭 | `AlembicCore@949c76d:src/infrastructure/database/DatabaseConnection.ts:293,371`、`AlembicCore@949c76d:src/infrastructure/database/SourceIndexDatabase.ts:44,50` 读 `.open` | `isOpen`。重复 `close()` 抛 `ERR_INVALID_STATE`，better-sqlite3 不抛 |

测试代码：Alembic 6、Core 7、Agent 3、Plugin 14 个测试文件直接 `import Database from 'better-sqlite3'`，几乎都是 `new Database(':memory:')` 后交给仓储。Agent 生产代码只依赖结构接口 `AlembicAgent@83c1f4d:src/agent/memory/MemoryStore.ts:42-55`，驱动只在测试中出现。【源码】

## 3 实测差异

| # | 现象 | node:sqlite | better-sqlite3 12.10.0 | 对接口的要求 |
|---|---|---|---|---|
| 1 | 插入 rowid 为 2^53+10 或 2^60 | `run()` 抛 `ERR_OUT_OF_RANGE`，**行已写入**；之后同表自增 rowid 也超界，同样“写入后抛错” | 返回 number，精度静默丢失（2^60 返回 1152921504606847000） | `SQL-3`：run 时临时打开 `setReadBigInts`，实测切换后再关闭不影响其他读取 |
| 2 | 打开 `readBigInts` | `changes` 与 `lastInsertRowid` 都变成 bigint，`COUNT(*)` 也是 bigint | — | 只对 rowid 返回 bigint，避免 Core 20 处 `changes > 0` 与 `1n` 混算（【历史】见过 `1n` 断言失败） |
| 3 | 错误形态 | `Error`，`code: 'ERR_SQLITE_ERROR'`，`errcode` 为扩展码：唯一约束 2067、外键 787、BUSY 5、BUSY_SNAPSHOT 517、RAISE(ROLLBACK) 1811、只读 8、打不开 14 | `SqliteError`，`code: 'SQLITE_CONSTRAINT_UNIQUE'` 等字符串 | `SQL-10` 用 `errcode & 0xff` 判断类别 |
| 4 | 显式事务中一条语句违反约束 | 事务仍打开，之前的写入还在 | — | atomic 捕获后必须主动回滚 |
| 5 | 触发器 `RAISE(ROLLBACK)` | SQLite 自行结束事务；再发 `ROLLBACK` 报“no transaction is active” | — | 回滚前检查 `isTransaction` |
| 6 | 保存点 | 内层回滚、外层提交正确；外层回滚撤销已 RELEASE 的内层；无外层时 `SAVEPOINT` 自己开启事务 | — | `SQL-4` |
| 7 | 两个连接争写锁，`timeout: 150` | `BEGIN IMMEDIATE` 约 170 ms 后报 errcode 5，未进入事务；期间 JS 线程被阻塞 | — | `SQL-6`；写连接宜放在 Worker 内 |
| 8 | DEFERRED 事务先读，别的连接写入后再写 | 0 ms 即报 517，不等待超时，事务仍打开 | — | `SQL-4` 只用 IMMEDIATE |
| 9 | 只读打开不存在的文件 | 报 14，不建文件 | 报 `SQLITE_CANTOPEN` | `SQL-1` |
| 10 | 关闭后使用 | 语句报“statement has been finalized”，`prepare` 报“database is not open”，均为 `ERR_INVALID_STATE` | TypeError“connection is not open” | `SQL-8` 统一为 `CLOSED` |
| 11 | 有未提交事务时关闭 | 关闭成功，事务被回滚，重开看不到写入；之后 `COMMIT` 报 `ERR_INVALID_STATE` | — | `SQL-8` 不得静默 |
| 12 | 迭代器未读完时写入 | 允许，迭代继续（本例未见新行，SQLite 不保证）；同一语句再执行使旧迭代器报“iterator was invalidated”；中途关闭库后迭代报 finalized | 抛“connection is busy executing a query” | `SQL-9` 暂不提供 iterate |
| 13 | async 回调 | `BEGIN` 后 `await`，返回时事务仍打开 | — | `SQL-5` |
| 14 | 只读连接执行 `BEGIN IMMEDIATE` | 成功进入事务，写入时报 8 | — | 只读连接上的 atomic 也会失败于写入而非开始时 |

原始输出由 `01-api-diff.mjs`、`02-tx-busy.mjs` 重新运行得到。【历史】另有：Core 全量 2,537 项在兼容层下通过、直接导出 `DatabaseSync` 时 374 项失败；`@types/node` 26.6.11 缺 `Database` 导出，只能用 `DatabaseSync` 名称；历史迁移摘要算法（`AlembicCore@949c76d:src/infrastructure/database/DatabaseConnection.ts:99` 附近）对迁移文件中的包名敏感。

## 4 凭据设计

**表结构**（Foundation 拥有表名与列，Core 定义 `scope`、`id`、`fingerprint` 的含义）：

```sql
CREATE TABLE IF NOT EXISTS foundation_operation_receipt (
  scope        TEXT    NOT NULL,   -- 业务写入类别，如 knowledge.update
  operation_id TEXT    NOT NULL,
  fingerprint  TEXT    NOT NULL,   -- 规范化请求的摘要，由 Core 计算
  result       TEXT,               -- 首次结果的 JSON；undefined 存 NULL
  committed_at INTEGER NOT NULL,   -- 毫秒时间戳，只用于清理
  PRIMARY KEY (scope, operation_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS foundation_operation_receipt_age
  ON foundation_operation_receipt (scope, committed_at);
```

**判定**：在 `atomic` 里先按主键查。无记录为首次，执行 `work`，再插入凭据；有记录且指纹相同为重放，返回存下的结果，不执行 `work`；指纹不同为冲突，不执行 `work`。冲突作为返回值而不是 Fault：它是调用方复用了标识，不属于第 5.1 节四类技术错误，也不影响“能否重提”。

**同事务**：凭据写在业务写入之后、`COMMIT` 之前，两者原子。嵌套在外层 `atomic` 内时凭据随外层走。主键兜底：即使将来有人绕过 IMMEDIATE，重复插入凭据也会触发约束并撤销业务写入。

**并发**：同一库的两个连接都以 `BEGIN IMMEDIATE` 进入，第二个在 busy 超时内等待，取得锁后看到第一个的凭据，得到 `replayed` 或 `conflict`。等待超时得到 `BUSY`，此时什么都没写，可以原样重提。

**保留与清理**：清理由宿主按 scope 定期调用 `pruneOperationReceipts`，分批删除以缩短持锁时间。保留期必须长于上层可能重提同一标识的最长窗口（含进程重启后的恢复扫描）；过期后重提会再次执行（`SQL-15` 已实测）。凭据表应与业务表同库，独立索引库若要幂等需要自己的凭据表。

**实测结果**（`03-once-crash-race.mjs`，连续 6 轮一致）【实测】：

| 场景 | 结果 |
|---|---|
| 子进程在事务内写了业务行和凭据后 SIGKILL，未提交 | 重开后业务 0 行、凭据 0 条，`integrity_check` ok；同标识重提得到 `applied` |
| 子进程提交后、输出回执前 SIGKILL | 业务 1 行；重提得到 `replayed`，结果等于首次结果，`work` 调用 0 次，业务仍 1 行 |
| 同进程重复提交 | `replayed` |
| 同标识不同指纹 | `conflict`，返回已存指纹，`work` 未执行 |
| `work` 抛错 | 业务 0 行，重提 `applied` |
| 外层 `atomic` 失败 | 内层 `commitOnce` 的凭据与业务行都撤销 |
| 4 进程 × 60 个相同标识，同指纹，超时 3 s | 60 `applied`、180 `replayed`、0 BUSY，每个标识恰好 1 行 |
| 同上，各进程指纹不同 | 60 `applied`、180 `conflict` |
| 同上，超时 0 | 23–26 `applied`，其余多为 `BUSY`，无重复行 |
| 反例：DEFERRED 先读后写，超时 3 s | 每轮 180–214 次立即 BUSY，说明必须用 IMMEDIATE |
| 清理 `limit: 3` 两次 | 删 3、2 条；已删标识重提再次 `applied`，业务出现第 2 行 |

## 5 迁移次序（风险从低到高）

| # | 调用方 | 阻碍 | 验证方法 |
|---|---|---|---|
| 1 | `AlembicCore@949c76d:resources/codegraph/native-worker.mjs:34-117` | 已用 node:sqlite 只读打开，只需换成 `openSqlite({ mode: 'read' })` | Core 的 CodeGraph 原生索引测试；对比文件与边列表哈希 |
| 2 | Plugin 开发脚本 `AlembicPlugin@2d5e8e1:scripts/rebuild-local-knowledge-indexes.mjs:162`、`AlembicPlugin@2d5e8e1:scripts/lib/codex-recipe-loop-evidence-checker.mjs:184`、`AlembicPlugin@2d5e8e1:scripts/audit-project-context-plugin.ts:513` | 只读；无 | 对同一临时库新旧输出逐字节比较 |
| 3 | Plugin 只读 MCP：`AlembicPlugin@2d5e8e1:lib/host-runtime/mcp/host/read-only-*-executor.ts` 四个、`AlembicPlugin@2d5e8e1:lib/repository/*/ReadOnly*Services.ts`、`ProjectSkillKnowledgeRepository.ts`、`SqliteDatabaseAccess.ts` 只读部分 | 类型写死 `better-sqlite3` 的 `Database`；`AlembicPlugin@2d5e8e1:lib/repository/recipe-map/ReadOnlyRecipeMapServices.ts:190` 用 `pragma()`；行原型、BLOB 类型变化；连接跨 `await` 使用（单请求内） | Plugin 只读与指纹相关测试（【历史】47/47）；`--no-addons` 下启动 MCP 并调用四个只读工具 |
| 4 | Alembic 自行开库的部分：`Alembic@a4c5919:lib/infrastructure/database/StrictResetDatabaseAdapter.ts:39-96`、`Alembic@a4c5919:lib/recipe-pipeline/generate/strict/StrictExternalSetupRecovery.ts:2563` | `backup` 改模块函数；pragma 改 `prepare`；`fileMustExist` 改 URI | Alembic `StrictResetAndPublicCas`、`StrictExternalSetupRecovery` 测试；备份副本 `integrity_check` 与表计数 |
| 5 | Agent `MemoryStore` / `PersistentMemory` | 生产只依赖结构接口，但要求 `transaction(fn)` 返回函数并可嵌套；连接由宿主注入，实际来自 Core 主库 | `04-agent-memory.mjs` 已在 Agent 现有编译产物上验证：平铺 BEGIN 时嵌套报“cannot start a transaction within a transaction”，保存点版本 4/4 通过；【历史】三份测试 179/179。正式准入应在 Agent 测试中换成 Foundation 连接再跑 179 项 |
| 6 | `AlembicCore@949c76d:src/infrastructure/database/SourceIndexDatabase.ts:31`（可重建） | 经 `drizzle-orm/better-sqlite3`；0.45.2 无 node:sqlite 适配器，需 Drizzle 1.0 RC（【历史】rc.6，21 个类型错误、7 个失败后修通）；Drizzle 的事务与 `atomic` 必须二选一 | 【历史】旧→新→旧重开、源码图查询结果哈希一致；加 `--no-addons` |
| 7 | `AlembicPlugin@2d5e8e1:lib/repository/guard/RequestScopedGuardMaintenance.ts:27` | 读写、Drizzle、直接构造 Core 仓储，随 Core 主库 | Guard 维护测试；双宿主同时写入 |
| 8 | Core 主库 `AlembicCore@949c76d:src/infrastructure/database/DatabaseConnection.ts`、迁移、全部仓储；`Alembic@a4c5919:lib/infrastructure/cache/CacheCoordinator.ts:96`、`Alembic@a4c5919:lib/Bootstrap.ts:338`、`Alembic@a4c5919:lib/infrastructure/database/StrictResetDatabaseAdapter.ts:100`；`AlembicPlugin@2d5e8e1:lib/bootstrap.ts:217` | Drizzle 驱动；13 处 Drizzle 事务和 `.immediate()`；`isSqliteBusyError`；迁移摘要；全局连接登记 `ACTIVE_DATABASE_CONNECTIONS_BY_ROOT`；用户历史库 | Core 全量测试；旧库升级与回退重开；含未检查点 WAL 的备份；双宿主并行；强制中断；三平台打包 |

## 6 未验证事项

- Drizzle 1.0 RC 的 node-sqlite 适配器本机未安装，未验证它的 `transaction` 能否在已有事务时改用保存点，也未验证能否把 Foundation 连接交给它而不暴露底层句柄。这决定第 5 节第 6、8 项，以及 `SQL-4` 与 Drizzle 事务是否会出现两套机制（违反原则 2）。
- 只验证了 SIGKILL。未验证断电、磁盘写满、`COMMIT` 时 I/O 错误。`SQL-7` 的 `OUTCOME_UNKNOWN` 分支没有被真实触发过。
- 竞争只在同机多进程、WAL 下验证；未验证 Worker 线程持有连接时的同一组实验，也未验证网络文件系统。
- 回调内自行 `COMMIT` 后 `SQL-7` 的判定只基于 `isTransaction` 观察，未写原型测试。
- `SQL-8` 关闭时回滚并拒绝、`SQL-9` 缓存上限，只有底层行为实测，没有原型。
- 凭据 `result` 用 JSON，含 bigint、Uint8Array 的结果不能直接存；需要 Core 决定结果是否只存引用（如行 ID）。
- Agent 只跑了 4 个场景的对照，不是 179 项全量；Plugin、Alembic 迁移项的数字均来自历史实验。
- 只在 macOS arm64、SQLite 3.54.1 上实测。node:sqlite 稳定度为 1.2（【历史】），跨 Node 补丁版本的错误码与选项名可能变化。

## 7 实验脚本

`docs/research/sqlite-probes/` 下 5 个文件，只依赖 Node 26.13.1，在任意目录运行。数据库写在 `PROBE_DIR`，未设置时新建系统临时目录。不要指向用户真实的 Alembic 数据目录。

| 文件 | 内容 | 运行 |
|---|---|---|
| `01-api-diff.mjs` | 打开选项、run 与 BigInt、行与 BLOB、错误形态、关闭后使用、迭代中写入、backup、FTS5；给出 better-sqlite3 目录时并列对照 | `node 01-api-diff.mjs [better-sqlite3 包目录]` |
| `02-tx-busy.mjs` | 事务中抛错后的状态、RAISE(ROLLBACK)、保存点、busy、DEFERRED 升级、data_version、async 回调 | `node 02-tx-busy.mjs` |
| `once-proto.mjs` | `atomic` / `commitOnce` / `pruneReceipts` 原型（被 03 导入） | — |
| `03-once-crash-race.mjs` | 第 4 节全部场景，自行启动并杀死子进程 | `node 03-once-crash-race.mjs` |
| `04-agent-memory.mjs` | 用 Agent 现有 `dist` 对照三种连接的记忆事务 | `HOME=<临时目录> node 04-agent-memory.mjs <AlembicAgent 目录>` |

将来转为正式测试时，01、02 对应 `SQL-1` 至 `SQL-11` 的底层前提，03 对应 `SQL-12` 至 `SQL-15`，04 对应 M3 准入条件“Agent 记忆事务对照通过”。

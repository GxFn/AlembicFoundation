# 存储模块设计：sqlite 与 receipts

2026-12-15 · 已定稿，待 M1 通过后实现 · 依据见 `docs/research/sqlite.md`

实现这两个模块时，第一步是把第 2、3 节的接口和契约移入 `docs/architecture.md` 第 5 节（5.10、5.11），之后以架构文档为准，并把本文缩减为设计理由。

## 1 决定

| 编号 | 决定 | 理由 |
|---|---|---|
| S1 | 分成 `foundation-node/sqlite`（连接与事务）和 `foundation-node/receipts`（只执行一次的写入）两个子路径 | 连接是所有存储的基础；凭据只是建在连接上的一张表，用不到的调用方不应引入 |
| S2 | 只用 `node:sqlite`，不提供 better-sqlite3 兼容层 | 项目在开发期，没有过渡需求 |
| S3 | 事务只有 `atomic()` 一个入口 | 两套事务机制并存时，无法保证嵌套与回滚 |
| S4 | Core 继续使用 Drizzle 时，由 Core 写一个薄会话适配，让 Drizzle 的 `prepare` 与 `transaction` 都落到 `SqliteConnection` 上 | 研究指出 Drizzle 0.45.2 没有 `node:sqlite` 驱动。Drizzle 的同步会话只需要 get、all、run、按数组取行和事务四种能力，连接全部提供。Foundation 不依赖 Drizzle，用开发依赖写一条对照测试证明可行 |
| S5 | 写事务一律 `BEGIN IMMEDIATE` | 先读后写的延迟事务遇到写锁会立即失败，不等待超时 |
| S6 | `lastInsertRowid` 一律 bigint | `node:sqlite` 在行号超出安全整数时会先写入再抛错，违反“如实上报” |
| S7 | 写连接默认 WAL，语句缓存固定 128 条，不做成选项 | 没有调用方需要别的值。只有整库重置需要 `delete` 日志模式 |
| S8 | 不提供迁移框架 | 迁移内容属于领域。Core 已有自己的迁移记录，改为调用 `atomic()` 即可 |

连接是同步的，会阻塞所在线程。大批写入、全量扫描和建索引，应由宿主把连接放进 `/worker` 的入口文件中执行。`/sqlite` 不自行创建线程。

## 2 sqlite

运行时只导入 `node:sqlite`、`node:url` 与 `/fault`。

```ts
type SqlValue = null | number | bigint | string | Uint8Array;
type Params = SqlValue[] | [Record<string, SqlValue>];

interface Statement<Row> {
  get(...params: Params): Row | undefined;
  all(...params: Params): Row[];
  run(...params: Params): { changes: number; lastInsertRowid: bigint };
}
interface SqliteConnection {
  readonly path: string;
  readonly readOnly: boolean;
  readonly inTransaction: boolean;
  prepare<Row = Record<string, SqlValue>>(sql: string,
    options?: { bigints?: boolean; arrays?: boolean }): Statement<Row>;
  exec(sql: string): void;
  atomic<T>(work: () => T): T;
  dataVersion(): number;
  backup(targetPath: string): Promise<void>;
  close(): Promise<void>;
}
function openSqlite(options: {
  path: string;                        // 允许 ':memory:'
  mode: 'read' | 'write';
  create?: boolean;                    // 仅 write，默认 false
  busyTimeoutMs: number;               // 必填
  journalMode?: 'wal' | 'delete';      // 仅 write，默认 'wal'
  onFact?: FactSink;                   // 最外层事务结束时上报 op: 'sqlite.atomic'
}): SqliteConnection;
function sqliteErrorCode(error: unknown): number | undefined;   // 扩展错误码
```

- `SQL-1` 只读打开时，文件不存在则失败且不创建任何文件，任何写入都失败。可写打开且 `create` 为假时，文件不存在同样失败且不创建，判断与打开之间没有时间差。
- `SQL-2` 打开成功后，外键约束、锁等待时间和日志模式均已生效。打开途中任一步失败，连接先关闭再抛错。
- `SQL-3` `run()` 的 `lastInsertRowid` 总是 bigint，`changes` 总是 number。写入已生效时，`run()` 不因行号过大而抛错。
- `SQL-4` 读取默认返回 number，超出安全整数时抛错。`bigints` 返回 bigint，`arrays` 按列顺序返回数组。
- `SQL-5` `atomic()` 最外层使用 `BEGIN IMMEDIATE`，嵌套使用保存点。内层抛错只撤销内层，外层回滚撤销全部。
- `SQL-6` 回调返回 Promise 时回滚并抛 `TypeError`。
- `SQL-7` 回调抛错时回滚，并原样抛出该错误。
- `SQL-8` 等待写锁超时得到 `BUSY`，没有写入任何内容。
- `SQL-9` 提交失败且无法确认结果时得到 `OUTCOME_UNKNOWN`。事务仍然打开时先回滚，再按原错误处理。回调自行结束了事务，也得到 `OUTCOME_UNKNOWN`。
- `SQL-10` `close()` 可重复调用，之后的任何调用得到 `CLOSED`。关闭时事务未结束则先回滚，`close()` 以说明原因的错误拒绝，连接仍然关闭。
- `SQL-11` `dataVersion()` 只在其他连接提交后变化。它只能提示“有变化”，不能当作业务版本号。
- `SQL-12` `backup()` 产生可独立打开且完整性检查通过的副本，只读连接也可以作为来源。

除 `BUSY`、`CLOSED`、`OUTCOME_UNKNOWN` 外，SQLite 错误原样抛出，由调用方用 `sqliteErrorCode` 判断约束冲突等情况。

## 3 receipts

运行时只导入 `/sqlite` 的类型，不产生额外依赖。

```ts
interface OperationKey { scope: string; id: string; fingerprint: string }
type OnceResult<T> =
  | { status: 'applied'; result: T }
  | { status: 'replayed'; result: T }
  | { status: 'conflict' };

function createReceipts(connection: SqliteConnection): {
  commitOnce<T>(key: OperationKey, work: () => T): OnceResult<T>;
  prune(options: { scope: string; committedBefore: number; limit: number }): number;
};
```

- `ONCE-1` 首次提交时，`work` 的写入、返回值和凭据在同一事务中落盘，得到 `applied`。
- `ONCE-2` 同一标识、同一指纹再次提交时不执行 `work`，得到 `replayed` 和首次的返回值。
- `ONCE-3` 同一标识、不同指纹时不执行 `work`，得到 `conflict`。不同 `scope` 的相同标识互不影响。
- `ONCE-4` `work` 抛错或返回值不能序列化为 JSON 时，业务写入与凭据一起撤销，同一标识可以再次提交。
- `ONCE-5` 在外层 `atomic()` 中调用时，凭据随外层一起提交或回滚。
- `ONCE-6` 多个连接或进程同时提交同一标识，恰好一个得到 `applied`。
- `ONCE-7` 进程在提交前退出，再次提交得到 `applied`；在提交后、返回前退出，再次提交得到 `replayed`。
- `ONCE-8` `prune()` 单次删除不超过 `limit` 条。凭据被清理后，同一标识会被当作首次提交再次执行。

**保留期必须长于上层可能重新提交的最长时间。** 标识和指纹由 Core 定义，保留期由宿主决定。

`OUTCOME_UNKNOWN` 的标准处置由此固定为：用同一个标识重新提交。没有使用 `commitOnce` 的写入，仍需自行核对。

## 4 验收重点

- `ONCE-6`、`ONCE-7` 必须用真实子进程和强制终止验证，不能只在同一进程内模拟。
- 用 drizzle-orm 作为开发依赖，写一个不超过约 80 行的会话适配测试，验证查询、写入、按数组取行和嵌套事务都经过 `SqliteConnection`，嵌套回滚符合 `SQL-5`。如果 Drizzle 内部接口使这件事不可行，停下来报告证据，不要改用第二套事务。
- 复用 `docs/research/sqlite-probes/` 中的场景，转成正式测试后删除探测脚本。

# 存储模块设计：sqlite 与 receipts

2026-12-15 · 已实现（M2）· 依据见 `docs/research/sqlite.md`

接口与编号契约已移入 `docs/architecture.md` 第 5.10、5.11 节，以架构文档为准。本文只保留决定、理由和实现要点。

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

## 2 实现要点

- 路径一律用 `pathToFileURL` 转成 `file:` URL 再打开，按模式加 `mode=ro`、`rw` 或 `rwc`（`SQL-1`），所以需要 `node:url`。node:sqlite 把 `file:` 开头的字符串当作 URI：`file:x.db?mode=memory` 会打开内存库，`file:plain.db` 会建出 `plain.db`；转成 URL 后 `?`、`#`、`%` 都被编码，名字按字面使用。`mode=rw` 让“文件必须存在”与打开成为同一步。URL 在打开时解析一次，备份的只读连接沿用；备份的临时目标同样转成 URL。
- 切换日志模式要把读锁升级为独占锁，SQLite 为避免死锁此时不调用忙等待，立即报忙：两个进程同时首次打开新库时约三成失败。`openSqlite()` 在 `busyTimeoutMs` 内每 5 ms 重试一次（同步等待用 `Atomics.wait`），超时先关闭连接再得到 `BUSY`（`SQL-8`）。已是目标模式时 SQLite 不取锁，第一次就成功。
- `run()` 临时打开该语句的 `setReadBigInts`，执行后恢复，再把 `changes` 转回 number（`SQL-3`、决定 S6）。
- 嵌套 `atomic()` 的保存点按层编号（`alembic_atomic1`、`alembic_atomic2`……）。回调释放了调用方在它之前开的保存点时，最内层的保存点随之释放：同名时 `RELEASE` 会落到外层的保存点而静默成功，按层编号则 `RELEASE` 失败，按 `SQL-9` 得到 `OUTCOME_UNKNOWN`。
- 回调抛错或提交失败后尝试撤销（最外层 `ROLLBACK`，嵌套 `ROLLBACK TO` 加 `RELEASE`）。撤销成功说明事务仍在，原错误照旧（`SQL-7`）；撤销失败说明事务或保存点已不在（磁盘已满、`RAISE(ROLLBACK)` 让 SQLite 自行回滚，或回调自行提交、回滚、释放），得到 `OUTCOME_UNKNOWN`，原错误作为 `cause`（`SQL-9`）。回调关闭了连接时不再撤销，关闭已经回滚（`SQL-10`）。
- 回调正常返回后直接提交，不单独检查事务是否还在：回调结束了事务时 `COMMIT` 失败、回滚也失败，同样得到 `OUTCOME_UNKNOWN`，`cause` 是提交的错误（`SQL-9`）。延迟外键约束会让 `COMMIT` 失败而事务仍然打开，这是“先回滚，再按原错误处理”的可复现情形；忙错误按 `SQL-8` 转为 `BUSY`。
- `Statement` 的三个方法与 `exec()` 先检查：处于 `atomic()` 回调中而事务已不在时抛 `OUTCOME_UNKNOWN`，不执行（`SQL-13`）。嵌套 `atomic()` 开保存点前同样检查，否则 `SAVEPOINT` 会在事务之外开启新事务。
- `backup()` 不用本连接：node 的 `backup()` 在来源连接处于写事务时某一步立即报忙，并以错误码 0（“not an error”）拒绝、留下 0 字节文件；多步复制时其他连接每次写入都让它从头再来，持续写入下永远完不成。现在每次备份另开只读连接，先用 `BEGIN; SELECT` 取读锁（等待超时的错误码 5 在这里保留，node 的 `backup()` 会把它报成 0），再以 node 接受的最大步长 2³¹−1 一步复制这个读事务看到的全部页。node 不接受 0 或负数步长。复制写到目标目录中的临时文件，成功后改名替换目标，失败时删除（`SQL-12`），所以需要 `node:fs/promises`。
- 备份先让出一次再取读锁：在 `atomic()` 回调中调用时，读锁在该事务提交后才取；delete 日志模式下读者的共享锁会挡住提交。代价：delete 日志模式下备份在途时，同一线程上的提交要等到读锁释放，而释放要回到事件循环，所以这次提交会等满 `busyTimeoutMs` 后得到 `BUSY`。
- `read()` 用延迟的 `BEGIN`，不取写锁（`SQL-14`）。WAL 模式下第一次读取时取得快照，之后的读取都读这个快照，删表后才准备的语句也一样；delete 模式下读事务的共享锁挡住其他连接的提交，内容同样不变，代价与备份相同：回调执行期间其他连接的提交要等待。已在事务中时直接执行；先经 `SQL-13` 的检查，事务已被结束的 `atomic()` 回调中不会另开读事务。回调中的写入把读事务升级为写事务：有竞争时 SQLite 不调用忙等待，立即失败（WAL 下快照已旧为 517，另一连接持写锁为 5）；回调写过而提交失败时事务仍开着，回滚后原样抛出。
- `close()` 在开始时同步关闭本连接，锁随之释放；进行中的备份用自己的连接，`close()` 等它们结束后才兑现（`SQL-10`）。
- 凭据表 `foundation_operation_receipt` 以 `(scope, operation_id)` 为主键，`createReceipts()` 建表。判定在一个 `atomic()` 里：先查凭据，没有才执行 `work` 并写入凭据，所以写锁保证了 `ONCE-6`，主键再兜底一次。
- 凭据结果存 JSON。`undefined` 存为 NULL；`JSON.stringify` 抛错（如 bigint、循环引用）时整个事务回滚（`ONCE-4`）。`work` 返回 Promise 同样拒绝，理由与 `SQL-6` 相同。

## 3 验收方式

- `ONCE-6`、`ONCE-7`、`SQL-8` 用真实子进程验证（`tests/fixtures/sqlite-child.mjs`），先后用进程间的行信号控制，不用固定等待。`ONCE-7` 的“提交后、返回前”在 `onFact` 回调里阻塞后被父进程 SIGKILL，该回调位于 `COMMIT` 之后、`atomic()` 返回之前。
- Drizzle 会话适配见 `tests/drizzle-session.ts`，对照测试见 `tests/drizzle.test.ts`，drizzle-orm 只作开发依赖。
- 调研探测脚本中仍适用的断言已转成 `tests/sqlite.test.ts`、`tests/receipts.test.ts`，脚本已删除。

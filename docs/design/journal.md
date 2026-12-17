# 任务记录模块设计：journal

2026-12-15 · 已实现（M3）· 需求见 `docs/research/journal.md`

接口与编号契约已移入 `docs/architecture.md` 第 5.16 节，以架构文档为准。本文只保留决定、理由和实现要点。

## 1 决定

| 编号 | 决定 | 理由 |
|---|---|---|
| J1 | 只有当前持有者能写。写入只校验本次持有的租约，不再要求调用方提供预期版本 | 每次取得生成一个租约，只在取得它的进程中，进程内的提交是同步的，租约已经排除了所有并发覆盖。`version` 仅供读取方判断有无变化。原先校验代次，回滚的取得会让两个持有者共用代次（评审 D1），改为租约 |
| J2 | 用进程持有的文件锁判断持有者是否存活，不用进程号、心跳和时间 | 进程无论怎样退出，操作系统都会释放锁。不受进程号复用、时钟变化和进程暂停影响 |
| J3 | 只能接管同一宿主种类、且已退出实例的记录 | 主仓不处理插件的任务，反之亦然。对方已退出时，读取方可以用 `isOwnerAlive` 如实展示“已中断” |
| J4 | 过期持有者的写入以返回值 `stale` 说明，不抛错 | 这是接管后的正常结果，调用方必须处理，不应混入异常 |
| J5 | 结束后的记录不可再写 | 取代各处对终态的重复判断 |
| J6 | 不认识任务状态、事件种类和可见性 | 这些是业务规则。`state` 与事件内容对本模块是不透明的 JSON |
| J7 | 接收宿主给的 `SqliteConnection`，不自行选择数据库 | 宿主可以让任务状态与业务写入处于同一事务 |
| J8 | 存活检测作为内部实现，不单独公开 | 目前只有本模块使用 |

没有提供、也不要自行添加：跨宿主取消、强制接管仍存活的持有者、全局事件流、事件订阅推送、状态迁移表、过期时间与续租。

## 2 标准用法

```ts
// 启动：收尾上一个已退出实例留下的任务
for (const record of journal.list({ host: 'daemon', finished: false, limit: 1000 })) {
  const result = journal.takeOver(record.key);
  if (result.status === 'taken') {
    result.holder.commit({ state: interrupted(record.state), events: [restarted], finish: true });
  }
}

// 正常关闭：一次提交内收尾自己仍持有的任务
connection.atomic(() => {
  for (const holder of journal.holding()) {
    holder.commit({ state: shutdown(holder.key), events: [stopped], finish: true });
  }
});
await journal.close();
```

读取方按页取事件，自行过滤不可见的事件，再把 `next` 原样交给前端。`next` 表示“服务端已确认读到这里”，因此被过滤的事件不会让前端误判为漏掉。首次读取或收到 `reset` 时，从 `floor - 1` 开始。

## 3 实现要点

以下实测都在 macOS 上进行，Linux 的结果由 CI 中的同一组测试给出。

- **判活只取共享锁。** 持有者用 `BEGIN EXCLUSIVE` 一直持有 `<instance>.lock` 的独占锁；判活以只读、零等待打开该文件并读一次 `sqlite_schema`，得到忙即存活（`JRN-6`）。原设计“以零等待尝试取得独占事务”在并发下不成立：4 个进程各对同一个已退出实例的锁文件判活 2000 次，独占方式各有 1681～1718 次误判为存活（探测者之间互相挡住），共享方式为 0。共享锁之间不冲突，持有者的独占锁挡住所有共享锁，判定只取决于持有者。
- **锁文件的日志放在内存。** 空库上的写事务要初始化第一页，默认的日志模式会为此建出 512 字节的 `-journal` 文件，持有者被 SIGKILL 后留在目录中。`PRAGMA journal_mode = MEMORY` 后只剩 0 字节的锁文件，判活结果不变；`OFF` 在这里不生效（仍报告 `delete`）。
- **锁文件的删除。** `close()` 释放锁后删除自己的文件；`takeOver()` 判定原实例已退出并改写记录后删除原实例的文件。`isOwnerAlive()` 不删除：它对只读连接同样可用，记录也可能是调用方传入的。锁文件不存在即判为已退出，因为实例标识随机生成、从不复用，且记录只会在 `openJournal` 取得锁之后才指向新的实例。“不存在”只认 `stat` 的 `ENOENT`：原实现在打不开时用 `existsSync` 确认，它把 `EACCES` 也当作不存在，锁目录对判活方不可检索时存活的实例被判为已退出并被接管（评审 p3，挑错 06）。现在先打开、打不开再 `stat`：持有者在两步之间关闭并删除文件时得到 `ENOENT`，判为已退出，正确；其余错误原样抛出。
- **同一进程内的判活。** SQLite 在进程内按 inode 记录锁，同一进程的另一个连接同样得到忙；POSIX 锁在关闭任一描述符时整体释放，SQLite 因此把锁仍被持有时关闭的描述符留到之后复用。同一进程判活 5000 次后打开的描述符只多 1 个，关闭持有者后回落。
- **锁目录。** `lockDirectory` 在打开时用 `path.resolve` 解析成绝对路径，之后改变工作目录不影响。node:sqlite 只把 `file:` 开头的字符串当作 URI，绝对路径不以它开头，所以按字面使用，不需要 `node:url`；名为 `file:locks?mode=memory#x` 的目录实测按字面创建和使用。目录只为可写实例创建。
- **打开的次序。** 先在 `atomic()` 中建表，再建锁目录和锁文件：建表等写锁超时得到 `BUSY`（`SQL-8`）时，不会留下无人关闭的锁连接。
- **表结构。** `foundation_journal` 以 `id` 为主键、`key` 唯一，`head` 保存最新的事件序号，`lease` 保存本次持有的租约；`foundation_journal_event` 以 `(record, seq)` 为主键，不带 rowid。`(host, finished, updated_at)` 上有索引，供 `prune()` 与按宿主列举。
- **租约。** 每次取得（`create`、`takeOver`）生成一个随机租约写进记录，持有者绑定 `(id, lease)`（`JRN-2`）。原实现绑定 `(id, epoch)`，以为 `AUTOINCREMENT` 保证 `id` 不复用，但这只对已提交的删除成立：回滚的插入不占用 `id`，`sqlite_sequence` 随事务回滚，下一条新记录复用同一个 `id`、代次同为 1；回滚的接管让另一个实例随后得到相同的代次。取得所在的事务回滚后，留下的持有者因此能写到别的记录上（评审 p1、p1b、p2、p5，挑错 01、02）。租约对不上即 `stale`，同一实例回滚后重新取得也一样；`id` 是否复用不再要紧，所以不用 `AUTOINCREMENT`。`id` 只是内部编号，在清理后可能复用，不对外暴露（`JournalRecord` 没有 `id`）。`epoch` 只供读取方判断接管次数，租约不公开。
- **提交。** 一条 `UPDATE … WHERE id = ? AND lease = ? AND finished = 0 RETURNING version, head` 同时完成校验与改写，没有返回行即 `stale`（`JRN-2`、`JRN-4`）；随后按 `head` 写入事件，并删除 `seq <= head - maxEvents` 的事件（`JRN-7`、`JRN-9`），都在同一个 `atomic()` 中（`JRN-3`、`JRN-12`）。事件序号来自记录里保存的 `head`，裁剪和接管都不改变它。
- **接管。** 读记录、判活、改写都在一个 `atomic()` 中，判活时本连接持有数据库的写锁。多个进程同时接管时依次进入，后来者看到的已是胜者的新实例，判活为存活，得到 `alive`（`JRN-5`）。接管写入新的实例、租约与代次。判定次序为 `missing`、`finished`、`foreign`、`alive`，最后 `taken`。
- **读事件。** 记录、最小保留序号与本页在同一个 `read()` 快照中读取；分开读取时，另一个进程的提交与裁剪可能落在两次读取之间，游标之后被裁掉的事件会被静默跳过而不是得到 `reset`（测试中用不停提交的子进程复现）。没有保留事件时 `floor` 取 `head + 1`，游标 `head` 仍然有效。
- **入口校验。** node:sqlite 把孤立代理项换成 U+FFFD 再绑定，不拒绝的话 `'\uD800'` 与 `'\uDC00'` 会落到同一条记录上；SQLite 把负数 `LIMIT` 当作不限。两者都在入口拒绝（`JRN-14`），只读连接上的 `create()`、`takeOver()`、`prune()` 同样在入口拒绝（`JRN-11`）。

## 4 验收方式

- 多进程测试用真实子进程（`tests/fixtures/journal-child.mjs`），先后用进程间的行信号控制，不用固定等待；测试结束时 `reap()` 对仍在运行的子进程先发 SIGCONT 再发 SIGKILL，并等它们退出，失败路径同样执行。
- `JRN-3`：在外层 `atomic()` 内提交后阻塞再被 SIGKILL，什么都没有生效；在 `onFact`（`COMMIT` 之后、`atomic()` 返回之前）阻塞再被 SIGKILL，全部生效；不停提交的进程在任意时刻被 SIGKILL，状态、版本与事件始终一致。
- `JRN-5`：持有者被 SIGKILL 后 4 个进程同时接管，恰好一个得到 `taken`，其余得到 `alive`，原实例的锁文件被删除。
- `JRN-6`：SIGKILL 与不关闭就退出判为已退出；SIGSTOP（等到 `ps` 报告进程已停止）与同步卡住判为存活；4 个进程同时对已退出与存活的实例各判活数百次，结果全部正确。
- “原持有者恢复后的写入得到 `stale`”：被 SIGKILL 的进程不会恢复，因此用 SIGSTOP 暂停持有者、外部删除它的锁文件（已知限制中的情形），接管后 SIGCONT，原持有者的提交得到 `stale`，记录与事件不变（`JRN-2`）。
- daemon 与 plugin 各有一个进行中的任务，daemon 重启和正常关闭后，plugin 的记录与事件不变，并能正常提交完成（`JRN-5`）。写入 10 条事件后重启并再写 1 条，用游标 10 读取恰好得到第 11 条（`JRN-7`）。

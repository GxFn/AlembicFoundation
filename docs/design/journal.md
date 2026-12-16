# 任务记录模块设计：journal

2026-12-15 · 已定稿，待 `/sqlite` 完成后实现 · 需求见 `docs/research/journal.md`

实现时先把第 2 节移入 `docs/architecture.md` 第 5 节，之后以架构文档为准。

## 1 决定

| 编号 | 决定 | 理由 |
|---|---|---|
| J1 | 只有当前持有者能写。写入只校验持有者代次，不再要求调用方提供预期版本 | 同一代次只存在于一个进程，进程内的提交是同步的，代次已经排除了所有并发覆盖。`version` 仅供读取方判断有无变化 |
| J2 | 用进程持有的文件锁判断持有者是否存活，不用进程号、心跳和时间 | 进程无论怎样退出，操作系统都会释放锁。不受进程号复用、时钟变化和进程暂停影响 |
| J3 | 只能接管同一宿主种类、且已退出实例的记录 | 主仓不处理插件的任务，反之亦然。对方已退出时，读取方可以用 `isOwnerAlive` 如实展示“已中断” |
| J4 | 过期持有者的写入以返回值 `stale` 说明，不抛错 | 这是接管后的正常结果，调用方必须处理，不应混入异常 |
| J5 | 结束后的记录不可再写 | 取代各处对终态的重复判断 |
| J6 | 不认识任务状态、事件种类和可见性 | 这些是业务规则。`state` 与事件内容对本模块是不透明的 JSON |
| J7 | 接收宿主给的 `SqliteConnection`，不自行选择数据库 | 宿主可以让任务状态与业务写入处于同一事务 |
| J8 | 存活检测作为内部实现，不单独公开 | 目前只有本模块使用 |

没有提供、也不要自行添加：跨宿主取消、强制接管仍存活的持有者、全局事件流、事件订阅推送、状态迁移表、过期时间与续租。

## 2 接口与契约

运行时只导入 `node:sqlite`、`node:crypto`、`node:path`、`node:fs` 与 `/fault`。

```ts
interface JournalRecord<S> {
  readonly key: string;
  readonly host: string;          // 宿主种类，例如 'daemon'、'plugin'
  readonly instance: string;      // 宿主实例标识，每次 openJournal 生成
  readonly epoch: number;         // 持有者代次，从 1 开始
  readonly version: number;       // 每次提交加一
  readonly finished: boolean;
  readonly state: S;
  readonly createdAt: number;
  readonly updatedAt: number;
}
interface Holder<S, E> {
  readonly key: string;
  commit(change: { state?: S; events?: readonly E[]; finish?: boolean }):
    | { status: 'committed'; version: number }
    | { status: 'stale' };
}
type TakeOver<S, E> =
  | { status: 'taken'; record: JournalRecord<S>; holder: Holder<S, E> }
  | { status: 'alive' | 'foreign' | 'finished' | 'missing' };
type EventPage<E> =
  | { status: 'ok'; events: { seq: number; at: number; data: E }[]; next: number; more: boolean }
  | { status: 'reset'; floor: number; head: number }
  | { status: 'missing' };

interface Journal<S, E> {
  create(key: string, state: S, events?: readonly E[]): Holder<S, E>;
  holding(): Holder<S, E>[];                       // 本实例持有且未结束的记录
  get(key: string): JournalRecord<S> | undefined;
  list(options: { host?: string; finished?: boolean; limit: number }): JournalRecord<S>[];
  isOwnerAlive(record: JournalRecord<S>): boolean;
  takeOver(key: string): TakeOver<S, E>;
  events(key: string, options: { after: number; limit: number }): EventPage<E>;
  prune(options: { finishedBefore: number; limit: number }): number;
  close(): Promise<void>;
}
function openJournal<S, E>(options: {
  connection: SqliteConnection;
  host: string;
  lockDirectory: string;       // 同一数据库的所有宿主必须使用同一目录
  maxEvents: number;           // 每条记录保留的事件数
}): Journal<S, E>;
```

- `JRN-1` `create()` 把初始状态和事件在同一事务写入，记录归当前实例持有，代次为 1。
- `JRN-2` 只有当前代次的持有者能提交。代次已变化或记录已结束时返回 `stale`，不写入任何内容。
- `JRN-3` 一次提交中的状态、事件和结束标记同时生效或同时不生效，包括进程在任意时刻被强制终止的情况。
- `JRN-4` `finish` 之后记录不可再写，也不可接管。
- `JRN-5` `takeOver()` 只在宿主种类相同、原实例已退出且记录未结束时成功，代次加一。多个进程同时接管，恰好一个得到 `taken`。
- `JRN-6` 实例以任何方式退出后都会被判定为已退出，包括强制终止。仍在运行、被暂停或卡住的实例始终判定为存活。
- `JRN-7` 事件序号在单条记录内从 1 连续递增并持久保存，重启和接管后不回退、不重复。
- `JRN-8` `events()` 返回 `after` 之后的事件，`next` 是下一次读取应使用的游标。游标早于保留范围或晚于最新序号时返回 `reset`，不返回空列表。
- `JRN-9` 每条记录最多保留 `maxEvents` 条事件，超出时在同一事务中裁剪最旧的。
- `JRN-10` `prune()` 只删除本宿主种类、已结束且早于指定时间的记录及其事件，单次不超过 `limit` 条。
- `JRN-11` 使用只读连接且数据库中尚无任务表时，读取结果为空，不创建任何文件或表。
- `JRN-12` 多个 `commit()` 放进同一个外层 `atomic()` 时，一起提交或一起回滚。
- `JRN-13` `close()` 释放存活标记，不修改任何记录。之后的调用得到 `CLOSED`。

## 3 标准用法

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

## 4 存活检测

每个实例在 `lockDirectory` 创建 `<instance>.lock`，用 `node:sqlite` 打开并保持一个独占事务直到关闭。`openJournal` 取得锁之后才返回。

检测时，以零等待尝试取得同一文件的独占事务：

- 得到繁忙：实例存活。
- 取得成功或文件不存在：实例已退出，删除残留的锁文件。

实例标识是随机生成且从不复用的，所以文件不存在可以安全地解释为已退出。只支持本机文件系统，不支持网络盘。

只读连接不创建锁文件，也不能创建或接管记录。

## 5 验收重点

- `JRN-3`、`JRN-5`、`JRN-6` 必须用真实子进程和 `SIGKILL` 验证，`JRN-6` 还要覆盖 `SIGSTOP`。macOS 与 Linux 都要通过。
- 复现现有缺陷作为反例：daemon 与 plugin 各有一个进行中的任务，daemon 重启和正常关闭后，plugin 的记录与事件不变，并能正常提交完成。
- 写入 10 条事件后重启并再写 1 条，用游标 10 读取恰好得到第 11 条。

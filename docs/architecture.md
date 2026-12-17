# AlembicFoundation 架构

2026-12-15 · v1 基线 · 实现、评审和后续接手（Opus、Codex 或人）都以本文为准

本文与调研资料冲突时，以本文为准；本文与代码冲突时，先停下来判断是哪一边错了，不要直接改文档迁就代码。

## 1 定位

**Foundation 是可嵌入技术运行库。** 它保证技术操作正确执行、资源正确释放、失败如实上报。它不知道什么是知识，不决定谁有权限，也不自行启动任何东西。

| 判断问题 | 归属 |
|---|---|
| 换一个知识产品，这段代码还成立吗？不成立 | Core |
| 换一个宿主、项目或权限，这段代码要改吗？要改 | Alembic 主仓或 Plugin |
| 换一个模型或推理策略，这段代码要改吗？要改 | Agent |
| 以上都不用改，而且已有真实调用方 | Foundation |

以下各条由用户确认，不得在实现中改变：

- Core 方案 B：完整知识业务引擎。
- Foundation 方案 B：可嵌入技术运行库。
- 模块组合方案 A：独立模块加统一 Scope，没有必经的顶层实例。
- 开发最低版本 Node 26.13.1。
- 移动端与 AI 相关语言优先，优先使用原生编译器和语言服务。
- 支持 AI 可观测与 Agent 原生开发。观测必须显式注入，可以完全关闭。

## 2 六条架构原则

实现中遇到本文没写到的情况，按这六条推断。

1. **包边界就是安装成本边界，子路径就是能力边界。** 零依赖的能力进两个基础包。需要第三方或原生依赖的能力，每个依赖族单独一个包。
2. **一种职责只有一个机制。** 限流只在 Gate，合并与缓存只在 Cache，寿命只在 Scope。模块之间不重复实现对方的能力，由宿主用回调组合。
3. **错误首先回答“可能已经产生效果吗”。** 调用方靠这一点决定能否重新提交。其余信息只用于诊断。
4. **谁创建，谁关闭。** 每个资源只有一个关闭责任方。`close()` 可等待、可重复调用，失败不能被静默忽略。
5. **导入无副作用，没有全局状态。** 导入模块不创建文件、线程、监听器或定时器。不提供默认实例。
6. **如实上报，不替上层做决定。** 不自动重试，不把失败变成空结果，不猜测业务含义。

## 3 包与模块

```text
@alembic/foundation            零依赖，不导入任何 node: 模块
  /fault      技术错误
  /logging    字段投影日志
  /map        有界并发映射
  /cache      派生值缓存与同键合并
  /observe    操作事实与有界观测通道
  /language   语言适配器的共用类型（只有类型）

@alembic/foundation-node       只依赖 @alembic/foundation 与 Node 内置模块
  /context    请求身份传递
  /scope      资源寿命
  /gate       并发额度
  /worker     专属线程串行执行
  /sqlite     连接、事务、备份
  /receipts   同一操作只执行一次
  /process    受控子进程
  /git        Git 只读查询
  /input      一次安全读取
  /search     全文与向量检索
  /journal    带持有者的任务记录与可续读事件

@alembic/lang-typescript       依赖两个基础包与 typescript（精确版本）
  （根入口）  TypeScript 语言适配器与 probe()

@alembic/lang-apple            依赖两个基础包；读取程序在 macOS 上构建，运行时加载 Xcode 的 libIndexStore
  （根入口）  Swift、Objective-C 语言适配器与 probe()
```

两个基础包都没有根入口；语言适配器包只有根入口（每个依赖族一个包，见 5.17）。包内部只允许以下运行时导入：

- `cache → fault`
- `scope、gate、worker → fault`
- `gate → node:async_hooks`，`context → node:async_hooks`，`worker → node:worker_threads`
- `sqlite → node:sqlite、node:fs/promises、node:url、fault`；`receipts` 没有运行时导入，只引用 `sqlite` 的类型
- `process → node:child_process`
- `git → process`
- `input → node:fs/promises、node:crypto`
- `search → node:crypto`；只引用 `sqlite` 的类型
- `journal → node:sqlite、node:crypto、node:path、node:fs、fault`；只引用 `sqlite` 与 `receipts` 的类型
- `lang-typescript → node:child_process、node:crypto、node:fs、node:path、/fault、/input`
- `typescript-service`（`lang-typescript` 包内的子进程脚本，不导出）`→ node:buffer、node:crypto、node:fs、node:path、/map、/input、typescript`
- `lang-apple → node:buffer、node:child_process、node:crypto、node:fs/promises、node:path、/fault、/input`，以及包内的 `apple-index`
- `apple-index`（`lang-apple` 包内的模块，不导出）没有运行时导入

其余模块互不导入。`import type` 不受限制。`contract.json` 中 `entry` 为 `null` 的模块是包内脚本，不导出、没有接口快照；`implements` 表示该模块实现另一个模块的契约，`catch` 的注释可以引用那些编号；`typesOnly` 的入口没有运行时导出。

### 上层如何使用

| 使用方 | 可以直接导入 | 限制 |
|---|---|---|
| Core | 两个基础包 | 可以调用函数、引用类型，但不自行创建长寿命资源。数据库连接、线程、Gate、Scope、语言适配器都由宿主创建后传入 |
| 主仓、Plugin | 两个基础包与语言适配器包 | 负责装配、预算、关闭期限和进程信号，创建与关闭语言适配器 |
| Agent | 两个包中需要的入口 | 不为日志或工具函数引入 Core |
| Dashboard | 不使用 | 继续使用主仓生成的协议类型 |

Foundation 不得导入任何 Alembic 上层包。

## 4 相对调研原型的改动

调研原型 v0.3 是三包九入口，依赖 p-limit 和 lru-cache。下列改动由架构评审作出，依据是对原型和 Core 源码的实测。若要推翻，需要给出新的实测证据。

| 编号 | 决定 | 依据 | 代价 |
|---|---|---|---|
| D1 | 缓存并入基础包，全部九个入口零第三方依赖，三包变两包 | 缓存单独成包只是为了隔离 lru-cache 的 3.9 MB。去掉依赖后理由消失，Core 可以直接使用，两个宿主都无需为缓存改装配 | 自行维护约百行的 LRU 与合并逻辑，用 lru-cache 作开发期对照测试 |
| D2 | Gate 自行实现先进先出队列，不用 p-limit | 原型中已取消的排队项仍占名额，后来者被误报 `BUSY` | 自行维护约百行队列 |
| D3 | Cache 的在途加载与已完成条目分开管理，容量只约束后者 | 原型在 `max=1` 时并发读三个键，两个在途加载被淘汰并报错 | 在途数量由 Gate 或调用方约束 |
| D4 | `invalidate()` 不再让等待者失败。失效前发起的读取仍拿到自己的结果，但结果不入缓存。删除 `INVALIDATED` 错误码 | Core 的 `search()` 会在加载途中建索引并清缓存，原型语义会让首批 64 个查询全部失败。主仓与插件每次知识事件也会清缓存 | 失效前已发起的请求可能得到旧值，与没有缓存时一致。撤销读取权限必须用 `close()` |
| D5 | Cache 不再限制加载并发，删除 `maxLoading` | 限流属于 Gate。原型中失效前的旧加载会占用名额，让新请求得到 `BUSY` | 需要限流时，宿主在 `load` 里经过 Gate |
| D6 | 错误码收敛为四个，并增加 `effect` | 原型六个码里，`CLOSED` 与 `NOT_STARTED` 的处置相同。调用方真正需要的是能否安全重提 | 与原型不兼容，原型未发布 |
| D7 | 用 `isFault()` 识别错误，不用 `instanceof` | 五仓以 `file:` 互相引用，同一进程可能存在多份包副本 | 无 |
| D8 | Scope 增加 `signal`、`acquire()`、`abort()` | 原型缺少通知工作停止的途径，也让每个宿主自己处理“资源打开途中被关闭”的竞态 | 接口增加三个成员 |
| D9 | Worker 就绪后才派发；`close()` 在异常退出时拒绝 | 原型在初始化失败时把从未执行的请求报为结果未知。原型要求调用方检查返回值才能发现异常退出，容易漏掉 | 无 |
| D10 | 每个资源模块接受可选 `onFact`，每次操作结束恰好上报一条事实 | 原型的观测通道没有接到任何模块 | 每个模块多一个可选参数 |
| D11 | 删除 v0.3 的交接文件、输入摘要、归档目录和演练脚本 | 那套机制服务于没有 Git 的压缩包。正式仓库由提交、接口快照和一条验收命令承担 | 无 |

## 5 行为契约

每条保证有固定编号。**每个编号至少有一个标题包含该编号的测试。** 验收脚本会检查编号与测试是否一一对应。修改保证的含义时，先改本节，再改测试和实现。

### 5.1 fault

```ts
type FaultCode = 'BUSY' | 'CLOSED' | 'HANDLER_FAILED' | 'OUTCOME_UNKNOWN';
type Effect = 'none' | 'possible';

class Fault extends Error {
  constructor(code: FaultCode, message?: string, options?: { cause?: unknown });
  readonly code: FaultCode;
  readonly effect: Effect;
}
function isFault(error: unknown, code?: FaultCode): error is Fault;
```

| 错误码 | 含义 | effect | 上层处置 |
|---|---|---|---|
| `BUSY` | 已达容量，未接纳 | none | 报告繁忙，或按上层策略延后。不要拆成更多请求 |
| `CLOSED` | 实例已停止，本次工作未执行 | none | 由所有者决定是否新建实例 |
| `HANDLER_FAILED` | 线程内处理函数抛出未预期错误 | possible | 按命令语义核实。预期的业务失败应作为返回值，不应抛出 |
| `OUTCOME_UNKNOWN` | 已派发，回执丢失 | possible | 按操作标识核对，不得盲目重写 |

- `FAULT-1` `effect` 完全由 `code` 决定。`none` 表示可以安全地重新提交。
- `FAULT-2` `isFault` 能识别来自另一份包副本的错误，不依赖原型链。
- `FAULT-3` `isFault` 对任意输入都不抛错，包括 null、代理对象和带异常 getter 的对象。

调用方取消时，原样抛出 `signal.reason`，不包装成 Fault。调用方回调自己的异常同样原样传出。

### 5.2 logging

```ts
function createLogger<T, C = unknown>(options: {
  min?: 'debug' | 'info' | 'warn' | 'error';        // 默认 info
  context?: () => C | undefined;
  project(input: { event: string; fields: Fields; context: C | undefined }): T | null;
  write(entry: { level: Level; at: number; data: T }): void;
  onFault?: () => void;
}): LogPort;  // { debug, info, warn, error }(event: string, fields?: Fields): void
```

- `LOG-1` 低于 `min` 的调用不执行投影。
- `LOG-2` 只有 `project` 返回的内容会到达 `write`。返回 null 表示丢弃。
- `LOG-3` 投影、写出或 `onFault` 抛错时，日志调用本身不抛错。

日志返回不代表已持久化。业务审计不得依赖本模块取得回执。

### 5.3 map

```ts
function mapBounded<T, R>(values: readonly T[], width: number,
  fn: (value: T, index: number, signal: AbortSignal) => R | Promise<R>,
  options?: { signal?: AbortSignal }): Promise<R[]>;
```

- `MAP-1` 同时执行的回调不超过 `width`，结果保持输入顺序，按需取项。
- `MAP-2` 任一回调失败或外部取消后不再取新项，通知在途回调停止，等它们结束后再以首个原因拒绝。

### 5.4 cache

```ts
interface Cache<T> {
  get(key: string, options?: { signal?: AbortSignal }): Promise<T>;
  invalidate(): void;
  close(): Promise<void>;
  readonly size: number;
}
function createCache<T>(options: {
  max: number;
  ttlMs: number;
  load(key: string, signal: AbortSignal): T | Promise<T>;
  copy?: (value: T) => T;      // 默认 structuredClone
  now?: () => number;          // 默认单调时钟
  onFact?: FactSink;
}): Cache<T>;
```

用于**可以重新计算、加载过程没有副作用**的值。每个可见范围一个实例。

- `CACHE-1` 同一代次内，同键并发读取只加载一次。
- `CACHE-2` 已完成条目不超过 `max`，按最近使用淘汰。在途加载不计入、不被淘汰。
- `CACHE-3` `invalidate()` 清空已完成条目并分离在途加载。此前发起的读取仍得到自己的结果，该结果不入缓存。此后的读取重新加载。
- `CACHE-4` 在 `load` 内部调用 `invalidate()` 不会让本次读取失败。
- `CACHE-5` 单个等待者取消只结束它自己的等待。最后一个等待者离开时，加载收到取消信号并被分离，后来者重新加载。
- `CACHE-6` 每个调用方得到独立副本，修改它不影响缓存和其他调用方。
- `CACHE-7` 加载失败不入缓存，原始错误传给该次加载的所有等待者。
- `CACHE-8` `close()` 后等待者和新读取都得到 `CLOSED`，在途加载收到取消信号，`close()` 等它们真正结束。
- `CACHE-9` 条目从加载完成时起计 `ttlMs`，满 `ttlMs` 即视为过期，不返回旧值。

数据变化用 `invalidate()`，收回读取资格用 `close()`，两者不可混用。关闭后调用 `invalidate()` 没有作用。

### 5.5 observe

```ts
type Outcome = 'OK' | 'FAILED' | 'CANCELLED' | FaultCode;
interface Fact {
  op: 'gate.run' | 'cache.get' | 'cache.load' | 'worker.run' | 'sqlite.atomic' | 'process.run'
    | 'search.text' | 'search.vector';
  outcome: Outcome;
  dispatched: boolean;                    // 调用方提供的工作是否已经开始
  waitMs: number;
  runMs: number;
  via?: 'hit' | 'joined' | 'loaded';      // 仅 cache.get
}
type FactSink = (fact: Readonly<Fact>) => void;
```

- `OBS-1` 每次操作结束时恰好上报一条事实，包括被拒绝和被取消的操作。
- `OBS-2` 事实只含上述字段，不含键、请求内容、返回值或错误文本。
- `OBS-3` `onFact` 抛错不影响操作结果。不传 `onFact` 时行为完全相同。

结果取值规则：模块自身作出的决定用对应错误码；调用方已取消时用 `CANCELLED`；其余由工作或加载抛出的错误一律用 `FAILED`，即使它本身是 Fault，否则嵌套使用时内层的 `BUSY` 会被外层重复计数。`worker.run` 的 `HANDLER_FAILED` 属于模块自身的决定。`cache.load` 只要是被取消的就记 `CANCELLED`，不区分由最后一个等待者离开还是由 `close()` 引起。

`cache.get` 的 `dispatched` 表示读取已被接纳，`waitMs` 是总耗时，`runMs` 为 0。加载耗时由 `cache.load` 上报。

`sqlite.atomic` 只由最外层事务上报，嵌套的保存点不单独上报。`dispatched` 表示已取得写锁、回调已开始，`waitMs` 是取得写锁的耗时，`runMs` 是回调加提交的耗时。内层的故障从外层回调抛出时，外层按回调抛错处理：事务仍在则回滚、原样抛出，事实记 `FAILED`；事务已不在则按 `SQL-9` 得到 `OUTCOME_UNKNOWN`，事实也记 `OUTCOME_UNKNOWN`。内层的 `OUTCOME_UNKNOWN` 经外层原样抛出时，即使外层已经回滚成功，调用方拿到的仍是 `OUTCOME_UNKNOWN`：这是保守的结果，不做转换。模块自己判定的 `CLOSED` 事实记 `CLOSED`，例如回调关闭了连接后正常返回。

`process.run` 的 `dispatched` 表示进程已经创建，`waitMs` 为 0。返回结果时记 `OK`（无论 `end` 是什么），取消时记 `CANCELLED`，参数不合法或无法创建进程时记 `FAILED`。

`search.text` 与 `search.vector` 每次搜索上报一条。返回结果时记 `OK`（包括 `not-ready`），抛错时记 `FAILED`。`dispatched` 表示参数有效且索引已就绪，`waitMs` 为 0，`runMs` 是整个调用的耗时，包括重读向量矩阵的时间。

`createObservationChannel` 沿用原型 v0.3 的设计，作为宿主侧的有界接收端：单次运行一个实例，限定允许的操作名，重建白名单对象，容量满时丢弃并计数。它的结果类型改用上面的 `Outcome`。

- `OBS-4` 通道只转发白名单字段，未知字段被丢弃、不会写出。标识或时间不合法的记录被拒绝并计入 `rejected`。
- `OBS-5` 接收端阻塞时，待投递数不超过 `maxPending`，超出的记录计入 `dropped`。
- `OBS-6` `close()` 停止接纳，等待已接纳记录投递结束，返回最终计数。

模块不生成追踪标识。宿主在 `onFact` 回调里补上操作名、父子关系和追踪标识，再交给通道。

### 5.6 context

```ts
function createContext<C extends object>(): {
  run<T>(values: C, fn: () => T): T;
  current(): Readonly<C> | undefined;
};
```

- `CTX-1` 并发的异步调用各自读到自己传入的值。值原样传递，不复制、不冻结。
- `CTX-2` 两个实例互不影响。

上下文只用于关联和诊断，不能当作授权凭据。

### 5.7 scope

```ts
interface Scope extends AsyncDisposable {
  readonly phase: 'open' | 'closing' | 'closed';
  readonly signal: AbortSignal;
  child(): Scope;
  run<T>(work: (signal: AbortSignal) => T | Promise<T>): Promise<T>;
  acquire<T>(open: (signal: AbortSignal) => T | Promise<T>,
             release: (resource: T) => unknown): Promise<T>;
  defer(release: () => unknown): void;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
}
function createScope(): Scope;
```

- `SCOPE-1` `close()` 同步地让自身和所有后代停止接纳，之后的调用得到 `CLOSED`。
- `SCOPE-2` 释放顺序固定：后代先关闭，在途工作结束，再按取得顺序的逆序释放资源。同级的子作用域同时关闭，先后不作保证；有先后要求时使用嵌套。
- `SCOPE-3` 单项释放失败不影响其余释放。错误由 `close()` 报告，多个错误合并为 AggregateError。
- `SCOPE-4` 重复或并发调用 `close()` 得到同一个结果，释放只执行一次。
- `SCOPE-5` `acquire()` 打开资源途中若开始关闭，资源仍会被释放，调用方得到 `CLOSED`。
- `SCOPE-6` `abort(reason)` 通知自身和后代的 `signal`，然后关闭。可以在 `close()` 之后调用，用来催促仍未结束的工作。单纯 `close()` 不触发 `signal`。
- `SCOPE-7` `run()` 的失败只交给它的调用方，不影响作用域，也不出现在 `close()` 的错误里。

关闭期限由宿主决定，典型写法是先 `close()`，到期后 `abort()`。不得在自身的 `run` 或释放回调里等待自己的 `close()`。

### 5.8 gate

```ts
interface Gate {
  run<T>(work: (signal?: AbortSignal) => T | Promise<T>,
         options?: { signal?: AbortSignal }): Promise<T>;
  readonly running: number;
  readonly pending: number;
  close(): Promise<void>;
}
function createGate(options: {
  concurrency: number; maxPending: number; onFact?: FactSink;
}): Gate;
```

- `GATE-1` 同时执行的工作不超过 `concurrency`，工作在同步阶段再次提交时也不例外。名额在工作真正结束时才归还，调用方取消不会提前归还。
- `GATE-2` 等待数已达 `maxPending` 时立即返回 `BUSY`，工作不被调用。
- `GATE-3` 取消排队项时立即以取消原因拒绝并让出位置，工作不被调用。工作开始后再取消，调用方仍等到工作的真实结果。
- `GATE-4` 排队项按提交顺序开始。
- `GATE-5` 工作在提交者的异步上下文中运行。
- `GATE-6` `close()` 后新提交和排队项得到 `CLOSED`，并等待运行中的工作结束。可重复调用。

同一个受限资源共用一个 Gate，划分依据是实际的服务端、部署和配额主体。持有名额的工作不得再等待同一个 Gate，否则会死锁。内层也需要限流时，使用另一个 Gate。

### 5.9 worker

```ts
interface SerialWorker<Req, Res> {
  run(request: Req, options?: { signal?: AbortSignal }): Promise<Res>;
  close(): Promise<void>;
  terminate(): Promise<void>;
}
function createWorker<Req, Res>(options: {
  entry: URL; capacity: number; init?: unknown;
  env?: Record<string, string>; onFact?: FactSink;
}): SerialWorker<Req, Res>;

// 在线程入口文件中调用。handle 与 close 必须同步。
function serveWorker<Init, Req, Res>(
  setup: (init: Init) => { handle(request: Req): Res; close(): void }): void;
```

- `WORKER-1` 请求按提交顺序逐个执行。容量包含运行中和排队中的请求，超出得到 `BUSY`。
- `WORKER-2` 线程初始化完成后才派发。初始化失败时，所有请求得到带原因的 `CLOSED`。
- `WORKER-3` 取消排队中的请求立即生效。已派发的请求不因取消提前结束，调用方得到真实结果。
- `WORKER-4` `handle` 抛错得到 `HANDLER_FAILED`，线程继续服务后续请求。`cause` 只含名称、消息和代码，代码不是字符串或数字时省略。
- `WORKER-5` 线程在请求派发后退出，该请求得到 `OUTCOME_UNKNOWN`，`cause` 为退出原因，仍在排队的得到 `CLOSED`。
- `WORKER-6` `close()` 停止接纳，处理完已接纳的请求，再执行 `handle` 方的 `close`。它不设期限，线程里遗留的句柄会让它一直等待，到期由宿主调用 `terminate()`。线程异常退出时 `close()` 以普通 Error 拒绝，`cause` 为退出原因。
- `WORKER-7` `terminate()` 立即终止线程并等待其退出，不视为异常。
- `WORKER-8` 请求在提交时复制，提交后修改原对象不影响执行。
- `WORKER-9` `handle` 必须同步返回可复制的值。返回 Promise 或其他无法复制的值属于编程错误，线程终止，该请求得到 `OUTCOME_UNKNOWN`。

线程不继承父进程的环境变量，需要的变量由 `env` 显式传入。线程隔离状态和阻塞，不构成权限隔离。入口必须是宿主选定的本地文件。

### 5.10 sqlite

运行时只导入 `node:sqlite`、`node:fs/promises`、`node:url` 与 `/fault`。备份需要临时文件的改名与删除。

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
  atomic<T>(work: () => T extends PromiseLike<unknown> ? never : T): T;   // 类型上拒绝返回 Promise 的回调
  read<T>(work: () => T extends PromiseLike<unknown> ? never : T): T;     // 读快照，同样拒绝返回 Promise 的回调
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

- `SQL-1` 只读打开时，文件不存在则失败且不创建任何文件，连接不会改动数据库文件（临时表不属于数据库文件）。可写打开且 `create` 为假时，文件不存在同样失败且不创建，判断与打开之间没有时间差。`readOnly` 表示打开时请求的模式。`path` 永远按文件路径解释，`file:` 开头的路径也按普通文件名处理，`':memory:'` 保持原义；`backup()` 的目标路径同样按文件路径解释。
- `SQL-2` 打开成功后，外键约束、锁等待时间和日志模式均已生效。打开途中任一步失败，连接先关闭再抛错。`':memory:'` 的日志模式固定为 `memory`，`journalMode` 不起作用。
- `SQL-3` `run()` 的 `lastInsertRowid` 总是 bigint，`changes` 总是 number。写入已生效时，`run()` 不因行号过大而抛错。
- `SQL-4` 读取默认返回 number，超出安全整数时抛错。`bigints` 返回 bigint，`arrays` 按列顺序返回数组。不用 `arrays` 时，`get()` 与 `all()` 返回 node:sqlite 的行对象，不复制：原型为 `null`，键是结果列名。列名由调用方的 SQL 决定，可能与 `Object.prototype` 上的名字相同，例如 `constructor`、`hasOwnProperty`、`__proto__`；原型为 `null`，这样的列名不会与 `Object.prototype` 上的名字冲突，都能原样读出。
- `SQL-5` `atomic()` 最外层使用 `BEGIN IMMEDIATE`，嵌套使用保存点。内层抛错只撤销内层，外层回滚撤销全部。在 `exec()` 自行开启的事务中调用最外层 `atomic()` 抛 `TypeError`：`atomic()` 是唯一的写事务入口，读快照用 `read()`。
- `SQL-6` 回调返回 Promise 时回滚并抛 `TypeError`。签名在类型上拒绝这样的回调；被丢弃的 Promise 之后执行的语句不在事务内，属于调用方错误。
- `SQL-7` 回调抛错且事务仍在时，回滚并原样抛出该错误；事务已被结束的，按 `SQL-9` 处理。
- `SQL-8` `atomic()` 取写锁、`openSqlite()` 切换日志模式时，等待超过 `busyTimeoutMs` 得到 `BUSY`，没有写入任何内容；打开时得到 `BUSY` 的连接已关闭。
- `SQL-9` 回调结束或提交时事务已不在（SQLite 因磁盘已满、触发器 `RAISE(ROLLBACK)` 等错误自动回滚，或回调自行提交、回滚），以及提交失败且无法确认结果时，得到 `OUTCOME_UNKNOWN`，原始错误作为 `cause`。提交失败而事务仍然打开时，先回滚，再按原错误处理。嵌套的保存点同样适用。
- `SQL-10` `close()` 可重复调用，之后的任何调用得到 `CLOSED`，包括关闭前已准备好的语句。关闭时事务未结束则先回滚，`close()` 以说明原因的错误拒绝，连接仍然关闭。本连接的锁在 `close()` 开始时释放；进行中的 `backup()` 继续完成，`close()` 等它们结束后才兑现。关闭开始后调用 `backup()` 得到 `CLOSED`。
- `SQL-11` `dataVersion()` 只在其他连接提交后变化。它只能提示“有变化”，不能当作业务版本号。
- `SQL-12` `backup()` 用自己的只读连接复制某一时刻已提交的完整内容，副本可独立打开且完整性检查通过。本连接的事务与并发写入不影响备份，可以在 `atomic()` 回调中调用，只读连接也可以作为来源。等待读锁超过 `busyTimeoutMs` 得到 `BUSY`。先写目标所在目录的临时文件，成功后改名替换目标；失败时删除临时文件，目标路径保持原状。`':memory:'` 连接调用时抛 `TypeError`（以拒绝报告）。
- `SQL-13` 事务在回调执行期间被结束后，经本连接执行的语句（`Statement` 的三个方法与 `exec()`）不再执行，抛 `OUTCOME_UNKNOWN`，直到最外层 `atomic()` 返回。回调后续的语句不会以自动提交方式生效。
- `SQL-14` `read()` 不在事务中时用 `BEGIN`（延迟）开启读事务，回调中的读取都看到同一时刻已提交的内容，结束时提交；回调抛错或提交失败时回滚并原样抛出。已在事务中（包括 `atomic()` 回调中）时直接执行回调；在事务已被结束的 `atomic()` 回调中调用时，按 `SQL-13` 抛 `OUTCOME_UNKNOWN`。回调返回 Promise 时回滚并抛 `TypeError`，签名在类型上拒绝这样的回调，与 `SQL-6` 相同；回调中调用 `atomic()` 抛 `TypeError`，与 `SQL-5` 相同。关闭后调用得到 `CLOSED`。`read()` 不上报事实。读事务中的写入由 SQLite 决定是否升级为写事务，应改用 `atomic()`。

除 `BUSY`、`CLOSED`、`OUTCOME_UNKNOWN` 外，SQLite 错误原样抛出，由调用方用 `sqliteErrorCode` 判断约束冲突等情况。写入应放在 `atomic()` 中。`atomic()` 与 `read()` 之外直接执行的语句以自动提交方式运行，错误原样抛出，包括锁等待超时；抛错时写入可能已经生效，例如用 `RETURNING` 读回超出安全整数的值。

连接是同步的，会阻塞所在线程。大批写入、全量扫描和建索引，应由宿主把连接放进 `/worker` 的入口文件中执行。`/sqlite` 不自行创建线程。

已知限制：绑定的字符串中的孤立代理项会被 `node:sqlite` 替换为 U+FFFD。以 `write` 打开操作系统层面只读的文件时，需要切换日志模式的会在打开时失败；不需要切换的会打开成功，写入时得到 SQLite 的只读错误（扩展错误码 8）。delete 日志模式下，备份进行中，其他连接（包括本连接）的提交会等待，超过 `busyTimeoutMs` 得到 `BUSY`；同一线程上的提交要等回到事件循环、备份释放读锁后才能完成，所以在备份兑现前必然等满 `busyTimeoutMs`。`read()` 的回调执行期间，其他连接的提交同样会等待。进程在备份途中被杀死时，临时文件留在目标目录。`path` 为空串时打开失败，不提供 SQLite 的临时库。

等待写锁不排队：SQLite 的忙等待是睡眠一段时间后重试，另一连接不停提交时，等待方可能每次重试都撞上对方持有的锁，等满 `busyTimeoutMs` 后得到 `BUSY`（`SQL-8`），即使对方每次只持有很短的时间。只读连接读取 WAL 日志模式的库时，`-wal`、`-shm` 不存在（所有可写连接都已正常关闭）就由 SQLite 建立，关闭后不删除；库所在目录不可写时建不出来，读取抛 SQLite 的只读错误（扩展错误码 1544）。`SQL-1` 说的“不改动数据库文件”不包括这两个文件。

### 5.11 receipts

运行时只导入 `/sqlite` 的类型，不产生额外依赖。

```ts
type JsonValue =
  | null | boolean | number | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue | undefined };
interface OperationKey { scope: string; id: string; fingerprint: string }
type OnceResult<T> =
  | { status: 'applied'; result: T }
  | { status: 'replayed'; result: T }
  | { status: 'conflict' };

function createReceipts(connection: SqliteConnection): {
  commitOnce<T extends JsonValue | undefined>(key: OperationKey, work: () => T): OnceResult<T>;
  prune(options: { scope: string; committedBefore: number; limit: number }): number;
};
```

- `ONCE-1` 首次提交时，`work` 的写入、返回值和凭据在同一事务中落盘，得到 `applied`。
- `ONCE-2` 同一标识、同一指纹再次提交时不执行 `work`，得到 `replayed`。返回值经 `JSON.stringify` 保存、`JSON.parse` 还原，`applied` 与 `replayed` 得到的都是还原后的同一个值；`undefined` 保存为空、还原为 `undefined`，非有限数还原为 `null`。
- `ONCE-3` 同一标识、不同指纹时不执行 `work`，得到 `conflict`。不同 `scope` 的相同标识互不影响。
- `ONCE-4` `work` 抛错或 `JSON.stringify` 抛错时，业务写入与凭据一起撤销，同一标识可以再次提交。
- `ONCE-5` 在外层 `atomic()` 中调用时，凭据随外层一起提交或回滚。
- `ONCE-6` 多个连接或进程同时提交同一标识，恰好一个得到 `applied`。
- `ONCE-7` 进程在提交前退出，再次提交得到 `applied`；在提交后、返回前退出，再次提交得到 `replayed`。
- `ONCE-8` `prune()` 删除 `committed_at` 早于 `committedBefore` 的凭据，从最早的开始，单次不超过 `limit` 条；两者都是 `Date.now()` 毫秒数。删除在 `atomic()` 中执行，等待写锁超过 `busyTimeoutMs` 得到 `BUSY`。凭据被清理后，同一标识会被当作首次提交再次执行。
- `ONCE-9` `scope`、`id`、`fingerprint` 不是良构的 UTF-16 字符串（`isWellFormed()` 为假）时抛 `TypeError`，不执行 `work`。

凭据保存在同一数据库的 `foundation_operation_receipt` 表中，表名与结构属于 Foundation，宿主不直接读写。`createReceipts` 在表不存在时建表，需要取一次写锁，等待超时得到 `BUSY`。在 `work` 中用同一标识再次调用 `commitOnce` 属于调用方错误：外层写凭据时违反唯一约束，全部回滚。

`T` 限定为 JSON 值：没有索引签名的 `interface` 不能直接作为 `T`，请用 `type` 别名。泛型转发时要带上同样的约束（`T extends JsonValue | undefined`）。

**保留期必须长于上层可能重新提交的最长时间。** 标识和指纹由 Core 定义，保留期由宿主决定。

`OUTCOME_UNKNOWN` 的标准处置由此固定为：用同一个标识重新提交。没有使用 `commitOnce` 的写入，仍需自行核对。

### 5.12 process

```ts
type ProcessEnd =
  | { kind: 'exit'; code: number }
  | { kind: 'signal'; signal: string }                      // 不是本模块发出的信号
  | { kind: 'output-limit'; stream: 'stdout' | 'stderr' };  // 超限后由本模块终止
interface ProcessResult { end: ProcessEnd; stdout: Uint8Array; stderr: Uint8Array }
interface ProcessOptions {
  file: string;                             // 不经过 shell
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;    // 完整环境，不继承 process.env
  input?: Uint8Array;
  maxOutputBytes: number;                   // stdout、stderr 各自的上限，非负安全整数
  signal: AbortSignal;                      // 必填
  onFact?: FactSink;                        // op: 'process.run'
}
function runProcess(options: ProcessOptions): Promise<ProcessResult>;
```

- `PROC-1` 不经过 shell，只使用传入的 `env`。没有 `input` 时，stdin 为空设备。
- `PROC-2` `signal` 已取消时不创建进程，直接以 `signal.reason` 拒绝。
- `PROC-3` 取消或超限时，向整个进程组发 SIGTERM，组在 2 秒内没有结束就发 SIGKILL。返回前首进程已被回收；组内其余进程或已退出，或已收到 SIGKILL。终止之后不再等待输出流关闭，本端的管道随即关闭：脱离进程组的后代（`setsid`、shell 的 `set -m` 后台作业）继续占用输出流，也不会让调用挂住或让取消失效。
- `PROC-4` 运行中取消时，清理完成后以 `signal.reason` 拒绝，此时命令可能已产生效果。取消到达时首进程已经退出的，按 `PROC-3` 终止组内剩余进程，然后返回真实结果。
- `PROC-5` `end` 只反映观察到的事实。本模块发出的终止不会报成普通退出，忽略 SIGTERM 的进程不会在取消后被报为成功。
- `PROC-6` 输出超过上限时保留前 `maxOutputBytes` 字节并终止进程组，得到 `output-limit`。超限时立即关闭该输出流的本端，不再读取，写出方之后的写入失败（SIGPIPE 或 EPIPE），然后按 `PROC-3` 终止整组。超限之后不再保留任何输出块；返回的 `stdout`、`stderr` 各自独占缓冲区。
- `PROC-7` 进程无法创建时（包括 `spawn` 同步抛错，例如 `cwd` 不是目录、参数含 NUL 或过长，以及文件描述符耗尽），原样以 Node 的错误拒绝，事实记 `FAILED`，宿主进程不受影响。
- `PROC-8` 子进程没有读取 stdin 不会让调用失败。
- `PROC-9` 首进程退出而组内其他进程仍占用输出流时，最多再等 2 秒，然后按 `PROC-3` 终止整组，返回首进程的结果，最长约 4 秒。调用结束后不留监听器和定时器。创建失败时（`PROC-7`），子进程的管道由 Node 随后自行关闭。

`runProcess` 不同步抛错：`maxOutputBytes` 不是非负安全整数时以 `RangeError` 拒绝，事实记 `FAILED`。退出码、外部信号和输出超限都是返回值，不是错误，由调用方解释。超时由调用方组合 `AbortSignal.timeout()`，需要区分超时与取消时看自己传入的 `signal.reason`。本模块不实现沙箱、重试和并发限制。

已知限制：脱离进程组的后代不会被清理，但不会让调用挂住；首进程正常退出后，不占用输出流的后台组员不会被清理；宿主进程自身被杀死时，已创建的进程组不会被清理；Linux 上 libuv 用 fork 启动子进程，建好 stdio 管道后还要再建一个管道等待 exec，这一步因描述符耗尽失败时仍以 `EMFILE` 拒绝（`PROC-7`），但 Node 对 `EMFILE` 提前返回，不关闭已打开的管道的宿主一端，每个管道泄漏一个描述符，直到宿主退出（macOS 用 posix_spawn，没有这一步）。Windows 没有进程组，首版只支持 macOS 与 Linux。

### 5.13 git

```ts
interface GitOptions {
  git: string;                              // 可执行文件，由宿主选定
  env: Readonly<Record<string, string>>;
  maxOutputBytes: number;
}
interface Call { signal: AbortSignal }
interface PathChange {                      // 路径相对仓库根，POSIX 分隔
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';
  path: string; oldPath?: string; similarity?: number;
}
interface WorktreeEntry {
  path: string; oldPath?: string;
  index: string; worktree: string;          // porcelain v2 的 XY，未跟踪为 '?'
  submodule: boolean;
}
interface PathList<T> { entries: T[]; undecodable: Uint8Array[] }  // 非 UTF-8 路径单独列出
interface Repository {
  readonly root: string; readonly gitDir: string; readonly commonDir: string;  // 绝对真实路径
  head(call: Call): Promise<{ commit: string | null; tree: string | null; ref: string | null }>;
  worktreeChanges(call: Call): Promise<PathList<WorktreeEntry>>;
  changedBetween(from: string, to: string, call: Call): Promise<PathList<PathChange>>;
  listFiles(which: 'tracked' | 'untracked' | 'ignored', call: Call): Promise<PathList<string>>;
  listTree(tree: string, call: Call):
    Promise<PathList<{ mode: string; type: string; oid: string; path: string }>>;
  readBlob(commit: string, path: string, call: Call): Promise<Uint8Array | null>;
  fileDiff(path: string, against: 'worktree' | { from: string; to: string }, call: Call): Promise<string>;
}
function openRepository(cwd: string, options: GitOptions & Call): Promise<Repository | null>;
function gitFailure(error: unknown):
  { command: string; end: ProcessEnd; stderr: string } | undefined;
```

- `GIT-1` 不写入 `.git` 下的任何文件。测试在文件时间已过期的前提下，比对每个方法调用前后 `.git` 的全部内容与修改时间。部分克隆中缺失的对象不会被下载，需要它们的调用抛错。
- `GIT-2` 传入的 `env` 中所有 `GIT_*` 变量都不生效。用户的全局忽略规则仍然生效。
- `GIT-3` 仓库、全局和系统配置不能让命令启动外部程序，也不能改变结果的形状。形状指条目的字段与取值范围、补丁每一行的种类与前缀；index 行哈希的长度之类属于内容，不算。属性把文件标为二进制时，`fileDiff` 得到二进制说明，也不算。`GIT-3` 防范的是恶意仓库配置（例如随压缩包分发的 `.git/config`），针对它构造的输入都算缺陷。
- `GIT-4` 中文、引号、换行、制表符和以 `-` 开头的路径原样返回。非 UTF-8 路径放进 `undecodable`，不替换、不丢弃。改名条目的任一路径无法解码时，整条不进 `entries`，两个原始路径都放进 `undecodable`。`undecodable` 按条目在 Git 输出中的先后排列，不另排序；改名条目的两个原始路径先新后旧，与条目的 `path`、`oldPath` 一致。
- `GIT-5` 改名检测始终开启，返回旧路径与相似度，不受用户配置影响。改名候选上限固定为 1000，超过上限时只检测内容完全相同的改名。
- `GIT-6` 未跟踪文件逐个列出；未跟踪的嵌套仓库作为一个以 `/` 结尾的条目列出，不展开。子模块只报告所指提交的变化，并标记 `submodule`；不检查子模块内部的修改与未跟踪文件，也不在子模块中运行命令；`submodule.<名>.ignore`（仓库配置或 `.gitmodules`）不能隐藏子模块的提交变化。`listFiles('tracked')` 每个路径只出现一次（冲突中的路径不重复）；`listFiles('ignored')` 按以下规则折叠：被忽略规则整体匹配的目录（例如 `build/`、`node_modules/`），以及未跟踪、其中内容全部被忽略的目录（例如 `*.log` 之下只有日志的 `logs/`），各列成一个以 `/` 结尾的条目，不展开；被忽略的空目录也列一项。已跟踪的目录，以及同时含有不被忽略内容的未跟踪目录，逐个列出其中被忽略的文件，子目录按同样的规则折叠：新建的 `newpkg/` 含 `src/a.ts`、`debug.log` 与 `node_modules/` 时，得到 `newpkg/debug.log` 与 `newpkg/node_modules/`。不进入嵌套仓库，其中被忽略的文件不列出。以 `/` 结尾的条目是目录，不能交给 `/input` 的 `readFile`；需要读取时，去掉结尾的 `/` 再交给 `listDirectory`。
- `GIT-7` `cwd` 不在工作树内时，`openRepository` 得到 `null`。HEAD 尚无提交时 `commit` 与 `tree` 为 `null`，HEAD 分离时 `ref` 为 `null`。“尚无提交”只指 HEAD 所指的分支引用不存在；引用指向缺失或损坏的对象时抛错。其他失败一律抛错，不转换为空结果。
- `GIT-8` `readBlob` 在该提交中没有此路径时返回 `null`，提交不存在时抛错。只有 `ls-tree` 条目的路径与请求的路径逐字节相同才读取，`d/`、`d/.`、`.` 之类的写法返回 `null`。返回的内容独占缓冲区；`undecodable` 中的每个路径同样独占缓冲区，不引用整段命令输出。

宿主选定的 Git 须为 2.31 及以上（`--path-format`、`GIT_CONFIG_COUNT`、`ls-files --deduplicate`）。部分克隆的防护依赖 `GIT_NO_LAZY_FETCH`（2.45 起，以及 2.39.4 等维护版本的安全更新）。

`fileDiff` 的 `path` 是相对仓库根的字面路径，目录得到其下全部文件的补丁。仓库根的路径含换行时，`openRepository` 照常工作。

不提供写入命令，写入直接用 `/process`。不新增错误码：Git 命令失败抛普通 Error，用 `gitFailure()` 取出子命令名、结束状态和 stderr。取消时原样抛出 `signal.reason`。多条命令之间不是原子快照，需要时点一致的调用方自行比较前后的 `head()`。

已知限制：引用文件的内容不是对象名时，Git 视同引用不存在，`head()` 得到“尚无提交”。改名候选超过 1000 个时只检测内容完全相同的改名，这是 Git 本身的行为。

### 5.14 input

```ts
type ReadOutcome =
  | { kind: 'file'; bytes: Uint8Array; digest: `sha256:${string}`; size: number; mode: number }
  | { kind: 'missing' }
  | { kind: 'refused'; reason: 'outside-root' | 'not-file' | 'too-large' | 'name-mismatch' }
  | { kind: 'changed' };                    // 读取途中被修改
type EntryKind = 'file' | 'directory' | 'symlink' | 'other';
type ListOutcome =
  | { kind: 'directory'; entries: { name: string; kind: EntryKind }[]; undecodable: Uint8Array[] }
  | { kind: 'missing' }
  | { kind: 'refused'; reason: 'outside-root' | 'name-mismatch' | 'not-directory' };
type StatOutcome =
  | { kind: EntryKind; size: number; mode: number }
  | { kind: 'missing' }
  | { kind: 'refused'; reason: 'outside-root' | 'name-mismatch' };
interface InputRoot {
  readonly path: string;                    // 根的真实路径
  readFile(relativePath: string, options: { maxBytes: number; signal?: AbortSignal }): Promise<ReadOutcome>;
  listDirectory(relativePath: string, options?: { signal?: AbortSignal }): Promise<ListOutcome>;
  stat(relativePath: string): Promise<StatOutcome>;
}
function openInputRoot(path: string): Promise<InputRoot>;
```

- `INPUT-1` 路径只能是 POSIX 相对路径，空串表示根。含 `.`、`..`、空段、反斜杠或盘符时抛 `TypeError`。
- `INPUT-2` 真实路径不在根内时得到 `outside-root`，内容不被读取。根内的符号链接照常跟随。
- `INPUT-3` 请求的名字与磁盘上的名字在 NFC 规范化后逐码元相同才读取，大小写不同得到 `name-mismatch`。规范化不同视为同名，与 macOS 上 Git 的 `core.precomposeUnicode` 一致；`listDirectory` 返回磁盘上的原名。
- `INPUT-4` 目录、FIFO、设备得到 `not-file`，调用不会阻塞。
- `INPUT-5` 文件大于 `maxBytes` 时得到 `too-large`，不读取内容。`maxBytes` 须为非负安全整数，否则以 `RangeError` 拒绝。
- `INPUT-6` 读取途中文件被修改、替换或删除时得到 `changed`，不自动重读。定位成功之后的 `ENOENT`、`ENOTDIR`、`ELOOP` 或类型变化都属于此类。`stat`、`listDirectory` 在定位之后路径消失得到 `missing`。已知限制：inode 号被复用、且新文件建在同一个时间刻内时，替换仍可能发现不了，读到的是那一刻路径上的普通文件。
- `INPUT-7` `digest` 是原始字节的 sha256。`bytes` 独占缓冲区，不来自 Buffer 池。
- `INPUT-8` 目录条目按 UTF-16 码元排序，与区域设置无关。名字按 UTF-8 严格解码，无法解码的原始名字按字节序放进 `undecodable`（Linux 上可能出现）。最后一段存在且不是目录时 `listDirectory` 得到 `not-directory`；路径中间某一段存在但不是目录时，三个方法都得到 `missing`（定位之后才变成这样的，`readFile` 按 `INPUT-6` 得到 `changed`）。
- `INPUT-9` 除上述结果外的 IO 错误原样抛出，不转换为 `missing`。

`openInputRoot` 的路径不存在或不是目录时以系统错误拒绝（`ENOENT`、`ENOTDIR`）。`listDirectory` 与 `stat` 对根外、名字不符的路径得到 `refused`，同样不读取根外的内容。`readFile` 与 `listDirectory` 在开始时和每次 IO 之前检查 `signal`，已取消时以 `signal.reason` 拒绝，不再访问文件系统；`stat` 没有 `signal`。`mode` 只含权限位（`st_mode & 0o7777`），类型由 `kind` 表达。录制、核验、重放和规范化 JSON 摘要留在 Core。

已知限制：Linux 内核的文件时间粒度较粗（约数毫秒），同一时间刻内的等长原地改写可能检测不到；并发替换时，`stat` 与 `listDirectory` 可能原样抛出 `EINVAL`（macOS 的 `realpath`，见 `design/runtime.md` 第 4 节）；请求路径是字符串，无法读取名字不是 UTF-8 的文件；另一个进程在检查与打开之间反复把中间目录换成指向根外的链接时，可能读到根外的内容（挑错 i2，6400 次中 5 次），防住它需要逐段 `openat`，Node 不提供。

### 5.15 search

运行时只导入 `node:crypto`。`SqliteConnection` 只导入类型。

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

`name` 是表名前缀（`IDX-10`）。每次 `search` 上报一条事实，`op` 为 `search.text` 或 `search.vector`，由宿主据此观察耗时。

共同部分：

- `IDX-1` 身份相同得到同一个索引，身份不同则内容互不可见。`use()` 不写库，第一次 `put` 或 `markReady` 时才建表和登记。`use()` 的参数在调用时复制，之后调用方修改原对象不影响该索引。
- `IDX-2` 没有 `markReady` 的索引，`search` 返回 `not-ready`。只读连接上索引尚不存在时也是如此；其他连接建好并标记后，同一个对象的下一次搜索即可使用。
- `IDX-3` `put` 整体替换同一 `id` 的旧内容。`put`、`remove`、`markReady`、`drop` 都经过 `atomic()`，随调用方的外层事务一起提交或回滚。内层回滚只撤销内层，外层之后的写入与提交照常，包括内层中第一次 `put` 建出索引、先 `drop` 再 `put` 重建索引的情形。
- `IDX-4` `among` 在排序截断之前生效。满足条件的命中不少于 `limit` 时，恰好返回 `limit` 条。`among` 在读取索引之前被完整读出一次：只迭代一次，不调用它的 `has`，之后对它的修改不影响本次搜索。在 `among` 的方法里修改同一索引，等同于在搜索之前修改。
- `IDX-5` `score` 越大越好，只在同一次查询内可比较，同分按 `id` 的码点次序升序，与 JavaScript 默认比较在辅助平面字符上不同。`exhausted` 为真表示满足条件的命中已全部返回。
- `IDX-6` `search`、`list`、`verify` 各自在一个读快照中读取（`SQL-14`）。不在事务中时，看到某一时刻已提交的完整索引，其他连接同时写入、`drop` 或重建不会让它们抛错或看到不完整的内容。在事务中时，看到本连接可见的内容，包括当前事务中尚未提交的写入；事务回滚后，再次搜索不会看到已撤销的内容。
- `IDX-7` `verify` 按 `id` 与 `revision` 给出缺失、过期和多余项，不修复。`missing` 与 `stale` 按 `expected` 的次序，`orphan` 按 `id` 的码点次序升序。`expected` 中 `id` 重复时抛 `TypeError`。
- `IDX-8` `drop` 删除该索引的全部数据与登记，其他索引不受影响。之后用同一身份搜索得到 `not-ready`。
- `IDX-9` `id` 与 `revision` 不是良构的 UTF-16（`isWellFormed()` 为假）时，`put` 与 `remove` 抛 `TypeError`，不写入。
- `IDX-10` `name` 与身份在入口校验，不等到第一次写入或搜索才得到 SQLite 的错误。`openTextIndexes`、`openVectorIndexes` 的 `name` 只允许 `[a-z][a-z0-9_]*`，且不能是 SQLite 保留的 `sqlite` 或以 `sqlite_` 开头，否则抛 `TypeError`。全文身份的 `fields` 须为 1 到 999 个互不相同的名字，否则 `use()` 抛 `TypeError`：没有字段时 FTS5 拒绝建表，`bm25()` 最多接受 1,000 个参数（表本身占一个），重复的名字会对应两列。向量身份的 `dimension` 须为正的安全整数，否则 `use()` 抛 `RangeError`。
- `IDX-11` `search`、`list`、`verify` 返回的对象，包括其中的命中、登记信息与身份，都是普通对象：原型为 `Object.prototype`，只含签名中的字段。它们归调用方所有，调用方修改它们不影响之后的结果。

全文：

- `FTS-1` 每个词元原样成为一个索引词，不再切分，大小写按 Unicode 折叠，重音保留。`my_func`、`c++`、中文二元词都能按原样命中。词元为空、含空白（Unicode 的 `White_Space` 属性）、含 U+0000、不是良构的 UTF-16，或 UTF-8 编码超过 21,845 字节时抛 `TypeError`，不写入。FTS5 单个词元最多保存 32,768 字节，截断的是大小写折叠之后的结果，更长的词元会被截断，前缀相同的不同词元因此混同；折叠最多让编码变长到 1.5 倍（只有 U+023A、U+023E 折叠后由 2 字节变为 3 字节），21,845 是 32,768 的三分之二，不超过它的词元折叠后不会被截断。查询词元按同一规则校验。
- `FTS-2` 查询词元不会被当作查询语法。词元列表为空时返回空结果，`exhausted` 为真。
- `FTS-3` 排序使用按字段加权的 BM25。`weights` 只取自有属性（`Object.hasOwn`），字段名与 `Object.prototype` 的成员同名时也是如此；取到的值须为 0 到 1,000,000 之间（含两端）的数，否则抛 `RangeError`；没有该字段的自有属性时为 1。权重为 0 的字段不贡献分数。BM25 按命中累加权重，权重过大时中间值溢出；有了上限，`score` 始终是有限数。

向量：

- `VEC-1` 写入与查询的向量长度必须等于 `dimension`，分量全部有限，范数大于 0，否则抛 `TypeError`，不写入。
- `VEC-2` `score` 为余弦相似度，按 float32 分量与双精度范数计算：写入时按分量次序以双精度累加平方和，开方得到范数并保存；搜索时查询向量以双精度除以自身范数，与每行按分量次序以双精度累加点积，再乘以该行范数的倒数。设维度为 d，每条 `score` 与双精度暴力计算之差不超过 ε = (d + 2) · 2⁻⁵¹；暴力计算指点积与两个平方和都按分量次序以双精度累加，点积除以两个范数之积。暴力计算中分数之差超过 2ε 的两条，本实现给出的先后与之相同，包括一条在前 `limit` 条之内、一条在外的情形；差不超过 2ε 的两条（包括暴力计算中同分的）先后不作保证，`IDX-5` 的同分规则只就本实现给出的 `score` 而言。

搜索是同步计算。条目很多时，由宿主把连接和索引放进 `/worker`。

标准用法：

1. Core 按当前分词版本与嵌入配置调用 `use()`，并长期持有返回的对象。每个对象各自缓存向量矩阵；同一身份每次请求都重新 `use()`，每次搜索都会重读整个矩阵（挑错实测 5,000 条 1,024 维的向量，搜索由 5.7 ms 变为 31.5 ms）。
2. 日常写入：在同一个 `atomic()` 里写主表与 `put`。向量在事务外先算好，事务内核对 `revision` 未变再 `put`。
3. 得到 `not-ready`：Core 决定降级并给出原因。宿主调度重建：分批在 `atomic()` 里读主表并 `put`，然后在同一个 `atomic()` 里 `verify`，无差异时 `markReady`。两步分开时，另一个宿主可能在其间 `drop` 并开始写入，`markReady` 会把不完整的索引标成就绪；放进同一个 `atomic()` 后，其他连接的写入要等它提交。
4. 哪些身份不再使用，由宿主判定，Foundation 不判断。宿主用 `list()` 列出全部身份，对判定为不再使用的调用 `drop()`。

Core 保留分词、投影文本、字段权重、可见性、RRF 融合和降级原因。Foundation 不自行降级，也不自行重建。

已知限制：

- delete 日志模式下，`search`、`list`、`verify` 读取期间其他连接的提交会等待，与 `read()` 相同（`SQL-14`）。
- 重读向量矩阵时，逐行读出的数据与新矩阵同时存在，峰值约为矩阵的两倍。旧矩阵在重读之前已放掉，由垃圾回收释放。

### 5.16 journal

运行时只导入 `node:sqlite`、`node:crypto`、`node:path`、`node:fs` 与 `/fault`，只引用 `/sqlite` 与 `/receipts` 的类型。记录与事件经宿主传入的连接读写，`node:sqlite` 只用于存活标记。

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
function openJournal<S extends JsonValue, E extends JsonValue>(options: {   // JsonValue 见 5.11
  connection: SqliteConnection;
  host: string;
  lockDirectory: string;       // 同一数据库的所有宿主必须使用同一目录
  maxEvents: number;           // 每条记录保留的事件数
}): Journal<S, E>;
```

- `JRN-1` `create()` 把初始状态和事件在同一事务写入，记录归当前实例持有，代次为 1。
- `JRN-2` 只有当前的持有者能提交。每次取得（`create()`、`takeOver()`）都是一次新的持有：记录此后被接管或已结束，或者取得所在的事务已回滚，提交都返回 `stale`，不写入任何内容；同一实例随后重新取得同一条记录也一样。
- `JRN-3` 一次提交中的状态、事件和结束标记同时生效或同时不生效，包括进程在任意时刻被强制终止的情况。
- `JRN-4` `finish` 之后记录不可再写，也不可接管。
- `JRN-5` `takeOver()` 只在宿主种类相同、原实例已退出且记录未结束时成功，代次加一。多个进程同时接管，恰好一个得到 `taken`。
- `JRN-6` 实例以任何方式退出后都会被判定为已退出，包括强制终止。仍在运行、被暂停或卡住的实例始终判定为存活。
- `JRN-7` 事件序号在单条记录内从 1 连续递增并持久保存，重启和接管后不回退、不重复。
- `JRN-8` `events()` 返回 `after` 之后的事件，`next` 是下一次读取应使用的游标。游标早于保留范围或晚于最新序号时返回 `reset`，不返回空列表。
- `JRN-9` 每条记录最多保留 `maxEvents` 条事件，超出时在同一事务中裁剪最旧的。
- `JRN-10` `prune()` 只删除本宿主种类、已结束且早于指定时间的记录及其事件，单次不超过 `limit` 条。
- `JRN-11` 只读连接上的 journal 不建表、不建锁文件，`create()`、`takeOver()`、`prune()` 抛 `TypeError`。数据库中尚无任务表时，读取结果为空。只读连接读取 WAL 日志模式的库时 SQLite 自己会建立 `-wal`、`-shm`，见 5.10 的已知限制。
- `JRN-12` 多个 `commit()` 放进同一个外层 `atomic()` 时，一起提交或一起回滚。
- `JRN-13` `close()` 先关闭锁连接、释放存活标记，再删除锁文件；删除失败时以该错误拒绝，此时存活标记已经释放，锁文件留在目录中，再次调用得到同一个拒绝。`close()` 不修改任何记录，也不关闭宿主传入的连接。之后的调用得到 `CLOSED`，包括已取得的持有者的 `commit()`。
- `JRN-14` `key` 与 `host`（包括 `list()` 的 `host`）不是非空的良构字符串（`isWellFormed()` 为假），或 `lockDirectory` 为空串时抛 `TypeError`；`maxEvents`、`limit` 不是正的安全整数，`after` 不是非负的安全整数，`finishedBefore` 不是有限数，或锁文件的绝对路径超过 504 字节时抛 `RangeError`。两者都不写入任何内容，`openJournal` 不建表、不建锁目录。
- `JRN-15` 可写连接已在事务中（`atomic()`、`read()` 的回调中，或 `exec('BEGIN')` 开启的事务）时，`openJournal` 抛 `TypeError`，不建表、不建锁目录和锁文件：否则外层回滚后表随之消失，journal 却已返回。只读连接不受此限制。
- `JRN-16` 返回的记录、事件页、事件、持有者，以及 `commit()`、`takeOver()` 的结果都是普通对象：原型为 `Object.prototype`，只含签名中的字段；列表是普通数组。`node:sqlite` 的行对象原型为 `null`，不直接返回。

`S`、`E` 限定为 JSON 值：状态与事件内容经 `JSON.stringify` 保存、`JSON.parse` 还原，非有限数还原为 `null`；`JSON.stringify` 抛错时这次写入整个撤销（`JRN-1`、`JRN-3`）。没有索引签名的 `interface` 不能直接作为 `S`、`E`，请用 `type` 别名，泛型转发时带上同样的约束，与 5.11 相同。journal 不检查状态与事件的结构，读取其他宿主种类的记录时，`S`、`E` 只是调用方的断言。

写入（`create`、`commit`、`takeOver`、`prune`）都在 `connection.atomic()` 中执行：等待写锁超过 `busyTimeoutMs` 得到 `BUSY`（`SQL-8`），在外层 `atomic()` 中调用时随外层提交或回滚。提交结果无法确认时得到 `OUTCOME_UNKNOWN`（`SQL-9`），写入可能已经生效：`commit()` 之后用 `get()` 读到的 `version` 确认；`create()`、`takeOver()` 之后用 `holding()` 确认，已生效时从中取回持有者。读取（`get`、`list`、`holding`、`events`）在 `connection.read()` 中执行，一次调用里的各条语句看到同一时刻已提交的内容；等待锁超过 `busyTimeoutMs` 时原样抛 SQLite 的忙错误（错误码 5），与 5.10 相同。可写连接上，`openJournal` 每次都在 `atomic()` 中执行建表语句（表已存在时不改动），所以总要取一次写锁。表 `foundation_journal` 与 `foundation_journal_event` 归 Foundation，宿主不直接读写。

`version` 从 1 开始，每次提交加一，得到 `stale` 的不加。接管只改变 `instance` 与 `epoch`。`takeOver()` 依次判断：记录不存在为 `missing`，已结束为 `finished`，宿主种类不同为 `foreign`，原实例存活为 `alive`，否则为 `taken`；几个条件同时成立时得到最先的一个。`createdAt`、`updatedAt` 与事件的 `at` 都是 `Date.now()` 毫秒数，`prune()` 拿结束那次提交的 `updatedAt` 与 `finishedBefore` 比较，从最早结束的开始删。`list()` 按创建先后从新到旧返回。`create()` 遇到已存在的键（包括已结束的记录）时抛 SQLite 的唯一约束错误（扩展错误码 2067），不写入任何内容。

事件页：`ok` 时 `events` 是 `after` 之后的事件，最多 `limit` 条；`next` 是本页最后一条的序号，本页为空时等于 `after`；`more` 表示 `next` 之后还有事件。`reset` 时 `head` 是最新的事件序号，`floor` 是仍保留的最早序号，一条都没有时为 `head + 1`；`floor - 1` 到 `head` 之间的游标都有效，从 `floor - 1` 续读得到全部保留的事件。

存活标记：可写实例在 `lockDirectory`（不存在时创建）中建立 `<instance>.lock`，用 `node:sqlite` 保持一个独占事务，`close()` 时释放并删除这个文件。判活时以只读、零等待读取该文件：因持有者的锁而忙即存活；读得到，或确认文件不存在（`ENOENT`），即已退出；无权访问、不是 SQLite 库等其余错误原样抛出，`takeOver()` 随之不改写记录。读取只取共享锁，多个进程同时判活互不影响。`takeOver()` 成功时删除原实例的锁文件，`isOwnerAlive()` 不删除任何文件。`lockDirectory` 在打开时按当前工作目录解析为绝对路径，与 `SQL-1` 相同按文件路径解释，`file:` 开头的也是普通目录名。锁文件路径为该目录加上 42 字节（分隔符、36 位实例标识与 `.lock`）。SQLite 打不开超过 504 字节的路径：`sqlite/sqlite@version-3.54.1:src/os_unix.c:180` 把 `MAX_PATHNAME` 定为 512，`sqlite/sqlite@version-3.54.1:src/pager.c:4864` 在 `nPathname+8 > mxPathname` 时返回 `SQLITE_CANTOPEN`，8 字节留给 `-journal` 后缀。所以目录的绝对路径最长 462 字节。

已知限制：只支持本机文件系统，不支持网络盘。下面几种情形会把仍在运行的实例判为已退出，记录被接管后，它的提交得到 `stale`（`JRN-2`），数据不会损坏，只是工作重复做：

- 锁文件被外部删除，例如定期清理临时目录。
- 持有者所在的进程用普通文件接口打开再关闭自己的锁文件，例如 `fs.cpSync` 复制数据目录、`/input` 读取或扫描到锁目录。按 POSIX 记录锁的规则，进程关闭一个文件的任一描述符，就释放它在这个文件上的全部锁。flock 锁不受此影响，但 Node 自带的 SQLite 只在 macOS 上提供 `unix-flock`，Linux 上没有，所以不换锁机制。用法要求：锁目录不得放在宿主会读取、复制或用 `/input` 扫描的目录中。
- 各宿主的 `lockDirectory` 不一致。判活到自己的锁目录里找不到对方的锁文件，同宿主种类的实例会接管存活实例的记录。

被强制终止的实例的锁文件在它的记录被接管时删除，没有留下未结束记录的会留在目录中。不扫描目录清理：新实例先建锁文件、后取锁，扫描清理可能删掉刚建立、尚未加锁的文件。

清理后用同一个键重新创建的是新记录，代次与事件序号都从 1 开始：旧的持有者得到 `stale`，但读取方旧的游标只要不晚于新的最新序号，就不会得到 `reset`，读到的是新记录的事件。键不应在清理后复用。

系统时钟回拨时，`updatedAt` 可能小于 `createdAt`，事件的 `at` 不单调，`prune()` 删除的次序与真实的结束次序不同。

宿主关闭时先 `close()` journal，再关闭连接。只关闭连接时，存活标记保留到 `journal.close()` 或进程退出，其间它持有的记录不能被接管。

锁文件路径的长度按调用方给的路径检查（按当前工作目录解析，不展开符号链接），SQLite 比较的是展开符号链接后的完整路径，两者可能不同。给的路径不超过 504 字节、展开后超长的，可写的 `openJournal` 在建表、建目录之后打开锁文件时失败，得到 SQLite 的“无法打开”错误（错误码 14）；给的路径超过 504 字节、真实路径较短的，也在入口被拒绝，调用方可以改传真实路径。

### 5.17 language、lang-typescript 与 lang-apple

`@alembic/foundation/language` 只有类型：Core 依赖这组接口，不依赖任何语言工具。每个依赖族一个适配器包，各自导出 `probe()` 与适配器工厂；适配器只报告工具给出的事实，置信度、候选、去重与关系种类都由 Core 决定（决定与理由见 `design/language.md` 第 1 节）。首个适配器是 `@alembic/lang-typescript`，第二个是读取 Xcode 编译索引的 `@alembic/lang-apple`。

```ts
// @alembic/foundation/language
type Role = 'call' | 'construct' | 'import' | 'base';
type DeclarationKind = 'module' | 'class' | 'struct' | 'enum' | 'interface' | 'function'
  | 'method' | 'constructor' | 'property' | 'variable' | 'type';
type Unresolved = 'no-target' | 'untyped-receiver' | 'outside-input';
type Gap = 'unsupported-language' | 'too-large' | 'parse-failed' | 'toolchain-missing'
  | 'index-missing' | 'index-stale' | 'variant-mismatch' | 'input-changed' | 'tool-failed';
type ProbeLevel = 'read' | 'tool' | 'compile' | 'project-code';

interface FileDigest { path: string; digest: `sha256:${string}` }
                                                            // path 相对 root，正斜杠；digest 是原始字节的
                                                            // sha256，写法与 /input 相同
interface Span { startLine: number; startColumn: number; endLine: number; endColumn: number }
                                                            // 行从 1 起；列从 0 起，按 UTF-16。
                                                            // 出现的范围是工具解析的名字：调用与构造为
                                                            // 被调名字，导入为模块说明符，基类为类型名
interface Toolchain { id: string; version: string; executable?: string; digest?: `sha256:${string}` }

interface AnalysisInput<Variant> {
  root: string;
  files: readonly FileDigest[];       // 宿主授权并已计算摘要的分析对象
  readRoots: readonly string[];       // 另外允许读取的目录：依赖声明、SDK、已有索引
  variant: Variant;                   // 由各适配器定义，宿主选定
  toolchain: Toolchain;               // 来自 probe()，由宿主确认
  privateDir: string;                 // 唯一可写位置
  scope?: readonly string[];          // 只输出这些文件的记录，分析仍基于全部 files
  signal: AbortSignal;                // 取消与期限都经由它
}
interface Declaration {
  key: string;                        // 同一结果内稳定唯一；文件本身为 module，key 为路径
  name: string; kind: DeclarationKind; file: string; span: Span;
  container?: string; signature?: string; exported?: boolean;
  body: boolean;                      // 有实现体为真，只有声明为假
}
interface Occurrence {
  role: Role; file: string; span: Span;
  from?: string;                      // 包围它的声明，缺省表示文件级
  targets: readonly string[];         // files 之内的目标，可能不在本结果的 declarations 中
  unresolved?: Unresolved;            // targets 为空时必填；非空时出现表示还有输入之外的目标
  dynamic?: boolean;                  // 工具标为动态派发
  receiver?: string;                  // 工具给出的接收者类型
}
interface FileCoverage { path: string; declarations: boolean; roles: readonly Role[]; gap?: Gap }
interface AnalysisResult {
  identity: string;
  adapter: { id: string; version: string };
  toolchain: Toolchain;
  reads: readonly FileDigest[];       // files 之外实际影响结果的文件
  declarations: readonly Declaration[];
  occurrences: readonly Occurrence[];
  coverage: readonly FileCoverage[];
}
interface LanguageAdapter<Variant> {
  readonly id: string;
  readonly languages: readonly string[];
  analyze(input: AnalysisInput<Variant>): Promise<AnalysisResult>;
  close(): Promise<void>;
}
interface ProbeInput {
  root: string; allow: readonly ProbeLevel[];
  env: Readonly<Record<string, string>>; signal: AbortSignal;
}
interface ProbeResult<Variant> {
  toolchains: Toolchain[];
  variants: Variant[];                // 可供宿主选择的变体
  missing: { reason: Gap; needs?: ProbeLevel }[];
}

// @alembic/lang-typescript（根入口）
interface TypeScriptVariant { tsconfig: string }            // 相对 root
function createTypeScriptAdapter(): LanguageAdapter<TypeScriptVariant>;
function probe(input: ProbeInput): Promise<ProbeResult<TypeScriptVariant>>;

// @alembic/lang-apple（根入口）
interface AppleVariant {
  indexStore: string;       // 派生目录中 Index.noindex/DataStore 的规范绝对路径，按整段在 readRoots 内
  target: string;           // 去掉系统版本的目标三元组，如 arm64-apple-ios-simulator
  configuration: string;    // 单元输出路径中 <工程>.build 之后的一段，如 Debug-iphonesimulator
}
function createAppleAdapter(): LanguageAdapter<AppleVariant>;
function probe(input: ProbeInput): Promise<ProbeResult<AppleVariant>>;
```

- `LANG-1` `probe()` 与 `analyze()` 只写 `privateDir` 和系统临时目录，项目目录前后完全一致。
- `LANG-2` 没有 `project-code` 授权时，不启动项目内的解释器，不加载项目 `node_modules` 里的编译器，不求值构建清单。
- `LANG-3` `files` 中每个文件在 `coverage` 中恰好出现一次。`roles` 中没有列出的角色表示未知，不表示没有。给出 `scope` 时只输出 `scope` 中文件的声明与出现，`scope` 之外的文件在 `coverage` 中 `declarations` 为假、`roles` 为空。
- `LANG-4` `targets` 是工具给出的目标中位于 `files` 之内的部分，不按可信度过滤，不去重。为空时必须带 `unresolved`；非空时带 `unresolved`（只可能是 `outside-input`）表示工具还给了 `files` 之外的目标。`targets` 中的键可能不在本结果的 `declarations` 中，例如 `scope` 之外文件的声明不输出。
- `LANG-5` 行从 1 起，列从 0 起按 UTF-16 码元。文件按 UTF-8 解码，开头的 BOM 不计，无效字节换成 U+FFFD，位置按解码后的文字计算；只有 LF 换行，CRLF 中的 CR 属于换行，单独的 CR、U+2028、U+2029 不换行。出现的 `span` 是工具解析的名字所在的范围：调用与构造为被调名字，导入为模块说明符，基类为类型名。文件读不到、不是普通文件或内容与摘要不一致时，该文件记为 `input-changed`，不输出它的记录。
- `LANG-6` `identity` 由适配器版本与代码摘要、工具链、`variant`、`files` 与 `reads` 的摘要、`scope`，以及各文件的缺口（`path` 与 `gap`，按路径排序）计算。身份相同则结果相同。结果不随 `root` 的位置变化：经符号链接到达同一项目时结果相同；项目复制到别处时，除 `reads` 与 `identity` 外结果相同，`reads` 相同则 `identity` 相同（编译器生成的索引含项目的绝对路径，复制后重新生成的索引是不同的 `reads`）。结果不含 `root` 与 `readRoots` 的绝对路径。输入在调用时复制，调用之后修改输入不影响这次的结果与身份。各数组（含 `targets`）按固定顺序排列，与 `files`、`scope` 的顺序无关。
- `LANG-7` 编译索引只使用与 `variant` 匹配的单元。单元比源文件旧，或索引记录的位置上不是该符号的名称时，该文件记为 `index-stale`，不输出它的记录。
- `LANG-8` `signal` 触发后以 `signal.reason` 拒绝，同时调用了 `close()` 也如此；不返回部分结果，返回前相关子进程已经退出。
- `LANG-9` `close()` 可重复调用，兑现时本适配器启动的子进程都已退出。之后的 `analyze` 得到 `CLOSED`。
- `LANG-10` `probe()` 不执行 `allow` 以外级别的操作。需要更高级别时写入 `missing[].needs`。
- `LANG-11` `analyze()` 与 `probe()` 返回的对象，以及其中的适配器、工具链、读取摘要、声明、出现、范围、覆盖、变体与缺失项，都是原型为 `Object.prototype`、只含签名字段的普通对象，列表是普通数组。每次调用返回调用方拥有的新对象，修改它们不影响适配器以后的结果。`analyze()` 结果内的数组可以共用（如各文件的 `coverage[].roles`），这些数组的类型都是 `readonly`。

路径越出 `root`、含 NUL 或不是良构字符串，`files` 或 `scope` 中的路径重复，`scope` 中的路径不在 `files` 中，摘要不是 `sha256:` 加 64 位小写十六进制，这些输入错误以 `TypeError` 拒绝。`analyze()` 在调用时复制输入，只取签名中的字段，校验与分析都基于副本。工具缺失、崩溃、文件过大写入 `coverage[].gap`，仍返回其余结果。

`LANG-7` 中的名称核对用来弥补索引没有内容摘要的缺陷：切换分支后文件时间可能回退，仅比较时间会漏判。没有编译索引的适配器（如 TypeScript）中，`LANG-7` 指只按所选变体决定参与分析的文件与名字解析，不产生 `index-stale`、`index-missing`。

键的写法各适配器相同。文件本身的键是路径；结构声明（文件、模块与命名空间层的声明及其成员，各适配器定义哪些是结构声明）的键为 `路径#限定名`，限定名以 `.` 连接各层的名字，同一限定名重复出现时按源码顺序从第二个起加 `~2`、`~3`；其余声明的键为 `路径#名字@行:列`，行列是名字的起点（`LANG-5`）。组成键的名字中的 `%`、`#`、`.`、`~`、`@` 写成 `%25`、`%23`、`%2E`、`%7E`、`%40`，孤立的代理项写成 `%u` 加四位大写十六进制（如 `%uD800`）；路径中的 `%`、`#` 写成 `%25`、`%23`。`name` 与 `file` 不转义。`name` 与 `receiver` 是良构字符串：其中的孤立代理项（如字符串字面量名字 `'\uD800'`，或截断时切开的代理对）换成 U+FFFD，需要区分原样的名字时用键；`signature` 与位置来自按 UTF-8 解码后的文字（`LANG-5`），本来就良构。

每个适配器包都必须通过同一套契约测试。套件在 `tests/language-contract.ts`，以适配器工厂、`probe()` 与样例项目为参数，由各包的测试文件调用；样例项目放在 `tests/fixtures/<包名>/`，其中的 `node_modules` 是测试数据（依赖声明与 `LANG-2` 的陷阱）。读取编译索引的适配器，样例项目只签入源码：测试复制项目之后现场编译出索引，放在 `readRoots` 中（lang-apple 为项目下的 `home/`，模仿 Xcode 的默认派生目录）；需要 Xcode 的测试在其他平台上跳过并写明原因。

**lang-typescript 的约定**

- **工具链。** 编译器是本包的运行依赖 `typescript`，精确版本 5.9.3：与本仓库的开发依赖、五仓快照安装的版本相同。`probe()` 只报告这一个工具链（`id` 为 `typescript`），不报告项目里安装的版本；`analyze()` 收到别的工具链时全部文件记 `toolchain-missing`。TypeScript 7 的原生实现不在范围内。
- **探测（`LANG-10`）。** `probe()` 总是给出本包的工具链，这一步不读项目。变体是 root 下名为 `tsconfig*.json` 的文件，跳过 `node_modules`、以 `.` 开头的目录与没有权限列出的目录（`EACCES`、`EPERM`），其他 IO 错误照常抛出；一个都没有时 `missing` 为 `variant-mismatch`。列目录属于 `read` 级别：`allow` 不含 `read` 时不列目录，变体为空，`missing` 为 `variant-mismatch` 并写明 `needs: 'read'`（`Gap` 中没有更贴切的原因）。
- **进程。** 分析在子进程中进行：用 `process.execPath` 运行包内的 `typescript-service.js`，不经 shell，环境变量为空（不继承 `NODE_OPTIONS`），请求与结果经 IPC 传递；宿主必须是 Node 本身，Electron、VS Code 扩展宿主与 Node 单文件可执行程序中 `process.execPath` 不是 Node，能否使用在 M7 确认。子进程的堆与栈用 Node 的默认值。一个适配器至多常驻一个空闲子进程，保留上次的语法树供下次复用；并发的 `analyze()` 各自启动子进程，结束后多出的终止。`signal` 触发或 `close()` 时以 SIGKILL 终止子进程，等它退出后才拒绝，下次 `analyze()` 重新启动；`close()` 等本适配器启动的每个子进程（包括正被取消的、并发分析结束后多出的）退出后才兑现。子进程意外退出（崩溃或被终止）时，这次分析的全部文件记 `tool-failed`。子进程无法启动（如文件描述符耗尽）时以启动的错误拒绝：这不是工具出错，不记 `tool-failed`。宿主死亡时，空闲的子进程随 IPC 断开退出；正在分析的子进程在读文件的回调里与文件之间查看父进程是否已变，变了就立即退出，不等分析做完。
- **读取范围（`LANG-1`、`LANG-2`）。** `files` 中的文件经 `/input` 各读一次，与摘要核对后使用；读不到、不是普通文件或摘要不符的记 `input-changed`，此后对编译器视为不存在。`files` 之外只读三类：所选 tsconfig 及其 `extends` 链（在 root 或 `readRoots` 内）；路径与真实路径都在 `readRoots` 内的文件；本包 `typescript` 自带的 `lib.*.d.ts`。前两类只读普通文件：以 `O_NONBLOCK` 打开，确认是普通文件后再读，FIFO、设备等视为不存在，不会阻塞（变体的 tsconfig 或 `extends` 链中的一环因此不成立，记 `variant-mismatch`；其余文件对编译器视为找不到）。经链接（如 `node_modules` 中指向 root 内源码的工作区包）到达的真实路径是 `files` 中的文件或其所在目录时，按 `files` 对待：内容取核对过摘要的那一份（有缺口时视为不存在），不记入 `reads`。前两类实际读到的文件记入 `reads`，路径相对 root，`readRoots` 在 root 之外时以 `../` 开头；自带的 lib 属于工具链，不记。tsconfig 的 `include`、`exclude` 只在 `files` 构成的目录树上匹配；`references`（项目引用）被忽略：被引用项目的文件经导入进入程序时按所选 tsconfig 的选项编译，被引用项目自己的选项（如 `paths`）不起作用，经它解析的导入与调用记 `no-target`。只建 `Program`、不建语言服务，tsconfig 的 `plugins` 不会被加载；编译器总是本包的 `typescript`。分析不写任何文件。
- **哪些文件有记录（`LANG-3`）。** `.ts`、`.tsx`、`.mts`、`.cts`（含声明文件）输出记录，这些文件的 `declarations` 为真，`roles` 为全部四种。`.js`、`.jsx`、`.mjs`、`.cjs`、`.json` 按 tsconfig 照常作为编译器的输入，但记 `unsupported-language`，其他扩展名同样如此。不在所选 tsconfig 的程序中的文件记 `variant-mismatch`；tsconfig 或 `extends` 链中的配置读不到时全部文件记 `variant-mismatch`，其余配置错误（如未知选项）不影响分析。文件超过 V8 的字符串长度上限（`buffer.constants.MAX_STRING_LENGTH`）记 `too-large`；解析抛错（如嵌套过深）记 `parse-failed`；遍历某个文件时编译器抛错只把这个文件记 `tool-failed`，这次遍历登记的按需声明一并丢弃；建程序或检查器时抛错全部记 `tool-failed`。遍历用显式的栈，不因表达式嵌套深而耗尽调用栈。`scope` 只限制输出哪些文件的记录，`coverage` 仍列出全部 `files`，范围外的文件 `declarations` 为假、`roles` 为空。
- **声明与键。** 键按上文各适配器相同的写法。文件本身是 `module`，名字是路径，`span` 是整个文件。文件、模块与命名空间层的声明及其成员（类、接口与类型字面量的成员，构造参数属性，以对象字面量为初值的变量的成员）是结构声明；同一限定名重复出现的情形有重载、`get` 与 `set`、声明合并；匿名的默认导出名为 `default`。其他声明（函数体内的声明、参数、无法归属的匿名函数）只在作为本次输出的某个出现的目标时才输出，没有名字的名为 `<anonymous>`。匿名函数、类表达式、函数类型与调用签名归属于直接以它为初值或类型的声明。`container` 是外层结构声明的键；`exported` 只对模块文件与命名空间中的声明给出，`export =` 导出的实体也算导出；`signature` 只对函数、方法与构造函数给出，是源码中从类型参数或参数表到返回类型的文字（没有返回类型时止于参数表的右括号，参数后注释里的括号不算），空白合并为一个空格；`body` 对函数、方法、构造函数与访问器看有没有函数体；带 `declare` 的声明、声明文件与 `declare` 命名空间中的声明、抽象成员、接口、类型别名，以及接口与类型字面量的成员为假；其余为真。按需输出的声明用同一规则。
- **出现。** `call`：调用（含 `super(...)`）、标签模板、不带调用的装饰器、非内置的 JSX 元素（首字母大写或带点）；`construct`：`new`；`import`：`import`、`export ... from`、`import x = require(...)`、动态 `import()` 与 `import('...')` 类型；`base`：`extends` 与 `implements` 中的每个类型。`span` 按 `LANG-5`，行列由适配器按 LF 计算，不用 TypeScript 的行表（它把单独的 CR、U+2028、U+2029 也当作换行），按需输出的键中的行列也如此：`a.b.c()` 为 `c`，`new X()` 为 `X`，模块说明符不含引号，`extends a.B` 为 `B`；被调表达式没有名字时（如 `f()()`）为整个被调表达式。`from` 是外层结构声明的键。成员调用的 `receiver` 是接收者类型的文字：写法与 `typeToString` 相同（不给名字加限定，去掉注释，达到 320 个字符时截断），但在出现的位置生成，模块类型写成相对出现位置的导入路径（如 `typeof import("./shapes.js")`），不含绝对路径；构造没有 `receiver`。TypeScript 不标动态派发，不输出 `dynamic`。
- **目标（`LANG-4`）。** 接收者是联合或交叉类型、成员有多个根符号时，目标是每个根符号的全部声明；否则取检查器解析出的签名所在的声明，没有时取符号的全部声明（例如没有显式构造函数的 `new C()` 得到类 `C`）；构造的目标因此是解析出的构造签名所在的声明，子类没有构造函数时可能是基类的构造函数。**重载调用只得到解析出的那个重载签名，不含实现体**，实现签名对调用方不可见。不在 `files` 中的目标（`readRoots` 里的声明、自带的 lib）不输出，并记 `outside-input`，其余目标照常输出。`files` 中编译器用到的文件里的目标都有键，以下三种情况下键不在本结果的 `declarations` 中：目标所在的文件在 `scope` 之外；目标所在的文件有缺口而编译器仍用到它（遍历时出错记 `tool-failed`）；目标在不输出记录的文件（`.js`、`.json` 等）中。工具没有给出任何目标时，接收者类型为 `any` 记 `untyped-receiver`，其余记 `no-target`。下标不是字面量的调用（`a[k]()`）不知道调用的是哪个成员，没有目标，按上一句记 `untyped-receiver` 或 `no-target`；字面量下标（`a['run']()`）照常取被调成员。
- **身份（`LANG-6`）。** `identity` 是以下内容的 JSON 的 sha256：适配器 `id`、版本与运行代码摘要（创建适配器时计算一次：本包 `dist` 下各 `.js` 文件，加上它们经相对路径与 `@alembic` 包名传递导入的模块，如子进程用到的 `/input` 与 `/map` 的实现；只取各文件内容的 sha256 并排序，与安装位置无关），工具链，tsconfig，按路径排序的 `files` 与 `reads` 摘要，排序后的 `scope`（未给时为 `null`），按路径排序的各文件缺口。运行代码摘要让没有改版本号的行为修正也改变身份；`scope` 改变输出的记录；`input-changed`、`too-large`（按磁盘上的大小判断，不核对摘要）、`tool-failed` 取决于读取时的文件内容和工具是否出错，不由摘要决定；所以都计入身份。`files` 与 `scope` 在复制时按路径排序，子进程按这个顺序遍历文件，`targets` 按键排序。

已知限制：空闲子进程被系统终止（如内存不足）后、宿主处理它的退出之前开始的分析仍交给它，全部文件记 `tool-failed`，之后的分析重新启动子进程；子进程的堆与栈用 Node 的默认值，超大项目可能耗尽内存，子进程崩溃，全部文件记 `tool-failed`；`include`、`exclude` 的匹配用到 TypeScript 未公开的 `ts.matchFiles`，接收者类型的写法用到 `checker.typeToTypeNode` 未公开的第 4 个参数（内部标志 `DoNotIncludeSymbolChain`，让模块类型写成相对出现位置的导入路径），升级 `typescript` 时须确认它们仍在；`readRoots` 中指向其外的符号链接视为不存在，TypeScript 把 `node_modules` 中包的路径换成真实路径时，换回调用方给出的写法后再记入 `reads`；JS、JSX 文件只作为编译器的输入，不输出记录；嵌套过深时 TypeScript 自身的解析、绑定（建检查器时对全部文件进行）或检查会耗尽子进程的调用栈，分别记该文件 `parse-failed`、全部文件 `tool-failed`、该文件 `tool-failed`，阈值随表达式的形状与子进程的 JIT 状态变化：本机（Node 26，默认栈）实测二元表达式（如长串字符串拼接）5 万项内都能分析；方法链 500 层可以，600 至 1000 层起在检查或绑定时溢出；嵌套调用 400 层可以，500 至 1000 层检查时溢出，1200 层起解析失败；对象字面量、括号、数组、`if` 嵌套在 600 至 2000 层之间解析或绑定失败；同一输入在新启动与常驻的子进程中结果可能不同（缺口计入身份，身份随之不同）；tsconfig 的 `extends` 链过长时，TypeScript 自身解析配置也会耗尽调用栈，子进程崩溃，全部文件记 `tool-failed`，`reads` 为空：本机实测 1300 层以内都能分析，1350 至 1500 层之间开始溢出（新启动的子进程较早，做过分析的常驻子进程可能稍深），1600 层起每次都溢出；注释与字符串之外出现 U+FFFD（包括无效字节解码得到的）时，TypeScript 把文件当作二进制文件，其后的内容不解析；接收者中联合类型成员的顺序取决于检查器创建类型的先后，给出 `scope` 时只遍历其中的文件，这个顺序可能与完整分析不同（如完整分析为 `B | A`，只分析使用处的文件为 `A | B`）；空闲子进程保留上次分析的语法树（含绑定结果，按 TypeScript 文档注册表的编译设置键复用），直到下次分析或关闭；Linux 上子进程在 IPC 通道建好之后、exec 之前因描述符耗尽无法启动时，同样以启动的错误拒绝，但通道的宿主一端由 Node 保留、不会关闭，每次泄漏一个描述符（原因见 5.12 的已知限制）。

**lang-apple 的约定**

- **工具链。** 工具是 Xcode 自带的 `libIndexStore.dylib`。`Toolchain` 的 `id` 为 `xcode`，`executable` 为 `<开发者目录>/Toolchains/XcodeDefault.xctoolchain/usr/lib/libIndexStore.dylib`，`version` 为 `<开发者目录>/../version.plist` 中的 `CFBundleShortVersionString (ProductBuildVersion)`，`digest` 为动态库的摘要（`sha256:` 加十六进制）；开发者目录先取真实路径，再找上一级的 `version.plist`（开发者目录可以是指向它的符号链接）。开发者目录的真实路径在 `root` 的真实路径之内时没有工具链：其中的动态库来自项目，`LANG-2` 不允许加载。`analyze()` 按 `executable` 重新读这两个文件，任何字段不符、读不到或在 `root` 之内时全部文件记 `toolchain-missing`。只支持 macOS，其他平台上 `probe()` 没有工具链。
- **探测（`LANG-10`）。** 开发者目录依次取 `env.DEVELOPER_DIR`（以 `.app` 结尾时补 `/Contents/Developer`）、xcode-select 的选择（新版本记在 `/var/select/developer_dir`，旧版本记在 `/var/db/xcode_select_link`，依次读这两个链接，不存在才看下一个，读链接的其他错误原样抛出）、`/Applications/Xcode.app/Contents/Developer`。索引库在默认派生目录 `<env.HOME>/Library/Developer/Xcode/DerivedData/*/` 中（`env.HOME` 不是绝对路径时如同没有）：该目录的 `info.plist`（XML）中 `WorkspacePath` 等于 `root` 或其真实路径、或在其中时，`Index.noindex/DataStore` 是本项目的索引库。以上都是读文件，属于 `read` 级别：`allow` 不含 `read` 时没有工具链与变体，`missing` 为 `toolchain-missing` 与 `variant-mismatch`，都写明 `needs: 'read'`。没有 Xcode 时 `missing` 为 `toolchain-missing`；没有索引库时为 `index-missing`。列出变体要运行读取程序，属于 `tool` 级别：没有 `tool` 授权时变体为空，`missing` 为 `variant-mismatch` 并写明 `needs: 'tool'`；有授权时，变体是主文件在 `root` 内的单元给出的 `{ indexStore, target, configuration }`（规则见“单元与变体”），去重后排序，一个都没有时 `missing` 为 `index-missing`。索引库打不开时读取程序以 3 退出，这个索引库没有单元；读取程序以其他状态退出或被信号终止时丢弃全部输出，变体为空，`missing` 为 `tool-failed`。列派生目录遇到 `EACCES`、`EPERM` 时跳过；派生目录中的 `info.plist` 不是普通文件（FIFO、目录）时当作没有。
- **进程。** 读取程序是包内的 C 程序 `apple-index-reader`，源码在 `native/`：`npm run build` 只在 macOS 上用 `xcrun clang` 编译本机架构的产物放进 `dist/`，不签入，随包发布；其他平台跳过。每次 `analyze()` 启动一次，`tool` 级的 `probe()` 每个索引库启动一次，不常驻；不经 shell，环境变量为空（不继承 `DYLD_*`）。它不链接 Xcode 中的库，运行时以 `dlopen` 加载 `Toolchain.executable`，只调用列出单元、读取单元与记录的接口，不调用清理、事件监听等会写索引或常驻的接口。宿主在命令行中给出自己的进程号，读取程序启动后先与父进程号比较，之后在每个单元与记录之前再比较，不同（宿主已退出）即退出。`signal` 触发或 `close()` 时以 SIGKILL 终止它，创建子进程时就已取消或关闭的，创建后立即终止；无论分析怎样结束（包括解析输出出错），都先终止读取程序、等它退出。`analyze()` 与 `probe()` 兑现或拒绝之前，`signal` 已触发则以 `signal.reason` 拒绝，否则已关闭则以 `CLOSED` 拒绝，不启动读取程序的路径（工具链不符、`root` 不存在等）也是如此；无法启动时以底层错误拒绝。读取程序异常退出时全部支持的文件记 `tool-failed`；索引库打不开（如目录不存在）时记 `index-missing`。
- **读取范围（`LANG-1`、`LANG-2`）。** `variant.indexStore` 须等于它的 `path.resolve` 结果、不以 `/` 结尾，并按整段落在某个 `readRoots` 之内（`readRoots/../x` 不算），否则以 `TypeError` 拒绝。`files` 中的 `.swift`、`.m`、`.h` 经 `/input` 各读一次，与摘要核对后使用，读不到（包括没有权限：文件或途经的目录报 `EACCES`、`EPERM`）、不是普通文件或摘要不符的记 `input-changed`；修改时间用来判断过期。`files` 之外只读 Xcode 的 `version.plist` 与 `libIndexStore.dylib`、派生目录的 `info.plist`、`indexStore` 中的单元与记录文件，都以 `O_NONBLOCK` 打开、`fstat` 确认是普通文件之后才读，否则当作不存在。`reads` 是参与结果的单元文件（与变体匹配、主文件在 `files` 中的单元，以及头文件经由的桥接头与模块单元）和读到的记录文件，路径相对 `root`，索引库在 `root` 之外时以 `../` 开头；读哪些文件只取决于索引与 `files` 的路径，不随文件内容改变。分析不写任何文件。
- **单元与变体（`LANG-7`）。** 单元的目标三元组去掉系统版本（`ios16.0` 记作 `ios`，`macosx` 记作 `macos`，保留 `simulator`、`macabi` 等环境段）后等于 `variant.target`，且输出路径中第一个以 `.build` 结尾的段之后的那一段等于 `variant.configuration`，才与变体匹配。单元与依赖中的路径是编译时的写法，与 `root` 和 `files` 按 NFC 比较（APFS 保留文件创建时的规范化形式，调用方可能给出另一种），结果用 `files` 中的写法。`.swift`、`.m` 文件：没有以它为主文件的匹配单元记 `index-missing`（只属于其他变体的文件也是如此）；有多个（同一文件编进多个目标）记 `variant-mismatch`；单元文件的修改时间早于源文件记 `index-stale`。`.h` 文件：记录取自匹配单元的依赖，包括经由桥接头的预编译单元与模块单元的依赖；没有任何依赖记 `index-missing`；只看修改时间不早于该头文件的单元给出的记录，一个都没有记 `index-stale`，有不同的记录（各单元的宏不同）记 `variant-mismatch`。没有符号的头文件只有文件依赖、没有记录，照常输出，只有 module 声明。
- **名字核对（`LANG-7`、`LANG-5`）。** 索引的位置是编译器的行与从 1 起的 UTF-8 字节列：clang 把 LF、CRLF 与单独的 CR 都算作换行，Swift 只按 LF 计行，两者都把开头的 BOM 计入第一行的列。先按编译器的规则求出字节偏移，再按 `LANG-5` 换算成行与 UTF-16 列；出现按位置排序后逐行累加列，每行只解码一次，耗时与文件长度成线性。Swift 文件中有单独的 CR 时，索引在它之后从头计列、行号却不加一，位置有歧义，整个文件记 `index-stale`。核对看该位置是否以名字开头：不加反引号的名字不含 `(` 与 `:`，取符号名中第一个 `(` 或 `:` 之前的部分（Swift 的函数、方法、枚举成员与运算符取参数表之前，Objective-C 的选择子取第一段，`saveKey:value:` 为 `saveKey`），名字之后不能紧接同类字符：以标识符字符结尾的名字之后不能是标识符字符（C11 附录 D.1 的范围，与 Swift 相同，含组合附加符号），以运算符字符结尾的之后不能是运算符字符，`.` 只算以 `.` 开头的运算符的字符（`-.pi` 中的运算符是 `-`）。Swift 中反引号括起的名字可含任何字符，与去掉末尾参数表的符号名比较（`` `a(b:c` `` 在索引中名为 `a(b:c()`）。以下种类另有规则：构造器在声明处为 `init`，在使用处为 `init`、`Self`、`[`（`[Int]()` 这类字面量类型的构造）或同一位置上被引用的类型的名字，同一位置没有类型引用时（泛型参数、局部类型）为任意标识符；析构器为 `deinit`；下标在声明处为 `subscript`，在使用处为 `[`（Swift 的索引不把下标的使用记为调用，实际不输出）；`callAsFunction` 的调用为 `(`；扩展为被扩展的类型名或同一位置上被引用的类型（`extension TimeInterval` 在索引中名为 `Double`）；Objective-C 的类扩展在索引中没有名字，为同一位置的类名；Objective-C 点语法的赋值记为对 setter 的调用，位置上是属性名，`setX:` 也接受首字母大小写不同的 `X`。宏展开产生的声明与出现，位置是宏名：同一位置上有被引用的宏、文字是该宏的名字时也算相符（如 `dispatch_once` 展开为对 `_dispatch_once` 的调用，`DECLARE_GETTER(alpha)` 声明 `get_alpha`，单例宏定义的方法），所以读取程序也输出宏的引用。只核对要输出的声明与出现，访问器、隐式的出现、参数与宏本身不核对；任何一处不符，该文件记 `index-stale`，不输出记录。
- **哪些文件有记录（`LANG-3`）。** `.swift`、`.m`、`.h` 输出记录；`.mm`、C、C++ 与其他扩展名记 `unsupported-language`。Swift 文件的 `roles` 为全部四种；`.m`、`.h` 为 `call`、`construct`、`base`：`#import` 不在索引中，`import` 记为未知。文件超过 V8 的字符串长度上限记 `too-large`。`scope` 的处理与 lang-typescript 相同。
- **声明与键。** 记录中非隐式的声明与定义。种类：类、Objective-C 类别与类扩展为 `class`，结构与联合为 `struct`，枚举为 `enum`，协议为 `interface`，Swift 扩展按被扩展的种类，类型别名与关联类型为 `type`，函数为 `function`，全局变量为 `variable`，属性、实例变量与枚举成员为 `property`，方法、下标与析构器为 `method`，构造器为 `constructor`。不输出访问器（`get`、`set`、`willSet`、`didSet` 等，归属于属性）、泛型参数、参数与局部符号、宏、模块，以及隐式的声明（成员逐一构造器、宏展开生成的成员）。名字是索引的符号名：Swift 带参数标签（`init(radius:)`、`area()`、`+(_:_:)`、`subscript(_:)`），Objective-C 为选择子；Swift 扩展的名字是被扩展的类型名，Objective-C 类别是类别名，类扩展是类名。读取程序的输出按 UTF-8 解码，无效字节换成 U+FFFD。`name` 与 `receiver` 因此都是良构字符串，组成键的名字中也不会出现孤立代理项，无需做 `%u` 转义。没有名字的结构、联合与枚举：由 typedef 命名的（clang 的 USR 以 `@SA@X`、`@UA@X`、`@EA@X` 结尾）名字取 `X`，位置是 `struct`、`union` 或 `enum` 关键字，与 typedef 本身按重复的限定名加 `~2`；其余的（`enum { k = 1 };`、结构中的匿名联合）不输出，成员以外层为容器，键从不以空名字结尾。访问器归属于它的属性：凡是在任何一个读到的记录中带 `ACCESSOR_OF` 关系的访问器（隐式声明的、`- (int)count;` 这样显式声明的），它的 USR 在所有记录中都换成属性，在 `.m` 中显式定义的也一样；`@synthesize` 处属性的 `ACCESSOR_OF` 关系指向实例变量，属性不是访问器，不换。容器是 `CHILD_OF` 关系指向的符号在本文件中最近的一个声明（访问器换成属性）。键按上文各适配器相同的写法；输出的声明都是结构声明（参数与局部符号不输出），所以没有 `路径#名字@行:列` 形式的键，都是 `路径#限定名`：限定名是容器的限定名（不含 `~N`）加 `.` 加名字；容器不在本文件时以关系中的符号名作前缀，没有名字时不加前缀；同一限定名重复（类型与它的扩展、同一文件中的声明与定义）按源码顺序从第二个起加 `~2`、`~3`。`body` 在有定义角色、且容器不是协议时为真，Objective-C `@interface` 中的声明与协议成员为假。文件本身是 `module`，键为转义后的路径，`span` 是整个文件，头文件的 `body` 为假。索引不提供 `exported` 与 `signature`，不输出。
- **出现。** 记录中非隐式的出现：对模块符号的引用为 `import`（`import` 语句与限定名中的模块名都是）；带调用角色的，构造器为 `construct`，其余为 `call`（含 Objective-C 消息、运算符、带关联值的枚举成员与 `callAsFunction`）；带 `BASE_OF` 关系的类型引用为 `base`（类与协议的继承、遵循，含扩展上的遵循）。`span` 是名字核对时取到的文字。`from` 对调用与构造取 `CALLED_BY`、没有时取 `CONTAINED_BY` 关系指向的符号，对 `base` 取继承它的类型，再取本文件中该符号位置不晚于出现的最后一个声明（访问器换成属性）；都晚于出现时（如属性包装器的参数写在属性名之前）取它在本文件中的第一个声明，本文件中没有它的声明时缺省。索引标为动态派发时 `dynamic` 为 `true`；`receiver` 是 `RECEIVED_BY` 关系中类型的名字，Objective-C 对 `id` 发消息时没有。
- **目标（`LANG-4`）。** 出现的 USR 在 `files` 中的全部声明的键，按键排序。`files` 中有匹配单元的文件，记录都读来取键，包括有缺口的文件、`scope` 之外的文件与记 `unsupported-language` 的 C、C++ 文件，这些声明不一定在结果中。对访问器的调用（`[b count]`、`[b setCount:3]`）以属性的声明为目标；隐式声明（成员逐一构造器、默认构造器）以所属类型的声明为目标。一个都没有时 `targets` 为空，记 `outside-input`。索引只记录解析出符号的出现，所以没有 `no-target` 与 `untyped-receiver`；一个出现只对应一个 USR；适配器只读 `files` 中文件的记录，看不到 `files` 之外同一 USR 的声明（如同一个 C 函数在 `files` 之外的头文件中再次声明），所以 `targets` 非空时不带 `outside-input`。
- **身份（`LANG-6`）。** `identity` 是以下内容的 JSON 的 sha256：适配器 `id`、版本与包内运行时文件（`dist/lang-apple.js`、`dist/apple-index.js`、读取程序）的摘要，工具链，变体（`indexStore` 取相对 `root` 的路径），按路径排序的 `files` 与 `reads` 摘要，按路径排序的各文件缺口，按路径排序的各文件输出的记录名（头文件有多个记录时输出哪个取决于修改时间，不由摘要决定），排序后的 `scope`（未给时为 `null`）。其中没有 `root` 与 `readRoots` 的绝对路径。包内运行时文件的摘要每个进程只算一次，读取出错（如 `EMFILE`）时不缓存，下次重新计算；版本读包自身的 `package.json`，读不到时原样抛错。
- **Xcode 同时写索引与损坏的索引（`LANG-7`）。** Xcode 写单元与记录都是先写临时文件再改名。读取程序对每个单元与记录依次打开、`fstat`、读取并计算摘要、交给 libIndexStore 解析，最后按路径再 `stat` 一次，inode、大小或修改时间变了即视为读取途中被替换。被替换的单元不参与选择，它的主文件记 `index-stale`；libIndexStore 打得开、但解析依赖到一半出错的单元同样不可用；打不开的单元读不出主文件，当作不存在（它的主文件没有别的单元时因此记 `index-missing`）。记录被替换、缺失、libIndexStore 打不开，或遍历出现时解析出错（截断、改动），都算没有完整读出，用到它的文件记 `index-stale`。记录名取自源文件名，可能含换行，宿主以 NUL 分隔传给读取程序。

已知限制：只支持默认的派生目录位置，自定义 DerivedData 位置与工程设置中的 Build Location 不支持；Xcode 打开工程用的路径（派生目录 `info.plist` 中的 `WorkspacePath`，单元中的路径都以它为准）须是 `root` 或 `root` 的真实路径之下，从别的符号链接打开工程编译时，探测找不到索引库，分析时文件记 `index-missing`；同一变体中一个文件编进多个目标时只记 `variant-mismatch`，不能按目标选择；索引没有内容摘要，名字核对只能发现位置与名字对不上的过期，文件时间回退且改动没有移动已有符号的位置（如只在末尾追加）时发现不了；过期只比较修改时间，Swift 的单元不记录同一模块的其他文件，其他文件改动后，本文件中指向它们的目标可能过期，直到重新编译；Swift 文件中有单独的 CR 时整个文件记 `index-stale`，重新编译也不能消除；构造器在同一位置没有类型引用时，名字核对接受任意标识符；只用来取键的记录没有完整读出时，指向其中声明的目标缺少这些键，可能记 `outside-input`；读取程序检查之后、libIndexStore 打开之前文件被换成 FIFO 时仍可能阻塞，窗口只有一次 `open`，此时宿主退出，读取程序也一直阻塞在那里；读取程序在加载 libIndexStore、列出单元期间不检查宿主，宿主这时退出，读取程序要到处理第一个单元之前才退出：样例索引库约 3 万个单元，实测宿主被杀后读取程序最多再运行约 0.1 秒；构建设置打开“不索引宏”（`CLANG_INDEX_STORE_IGNORE_MACROS=YES`，clang 的 `-index-ignore-macros`）时，记录中没有宏的出现，经宏展开的出现位于宏名处、没有宏可以对照，名字核对不通过，用到这类宏（如 `NSAssert`）的 Objective-C 文件记 `index-stale`，重新编译也不能消除；Objective-C 的 `#import`、宏与 C++ 不报告；读取程序只在 macOS 上构建，且只有本机架构（Apple 芯片上构建的产物不能在 Intel Mac 上运行，反之亦然），发布时须在目标架构上构建。

## 6 工程约定

- npm workspaces、TypeScript 5.9 strict、ESM、Biome 2.4.6、Vitest 4。公开接口的约定见 [development.md](development.md) 第 2 节，内部写法不要求模仿现有代码。代码注释用中文，只解释原因和约束。
- 各包共用一个版本号，发布前保持 `private: true`。
- 测试通过公开子路径导入构建产物，不导入源码内部文件。
- 错误路径先写能失败的测试，再写实现。涉及时序的测试用可控的 Promise 或信号，不用固定时长的 sleep 判断先后。
- `npm run check` 是唯一验收入口，依次执行：构建、格式与静态检查、依赖边界、契约编号对照、接口快照、测试、空目录安装。
- 接口快照是签入仓库的声明文件。公开接口变化时，用单独的命令更新快照，并在提交说明中写明理由。验收命令不得自动更新快照。

新增第三方运行依赖、新增包、新增子路径、修改契约含义，都属于架构变更，先改本文再写代码。

### 6.1 防止过度防御

**判断标准只有一条：这段防御代码能指出它服务的契约编号，或者一个能复现的失败吗？两样都指不出，就删掉。**

防御只放在真正不可信的边界：线程、进程、文件、数据库、被分析的用户项目，以及宿主传入的回调。边界以内相信类型和契约。

| 不要写 | 应该怎么做 |
|---|---|
| 在内部函数里重复校验类型已保证的参数 | 只在 `createX`、`openX` 入口校验一次数值范围，不合法直接抛 `RangeError` 或 `TypeError` |
| 捕获后忽略、只记日志、返回空值或默认值 | 让错误原样传出。只有契约要求转换或隔离时才捕获 |
| 为“理论上不可能”的状态加分支 | 不写。真的发生时，让它以原始错误暴露出来 |
| 自动重试、自动降级、兜底超时 | 原则 6 禁止。由上层决定 |
| 兼容旧接口、开关、弃用别名、双路并行 | 项目在开发期，直接改成最终形态，删掉旧代码 |
| 为将来可能的需求增加选项、抽象层或扩展点 | 等第二个真实调用方出现 |
| 契约没有要求的额外复制、冻结或加锁 | 不写 |
| 给每个分支补一条测试，或测试类型禁止的输入 | 每条契约测它承诺的行为和一个关键反例 |

流程上同样不要过度：

- 停止条件只有 `AGENTS.md` 列出的那些。其余情况按契约和原则自行判断并继续，不要反复请求确认。
- 不新增审批关卡、证据文件、状态清单、摘要校验或交接报告。证据就是提交记录和 `npm run check` 的结果。
- 不为一次性问题新增检查脚本。新增检查需要说明它拦住了哪个已经发生过的错误。
- 契约没覆盖的小问题，选最简单的做法，在提交说明里写一句即可。

验收脚本强制执行其中两条：

- **每个 `catch` 都要在注释中写明契约编号。** `packages/*/src` 中没有编号的 `catch` 子句、`.catch()` 或传给 `.then()` 的第二个参数，都会使验收失败。
- **每个模块有行数预算**，登记在 `contract.json`。超出时先删减；确实需要更多，再提高预算并在提交说明中写明对应哪条契约。

删掉防御代码之后，如果没有任何契约测试失败，说明它本来就不该存在。反过来，为满足第 5 节契约所写的错误处理不是过度防御，不能以简化为由删掉。

## 7 后续模块

M6b 的 `@alembic/lang-apple` 正在实施，接口与契约已移入 5.17；实施次序、验收标准与停止条件见 [plan.md](plan.md)。除此之外不新增入口。每个模块开始实现时，接口与契约移入第 5 节，`observe` 中 `Fact.op` 的取值同步增加。

## 8 已知限制

- Gate 与 Cache 只在单进程内有效。主仓与插件共享同一模型服务时，跨进程配额需要另行设计。
- Cache 只按条目数限量，不计字节。不要缓存语法树、大型向量或整份模型输出。
- 调研数据来自一台 macOS arm64 机器。其他平台、完整双宿主运行和长时间运行尚未验证。
- 发布方式、包名注册和用户端最低 Node 版本未定。

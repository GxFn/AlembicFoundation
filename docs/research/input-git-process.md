# 调研：foundation-node 的 process、git、input

> 调研材料，其中的阶段编号是旧编号。接口与契约以 `docs/design/runtime.md` 为准，阶段以 `docs/plan.md` 为准。

2026-12-15 · 只调研，不是实现 · 本机 macOS arm64（APFS，大小写不敏感）、Node 26.13.1、Apple Git 2.54.0

来源标记：**【源码】** 来自五仓当前提交（Alembic a4c5919、AlembicCore 949c76d、AlembicAgent 83c1f4d、AlembicPlugin 2d5e8e1、AlembicDashboard 991f680），只读生产代码（`src`、`lib`、`bin`、`plugins`），未在五仓内运行 `git status`（它会刷新索引，见第 3 节），因此没有确认工作区是否干净。**【实测】** 来自当时的探测脚本（已转成 `tests/process.test.ts`、`tests/git.test.ts`、`tests/input.test.ts` 后删除），全部在临时目录和临时仓库中运行，HOME 与 GIT_CONFIG_GLOBAL 指向临时位置。**【历史】** 来自调研资料《五仓实验明细》第 4、6 节，未复跑。

## 1 结论

1. 五仓有 27 处生产代码启动子进程、15 处调用 Git，没有一个共用的执行层。超时从 3 s 到无限，输出上限从 Node 默认 1 MB 到 128 MB，失败分别变成抛错、null、空串、`exit(1)`、退出码 137。【源码】
2. 现有“只读”Git 调用会改写用户仓库。Core 的 `git diff HEAD -U0`、Alembic 与 Plugin 的 `git diff --name-status`，即使设置 `GIT_OPTIONAL_LOCKS=0` 仍会重写 `.git/index`；Core 的 `git status` 未关闭可选锁，会写索引并触发用户的 `post-index-change` 钩子与 fsmonitor 程序。【源码】【实测】
3. Node 的 `execFile` 不足以作为受控子进程：超时只杀直接子进程，孙进程残留；子进程忽略 SIGTERM 时，**超时后仍报告成功**；已取消的信号仍会先创建进程再杀掉；默认 stdin 是不关闭的管道。【实测】
4. 现有快照（Core `ProjectInputSnapshot`）的录制、核验、重放机制可以原样上移，但读取本身没有防护：跟随符号链接到根外、FIFO 永久阻塞、无大小上限、大小写与 Unicode 别名产生两份观察、排序依赖 `localeCompare`。【源码】【实测】
5. Git 路径只有 `-z` 输出可靠。默认输出对中文、引号、换行、制表符加引号转义，非 UTF-8 字节以 utf8 解码会被替换。历史实验中主仓与插件的扫描只对 6/13 与 7/13 条路径，`-z` 方案 13/13。【实测】【历史】

## 2 建议接口与契约

三个子路径。`/git` 运行时导入 `/process`，`/input` 只导入 `node:fs`、`node:crypto`、`node:path` 与 `/fault`。这两条导入关系和 `Fact.op` 新增的取值需要先写进架构文档第 3、5.5 节。

### 2.1 process

```ts
type ProcessEnd =
  | { kind: 'exit'; code: number }
  | { kind: 'signal'; signal: string }                       // 不是本模块发出的信号
  | { kind: 'output-limit'; stream: 'stdout' | 'stderr' };   // 本模块因超限终止了进程组
interface ProcessResult { end: ProcessEnd; stdout: Uint8Array; stderr: Uint8Array }
function runProcess(options: {
  file: string;                              // 不经过 shell
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;     // 完整环境，不继承 process.env
  input?: Uint8Array;                        // 省略时 stdin 为 /dev/null
  maxOutputBytes: number;                    // stdout、stderr 各自的上限
  signal: AbortSignal;                       // 必填。超时由调用方组合 AbortSignal.timeout
  onFact?: FactSink;                         // op: 'process.run'
}): Promise<ProcessResult>;
```

超时不单独设参数，统一用 `signal` 表达（原则 2）。调用方需要区分超时和取消时，可以看自己传入的 `signal.reason`。

- `PROC-1` 不经 shell，只使用传入的 `env`。未提供 `input` 时 stdin 为空设备。
- `PROC-2` `signal` 已取消时不创建进程，直接抛出 `signal.reason`。
- `PROC-3` 子进程在独立进程组中运行。取消或超限时，向整个进程组发 SIGTERM，宽限 2 s 后发 SIGKILL。`runProcess` 在首进程被回收、且输出流关闭或宽限期满之后才结束。
- `PROC-4` 运行中取消时，进程组清理完成后原样抛出 `signal.reason`，效果为“可能已产生”。取消到达时首进程已经退出的，返回真实结果，并照常清理剩余的组员。
- `PROC-5` `end` 只反映观察到的事实：退出码和外部信号来自进程回收，本模块发出的终止不会报成普通退出。忽略 SIGTERM 的进程在取消后不会被报为成功。
- `PROC-6` 输出超过上限时保留前 `maxOutputBytes` 字节，终止进程组，`end.kind` 为 `output-limit`。
- `PROC-7` 进程无法创建（ENOENT、EACCES、cwd 不存在）时原样抛出 Node 错误，效果为“未产生”。shell 返回的 127 只是退出码。
- `PROC-8` 子进程没有读取 stdin（EPIPE）不会让调用失败，结果以进程结束状态为准。
- `PROC-9` 调用结束后不留下本模块创建的监听器和定时器。进程组外的后代不在保证范围内，例如调用了 `setsid` 的进程。
- `PROC-10` 每次调用恰好上报一条事实，不含命令、参数和环境变量。

### 2.2 git

```ts
interface GitOptions { git: string; env: Readonly<Record<string, string>>; maxOutputBytes: number; signal: AbortSignal }
type Repository = {
  kind: 'repository';
  root: string; gitDir: string; commonDir: string;           // 绝对路径，root 为真实路径
  head: { commit: string | null; tree: string | null; ref: string | null };
};
interface PathChange {               // 路径相对仓库根，POSIX 分隔
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';
  path: string; oldPath?: string; similarity?: number;
}
interface WorktreeEntry {
  path: string; oldPath?: string;
  index: string; worktree: string;   // porcelain v2 的 XY；未跟踪为 '?'
  submodule: boolean;
}
interface PathList<T> { entries: T[]; undecodable: Uint8Array[] }   // 非 UTF-8 路径不替换、不丢弃
function openRepository(cwd: string, o: GitOptions): Promise<Repository | { kind: 'not-repository' }>;
function worktreeChanges(repo: Repository, o: GitOptions): Promise<PathList<WorktreeEntry>>;
function changedBetween(repo: Repository, from: string, to: string, o: GitOptions): Promise<PathList<PathChange>>;
function listFiles(repo: Repository, which: 'tracked' | 'untracked' | 'ignored', o: GitOptions): Promise<PathList<string>>;
function listTree(repo: Repository, tree: string, o: GitOptions): Promise<PathList<{ mode: string; type: string; oid: string; path: string }>>;
function readBlob(repo: Repository, commit: string, path: string, o: GitOptions): Promise<Uint8Array | null>;
function fileDiff(repo: Repository, path: string, against: 'worktree' | { from: string; to: string }, o: GitOptions): Promise<string>;
```

- `GIT-1` 不写入 `.git` 下的任何文件。所有命令都带 `--no-optional-locks` 和 `GIT_OPTIONAL_LOCKS=0`。工作区变化用 `status --porcelain=v2`，与工作区的差异用 `diff-index -p`，**不用 porcelain 的 `git diff`**。测试比对 `.git` 下所有文件在命令前后的内容和修改时间。
- `GIT-2` 从调用方的 `env` 中删去所有 `GIT_*` 变量，再固定 `LC_ALL=C` 和 `GIT_TERMINAL_PROMPT=0`。HOME 与 XDG 变量保留，因此用户的全局忽略规则仍然生效。
- `GIT-3` 用 `-c` 覆盖仓库、全局和系统三个层级的配置：`core.fsmonitor=false`、`core.untrackedCache=false`、`core.quotePath=false`、`color.ui=false`、`diff.noprefix=false`、`diff.relative=false`、`log.showSignature=false`。diff 族命令另加 `--no-ext-diff --no-textconv --no-color`。结果是用户配置的外部程序不运行，输出形状固定。
- `GIT-4` 一律解析 `-z` 输出，路径相对仓库根，`ls-files` 加 `--full-name`。非 UTF-8 路径放进 `undecodable`。
- `GIT-5` 改名检测显式开启（`--find-renames`、`-M`），不受 `status.renames` 和 `diff.renames` 影响，返回旧路径与相似度。
- `GIT-6` 未跟踪文件全部列出（`-uall`），子模块变化总是报告（`--ignore-submodules=none`）并标记 `submodule`。
- `GIT-7` HEAD 未出生时 `commit` 与 `tree` 为 null；HEAD 分离时 `ref` 为 null；cwd 不在工作树内时得到 `not-repository`。其他非零退出抛 `GitCommandError`，带子命令、退出码和截断的 stderr，**不**转换为空结果。
- `GIT-8` 多条命令之间不构成原子快照。需要时点一致的调用方，自行在前后比较 `head`。
- `GIT-9` `readBlob` 的路径必须是相对路径且不含 `..`。路径在该提交中不存在时返回 null，提交不存在时抛错。

不进入接口：写入类命令（clone、commit、remote，只有 SetupService 使用）、`push --dry-run`（CapabilityProbe 没有调用方）、改名历史（只有 SourceRefReconciler 使用，而且它的语义有问题，见第 4 节）。

### 2.3 input

```ts
type ReadOutcome =
  | { kind: 'file'; bytes: Uint8Array; digest: `sha256:${string}`; size: number; mode: number }
  | { kind: 'missing' }                                         // ENOENT、ENOTDIR
  | { kind: 'refused'; reason: 'outside-root' | 'not-file' | 'too-large' | 'name-mismatch' }
  | { kind: 'changed' };                                        // 读取途中被改，不入快照
interface InputReader {
  readFile(rootId: string, relativePath: string, o: { maxBytes: number; signal?: AbortSignal }): Promise<ReadOutcome>;
  listDirectory(rootId: string, relativePath: string, o?: { signal?: AbortSignal }): Promise<{ name: string; kind: 'file' | 'directory' | 'symlink' | 'other' }[] | null>;
  stat(rootId: string, relativePath: string, o?: { signal?: AbortSignal }): Promise<{ kind: string; size: number; mode: number } | null>;
  observe<T extends JsonValue>(kind: string, key: string, load: () => Promise<T>): Promise<T>;   // Core 的配置与 Git 观察
}
interface InputRecorder extends InputReader {
  snapshot(): InputSnapshot;                     // 有未记录的 IO 错误时抛出
  verify(o?: { signal?: AbortSignal }): Promise<{ changed: string[] }>;
}
function createInputRecorder(roots: Readonly<Record<string, string>>): Promise<InputRecorder>;   // id → 绝对路径，打开时取真实路径
function replayInput(snapshot: InputSnapshot, rootIds: readonly string[]): InputReader;
function hashBytes(bytes: Uint8Array): `sha256:${string}`;
function hashCanonicalJson(value: JsonValue): `sha256:${string}`;
```

- `INPUT-1` `relativePath` 只能是 POSIX 相对路径，不得含 `.`、`..`、空段、反斜杠或盘符，否则抛 TypeError（属于编程错误）。
- `INPUT-2` 真实路径必须位于根的真实路径之内，否则得到 `outside-root`；根内的符号链接照常跟随。打开时使用 `O_NOFOLLOW | O_NONBLOCK`，并比对 fstat 与 lstat 的 dev、ino。
- `INPUT-3` 请求的名字必须与磁盘上存储的名字逐码元相同（大小写、NFC 与 NFD 都算），否则得到 `name-mismatch`。
- `INPUT-4` 目录、FIFO、设备得到 `not-file`，读取不会阻塞。
- `INPUT-5` `maxBytes` 必填且不超过 2^31−1。fstat 得到的大小超过上限时得到 `too-large`，不读取内容。
- `INPUT-6` 读前读后的 fstat（size、mtimeNs、ctimeNs、ino）不同、读到的字节数与 size 不符、或读后真实路径改变，得到 `changed`。`changed` 不入快照，本模块也不自动重读。
- `INPUT-7` `digest` 是原始字节的 sha256，与 Core 现有的 `hashBytes` 格式一致。
- `INPUT-8` 录制时同一个键只读一次。`missing` 与 `refused` 作为事实记录，其他 IO 错误原样抛出，并让 `snapshot()` 失败。取消不缓存。
- `INPUT-9` `verify()` 重新执行每一项观察并比对摘要，返回发生变化的键，不替调用方判定这些变化是否可以接受。
- `INPUT-10` 快照中的条目按 UTF-16 码元排序。快照摘要覆盖根 id、观察结果、blob 的摘要与长度，不含绝对路径和 mtime。stat 的值只记 kind、size、mode。
- `INPUT-11` 重放时，读取未录制的键会抛错，被捕获后仍会让完整性检查失败。版本、根集合、blob 的摘要或长度不一致，或有重复观察时，重放在构造时就拒绝。

## 3 实测差异

| # | 现象 | 结果 | 对接口的要求 |
|---|---|---|---|
| P1 | `execFile` 的 `timeout` 只终止直接子进程 | 孙进程在超时后仍然存活，无论它是否继承了 stdout | `PROC-3` |
| P2 | `detached` 后对 `-pid` 发信号 | 孙进程被带走；孙进程调用 `setsid` 后会逃逸 | `PROC-3`、`PROC-9` |
| P3 | 子进程已退出，但孙进程仍持有 stdout | `exit` 事件在 10 ms 时到达，`close` 事件和回调在 1.5 s 时才到达 | `PROC-3` 的宽限期 |
| P4 | 超时后子进程忽略 SIGTERM | 进程 1.5 s 后自行退出，**回调没有收到错误** | `PROC-5` |
| P5 | 输出超出 maxBuffer | 错误码 `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`，`killed` 没有设置；子进程忽略 TERM 时要等它退出 | `PROC-6`；Agent 终端会把这种情况报成退出码 1 |
| P6 | 无法区分的情况 | ENOENT 与 EACCES 是字符串错误码；`exit 3` 得到 code 3；shell 找不到命令得到 127；`kill -9 $$` 得到 signal SIGKILL；`exit 137` 得到 code 137 | `PROC-5`、`PROC-7`；SandboxExecutor 把超时、取消和超限都报成 137 |
| P7 | 信号在 spawn 之前已被取消 | 仍会触发 `spawn`，拿到 pid，然后以 SIGTERM 结束 | `PROC-2` |
| P8 | 在 `exit` 之后、`close` 之前取消 | 返回成功结果 | `PROC-4` |
| P9 | stdin 没有被消费 | 写入 4 MB 时 stdin 流报 EPIPE，退出码仍为 0。`execFile` 默认 stdin 是管道，`cat` 会一直挂到超时 | `PROC-1`、`PROC-8` |
| G1 | `.git` 是否被写入（先让 stat 过期） | `status` 写索引，`--no-optional-locks` 或 `GIT_OPTIONAL_LOCKS=0` 后不写。`diff`、`diff HEAD`、`diff -U0 HEAD -- f` **三种方式都写**。`diff-files`、`diff-index -p`、`diff --cached`、`ls-files`、`rev-parse`、`check-ignore`、`log` 不写 | `GIT-1` |
| G2 | `core.untrackedCache=true` | `status` 写入索引扩展，`GIT_OPTIONAL_LOCKS=0` 后不写 | `GIT-1`、`GIT-3` |
| G3 | 仓库本地配置启动外部程序 | `status` 触发 fsmonitor 和钩子（由写索引引起）；`diff --name-status`、`ls-files` 触发 fsmonitor；`diff -U0` 触发外部 diff；`log -p` 触发 textconv。加上第 2.2 节的隔离后，全部不再触发 | `GIT-3` |
| G4 | 改变输出形状的配置 | `color.ui=always` 插入转义序列；`diff.noprefix` 去掉 `a/` 与 `b/`；`diff.relative` 在子目录中返回空；`status.showUntrackedFiles=no` 不列出未跟踪文件。对应参数都能恢复默认形状 | `GIT-3`、`GIT-6` |
| G5 | 调用方环境变量 | `GIT_DIR` 把命令转到另一个仓库；`GIT_EXTERNAL_DIFF` 让外部程序运行（`--no-ext-diff` 能挡住）；`GIT_CONFIG_PARAMETERS` 注入的配置生效 | `GIT-2` |
| G6 | 特殊路径 | 默认输出给中文、引号、换行、制表符加引号和八进制转义；`-z` 原样保留；以 `-` 开头的路径放在 `--` 之后正常 | `GIT-4` |
| G7 | 非 UTF-8 路径 | APFS 无法创建（EILSEQ），但可以经由提交进入索引和树。`ls-files -z` 保留原始字节，以 utf8 解码时被替换为 U+FFFD。这样的提交在 APFS 上检出会失败 | `GIT-4` |
| G8 | 改名 | `status.renames=false` 与 `diff.renames=false` 会把改名拆成删除加新增；显式 `-M` 能恢复。v2 与 `-z` 格式给出旧路径 | `GIT-5` |
| G9 | 大小写改名 | `git mv Case.txt case.txt` 显示为 R100。直接在文件系统中只改大小写，在 `core.ignorecase=true` 下**完全不可见** | Foundation 如实报告，不做补偿 |
| G10 | 子目录、工作树、子模块 | `ls-files -o` 输出相对于 cwd，`status` 输出相对于仓库根。链接工作树的 git-dir 与 common-dir 不同。子模块显示为 `S.M.`，`ls-files --recurse-submodules` 展开子模块内的文件 | `GIT-4`、`Repository` 中的字段 |
| G11 | HEAD | 未出生时 `rev-parse --verify` 失败，`symbolic-ref` 成功；分离时情况相反 | `GIT-7` |
| I1 | 符号链接 | `readFile` 会跟随末级链接和中间目录链接读到根外；按字面判断在根内能通过，按真实路径判断会被拒绝；`O_NOFOLLOW` 对末级链接报 ELOOP，对中间目录链接无效 | `INPUT-2` |
| I2 | 检查后替换 | realpath 检查通过后，把文件换成指向根外的链接，再按路径读取会读到根外内容；`O_NOFOLLOW` 能挡住 | `INPUT-2` |
| I3 | 读取途中被追加或替换 | 已打开的 fd 能看到追加的内容；fstat 的 size 与 mtime 改变；原子替换后路径对应的 ino 改变 | `INPUT-6` |
| I4 | 等长改写后恢复纳秒 mtime | size、mtimeNs、ino 都不变，只有 ctime 和内容摘要变化 | `INPUT-6`、`INPUT-9` |
| I5 | 大小写与规范化 | `foo.ts` 能读到 `Foo.ts`；NFC 名字能读到以 NFD 存储的文件。`fs.realpathSync`（JS 实现）返回请求时的写法，`realpathSync.native` 和 `fs.promises.realpath` 返回磁盘上存储的写法 | `INPUT-3` |
| I6 | 超大文件与 FIFO | 2 GiB+10 的稀疏文件，`readFile` 在 1 ms 内报 `ERR_FS_FILE_TOO_LARGE`；对 FIFO 调用 `readFile` 会阻塞，abort 也无效；`O_NONBLOCK` 能立即打开，fstat 可以判断类型 | `INPUT-4`、`INPUT-5` |

## 4 现状清单

**子进程**（共 27 处，scripts 目录另有 45 个文件未计入）【源码】：
- **Git**：Core 的 `diffParser`、`gitBlob`、`SourceRefReconciler`、`GitDiffCheckpointService`、`developerIdentity`、`CapabilityProbe`、`nodePorts`、`CodeGraphGitInput`；Alembic 的 `DaemonFileChangeCollector`、`cli.ts`、`SetupService`；Plugin 的 `GitDiffScanner`、`SetupService`。
- **执行模型生成的命令**：`Alembic@a4c5919:lib/sandbox/SandboxExecutor.ts:142,217`、`AlembicAgent@83c1f4d:src/tools/runtime/handlers/terminal.ts:469`（`exec` 经 shell）、`AlembicAgent@83c1f4d:src/tools/runtime/handlers/code.ts:619`（`rg`）。
- **常驻进程**：`Alembic@a4c5919:lib/daemon/runtime/DaemonSupervisor.ts:185`、`AlembicCore@949c76d:src/infrastructure/analysis/CodeGraphNativeIndex.ts:197`（`fork` 加 IPC）、`Alembic@a4c5919:bin/cli.ts:2496`（开发服务器）、`AlembicPlugin@2d5e8e1:plugins/alembic-codex/bin/alembic-start.mjs:66`。
- **系统工具**：`osascript`、`launchctl`、`npm`。

| 项 | 现状 |
|---|---|
| 超时 | 3、5、10、15、30 s，或者没有。`GitDiffCheckpointService.ts:43` 和 `nodePorts.ts:361-384` 没有超时，前者在 MCP 路由上同步阻塞 |
| 输出上限 | 默认 1 MB（`diffParser`、`GitDiffScanner` 包括 `--binary` 全量补丁、`Collector`），以及 4、8、64、128 MB。超限后 `diffParser` 返回 null，`GitDiffScanner` 返回空串，变更因此被漏掉 |
| 取消 | 只有 `nodePorts`、`CodeGraphGitInput`、`SandboxExecutor`、`terminal.ts`、`code.ts`、`CodeGraphNativeIndex` 支持。`SandboxExecutor.ts:166` 只监听 `abort` 事件，信号已经取消时命令照常运行直到超时 |
| 进程树 | 只有 `SandboxExecutor.ts:276` 用 `kill(-pid)`。同一个文件的直接执行分支（:217）、`DaemonSupervisor.ts:371`、`code.ts`、`CodeGraphNativeIndex` 只杀直接子进程 |
| 环境变量 | 绝大多数直接继承。`CodeGraphGitInput.ts:86` 是唯一去掉 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_INDEX_FILE` 并设置 `GIT_OPTIONAL_LOCKS=0` 的位置。`CodeGraphNativeIndex` 过滤 `NODE_OPTIONS` 等变量 |
| shell | `SetupService`（两份）、`cli.ts:666,1612`、`CapabilityProbe`、`developerIdentity`、`OpenBrowser.ts:48` 使用拼接的 shell 字符串 |

**Git**【源码】：只有 `nodePorts`（`status -z`、`ls-tree -z`）和 `CodeGraphGitInput`（`ls-files -z`）用 NUL 分隔。其余都按行拆分，没有处理引号转义：

| 调用 | 问题 |
|---|---|
| `AlembicCore@949c76d:src/shared/diffParser.ts:45` `diff HEAD -U0 -- f` | 写用户索引；没有 `--no-ext-diff` 和 `--no-color`；任何失败都返回 null。调用链为 `ContentImpactAnalyzer` → Alembic `IncrementalRescanWorkflow` |
| `Alembic@a4c5919:lib/recipe-pipeline/sustain/evolution/DaemonFileChangeCollector.ts:447-451` 与 `AlembicPlugin@2d5e8e1:lib/recipe-pipeline/sustain/git-diff-checkpoint/GitDiffScanner.ts:186-190` | 同样的三条扫描命令写了两遍；`diff --name-status` 写用户索引；不用 `-z`；`ls-files` 输出相对 cwd，`diff` 输出相对仓库根，两者混用；Plugin 的 `execGit`（:434）把任何错误变成 `''` 且不记日志 |
| `AlembicCore@949c76d:src/service/project-context/foundation/nodePorts.ts:384` `status --porcelain=v1 -z` | 没有关闭可选锁，会写索引、触发钩子和 fsmonitor；只用输出长度判断是否有改动 |
| `AlembicCore@949c76d:src/shared/gitBlob.ts:49` `show commit:path` | 路径相对仓库根，root 为子目录时对不上；失败返回 null |
| `AlembicCore@949c76d:src/service/knowledge/SourceRefReconciler.ts:824` `log --diff-filter=R` | 依赖用户的 `diff.renames` 配置；从新到旧遍历并覆盖，A→B→C 最终映射为 A→B |
| `Alembic@a4c5919:lib/cli/SetupService.ts:657`（Plugin :712 相同） | 用 `args.join(' ')` 交给 shell，`commit -m 'Add Alembic template files'` 被拆成参数，退出码 1 又被吞掉，模板提交静默失败。这一条未运行验证 |
| `Alembic@a4c5919:bin/cli.ts:666` | 用户输入的 URL 拼进 shell 字符串，校验只要求 `https?://.+`，可以注入命令 |
| `Alembic@a4c5919:bin/cli.ts:1612` | 按 cwd 解析 `diff --cached --name-only` 的输出，从子目录运行时路径错误 |

**输入快照**【源码】：
- **录制与重放**：`AlembicCore@949c76d:src/infrastructure/io/ProjectInputSnapshot.ts:138`（Recording）、`:447`（Replay）。只在 Core 的 `nodePorts.ts:211,233,248` 和 `inputClosure.ts:96` 中创建，Alembic 与 Plugin 通过 `captureCertifiedProjectFactsV2` 间接使用。
- **读取实现**：底层读取器 `AlembicCore@949c76d:src/infrastructure/io/ProjectSourceReader.ts:16-41` 用基于路径的 `readFile` 和 `stat`，没有 lstat、`O_NOFOLLOW` 和大小上限。
- **排序**：快照排序用 `localeCompare`（`ProjectInputSnapshot.ts:302`）。
- **唯一基于 fd 的安全读取**：`Alembic@a4c5919:lib/infrastructure/config/SemanticReviewTrustStore.ts:666-686`，用 `O_NOFOLLOW` 加 fstat。
- **其他摘要实现**：Core `contentHash.ts:23` 截取前 16 位并按 UTF-8 字符串计算；SourceGraph 的摘要没有前缀；Plugin `read-only-search-snapshot.ts:178` 用摘要加 mtimeNs 加 size；Agent `DeltaCache` 用 md5。
- **历史数据**：五仓 1,447 个文件的读取与摘要全部一致；未采集文件、损坏块、等长改写三类拒绝均为 3/3【历史】。

## 5 Core 与 Foundation 的界线

判断标准：换一个知识产品，这段代码是否仍然成立。

| 归 Foundation（技术机制） | 留在 Core（领域判断） |
|---|---|
| 受控读取：根内判断、名字一致、类型与大小检查、读取途中改动检测（`INPUT-1`～`INPUT-6`） | 哪些文件算项目输入：`enumerateEligibleFiles`、扩展名、排除目录、私有目录、源文件目录 `declareSourceFiles` |
| `hashBytes`、`hashCanonicalJson`、每个键只读一次、`verify` 重读比对、快照格式与重放校验、blob 去重 | 配置种类及其编码（`isScopeConfigurationPath`、discoverer 偏好），通过 `observe(kind, …)` 挂在 Foundation 上 |
| missing 与 refused 是事实，IO 错误是失败；stat 不记 mtime；按码元排序 | 修订种类（git 或 content）、git-tree 绑定与提升规则、`ProjectContextSourceStateDriftError` 可重试的判定、新鲜度策略 |
| Git 只读事实：根、HEAD、改动、树、blob、差异（第 2.2 节） | Git 命令白名单（`CodeGraphGitInput` 允许执行哪些命令）、哪些改动触发再学习、差异块解析与词元化（只有 Core 使用） |
| 子进程执行、进程组清理、输出上限 | 运行哪个可执行文件、环境变量与超时多长（由宿主决定）、沙箱策略、终端命令安全检查（Agent） |

需要 Core 改变的行为有两项：
- 现在读根外路径时用 `../` 记录（`ProjectInputSnapshot.ts:134-136`）。按 `INPUT-2`，Core 必须把这些位置声明为额外的根。
- 大小写或规范化不同的写法会被拒绝，不再产生第二份观察。

## 6 可以直接删除的重复实现

M5 完成后，下列代码改为调用新子路径，原实现删除：

1. Alembic `DaemonFileChangeCollector` 的 `execGit` 与 `#collectGitSnapshot`，以及 Plugin `GitDiffScanner` 的 `execGit` 与三条扫描：改用 `worktreeChanges`。Plugin 用于签名的 `--binary` 补丁改为比较条目中的对象 id。
2. Core 的 `diffParser.getFileDiff` 中执行 Git 的部分改用 `fileDiff`（解析函数保留）；`gitBlob.readFileAtCommit` 改用 `readBlob`；`GitDiffCheckpointService` 的 `rev-parse` 改用 `openRepository().head`。
3. `nodePorts` 中 `observeRevision` 的四条命令改用 `openRepository` 加 `worktreeChanges`，`ls-tree` 改用 `listTree`；`CodeGraphGitInput.observeGit` 中执行进程和处理环境变量的部分改用 `/process`，命令白名单留在 Core。
4. `ProjectInputSnapshot` 中的通用部分（摘要、键、录制缓存、`verify`、blob 编码、重放校验）连同 `canonicalJson.ts` 上移到 `/input`，Core 只保留目录与配置的包装层。
5. `SandboxExecutor` 的两条执行分支与 Agent `terminal.ts` 的直接 `exec` 改为调用 `runProcess`，统一用进程组清理；`code.ts` 中 `rg` 的手动截断改用 `output-limit`。
6. 两份 `SetupService._git` 和 `cli.ts:666` 改为参数数组形式的 `runProcess`。这些是写入命令，不进 `/git`。

不删除：`alembic-start.mjs`（启动器必须零依赖）、`CodeGraphNativeIndex` 的 `fork`（需要 IPC）、`DaemonSupervisor`（常驻进程，无第二个同类调用方）。另有 11 处 `isWithinRoot` 变体：其中 7 处用 `!rel.startsWith('..')`，会误拒 `..foo` 这样的名字。凡是之后要读取文件的应改用 `/input`；只做字面判断的，等有第二个调用方再定。

## 7 与架构原则的关系

- **原则 6，如实上报。** 现有代码大量把失败变成空结果（`''`、null）。另外，`execFile` 在超时后可能报告成功（P4），所以 `/process` 不能建在 `execFile` 上，只能直接使用 `spawn` 并自己管理进程组。
- **原则 3，effect。** 进程无法创建时为 none，运行中取消或超限时为 possible。超时与超限作为结果返回，取消原样抛出 `reason`，因此**不需要新增 FaultCode**。`GitCommandError` 和重放时“未录制”的错误需要可识别，这两种错误是否进入 `FaultCode` 需要架构决定。
- **原则 2，一种职责一个机制。** 超时并入 `signal`，不另设 `timeoutMs`。
- **原则 4，谁创建谁关闭。** 进程组之外的后代无法保证清理（P2），在 macOS 上没有更强的手段，作为已知限制写入架构文档第 8 节。
- **第 5.5 节。** `Fact.op` 需要新增 `process.run`；第 3 节需要新增 `git → process` 的导入关系。

## 8 未验证事项

- 只在 macOS APFS（大小写不敏感）上测过。Linux、Windows、大小写敏感卷和网络文件系统都没有测过。
- 只测过 Apple Git 2.54.0。`git diff` 在关闭可选锁后仍写索引，这一点在上游 Git 或其他版本是否相同未查证；`diff.ignoreSubmodules=all` 单独生效时的效果没有测。
- 另一个进程持有 `index.lock` 时，`--no-optional-locks` 下的 `status` 如何表现，没有测。
- 读取途中“替换后又换回”（ABA）、中间目录在打开前后被替换，这两种情况超出 `INPUT-6` 的检测范围。Node 没有 `openat` 和 `F_GETPATH`，只能缩小时间窗口。
- `sandbox-exec` 与进程组清理组合时的行为、Node 自身被 SIGKILL 后进程组的去向，都没有测。
- `SetupService` 的提交失败和 `cli.ts:666` 的注入只读过源码，没有运行验证。`localeCompare` 排序随区域设置变化的影响没有测。
- 未统计 scripts 目录与 vendor 下 Core 副本中的调用。

## 9 实验脚本

原 `m5-probes/` 下的四个脚本（P1～P9、G1～G11、I1～I6）已在 M4 中转成正式测试并删除。仍适用的断言见 `tests/process.test.ts`、`tests/git.test.ts`、`tests/input.test.ts`；只描述 `execFile` 等旧做法缺陷的断言（P1、P4、P5、P7、P9 中关于 `execFile` 的部分）不再适用，没有保留。

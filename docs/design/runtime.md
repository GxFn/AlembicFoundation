# 运行时模块设计：process、git、input

2026-12-15 · 已定稿，待 M1 通过后实现 · 依据见 `docs/research/input-git-process.md`

实现时第一步是把第 2 至 4 节移入 `docs/architecture.md` 第 5 节。本文与研究报告不一致时，以本文为准。

## 1 决定

| 编号 | 决定 | 理由 |
|---|---|---|
| R1 | `/process` 直接使用 `spawn` 和独立进程组，不用 `execFile` | 实测 `execFile` 超时只杀直接子进程；子进程忽略 SIGTERM 时，超时后仍报告成功 |
| R2 | 超时只用 `signal` 表达，没有 `timeoutMs` | 原则 2。需要区分超时与取消时，看自己传入的 `signal.reason` |
| R3 | 进程的退出码、外部信号、输出超限都是**返回值**，不是错误。只有取消和无法创建进程才拒绝 | 非零退出在不同命令中含义不同，由调用方解释 |
| R4 | `/git` 以仓库对象提供只读查询，不提供任何写入命令 | 写入类命令只有一处使用，直接用 `/process` 即可 |
| R5 | `/input` 只提供**一次安全读取**。录制、核验、重放和规范化 JSON 摘要留在 Core | 录制与重放只有 Core 一个使用方，键的含义也属于 Core。多一层搬迁没有收益 |
| R6 | 不新增错误码。Git 命令失败抛普通错误，用 `gitFailure()` 取出细节，与 `sqliteErrorCode()` 同一种方式 | 四个错误码只回答“能否安全重提”，只读查询不需要回答这个问题 |

三个模块都不实现沙箱、重试和并发限制。并发由宿主用 Gate 约束，沙箱命令由调用方作为 `file` 和 `args` 传入。

## 2 process

运行时只导入 `node:child_process`。

```ts
type ProcessEnd =
  | { kind: 'exit'; code: number }
  | { kind: 'signal'; signal: string }                      // 不是本模块发出的信号
  | { kind: 'output-limit'; stream: 'stdout' | 'stderr' };  // 超限后由本模块终止
interface ProcessResult { end: ProcessEnd; stdout: Uint8Array; stderr: Uint8Array }
function runProcess(options: {
  file: string;                             // 不经过 shell
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;    // 完整环境，不继承 process.env
  input?: Uint8Array;
  maxOutputBytes: number;                   // stdout、stderr 各自的上限
  signal: AbortSignal;                      // 必填
  onFact?: FactSink;                        // op: 'process.run'
}): Promise<ProcessResult>;
```

- `PROC-1` 不经过 shell，只使用传入的 `env`。没有 `input` 时，stdin 为空设备。
- `PROC-2` `signal` 已取消时不创建进程，直接以 `signal.reason` 拒绝。
- `PROC-3` 取消或超限时，向整个进程组发 SIGTERM，2 秒后仍未结束则发 SIGKILL。返回前首进程已被回收，组内没有存活的进程。
- `PROC-4` 运行中取消时，清理完成后以 `signal.reason` 拒绝，此时命令可能已产生效果。取消到达时首进程已经退出的，返回真实结果。
- `PROC-5` `end` 只反映观察到的事实。本模块发出的终止不会报成普通退出，忽略 SIGTERM 的进程不会在取消后被报为成功。
- `PROC-6` 输出超过上限时保留前 `maxOutputBytes` 字节并终止进程组，得到 `output-limit`。
- `PROC-7` 进程无法创建时，原样抛出 Node 的错误。
- `PROC-8` 子进程没有读取 stdin 不会让调用失败。
- `PROC-9` 首进程退出而组内其他进程仍占用输出流时，最多再等 2 秒，然后终止它们并返回首进程的结果。调用结束后不留监听器和定时器。

已知限制：主动脱离进程组的后代（例如调用了 `setsid`）不在保证范围内。Windows 没有进程组，首版只支持 macOS 与 Linux。

## 3 git

运行时导入 `/process`、`node:path`、`node:fs/promises`。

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

- `GIT-1` 不写入 `.git` 下的任何文件。测试在文件时间已过期的前提下，比对每个方法调用前后 `.git` 的全部内容与修改时间。
- `GIT-2` 传入的 `env` 中所有 `GIT_*` 变量都不生效。用户的全局忽略规则仍然生效。
- `GIT-3` 仓库、全局和系统配置不能让命令启动外部程序，也不能改变返回结果的形状。
- `GIT-4` 中文、引号、换行、制表符和以 `-` 开头的路径原样返回。非 UTF-8 路径放进 `undecodable`，不替换、不丢弃。
- `GIT-5` 改名检测始终开启，返回旧路径与相似度，不受用户配置影响。
- `GIT-6` 未跟踪文件逐个列出，子模块变化总是报告并标记 `submodule`。
- `GIT-7` `cwd` 不在工作树内时，`openRepository` 得到 `null`。HEAD 尚无提交时 `commit` 与 `tree` 为 `null`，HEAD 分离时 `ref` 为 `null`。其他失败一律抛错，不转换为空结果。
- `GIT-8` `readBlob` 在该提交中没有此路径时返回 `null`，提交不存在时抛错。

实现要点：

- 所有命令带 `--no-optional-locks`，环境设 `GIT_OPTIONAL_LOCKS=0`、`LC_ALL=C`、`GIT_TERMINAL_PROMPT=0`。
- `-c` 覆盖：`core.fsmonitor=false`、`core.untrackedCache=false`、`core.quotePath=false`、`color.ui=false`、`diff.noprefix=false`、`diff.relative=false`、`log.showSignature=false`。diff 族另加 `--no-ext-diff --no-textconv --no-color`。
- 工作区变化用 `status --porcelain=v2 -z -uall --ignore-submodules=none --find-renames`。与工作区的差异用 `diff-index -p`。**不要使用 `git diff`**：实测关闭可选锁后它仍会重写 `.git/index`。
- 多条命令之间不是原子快照。需要时点一致的调用方，自行比较前后的 `head()`。

## 4 input

运行时只导入 `node:fs`、`node:fs/promises`、`node:crypto`、`node:path`。

```ts
type ReadOutcome =
  | { kind: 'file'; bytes: Uint8Array; digest: `sha256:${string}`; size: number; mode: number }
  | { kind: 'missing' }
  | { kind: 'refused'; reason: 'outside-root' | 'not-file' | 'too-large' | 'name-mismatch' }
  | { kind: 'changed' };                    // 读取途中被修改
type EntryKind = 'file' | 'directory' | 'symlink' | 'other';
interface InputRoot {
  readonly path: string;                    // 根的真实路径
  readFile(relativePath: string, options: { maxBytes: number; signal?: AbortSignal }): Promise<ReadOutcome>;
  listDirectory(relativePath: string, options?: { signal?: AbortSignal }):
    Promise<{ name: string; kind: EntryKind }[] | null>;
  stat(relativePath: string): Promise<{ kind: EntryKind; size: number; mode: number } | null>;
}
function openInputRoot(path: string): Promise<InputRoot>;
```

- `INPUT-1` 路径只能是 POSIX 相对路径，空串表示根。含 `.`、`..`、空段、反斜杠或盘符时抛 `TypeError`。
- `INPUT-2` 真实路径不在根内时得到 `outside-root`，内容不被读取。根内的符号链接照常跟随。
- `INPUT-3` 请求的名字与磁盘上的名字逐码元相同才读取，大小写或 Unicode 规范化不同得到 `name-mismatch`。
- `INPUT-4` 目录、FIFO、设备得到 `not-file`，调用不会阻塞。
- `INPUT-5` 文件大于 `maxBytes` 时得到 `too-large`，不读取内容。
- `INPUT-6` 读取途中文件被修改或替换时得到 `changed`，不自动重读。
- `INPUT-7` `digest` 是原始字节的 sha256。
- `INPUT-8` 目录条目按 UTF-16 码元排序，与区域设置无关。目录不存在时返回 `null`。
- `INPUT-9` 除上述结果外的 IO 错误原样抛出，不转换为 `missing`。

实现要点：打开时使用 `O_NOFOLLOW | O_NONBLOCK`，比对打开前后的 `dev`、`ino`，以及读取前后的 `size`、`mtimeNs`、`ctimeNs`。文件被换走又换回原样的情形不在检测范围内。

Core 在此之上实现录制、核验与重放，快照条目改用码元排序。

## 5 验收重点

- 取消后用系统进程表确认孙进程已不存在，包括忽略 SIGTERM 的孙进程。
- Git 测试在临时仓库中设置恶意配置：外部 diff、textconv、fsmonitor 和钩子都写标记文件，断言标记不存在。
- 输入测试覆盖 FIFO、指向根外的链接、大小写别名、读取途中改写。
- 把 `docs/research/m5-probes/` 中的断言转成正式测试后删除该目录。

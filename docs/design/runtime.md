# 运行时模块设计：process、git、input

2026-12-15 · 已实现（M4） · 依据见 `docs/research/input-git-process.md`

接口与编号契约已移入 `docs/architecture.md` 第 5.12 至 5.14 节，以那里为准。本文只保留决定、理由和实现要点。本文与研究报告不一致时，以本文为准。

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

## 2 process 实现要点

- 用 `spawn` 加 `detached: true` 让子进程自成进程组，信号发给 `-pid`。
- 终止（`PROC-3`）：先向组发 SIGTERM，每 10 ms 用 `kill(-pid, 0)` 查询一次，得到 `ESRCH` 表示组已空。macOS 上组内只剩僵尸时得到 `EPERM`，同样视为没有存活的进程（实测：首进程退出、尚未被 Node 回收时，`kill(-pid, 0)` 与 SIGTERM 都得到 `EPERM`；测试阻塞事件循环直到首进程成为僵尸，再取消，稳定触发）。2 秒内组没有清空就发 SIGKILL，**之后不再查询**：Linux 上未被回收的僵尸组员会让 `kill(-pid, 0)` 一直成功（例如容器里不回收僵尸的 PID 1），继续查询会让调用挂住。
- 首进程的结束状态取自 `exit` 事件，`exit` 到达即已回收。正常结束等 `close`（输出流全部关闭）。本模块终止过进程组时，只等组已结束（清空或已发 SIGKILL）与 `exit`，然后销毁本端的 stdin、stdout、stderr，不再等 `close`。原因：`setsid` 或 `set -m` 脱离进程组的后代收不到组信号，它们占着输出流时 `close` 永远不来，旧实现因此挂住，取消也无效（挑错 p1）。代价：终止时还在管道里、尚未读到的输出被丢弃。
- `PROC-9` 的 2 秒定时器在 `exit` 时启动，到期后走同一个终止流程，所以最长约 4 秒。
- `spawn` 有两种失败方式。ENOENT、EACCES、EAGAIN、EMFILE、ENFILE 在下一拍发出 `error`，其中 EMFILE、ENFILE 不创建 stdio（`child.stdout` 为 `null`）；其余错误（`cwd` 不是目录、参数含 NUL、参数过长）由 `spawn` 同步抛出。所以 `spawn` 包在 `try` 里，同步错误记 `FAILED` 后拒绝；之后先注册 `error`，再给存在的流挂监听。旧实现先挂 data 监听，描述符耗尽时抛 TypeError，随后没有监听的 `error` 让宿主崩溃（挑错 p2）。`error` 之后仍有 `close`，只结算一次。
- 参数不合法（`maxOutputBytes` 不是非负安全整数）同样以拒绝报告并记 `FAILED`：返回 Promise 的函数不同步抛错（`development.md` 第 2 节），被拒绝的调用也要恰好一条事实（`OBS-1`）。
- 超限后丢弃之后的全部数据块。旧实现继续推入零长 `subarray`，每个都引用整块读取缓冲，写出方忽略 SIGTERM 时宽限期内的输出全部留在内存里（挑错 p4，约 200 MB）。结果复制进恰好大小的 `Uint8Array`：`Buffer.concat` 的小结果来自共享池，结构化克隆会带出同一进程里其他 Buffer 的内容（挑错 p9）。
- 宿主进程自身被杀死时，已脱离的进程组不会被清理（测试中 Vitest 结束工作进程时实际出现过），属于已知限制。

## 3 git 实现要点

- 所有命令带 `--no-optional-locks --literal-pathspecs`，环境去掉调用方的全部 `GIT_*` 后设 `GIT_OPTIONAL_LOCKS=0`、`LC_ALL=C`、`GIT_TERMINAL_PROMPT=0`。路径参数按字面匹配，`star*.txt` 不会匹配到别的文件。
- `-c` 覆盖：`core.fsmonitor=false`、`core.untrackedCache=false`、`core.quotePath=false`、`color.ui=false`、`diff.noprefix=false`、`diff.relative=false`、`log.showSignature=false`。diff 族另加 `--no-ext-diff --no-textconv --no-color`。
- **过滤器。** 实测 `status` 与 `diff-index -p` 比较工作区内容时会运行 `filter.<名>.clean` 与 `process`（来自仓库、全局或系统配置，属性可来自 `.gitattributes`、`.git/info/attributes` 或 `core.attributesFile`）。`-c` 不能通配，因此这两条命令之前先用 `git config -z --name-only --get-regexp '^filter\.'` 列出驱动名，再对每个驱动覆盖 `clean=`、`smudge=`、`process=`、`required=false`。代价：Git LFS 等过滤器不会运行，索引时间过期的 LFS 文件会显示为已修改，`fileDiff` 比较的是工作区原始字节。
- 工作区变化用 `status --porcelain=v2 -z -uall --ignore-submodules=none --find-renames`。与工作区的差异用 `diff-index -p`。**不要使用 `git diff`**：实测关闭可选锁后它仍会重写 `.git/index`。
- 两个提交之间用 `diff-tree -r -z --name-status --find-renames`，补丁用 `diff-tree -p`。修订参数前加 `--end-of-options`，以 `-` 开头的修订不会被当作选项（例如 `--output=<文件>`）。
- `openRepository` 先用 `rev-parse --is-inside-work-tree` 判断：退出码 128 且 stderr 以 `fatal: not a git repository` 开头，或输出不是 `true`（位于 `.git` 目录或裸仓库），都得到 `null`。再用 `rev-parse --path-format=absolute` 取三个目录并求真实路径。
- `head()` 用 `symbolic-ref -q`（退出码 1 表示分离）、`rev-parse -q --verify HEAD^{commit}`（退出码 1 表示未出生），树取自同一个提交。
- `readBlob` 先 `ls-tree <commit>^{commit} -- <path>`：提交不存在时失败抛错；没有条目或条目不是 blob（目录、子模块）时返回 `null`；否则 `cat-file blob`。
- 路径字节按 UTF-8 解码后再编码，与原字节不同即放进 `undecodable`。改名条目的任一路径无法解码时，整条放进 `undecodable`。
- `gitFailure` 的 `command` 只是子命令名，不含参数，参数里可能有路径。细节挂在全局注册的符号上，多份包副本之间也能取出。
- 多条命令之间不是原子快照。需要时点一致的调用方，自行比较前后的 `head()`。

## 4 input 实现要点

- 先 `realpath`：`ENOENT`、`ENOTDIR` 得到 `missing`，其余错误原样抛出。真实路径不在根内得到 `outside-root`。
- 真实路径与按字面拼出的路径不同时（大小写别名、规范化别名或根内符号链接），逐段用 `readdir` 核对存储的名字，不同得到 `name-mismatch`。
- 打开前先 `lstat` 判断类型，不是普通文件就不打开。打开使用 `O_NOFOLLOW | O_NONBLOCK`，比对打开前后的 `dev`、`ino`。
- 读取前后比对 fstat 的 `size`、`mtimeNs`、`ctimeNs`。等长改写会改变 ctime；原子替换或删除会改变旧 inode 的链接数，ctime 同样改变，所以不需要读后再查路径。文件被换走又换回原样的情形不在检测范围内。
- 每次读取前检查 `signal`。`mode` 只取权限位。
- `listDirectory` 与 `stat` 遇到根外或名字不符的路径返回 `null`；`listDirectory` 的路径不是目录时同样返回 `null`。

Core 在此之上实现录制、核验与重放，快照条目改用码元排序。

## 5 验收重点

- 取消后用系统进程表确认孙进程已不存在，包括忽略 SIGTERM 的孙进程。
- Git 测试在临时仓库中设置恶意配置：外部 diff、textconv、过滤器、fsmonitor 和钩子都写标记文件，断言标记不存在。
- 输入测试覆盖 FIFO、指向根外的链接、大小写别名、读取途中改写。
- 原 `docs/research/m5-probes/` 中仍适用的断言已转成 `tests/process.test.ts`、`tests/git.test.ts`、`tests/input.test.ts`，目录已删除。

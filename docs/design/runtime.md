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
- `spawn` 有两种失败方式。ENOENT、EACCES、EAGAIN、EMFILE、ENFILE 在下一拍发出 `error`，其中 EMFILE、ENFILE 不创建 stdio（`child.stdout` 为 `null`）；其余错误（`cwd` 不是目录、参数含 NUL、参数过长）由 `spawn` 同步抛出。所以 `spawn` 包在 `try` 里，同步错误记 `FAILED` 后拒绝；之后先注册 `error`，再给存在的流挂监听。旧实现先挂 data 监听，描述符耗尽时抛 TypeError，随后没有监听的 `error` 让宿主崩溃（挑错 p2）。`error` 之后仍有 `close`，只结算一次。在下一拍报告的创建失败（例如 ENOENT），Node 为 stdout、stderr 建的管道由 Node 自己关闭：读到 EOF，关闭写端，再关闭句柄。调用返回后还要过几轮到数百轮事件循环（实测单进程 300 次中 24 次超过三轮，8 个并行时最多 262 轮）。契约不扩展到管道句柄（`PROC-9`），模块不提前关闭；测试等到资源清空，最多 1 秒。Linux 上 libuv 用 fork，建好 stdio 管道后再建一个管道等待 exec，后者因 EMFILE 失败时宿主一端已经打开，Node 提前返回而不关闭，每个管道泄漏一个描述符，`child.stdout` 仍为 `null`（CI 在 Linux 上发现；macOS 上传 `uid` 让 libuv 走 fork 路径时可以复现）。
- 参数不合法（`maxOutputBytes` 不是非负安全整数）同样以拒绝报告并记 `FAILED`：返回 Promise 的函数不同步抛错（`development.md` 第 2 节），被拒绝的调用也要恰好一条事实（`OBS-1`）。
- 超限时立即销毁该输出流的本端（`PROC-6`），然后按 `PROC-3` 终止整组。写出方之后的写入得到 SIGPIPE，忽略 SIGPIPE 的得到 EPIPE。最早的实现继续推入零长 `subarray`，每个都引用整块读取缓冲，写出方忽略 SIGTERM 时宽限期内的输出全部留在内存里（挑错 p4，约 200 MB）；改为丢弃之后不再占内存，但宽限期内仍照常读取并丢弃。p4 的变体包装 `spawn`、给 stdout 挂计数监听，写出方忽略 SIGTERM 写 200 MiB、上限 16 字节：只丢弃时超限后读入 209,649,664 字节（3,199 块，最后一块在超限后约 455 ms），写出方写完全部 200 MiB；超限即关闭后读入 0 字节，写出方只写出 131,072 字节（已读走的一块加管道缓冲区）。读取在超限的那一块之后就停止，与另一条输出流和其他契约无关：本模块终止过进程组时本来就不等输出流关闭（`PROC-3`），`end` 已定为 `output-limit`，写出方因 SIGPIPE 提前结束不会改变结果。结果复制进恰好大小的 `Uint8Array`：`Buffer.concat` 的小结果来自共享池，结构化克隆会带出同一进程里其他 Buffer 的内容（挑错 p9）。
- 宿主进程自身被杀死时，已脱离的进程组不会被清理（测试中 Vitest 结束工作进程时实际出现过），属于已知限制。

## 3 git 实现要点

- **只用管道命令**：`rev-parse`、`symbolic-ref`、`status --porcelain=v2`、`diff-index`、`diff-tree`、`ls-files`、`ls-tree`、`cat-file`、`config`。下面的隔离都按管道命令实测，**改用 `git diff`、`git log` 等高层命令前必须重新评估**：高层命令还读取外部 diff、textconv、颜色、前缀等界面配置，而且实测关闭可选锁后 `git diff` 仍会重写 `.git/index`。
- **隔离只用环境变量，一种机制。** 去掉调用方的全部 `GIT_*` 后设置：
  - `GIT_OPTIONAL_LOCKS=0`：`status` 不刷新索引（`GIT-1`）。原先同时加的 `--no-optional-locks` 与它等价，删去。
  - `GIT_NO_LAZY_FETCH=1`：部分克隆中缺失的对象不按需下载。实测不设时，读取缺失 blob 的 `cat-file`、带改名检测的 `diff-tree` 会写入 `.git/objects/pack`，并运行 `remote.origin.uploadpack` 指定的程序（挑错 g5）；设置后这些命令以退出码 128 失败（`GIT-1`、`GIT-3`）。
  - `GIT_LITERAL_PATHSPECS=1`：路径参数按字面匹配，`star*.txt` 不会匹配到别的文件。与原先的 `--literal-pathspecs` 等价。
  - `LC_ALL=C`：`openRepository` 靠 stderr 的英文前缀 `fatal: not a git repository` 区分“不是仓库”与其他失败。带翻译的 Git（Linux 发行版的包）在 `LANGUAGE`、`LANG` 指向其他语言时输出译文；macOS 自带的 Git 没有翻译（实测），相关测试只在 Linux 上起作用。
  - `GIT_CONFIG_COUNT`、`GIT_CONFIG_KEY_<n>`、`GIT_CONFIG_VALUE_<n>`：配置覆盖。不再用 `-c`：`-c` 在第一个 `=` 处切开键与值，驱动名含 `=` 时覆盖落到别的键上，过滤器照常运行（评审 p3）。实测这组变量按字面传递键名。
  - `GIT_TERMINAL_PROMPT=0` 删去：命令不再联网（见 `GIT_NO_LAZY_FETCH`），子进程又自成会话、没有控制终端，找不到它起作用的场景。
- **固定的配置。** 逐项检查 `diff.c` 中 `git_diff_basic_config` 读取的键，以及 `core.*`、`status.*` 中可能改变管道命令输出的键，只固定实测改变输出形状的，每项都有测试：
  - `core.fsmonitor=false`：否则 `status` 运行配置的监视程序。
  - `core.quotePath=false`：否则补丁头里的中文路径变成八进制转义。
  - `diff.renameLimit=1000`、`status.renameLimit=1000`：设为 1 时多个改名被拆成删除加新增（挑错 g2，`GIT-5`）。
  - `diff.suppressBlankEmpty=false`：否则空白上下文行 `" \n"` 变成 `"\n"`，丢掉行首前缀（挑错 g3）。
  - `diff.indentHeuristic=true`：设为 `false` 时同一处插入划出不同的块，同一行的种类从上下文变成新增。
  - `core.bigFileThreshold=512m`（Git 的默认值）：调小后文本文件的补丁变成二进制说明。
  - 实测不改变管道命令输出、因而不固定：`diff.algorithm`、`diff.context`、`diff.interHunkContext`、`diff.noprefix`、`diff.mnemonicPrefix`、`diff.srcPrefix`、`diff.relative`、`diff.orderFile`、`diff.renames`、`diff.dirstat`、`diff.wsErrorHighlight`、`diff.ignoreSubmodules`、`color.*`、`status.branch`、`status.aheadBehind`、`status.showUntrackedFiles`、`status.relativePaths`、`status.submoduleSummary`、`log.showSignature`。`core.abbrev` 改变 index 行哈希的长度，属于内容（`GIT-3`），不固定。`status.showStash` 让 `status` 多出 `# stash <n>` 头部行（挑错 g1），解析器跳过以 `#` 开头的头部行（porcelain v2 定义的格式），不固定。`core.autocrlf`、`core.fileMode`、`core.ignoreCase`、`core.precomposeUnicode` 改变的是哪些文件算作修改，属于仓库的正当设置，不固定。
  - 删去（评审实测在恶意配置下逐个去掉与一起去掉，结果都不变，也没有程序被启动；它们只对高层命令生效）：`core.untrackedCache=false`、`color.ui=false`、`diff.noprefix=false`、`diff.relative=false`、`log.showSignature=false`，以及 diff 命令的 `--no-ext-diff`、`--no-textconv`、`--no-color`。
- **过滤器。** 实测 `status` 与 `diff-index -p` 比较工作区内容时会运行 `filter.<名>.clean` 与 `process`（来自仓库、全局或系统配置，属性可来自 `.gitattributes`、`.git/info/attributes` 或 `core.attributesFile`）。配置覆盖不能通配，因此这两条命令之前先用 `git config -z --name-only --get-regexp '^filter\.'` 列出驱动名，再对每个驱动覆盖 `clean`、`smudge`、`process` 为空，`required` 为 `false`。代价：Git LFS 等过滤器不会运行，索引时间过期的 LFS 文件会显示为已修改，`fileDiff` 比较的是工作区原始字节。
- **子模块。** 比较命令（`status`、`diff-index`、`diff-tree`）都带 `--ignore-submodules=dirty`：只比较子模块所指的提交，不进入子模块检查修改与未跟踪文件，所以子模块自己配置的过滤器不会运行（评审 p2b）。命令行给出 `--ignore-submodules` 时，`submodule.<名>.ignore`（仓库配置或 `.gitmodules`）不再生效，`all` 隐藏不了提交变化（挑错 g12）。
- 工作区变化用 `status --porcelain=v2 -z -uall --find-renames`。未跟踪的嵌套仓库在输出中本来就是一个以 `/` 结尾的条目。与工作区的差异用 `diff-index -p`。**不要使用 `git diff`**：实测关闭可选锁后它仍会重写 `.git/index`。
- 两个提交之间用 `diff-tree -r -z --name-status --find-renames`，补丁用 `diff-tree -p`。修订参数前加 `--end-of-options`，以 `-` 开头的修订不会被当作选项（例如 `--output=<文件>`）；`listTree`、`readBlob` 同样。
- `listFiles('tracked')` 加 `--deduplicate`：冲突中的路径在索引里有多个阶段，否则列出多次（挑错 g13）。`listFiles('ignored')` 加 `--directory`。实测 `--directory` 遇到内容全部被忽略、但目录本身不匹配忽略规则的目录（例如 `*.log` 与只含日志的 `logs/`）时，先列出 `logs/`，接着仍列出其中每个文件；输出按字节排序，这些文件紧跟在目录条目之后，跳过以最近一个目录条目开头的路径即可，结果与 `status --ignored=traditional` 的折叠相同，只是被忽略的空目录也列为一个条目（status 不列）。空的未跟踪子目录算作不被忽略的内容：`y/` 里只有 `a.log` 与空目录 `z/` 时列出 `y/a.log`。`--no-empty-directory` 会丢掉含有不被忽略内容的未跟踪目录里被忽略的文件与目录（实测新建的 `newpkg/` 里的 `node_modules/`、`debug.log` 都不再列出），不用。改用 `status --ignored=traditional` 能去掉空目录，但要多比较索引与工作区，裁定维持 ls-files。各情形的实测输出见 `GIT-6` 的测试。
- `openRepository` 先用 `rev-parse --is-inside-work-tree` 判断：退出码 128 且 stderr 以 `fatal: not a git repository` 开头，或输出不是 `true`（位于 `.git` 目录或裸仓库），都得到 `null`。再用三条 `rev-parse --path-format=absolute`（`--show-toplevel`、`--git-dir`、`--git-common-dir`）分别取三个目录，各自去掉末尾的一个换行：路径本身可能含换行，不能按行切分（挑错 g8）。实测 `--path-format=absolute` 给出的已是真实路径（仓库位于符号链接目录下、`.git` 是符号链接、gitfile 指向符号链接路径、链接工作树），不再调用 `realpath`，git 因此不再导入 `node:fs/promises`。
- `head()` 用 `symbolic-ref -q`（退出码 1 表示分离）；再用 `rev-parse -q --verify HEAD`，退出码 1 表示 HEAD 所指的分支不存在（未出生）；否则不带 `-q` 取 `HEAD^{commit}`，引用指向缺失的对象、指向树或对象损坏时退出码为 128，抛错。旧实现带 `-q` 取 `HEAD^{commit}`，缺失与指向树都得到退出码 1，被当成未出生（评审 p7）。实测：分支引用文件的内容不是对象名时，Git 视同引用不存在，`head()` 得到尚无提交。树取自同一个提交。
- `readBlob` 先 `ls-tree <commit>^{commit} -- <path>`：提交不存在时失败抛错。`ls-tree` 按路径规则匹配，`d/` 列出目录内容、`.` 列出根（挑错 g6），所以只取路径与请求逐字节相同的条目；没有这样的条目或它不是 blob（目录、子模块）时返回 `null`；否则 `cat-file blob`，结果就是 `/process` 返回的独占缓冲区。
- 路径字节按 UTF-8 解码后再编码，与原字节不同即放进 `undecodable`。改名条目的任一路径无法解码时，两个原始路径都放进 `undecodable`（旧实现只放无法解码的一侧，另一侧丢失，挑错 g7）。放进去的是复制出的 `Uint8Array`，不引用整段命令输出。
- `gitFailure` 的 `command` 只是子命令名，不含参数，参数里可能有路径。细节挂在全局注册的符号上，多份包副本之间也能取出。
- 多条命令之间不是原子快照。需要时点一致的调用方，自行比较前后的 `head()`。

## 4 input 实现要点

- 参数先校验，都在访问文件系统之前：路径不合法抛 `TypeError`，`maxBytes` 不是非负安全整数以 `RangeError` 拒绝。`readFile`、`listDirectory` 的每一步 IO 之前检查 `signal`。
- 定位先 `realpath`。`ENOENT`、`ENOTDIR` 得到 `missing`，其余错误原样抛出（例如 `ELOOP`）。真实路径不以“根加 `/`”开头且不等于根时得到 `outside-root`；根是 `/` 时前缀就是 `/`。
- 真实路径与按字面拼出的路径不同时（大小写别名、规范化别名或根内符号链接），按字面路径逐段 `readdir`，核对目录里存储的名字：NFC 规范化后逐码元相同才算相符，否则得到 `name-mismatch`。`readdir` 跟随符号链接，不必逐段 `realpath`。核对途中目录消失同样得到 `missing`。
- macOS 的 `realpath(3)` 对每一段先 `lstat` 再 `readlink`，两步之间符号链接被换成普通文件时 `readlink` 报 `EINVAL`。实测：并发把一个名字在普通文件与符号链接之间来回替换，约 2 万次调用中出现 43 次 `EINVAL`；在普通文件之间、符号链接之间替换或删除重建都不出现。所以 `EINVAL` 只来自并发替换，`readFile` 归入 `changed`；`stat`、`listDirectory` 没有 `changed`，原样抛出。Linux 的 glibc 把 `readlink` 的 `EINVAL` 当作“不是链接”，不会报出。
- 读取先 `lstat`。定位之后的 `ENOENT`、`ENOTDIR`、`ELOOP` 都得到 `changed`；定位给出的是真实路径，末级此时是符号链接同样得到 `changed`。不是普通文件就不打开（`not-file`）。打开使用 `O_NOFOLLOW | O_NONBLOCK`：前者挡住检查后被换成链接的末级（包括指向同一 inode 的链接），后者挡住被换成 FIFO 时的阻塞。打开后 fstat，与打开前的 lstat 比对 `dev`、`ino` 与 `ctimeNs`，并要求仍是普通文件。只比 `dev`、`ino` 不够：ext4 会立刻复用刚释放的 inode 号，Linux CI 上 `f.txt` 被删后在同一路径建出的 FIFO 拿到同一个号，大小为 0，被当成空文件返回。APFS 不复用 inode 号，macOS 上测试改写打开所得 FileHandle 的 `stat`，返回同一 `dev`、`ino` 而类型为 FIFO、或 ctime 不同的结果，确定地复现。同一个号被另一个普通文件复用时靠 ctime 发现；新文件建在同一个时间刻内时发现不了，写进已知限制（`INPUT-6`）。
- 大小超过 `maxBytes` 得到 `too-large`，不读取内容。内容读进恰好大小的 `Uint8Array`。读到末尾仍不够 fstat 给出的大小，说明途中被截断，得到 `changed`；不检查就会一直读到 0 字节而空转。
- 读完再 fstat，比对 `size` 与 `ctimeNs`。等长改写会改变 ctime；原子替换或删除会改变旧 inode 的链接数，ctime 同样改变，所以不需要读后再查路径。`mtime` 不再比较：改变 mtime 的操作都会改变 ctime。`size` 保留：Linux 的文件时间粒度较粗，同一时间刻内长度变化的写入不改变 ctime。文件被换走又换回原样的情形不在检测范围内。
- `mode` 只取权限位。
- `listDirectory` 用 `readdir(..., { withFileTypes: true, encoding: 'buffer' })` 取原始名字，能按 UTF-8 无损往返的进 `entries`，其余复制进 `undecodable`。`entries` 按 UTF-16 码元排序，`undecodable` 按字节排序。定位之后目录消失得到 `missing`。`readdir` 报 `ENOTDIR` 时再 `lstat` 一次：最后一段存在且不是目录得到 `not-directory`；`lstat` 也失败，说明是定位之后中间某段被换成了文件，路径已不存在，得到 `missing`。中间某段在定位时就不是目录的，`realpath` 已报 `ENOTDIR`，三个方法都得到 `missing`。
- `stat` 用 `lstat`，定位之后路径消失得到 `missing`。
- `openInputRoot` 取根的真实路径，再用 `opendir` 确认它是目录。
- 竞争只出现在两步 IO 之间。测试在 `node:fs/promises` 上挂钩子（改默认导出对象，再调用 `module.syncBuiltinESMExports()`），在指定的一步之前确定地注入变化。`realpath` 内部的替换无法这样注入，测试用钩子做同样的替换并给出同样的错误。

Core 在此之上实现录制、核验与重放，快照条目改用码元排序。

## 5 验收重点

- 取消后用系统进程表确认孙进程已不存在，包括忽略 SIGTERM 的孙进程。
- Git 测试在临时仓库中设置恶意配置：外部 diff、textconv、过滤器、fsmonitor 和钩子都写标记文件，断言标记不存在。
- 输入测试覆盖 FIFO、指向根外的链接、大小写别名、读取途中改写。
- 原 `docs/research/m5-probes/` 中仍适用的断言已转成 `tests/process.test.ts`、`tests/git.test.ts`、`tests/input.test.ts`，目录已删除。

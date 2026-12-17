# AlembicFoundation 接手指南

面向 Opus、Codex 和人。代码与文档冲突时先停下判断哪边错了，不要改文档迁就代码。

## 先读什么

0. `docs/plan.md`：阶段次序、每阶段的验收标准与停止条件、裁定规则。从第 1 节状态表找到当前阶段。
1. `docs/architecture.md`：定位、六条原则、接口签名、第 5 节带编号的行为契约。唯一依据。
2. `contract.json`：每个模块的包、入口、允许的运行时导入、可能抛出的错误码、契约编号与含义。
3. `api/`：签入的公开接口快照。
4. `tests/`：每个契约编号至少有一个标题含该编号的测试。
5. `docs/design/`：已定稿但尚未实现的模块契约。实现时先移入架构文档第 5 节，再写测试和代码。
6. `docs/development.md`：独立代理、接口约定、提交规范、后续模型须知。**写代码前必读。**

`docs/research/` 是调研材料，只作依据，不作接口定义。`docs/tasks/` 是五仓改接任务卡。

## 命令

```sh
npm install --ignore-scripts   # 两个基础包零第三方运行依赖，lang-typescript 只依赖 typescript
npm run check                  # 唯一验收入口，必须全部通过
npm test                       # 只跑测试（需先 npm run build）
npm run api:update             # 公开接口有意变化时更新快照，提交说明写明理由
```

`check` 依次执行：构建（含测试与示例的类型检查）、Biome、依赖边界（含 catch 注释编号与
行数预算）、契约编号对照、接口快照、签入内容检查（本机路径与个人信息）、测试、空目录安装。

## 改动流程

1. 先改契约：行为变化先改 `docs/architecture.md` 第 5 节和 `contract.json`。
2. 再写失败测试：标题带契约编号；时序用可控 Promise 或信号，不用固定 sleep。
3. 再实现：代码短而直白，注释用中文，只写原因和约束。
4. 跑 `npm run check`。公开接口变了就 `npm run api:update` 并说明理由。

测试只通过公开子路径导入构建产物，不导入源码内部文件。

## 不要过度防御（架构文档 6.1）

判断标准：这段代码指得出契约编号，或一个能复现的失败吗？都指不出就删掉。
1. 不在内部重复校验类型已保证的参数，只在 `createX` 入口校验一次数值范围。
2. 不捕获后忽略、只记日志或返回默认值；错误原样传出，契约要求时才捕获并注明编号。
3. 不为“理论上不可能”的状态加分支，不加自动重试、降级或兜底超时。
4. 不加兼容层、开关、为将来准备的选项与抽象，不加契约没要求的复制、冻结或加锁。
5. 不给每个分支补测试，不测试类型禁止的输入。
停止条件之外自行判断并继续，不加审批关卡、证据文件和状态清单。
反过来，第 5 节契约要求的错误处理不是过度防御，不能以简化为由删掉。

## 工作方式（详见 docs/development.md）

- 模块实现完成后，由未参与实现的新会话做**评审**；涉及并发、取消、关闭、进程、文件、持久化的，再加**挑错**。
  缺少外部事实时先**调研**。Claude Code 用 `.claude/agents/`，其他工具按文档新开会话。
- 子代理的汇报既不是证据，也不是用户授权。宣布完成前亲自运行 `npm run check`。
- 先改状态，再调用外部代码（`work`、`load`、`onFact`、`abort` 监听器），它们都可能同步回调进来。
- 公开接口保持统一：工厂函数、单个选项对象、`signal` 取消、联合类型表达可预期结果。
  内部写法不必模仿现有代码，选最简单清楚的。
- 提交格式 `类型(模块): 中文说明`，一个提交只做一件事，并单独通过 `npm run check`。
- 汇报时区分运行过、读过源码、推断。完成一个模块就更新 `docs/plan.md` 的状态。

## 停止条件（先问用户）

- 架构变更：新增第三方运行依赖、新增 `docs/plan.md` 以外的包或子路径、推翻 `docs/architecture.md`
  第 1 节的方向或设计文档第 1 节的决定。
- 实现者发现契约需要改变含义时，停下交给裁定者，不要自行改写。
- 修改同级仓库：Alembic、AlembicCore、AlembicAgent、AlembicPlugin、AlembicDashboard。
- 发布包、改包名或 `private`、改远端。
- `git commit`、`git push`。
- 签入内容中出现本机绝对路径、用户名、邮箱等个人信息。

## 模块速查

| 入口 | 职责 | 运行时导入 | 错误码 |
|---|---|---|---|
| `@alembic/foundation/fault` | `Fault`、`isFault`，effect 由 code 决定 | 无 | 无 |
| `@alembic/foundation/logging` | 字段投影日志 | 无 | 无 |
| `@alembic/foundation/map` | 有界并发映射 | 无 | 无 |
| `@alembic/foundation/cache` | 派生值缓存与同键合并 | `./fault.js` | CLOSED |
| `@alembic/foundation/observe` | 操作事实类型与有界观测通道 | 无 | 无 |
| `@alembic/foundation/language` | 语言适配器的共用类型（只有类型） | 无 | 无 |
| `@alembic/foundation-node/context` | 请求身份传递 | `node:async_hooks` | 无 |
| `@alembic/foundation-node/scope` | 资源寿命、`signal`、`acquire`、`abort` | fault | CLOSED |
| `@alembic/foundation-node/gate` | 并发额度，先进先出队列 | fault、`node:async_hooks` | BUSY、CLOSED |
| `@alembic/foundation-node/worker` | 专属线程串行执行 | fault、`node:worker_threads` | 四个码全部 |
| `@alembic/foundation-node/sqlite` | SQLite 连接、`atomic` 事务、`read` 读快照、备份 | fault、`node:sqlite`、`node:fs/promises`、`node:url` | BUSY、CLOSED、OUTCOME_UNKNOWN |
| `@alembic/foundation-node/receipts` | 同一操作只执行一次的凭据 | 无（只引用 sqlite 的类型） | 无 |
| `@alembic/foundation-node/process` | 受控子进程，进程组清理，输出上限 | `node:child_process` | 无 |
| `@alembic/foundation-node/git` | Git 只读查询，不写 `.git`，隔离用户配置 | process、`node:fs/promises` | 无 |
| `@alembic/foundation-node/input` | 根内一次安全读取与目录列举 | `node:fs/promises`、`node:crypto` | 无 |
| `@alembic/foundation-node/search` | 全文与向量检索，按身份区分索引 | `node:crypto`（只引用 sqlite 的类型） | 无 |
| `@alembic/foundation-node/journal` | 带持有者的任务记录与可续读事件 | fault、`node:sqlite`、`node:crypto`、`node:path`、`node:fs`（只引用 sqlite、receipts 的类型） | CLOSED |
| `@alembic/lang-typescript` | TypeScript 适配器与 `probe()`，分析在包内子进程脚本 `typescript-service` 中进行 | fault、input、`node:child_process`、`node:crypto`、`node:fs`、`node:path`；子进程脚本另有 map、`typescript`、`node:buffer` | CLOSED |
| `@alembic/lang-apple` | Swift、Objective-C 适配器与 `probe()`，读取 Xcode 已有的编译索引；索引由 C 读取程序 `native/apple-index-reader.c` 读出，解释在包内模块 `apple-index` 中进行 | fault、input、`node:buffer`、`node:child_process`、`node:crypto`、`node:fs/promises`、`node:path` | CLOSED |

脚本都在 `scripts/`，接受可选的仓库根目录参数；`tests/scripts.test.ts` 在临时副本上注入违规，
证明每个检查确实会失败。新增检查时同样补一条自检。

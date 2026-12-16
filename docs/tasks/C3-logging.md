# C3 Agent 日志全量改用 Foundation 端口

修改 AlembicAgent（主体）和 Alembic（注入日志端口）。两个仓库分别提交，需要同时获得授权。

## 目标与用户影响

AlembicAgent 不再从 `@alembic/core/logging` 引入日志，改为向宿主注入的 `@alembic/foundation/logging` 端口写日志。宿主通过 `project` 决定哪些字段可以落盘，提示词、工具结果之类的内容默认不进入日志（LOG-2）。没有注入端口时，Agent 不输出任何日志（architecture.md 第 1 节：观测必须显式注入，可以完全关闭）。用户能直接看到的变化是：日志不再包含拼接进消息里的查询文本和模型输出片段。

## 前置条件

- Foundation M1 通过，`/logging` 的 LOG-1 至 LOG-3 都有测试。
- AlembicAgent 与 Alembic 已按 README.md 的方式通过 `file:` 引用 `@alembic/foundation`，Agent 的 CI 与发布检查清单项已经完成。
- 已授权修改 AlembicAgent 与 Alembic。基线为 AlembicAgent@83c1f4d、Alembic@a4c5919。

## 现状（已核对）

- `src` 下 112 个文件引用 `@alembic/core`，其中 66 个只为日志引用它。90 个文件 `import Logger from '@alembic/core/logging'`，`Logger.getInstance()` 出现 272 次，日志调用约 390 处，其中 44 处的消息是模板字符串（值被拼进了消息文本）。另有 95 个测试和脚本文件引用 Core 日志，多数用来对 Logger 打桩。
- Core Logger 是进程级的 winston 单例，输出目标由宿主配置。它根据 `ALEMBIC_MCP_MODE`、`ALEMBIC_QUIET` 关闭控制台输出，以免污染 MCP 的 stdout（AlembicCore@949c76d:src/infrastructure/logging/Logger.ts:121-163）。
- Agent 内已经有端口式写法：`AiLogger` 接口（AlembicAgent@83c1f4d:src/ai/contracts.ts:185）、LLMGateway 的 `#log` 桥接（src/ai/gateway/LLMGateway.ts:463）、ReliabilityController 的 `onLog` 回调，以及 AgentTaskHandlers 中 `context.logger` 优先、Core Logger 兜底的写法（src/agent/tasks/AgentTaskHandlers.ts:440-447）。
- Agent 有 15 个公开入口（package.json `exports`）。主仓从其中 10 个入口导入并各自构造类实例，没有一个统一的构造入口可以把日志端口逐层传进去。
- `config/core-import-boundary.json` 把 `@alembic/core/logging` 的引用上限设为 29，但实际引用数已超出。原因是 Core 对稳定入口不检查上限（见同文件 notes.stableFacadeEntries）。

## 改动方案

**Agent**

1. 新增 `src/shared/log.ts`，提供包内唯一的日志端口：
   - 导出 `installAgentLog(port: LogPort | null)` 和包内使用的 `agentLog`。
   - 默认端口什么都不做。
   - 从根入口 `@alembic/agent` 导出 `installAgentLog`。
   - 选择包级端口而不是逐个构造参数注入，是因为主仓从 10 个入口各自构造实例。逐层传参要改几十个公开构造签名，而包级端口仍然由宿主显式安装，也可以完全关闭。
2. 把全部 `Logger.getInstance().<level>(message, meta)` 改为 `agentLog.<level>(event, fields)`：
   - `event` 必须是不含插值的字符串常量，沿用原消息中的稳定标签，例如 `llm.concurrency_unfrozen`。
   - 原来拼进消息的值全部移到 `fields`。
   - 44 处模板字符串消息逐一拆开。
3. 删除以下旧路径：
   - LLMGateway 中的 `logger()` 和 `#log` 对 Core 的桥接，`#log` 直接写 `agentLog`。
   - AgentTaskHandlers 中以 Core Logger 兜底的分支。
   - 其他所有 `@alembic/core/logging` 导入。
   - `AiLogger` 与 `onLog` 回调保留，因为它们是调用方传入的局部端口，不属于全局日志。
4. `config/core-import-boundary.json` 把 `@alembic/core/logging` 改为 0（强制禁止），并在 notes 中写明原因。
5. 测试中对 Core Logger 的打桩，改为安装一个记录调用的 `LogPort`，在每个用例结束后调用 `installAgentLog(null)` 复原。

**主仓**

6. 在 Agent 首次使用之前（容器初始化处）调用 `installAgentLog(createLogger({ min, project, write }))`：
   - `write` 写入 Core Logger，因此仍受 MCP 和安静模式的约束。
   - `project` 只保留 `event` 和白名单内的标量字段。字段名含 `prompt`、`content`、`messages`、`output`、`query` 的一律丢弃。
   - `onFault` 统计投影或写入失败的次数。
7. 主仓关闭时调用 `installAgentLog(null)`。

## 允许改动的文件

- AlembicAgent：`src/**/*.ts` 中引用 `@alembic/core/logging` 的文件、`src/shared/log.ts`（新）、`src/index.ts`、`config/core-import-boundary.json`、`package.json` 与 `package-lock.json`（增加 Foundation 依赖）、相关测试。
- Alembic：容器初始化与关闭处各一个文件（实施时按 `getServiceContainer().initialize` 和 shutdown 注册位置确定），新的 `lib/infrastructure/logging/AgentLogPort.ts`，以及对应的测试。

## 先写的失败测试

Agent：

1. 安装一个记录调用的端口后，触发 LLMGateway 的熔断日志：端口收到的 `event` 是常量，`fields` 中包含 provider，消息里不出现 provider 原文以外的拼接值。
2. 不安装端口时，触发同样的路径：不抛错，也没有任何输出（对 `process.stdout.write` 与 `process.stderr.write` 打桩断言）。
3. 端口的 `write` 抛错时，调用方的业务结果不变（对应 LOG-3）。
4. 静态检查：`grep -rn "@alembic/core/logging" src test scripts` 结果为空；`npm run lint:core-import-boundary` 在上限为 0 时通过。

主仓：

5. 安装端口后，Agent 写一条带 `prompt` 字段的日志：Core Logger 收到的数据里没有 `prompt`。
6. 设置 `ALEMBIC_MCP_MODE=1` 后，Agent 日志不出现在 stdout。

## 验收命令

已在各仓 package.json 核实存在：

- AlembicAgent：`npm run check:contracts`（包含 lint、`lint:core-import-boundary`、构建和签名冒烟）、`npm test`、`npm run release:pack-preview`（确认 Foundation 能进入发布包）。
- Alembic：`npm run build:check`、`npm run test:unit`、`npm run lint`、`npm run lint:core-import-boundary`。

## 停止条件

- 某处日志的 `fields` 无法避免地包含完整的提示词或模型输出，而且删掉之后诊断信息不足。逐处列出，回报后再决定。
- 需要修改 Core Logger 才能完成。
- Foundation 依赖导致 `release:stage` 或 `release:package-guard` 失败。
- 现有测试必须放宽断言才能通过。

## 已定事项

- 日志字段使用严格白名单：`project` 只放行列明的字段（`provider`、`model`、`durationMs`、`count`、`code` 等），其余一律丢弃（契约 LOG-2）。正文若与此处冲突，以此处为准，不再使用黑名单。

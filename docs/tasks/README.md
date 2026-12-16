# 五仓改接任务卡

五仓都处于开发中，没有在用的用户和数据。所有卡都直接改到最终形态：删除旧路径，不保留开关、适配层或兼容分支。先把 Foundation 做完整，五仓之后一次性改接。

每张卡都可以单独交给一个实施会话。会话只需读本目录、`../architecture.md` 和目标仓库的 AGENTS.md。源码位置写成 `仓库@短提交:相对路径:行号`，基线为 Alembic@a4c5919、AlembicCore@949c76d、AlembicAgent@83c1f4d、AlembicPlugin@2d5e8e1、AlembicDashboard@991f680。行号若与当前代码不符，按函数名重新定位，并在交付中注明。

## 任务与依赖顺序

| 卡 | 仓库 | 内容 |
|---|---|---|
| [C1](C1-search-cache.md) | AlembicCore | SearchEngine 的缓存改用 `@alembic/foundation/cache` |
| [C2](C2-embedding.md) | AlembicCore、Alembic、AlembicPlugin | 嵌入改用 Foundation 的 map、fault、gate；失败如实上报；空向量能被增量补上；删除无调用方且产物会被对账清除的 `batchSync` |
| [C3](C3-logging.md) | AlembicAgent、Alembic | Agent 全量改用注入的 `@alembic/foundation/logging` 端口，不再从 Core 引入日志 |

顺序：

1. Foundation M1：`npm run check` 全绿。
2. 五仓改为通过 `file:` 引用 Foundation，并按下文清单调整 CI 与发布检查。
3. C1、C2、C3 可以并行，各自在自己的仓库提交。
4. C4 至 C8 在对应模块通过后按本文格式另行出卡，范围见 `../plan.md` 第 4 节。

所有卡共同的停止条件：当前计划没有授权修改某个仓库时，不得修改它（五仓 AGENTS.md 都有这条）。每个仓库只提交自己的改动，不提交构建产物。

复现脚本在 [repro/](repro/)。在 AlembicFoundation 根目录执行 `node docs/tasks/repro/<脚本> ..`，参数是五仓所在目录。脚本会把 HOME 指向新建的临时目录，只读取各仓已构建的 `dist`。它们用来确认改接前的问题，验收以卡内的测试为准。

## 统一交付格式

五仓 AGENTS.md 都要求提供提交 hash、验证命令与结果，以及遗留风险。

```text
卡：<编号>
仓库与原始提交：<仓库>@<改动前 HEAD 短提交>（每个仓库一行）
改动提交：<仓库>@<短提交> <提交标题>
改动文件：<相对路径列表>；超出卡内“允许改动的文件”的，逐个说明理由
删除的旧路径：<删掉的函数、字段、依赖>，以及确认已无引用的扫描命令
先写的失败测试：<测试名> 在原始提交上失败（附失败摘要）→ 改动后通过
验收命令与结果：<命令> → <通过/失败，关键数字>（命令必须来自该仓 package.json）
复现脚本前后对比：<脚本> 改动前 <输出要点> → 改动后 <输出要点>（如适用）
未覆盖情形：<没有测到的平台、并发、数据或宿主组合>
需要用户决定：<新发现的问题>
```

## 引用 Foundation 的方式

开发期五仓统一用 `file:` 引用同级目录，与现有的 Core 接入方式相同：

```json
"@alembic/foundation": "file:../AlembicFoundation/packages/foundation",
"@alembic/foundation-node": "file:../AlembicFoundation/packages/foundation-node"
```

只引用实际用到的包。C1 至 C3 中 Core 只需要 `@alembic/foundation`，从 C4 起两个包都需要。Dashboard 不引用。

**前提**：Foundation 必须先在自己的目录执行 `npm install` 和 `npm run build`。foundation-node 按真实路径解析 `@alembic/foundation`，依赖的是 Foundation 工作区自己的 `node_modules` 链接。隔离安装实测：Foundation 未执行 `npm install` 时，导入 foundation-node 报 `ERR_MODULE_NOT_FOUND`；执行之后，消费者与 foundation-node 拿到的是同一份模块。

**CI**：现有工作流用 `actions/checkout` 加 `repository: GxFn/<仓库名>` 和 `path:` 把依赖仓库检出到同级目录，然后执行 `npm ci --prefix ../<仓库名>`。六个仓库都是公开的，无需令牌。Foundation 照此接入：

```yaml
- uses: actions/checkout@v5
  with:
    repository: GxFn/AlembicFoundation
    path: AlembicFoundation
# 依赖安装步骤中加入
- run: npm ci --prefix ../AlembicFoundation && npm run build --prefix ../AlembicFoundation
```

需要同步调整的文件：

| 仓库 | 文件 | 改动 |
|---|---|---|
| AlembicCore | `.github/workflows/ci.yml`、`release.yml` | 目前只检出自身，需要先把自身改为放在 `path: AlembicCore` 下，再按上面的方式加入 Foundation |
| AlembicCore | `scripts/check-release-readiness.mjs` 约 68-88 行 | 现在拒绝任何 `file:../` 依赖，以及 package-lock 中出现 `file:../`。需要放行 `@alembic/foundation`，否则 `npm run release:check` 和 CI 都会失败 |
| Alembic | `.github/workflows/ci.yml`、`release.yml` | 加入 Foundation 检出与构建 |
| Alembic | `scripts/prepare-publish-staging.mjs` | 把 Foundation 加入 `npm pack` 后内嵌的列表、`bundledDependencies`、`file:` 替换表和来源提交元数据 |
| AlembicPlugin | `.github/workflows/ci.yml`、`release.yml` | 加入 Foundation 检出与构建 |
| AlembicPlugin | `scripts/prepare-codex-runtime-package.mjs` 约 103-113 行 | 这里会把 Core 的 dependencies 提升到 runtime 包。提升后的 `file:` 路径在 runtime 包里无法解析（隔离实测安装报 ENOENT），需要改为内嵌 Foundation 并跳过它的提升；同步修改 `scripts/verify-codex-runtime-package-boundary.mjs` |
| AlembicAgent | `.github/workflows/ci.yml` | 加入 Foundation 检出与构建（C3 需要） |
| AlembicAgent | `scripts/stage-agent-publish-package.mjs`、`scripts/guard-agent-release-package.mjs` | 与处理 `@alembic/core` 的方式相同，替换或拒绝 Foundation 的 `file:` 依赖 |
| Alembic、AlembicPlugin | `vendor/AlembicCore` 子模块 | 在子模块里，`../AlembicFoundation` 指向的路径并不存在，因此 vendor 回退方式无法使用 Foundation。开发期只使用同级目录 |

同一进程中可能存在多份 Foundation 副本（例如宿主与内嵌在 Core 里的各一份）。architecture.md 的 D7 规定用 `isFault` 识别错误。宿主传给 Core 的对象，在 Core 侧必须声明为接口，不能用类类型。

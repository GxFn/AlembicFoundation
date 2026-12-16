# C1 SearchEngine 改用 @alembic/foundation/cache

只改 AlembicCore。

## 目标与用户影响

`SearchEngine` 自带的 Map 缓存有三个已复现的问题：

- 64 个同键并发冷查询各自跑一遍检索，包括嵌入请求。
- 缓存命中时把同一个对象交给所有调用方，任何一方修改它都会污染后续结果。
- 知识变更触发 `refreshIndex` 后，变更前发起、变更后才完成的查询会把旧结果写回缓存。之后 5 分钟内，同一查询都拿到旧结果。

改用 Foundation Cache 后，同键合并只加载一次（CACHE-1），每个调用方拿到独立副本（CACHE-6），失效前发起的加载结果不入缓存（CACHE-3）。

## 前置条件

- Foundation M1 通过（plan.md 第 1 节），`npm run check` 全绿，CACHE-1 至 CACHE-9 均有测试。
- Core 已按 README.md“引用 Foundation 的方式”通过 `file:` 引用 `@alembic/foundation`，CI 与 `release:check` 清单中的 Core 项已经完成。
- 已授权修改 AlembicCore。基线为 AlembicCore@949c76d。

## 现状（已核对）

文件 AlembicCore@949c76d:src/service/search/SearchEngine.ts：

| 行 | 内容 |
|---|---|
| 94-95、149-150 | `_cache: Map`、`_cacheMaxAge`，默认 300000 ms |
| 160 | `buildIndex()` 开头 `_cache.clear()` |
| 205-209 | `ensureIndex()`：未建索引时调用 `buildIndex` |
| 264-283 | 生成缓存键。有排序上下文时 `cacheKey = null`，绕过缓存。命中直接返回缓存对象 |
| 285 | 未命中才 `ensureIndex()`，即在“加载途中”建索引并清缓存 |
| 478-480 | 检索结束无条件 `_setCache`，不检查期间是否失效过 |
| 483-487 | 只在未命中时发 SignalBus 信号 |
| 1379-1386 | `refreshIndex`：force 或未建索引时走 `buildIndex`，否则 `_cache.clear()` |
| 1762 | `getStats().cacheSize` |
| 1770-1798 | `_getCache` / `_setCache`：TTL 检查和超过 500 条后淘汰 20% |

谁会清缓存：Alembic@a4c5919:lib/injection/modules/KnowledgeModule.ts:95 在每次 `knowledge:changed` 时调用 `refreshIndex()`；lib/http/routes/knowledge.ts:756 和 lib/recipe-pipeline/generate/runtime/UiStartupTasks.ts:192 调用 `refreshIndex({ force: true })`；AlembicPlugin@2d5e8e1:lib/injection/modules/KnowledgeModule.ts:100 与主仓相同。

调用方是否修改返回对象（已逐个读过）：

| 调用方 | 处理方式 |
|---|---|
| Alembic:lib/http/routes/search.ts:200 | 展开成新对象 `{ ...result, query, searchMeta }`，只读 |
| Alembic:bin/cli.ts:1328 | 只读打印 |
| Alembic:lib/governance/gateway/GatewayActionRegistry.ts:195 | 原样返回给网关调用方，下游未逐一追踪 |
| Alembic:lib/tools/KnowledgeServiceAdapter.ts:76（Agent 经此调用） | `map` 成新对象 |
| AlembicCore:src/service/recipe-context/adapters/searchPort.ts:44 | `map` 成新对象，`matchedFilters` 按引用传出 |
| AlembicPlugin:lib/host-runtime/mcp/handlers/search.ts:67 | `slice` 后只读 |
| AlembicPlugin:lib/service/task/PrimeSearchPipeline.ts:84 | `projectPrimeCandidate` 展开复制，`regionEvidence`、`rrfContribution` 按引用传出 |
| AlembicPlugin:lib/host-runtime/mcp/host/read-only-search-executor.ts:113 | 每次请求新建 SearchEngine，展开复制 |
| AlembicAgent:src/tools/runtime/handlers/knowledge/queries.ts:193、277 | 拿到的是主仓适配器的副本，先 `slice()` 再 `sort` |

结论：目前没有调用方直接修改缓存对象，共享对象是潜在风险，不是已发生的错误。多处把嵌套数组按引用继续传递，一旦下游改动就会污染缓存，因此 CACHE-6 的复制是必要的。`structuredClone` 已在 keyword 和 weighted+rank+groupByKind 两种响应上实测可用。

复现：在 AlembicFoundation 根目录执行 `node docs/tasks/repro/m2a-search-cache.mjs ..`。基线输出 `cold64SameKeyLoads: 64`、`sharedObject.same: true`、`staleWriteBack.itemsAfterRefresh: 0`（期望大于 0）。

## 改动方案

在 `SearchEngine` 内：

1. 构造器用 `createCache<SearchResponse>({ max: 500, ttlMs: options.cacheMaxAge || 300_000, load })` 替换 `_cache` Map。`max` 和 `ttlMs` 沿用现值，行为差异只来自合并、复制和失效语义。
2. 把 `search()` 第 285 行以后到 480 行的检索主体抽成私有方法 `#runSearch(query, options, normalized)`，返回 `SearchResponse`，不读写缓存。
3. `search()` 顺序改为：参数归一化 → 早返回分支（bm25、空查询，不变）→ **先 `this.ensureIndex()`** → 有 `cacheKey` 时 `await this.#cache.get(cacheKey)`，否则直接 `#runSearch`。必须先建索引再取缓存：若在 `load` 里首次建索引，`buildIndex` 会调用 `invalidate()`，按 CACHE-3 把这次加载分离出去，同批并发查询就会多加载一次。
4. `load(key)` 不能只拿到 key 字符串。做法是在 `get` 前把本次的 `{query, options}` 存进实例上的 `Map<key, args>`，`load` 按 key 读取，`finally` 时删除。同键请求的参数由键唯一决定，取哪一份都一样。不要把参数编码回 key 再解析。
5. `buildIndex()` 与 `refreshIndex()` 中的 `_cache.clear()` 改为 `this.#cache.invalidate()`。
6. SignalBus 信号移到 `#runSearch` 末尾，仍是每次真实检索发一次，命中不发，与现状一致。
7. `getStats().cacheSize` 改为读 `this.#cache.size`。删除 `_cache`、`_getCache`、`_setCache`、`_cacheMaxAge` 及其淘汰逻辑。全仓（含 Alembic、Plugin、Agent）只有 Core 自己的测试使用它们，测试一并改写，不保留旧字段。
8. 不调用 `close()`：SearchEngine 没有关闭生命周期，Cache 也不持有定时器。若以后增加 dispose，再接 `close()`。

注释用中文写明两点：为什么先 `ensureIndex` 再 `get`；有排序上下文时为什么仍然绕过缓存。

## 允许改动的文件

`src/service/search/SearchEngine.ts`、`test/SearchEngine.test.ts`、`package.json` 与 `package-lock.json`（仅增加 Foundation 依赖）。不改 SearchTypes 的公开类型，不改其他仓库。

## 先写的失败测试

写在 `test/SearchEngine.test.ts`，用可控 Promise 控制先后，不用 sleep：

1. 冷启动 64 个同键 `auto` 查询：注入的 `vectorService.hybridSearch` 计数为 1。基线为 64。
2. 第一次结果 `items.push(x)` 后再查同键：第二次结果里没有 x，且两次结果不是同一对象。
3. 旧结果晚到：查询 A 卡在 `hybridSearch` 时修改仓储数据并 `refreshIndex({ force: true })`，然后放行 A。A 自己仍拿到旧结果；随后同键查询拿到新结果，且 `hybridSearch` 被再次调用。
4. 加载失败：`hybridSearch` 抛错时 auto 路径降级为 weighted（现有逻辑）。若 `#runSearch` 本身抛错，同批等待者都收到原错误，下一次重新加载（CACHE-7）。
5. 有 `context` 的查询每次都执行检索，`cacheSize` 不增长（保持现状）。
6. 修改现有用例：第 1511 行起的“cache should expire after maxAge”直接调用 `engine._getCache`，改为注入 Foundation 的 `now` 推进时钟后，断言再次查询会重新加载。第 604、869 行的 `cacheSize` 断言应保持原值。

## 验收命令

在 AlembicCore 执行（package.json 中已核实存在）：

- `npx vitest run test/SearchEngine.test.ts test/SearchPipeline.test.ts test/SearchRanking.test.ts`
- `npm run check`（包含 build、公共入口与层边界门禁、全量测试、lint）
- `npm run release:check`（需要 README 清单中的放行已经完成）
- 下游冒烟：`../Alembic` 执行 `npm run build:check` 与 `npx vitest run test/unit/SearchRouteTelemetry.test.ts`；`../AlembicPlugin` 执行 `npm run build:check`。
- 复现脚本：重新构建后运行 `node docs/tasks/repro/m2a-search-cache.mjs ..`，期望 `cold64SameKeyLoads: 1`、`sharedObject.same: false`、`injectedVisible: false`、`itemsAfterRefresh: 1`。

## 停止条件

- Foundation M1 未通过，或 Core 还不能通过 `file:` 引用 Foundation。
- 需要改 `SearchResponse`、`SearchOptions` 等公开类型，或改缓存键的组成。这超出本卡范围。
- 某个调用方依赖“两次调用返回同一对象”。
- `structuredClone` 在真实响应上抛错（例如出现函数或类实例字段）。此时传入一个逐字段复制的 `copy`，不要关闭复制。

## 需要用户决定的问题

1. 缓存命中时，`searchMeta.durationMs` 仍是首次检索的耗时（现状如此）。是否在命中时改写为本次耗时。改写需要在副本上进行。

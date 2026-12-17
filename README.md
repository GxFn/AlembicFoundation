# AlembicFoundation

Alembic 的可嵌入技术运行库：保证技术操作正确执行、资源正确释放、失败如实上报。
它不知道什么是知识，不决定权限，也不自行启动任何东西。两个基础包零第三方运行依赖，
没有根入口，没有默认实例，导入无副作用。语言适配器每个依赖族一个包，只有根入口。

| 包 | 入口 |
|---|---|
| `@alembic/foundation`（不导入任何 `node:` 模块） | `/fault` `/logging` `/map` `/cache` `/observe` `/language` |
| `@alembic/foundation-node`（只依赖上者与 Node 内置模块） | `/context` `/scope` `/gate` `/worker` `/sqlite` `/receipts` `/process` `/git` `/input` `/search` `/journal` |
| `@alembic/lang-typescript`（另依赖 `typescript` 5.9.3） | 根入口：`createTypeScriptAdapter()`、`probe()` |
| `@alembic/lang-apple`（读取 Xcode 的编译索引，只在 macOS 上可用） | 根入口：`createAppleAdapter()`、`probe()` |

开发与运行要求 Node 26.13.1 及以上。

后续模块（Apple 语言适配器）的接口已定稿，次序与验收标准见
[docs/plan.md](docs/plan.md)。

## 用法

```ts
import { createCache } from '@alembic/foundation/cache';
import { isFault } from '@alembic/foundation/fault';
import { createGate } from '@alembic/foundation-node/gate';
import { createScope } from '@alembic/foundation-node/scope';

const scope = createScope();
const gate = createGate({ concurrency: 4, maxPending: 64 });
scope.defer(() => gate.close());
const cache = createCache<string>({
  max: 500,
  ttlMs: 60_000,
  load: (key, signal) => gate.run(() => fetchText(key, signal), { signal }),
});
scope.defer(() => cache.close());

try {
  await cache.get('docs/a.md');
} catch (error) {
  if (isFault(error) && error.effect === 'none') {
    // 未执行，可以安全重提
  }
}

// 关闭：先 close，到期 abort
const timer = setTimeout(() => scope.abort(new Error('deadline')), 5_000);
await scope.close().finally(() => clearTimeout(timer));
```

完整的宿主装配（共享 Gate、按项目的 Cache、Worker、观测通道）见 `examples/host.ts`，
可以直接 `node examples/host.ts` 运行。

## 文档与开发

- 架构与行为契约：`docs/architecture.md`
- 机器可读契约：`contract.json`；公开接口快照：`api/`
- 接手与改动流程：`AGENTS.md`
- 验收：`npm install --ignore-scripts && npm run check`

许可证：MIT。

// 构建前删除产物，避免已删除的源码在 dist 中残留并被打包。
import { rmSync } from 'node:fs';

for (const name of ['foundation', 'foundation-node', 'lang-typescript', 'lang-apple']) {
  rmSync(new URL(`../packages/${name}/dist`, import.meta.url), { recursive: true, force: true });
}

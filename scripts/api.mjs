// 接口快照：签入的 api/<包目录>/<模块>.d.ts 必须与构建出的声明完全一致。
// 只有 --update 会改写快照；验收命令从不更新。
import { existsSync, globSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { finish, flags, read, readJson, root } from './lib.mjs';

const contract = readJson('contract.json');
const problems = [];
const expected = new Set();
let updated = 0;

// 没有入口的包内脚本不是公开接口。
for (const [name, mod] of Object.entries(contract.modules).filter(([, m]) => m.entry !== null)) {
  const dir = contract.packages[mod.package].dir;
  const snapshot = `api/${basename(dir)}/${name}.d.ts`;
  expected.add(snapshot);
  const built = read(`${dir}/dist/${name}.d.ts`);
  if (flags.has('--update')) {
    mkdirSync(join(root, 'api', basename(dir)), { recursive: true });
    writeFileSync(join(root, snapshot), built);
    updated++;
  } else if (!existsSync(join(root, snapshot))) {
    problems.push(`${snapshot}: missing; run npm run api:update and explain why in the commit`);
  } else if (read(snapshot) !== built) {
    problems.push(`${snapshot}: public API changed; run npm run api:update and explain why`);
  }
}
// 只看快照文件：访达等工具会在目录里留下 .DS_Store。
for (const file of globSync('api/*/*.d.ts', { cwd: root })) {
  if (!expected.has(file)) {
    problems.push(`${file}: stale snapshot`);
  }
}

finish(
  'api',
  problems,
  flags.has('--update') ? `${updated} snapshots written` : `${expected.size} snapshots match`
);

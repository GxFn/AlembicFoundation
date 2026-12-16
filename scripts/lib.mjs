// 检查脚本的公共部分。每个脚本接受可选的仓库根目录参数，自检测试借此在临时副本上注入违规。
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export const root = resolve(process.argv.slice(2).find((a) => !a.startsWith('--')) ?? '.');
export const flags = new Set(process.argv.slice(2).filter((a) => a.startsWith('--')));
// 工具（typescript、@types/node）总是取脚本所在仓库的，临时副本里没有 node_modules。
export const tools = resolve(import.meta.dirname, '..');

export const read = (path) => readFileSync(join(root, path), 'utf8');
export const readJson = (path) => JSON.parse(read(path));
export const rel = (path) => relative(root, path);

export function walk(dir, accept) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walk(path, accept));
    } else if (accept(path)) {
      out.push(path);
    }
  }
  return out.sort();
}

// 收集全部问题后一次报告，返回非零退出码。
export function finish(name, problems, summary) {
  if (problems.length > 0) {
    console.error(`${name}: ${problems.length} problem(s)`);
    for (const p of problems) {
      console.error(`  - ${p}`);
    }
    process.exit(1);
  }
  process.stdout.write(`${name}: ${summary}\n`);
}

export const sameSet = (a, b) => {
  const x = [...new Set(a)].sort();
  const y = [...new Set(b)].sort();
  return x.length === y.length && x.every((v, i) => v === y[i]);
};

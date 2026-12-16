// 复现 C1：同键冷查询不合并、返回对象共享、旧查询晚到写回缓存。
// 用法：node m2a-search-cache.mjs <五仓所在目录>   （需先在 AlembicCore 执行 npm run build）
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const dev = path.resolve(process.argv[2] ?? '..');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'm2a-')); process.env.ALEMBIC_QUIET = '1';
const { SearchEngine } = await import(path.join(dev, 'AlembicCore/dist/service/search/SearchEngine.js'));
const row = (id, w) => ({ id, title: `${w} guide`, description: w, content: `${w} body`, lifecycle: 'active', kind: 'pattern' });
let rows = [row('r1', 'alpha')];
const knowledgeRepo = { findNonDeprecatedSync: () => rows, findUpdatedSinceSync: () => rows };
let calls = 0; let gate = null;
const deferred = () => { let r; const p = new Promise((x) => (r = x)); return { p, r }; };
const vectorService = { hybridSearch: async () => { calls++; if (gate) await gate.p; return []; } };
const mk = () => new SearchEngine({}, { knowledgeRepo, sourceRefRepo: { findActiveByRecipeIds: () => [] }, vectorService });
const out = {};
{ const e = mk(); gate = deferred(); const ps = Array.from({ length: 64 }, () => e.search('zzz', { mode: 'auto' }));
  gate.r(); await Promise.all(ps); gate = null; out.cold64SameKeyLoads = calls; }
{ const e = mk(); const a = await e.search('alpha'); a.items.push({ id: 'INJECTED' });
  const b = await e.search('alpha'); out.sharedObject = { same: a === b, injectedVisible: b.items.some((i) => i.id === 'INJECTED') }; }
{ const e = mk(); e.ensureIndex(); gate = deferred(); const old = e.search('zzz', { mode: 'auto' });
  await new Promise((r) => setTimeout(r, 0)); rows = [...rows, row('r2', 'zzz')]; e.refreshIndex({ force: true });
  gate.r(); await old; gate = null; const after = await e.search('zzz', { mode: 'auto' });
  out.staleWriteBack = { itemsAfterRefresh: after.items.length, expected: '>0' }; }
console.log(JSON.stringify(out, null, 1));

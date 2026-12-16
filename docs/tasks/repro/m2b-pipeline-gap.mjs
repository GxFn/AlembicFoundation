// 复现 C2：嵌入失败时以空向量写入且 errors=0，增量重跑因哈希未变跳过，只有 force 能补上。
// 用法：node m2b-pipeline-gap.mjs <五仓所在目录>   （需先在 AlembicCore 执行 npm run build）
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const dev = path.resolve(process.argv[2] ?? '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'm2b-pipe-')); process.env.HOME = tmp; process.env.ALEMBIC_QUIET = '1';
const { IndexingPipeline, HnswVectorAdapter, JsonVectorAdapter } = await import(path.join(dev, 'AlembicCore/dist/vector.js'));
const proj = path.join(tmp, 'proj'); fs.mkdirSync(path.join(proj, 'recipes'), { recursive: true });
fs.writeFileSync(path.join(proj, 'recipes/a.md'), '# A\n\nalpha recipe body\n');
fs.writeFileSync(path.join(proj, 'recipes/b.md'), '# B\n\nbeta recipe body\n');
for (const [name, Store] of [['json', JsonVectorAdapter], ['hnsw', HnswVectorAdapter]]) {
  const root = path.join(tmp, `data-${name}`); fs.mkdirSync(root);
  const store = new Store(root, {}); await (store.init?.() ?? store.initSync?.());
  let mode = 'busy', attempts = 0;
  const port = { embedDocuments: async (t) => { attempts++; if (mode === 'busy') throw new Error('busy'); return t.map(() => [1, 0, 0, 0]); }, embedQuery: async () => [1, 0, 0, 0] };
  const p = new IndexingPipeline({ vectorStore: store, aiProvider: port, scanDirs: ['recipes'], projectRoot: proj });
  for (const [label, m, opt] of [['busy', 'busy', {}], ['incremental-after-recovery', 'ok', {}], ['force', 'ok', { force: true }]]) {
    mode = m; attempts = 0; const s = await p.run(opt);
    const ids = await store.listIds(); const recs = await Promise.all(ids.map((i) => store.getById(i)));
    console.log(JSON.stringify({ store: name, label, attempts, embedded: s.embedded, skipped: s.skipped, errors: s.errors, emptyVectors: recs.filter((x) => !x?.vector?.length).length }));
  }
  await (store.destroy?.() ?? store.close?.());
}
process.exit(0);

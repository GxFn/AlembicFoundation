// 复现 C2：两次 embedAll 并发预算叠加；BUSY 被降级为逐条重试；单条失败被静默丢弃。
// 用法：node m2b-embedder.mjs <五仓所在目录>   （需先在 AlembicCore 执行 npm run build）
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
const dev = path.resolve(process.argv[2] ?? '..');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'm2b-')); process.env.ALEMBIC_QUIET = '1';
const { BatchEmbedder } = await import(path.join(dev, 'AlembicCore/dist/infrastructure/vector/BatchEmbedder.js'));
const items = (n, p) => Array.from({ length: n }, (_, i) => ({ id: `${p}${i}`, content: `t${i}` }));
let inFlight = 0, peak = 0, calls = 0, mode = 'ok';
const port = {
  async embedDocuments(texts) { calls++; inFlight++; peak = Math.max(peak, inFlight); await new Promise((r) => setTimeout(r, 5)); inFlight--;
    if (mode === 'busy') throw Object.assign(new Error('busy'), { code: 'BUSY' });
    if (mode === 'half' && texts.length > 1) throw new Error('batch rejected');
    if (mode === 'half' && texts[0].endsWith('1')) throw new Error('bad item');
    return texts.map(() => [1, 0]); },
  async embedQuery() { return [1, 0]; },
};
const e = new BatchEmbedder(port, { batchSize: 4, maxConcurrency: 2 });
await Promise.all([e.embedAll(items(16, 'a')), e.embedAll(items(16, 'b'))]);
const out = { peakWithTwoCalls: peak, configured: 2 };
mode = 'busy'; calls = 0; let threw = false; let r;
try { r = await new BatchEmbedder(port, { batchSize: 32, maxConcurrency: 2 }).embedAll(items(32, 'c')); } catch { threw = true; }
out.busyBatchOf32 = { providerCalls: calls, threw, returned: r?.size };
mode = 'half'; r = await e.embedAll(items(4, 'd'));
out.partialFailure = { requested: 4, returned: r.size, threw: false };
console.log(JSON.stringify(out, null, 1));

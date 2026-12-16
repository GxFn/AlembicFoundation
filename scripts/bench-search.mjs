// M5 性能验收：10,000 条 1,024 维向量的查询 p50 应低于 20 ms。不属于 npm run check。
// 用法：npm run build && npm run bench:search。数据库建在临时目录，结束后删除；输出不含任何路径。
import { mkdtempSync, rmSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join } from 'node:path';
import { openVectorIndexes } from '@alembic/foundation-node/search';
import { openSqlite } from '@alembic/foundation-node/sqlite';

const ITEMS = 10_000;
const DIMENSION = 1024;
const WARMUP = 20;
const QUERIES = 200;
const LIMIT = 10;
const BUDGET_MS = 20;

// 固定种子的伪随机数（mulberry32），每次运行的数据相同。
let state = 20261215;
const random = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const vector = () => Float32Array.from({ length: DIMENSION }, () => random() - 0.5);
const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))].toFixed(2));
};
const time = (fn) => {
  const began = performance.now();
  fn();
  return performance.now() - began;
};

const dir = mkdtempSync(join(tmpdir(), 'alembic-bench-'));
try {
  const db = openSqlite({
    path: join(dir, 'bench.sqlite'),
    mode: 'write',
    create: true,
    busyTimeoutMs: 1000,
  });
  const index = openVectorIndexes(db, { name: 'bench' }).use({
    provider: 'bench',
    model: 'random',
    modelRevision: '1',
    dimension: DIMENSION,
    inputProfile: 'bench',
    projectionVersion: '1',
  });
  const among = new Set();
  const writeMs = time(() => {
    for (let start = 0; start < ITEMS; start += 1000) {
      db.atomic(() => {
        for (let i = start; i < start + 1000; i++) {
          const id = `item-${i}`;
          if (i % 10 === 0) {
            among.add(id);
          }
          index.put({ id, revision: 'r1', vector: vector() });
        }
      });
    }
    index.markReady();
  });
  // 第一次搜索从 SQLite 读出整个矩阵，之后沿用内存中的矩阵。
  const firstMs = time(() => index.search({ vector: vector(), limit: LIMIT }));
  const measure = (query) => {
    for (let i = 0; i < WARMUP; i++) {
      query(vector());
    }
    return Array.from({ length: QUERIES }, () => {
      const q = vector();
      return time(() => query(q));
    });
  };
  const all = measure((q) => index.search({ vector: q, limit: LIMIT }));
  const scoped = measure((q) => index.search({ vector: q, limit: LIMIT, among }));
  await db.close();

  const p50 = percentile(all, 0.5);
  const report = {
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    cpu: cpus()[0]?.model ?? 'unknown',
    items: ITEMS,
    dimension: DIMENSION,
    limit: LIMIT,
    queries: QUERIES,
    writeMs: Math.round(writeMs),
    firstSearchMs: Number(firstMs.toFixed(1)),
    p50Ms: p50,
    p95Ms: percentile(all, 0.95),
    maxMs: percentile(all, 1),
    among10PercentP50Ms: percentile(scoped, 0.5),
    budgetMs: BUDGET_MS,
    pass: p50 < BUDGET_MS,
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  process.exitCode = report.pass ? 0 : 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}

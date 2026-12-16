// USearch 行为探测：精确搜索、索引、保存加载、损坏文件、维度、零向量与非有限值。
// 用法：node vec-probe.mjs <含 usearch 的 node_modules 所在目录>
// 文件写在 PROBE_DIR（缺省为新建的系统临时目录）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';

const base = process.argv[2] ?? process.cwd();
const require = createRequire(path.join(path.resolve(base), 'package.json'));
const usearch = require('usearch');
const { Index, MetricKind, ScalarKind, exactSearch } = usearch;
const dir = process.env.PROBE_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'vec-probe-'));
const f = (n) => path.join(dir, n);
const out = {};
const d = (e) => ({ name: e?.constructor?.name, message: String(e?.message).slice(0, 140) });
const rec = (k, fn) => { try { out[k] = fn(); } catch (e) { out[k] = { threw: d(e) }; } };
const bi = (x) => (typeof x === 'bigint' ? `${x}n` : x);

let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31) * 2 - 1;
function randMatrix(n, dim, normalize = true) {
  const m = new Float32Array(n * dim);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = 0; j < dim; j++) { const v = rnd(); m[i * dim + j] = v; s += v * v; }
    if (normalize) { s = Math.sqrt(s); for (let j = 0; j < dim; j++) m[i * dim + j] /= s; }
  }
  return m;
}
function bruteIp(data, q, dim, k, subset) {
  const n = data.length / dim; const scores = [];
  for (let i = 0; i < n; i++) {
    if (subset && !subset.has(i)) continue;
    let s = 0; for (let j = 0; j < dim; j++) s += data[i * dim + j] * q[j];
    scores.push([i, s]);
  }
  return scores.sort((a, b) => b[1] - a[1]).slice(0, k);
}

rec('version', () => ({ hw: usearch.hardwareAccelerationAvailable?.() ?? 'n/a', keys: Object.keys(usearch) }));

const DIM = 1024; const N = 2000;
const data = randMatrix(N, DIM);
const keys = BigUint64Array.from({ length: N }, (_, i) => BigInt(i));
const q = randMatrix(1, DIM);

// 精确搜索：IP 距离 = 1 - dot
rec('exact.ip', () => {
  const r = exactSearch(data, q, DIM, 5, MetricKind.IP);
  const b = bruteIp(data, q, DIM, 5);
  return { keys: [...r.keys].map(Number), brute: b.map((x) => x[0]), dist0: r.distances[0], oneMinusDot0: 1 - b[0][1], keyType: r.keys.constructor.name };
});
// 过滤先于截断：在 SQL 已筛出的子集上做精确搜索
rec('exact.subset', () => {
  const ids = [...Array(N).keys()].filter((i) => i % 7 === 0);
  const sub = new Float32Array(ids.length * DIM);
  ids.forEach((id, r) => sub.set(data.subarray(id * DIM, (id + 1) * DIM), r * DIM));
  const r = exactSearch(sub, q, DIM, 5, MetricKind.IP);
  const got = [...r.keys].map((k) => ids[Number(k)]);
  return { got, brute: bruteIp(data, q, DIM, 5, new Set(ids)).map((x) => x[0]), note: 'exactSearch 返回的是子集内行号' };
});
rec('exact.kGreaterThanN', () => exactSearch(data.subarray(0, 3 * DIM), q, DIM, 5, MetricKind.IP));
rec('exact.dimMismatchQuery', () => { const r = exactSearch(data, randMatrix(1, 512), DIM, 3, MetricKind.IP); return [...r.keys].map(Number); });

// HNSW 索引
const idx = new Index({ dimensions: DIM, metric: MetricKind.IP, quantization: ScalarKind.F32, connectivity: 16, multi: false });
rec('hnsw.add', () => { idx.add(keys, data); return { size: idx.size(), dims: idx.dimensions(), capacity: idx.capacity() }; });
rec('hnsw.recall@10', () => {
  let hit = 0; const Q = 50; const qs = randMatrix(Q, DIM);
  for (let i = 0; i < Q; i++) {
    const qq = qs.subarray(i * DIM, (i + 1) * DIM);
    const r = idx.search(qq, 10, 0);
    const b = new Set(bruteIp(data, qq, DIM, 10).map((x) => x[0]));
    for (const k of r.keys) if (b.has(Number(k))) hit++;
  }
  return `${hit}/${Q * 10}`;
});
rec('hnsw.duplicateKey', () => { idx.add(5n, data.subarray(0, DIM)); return idx.size(); });
rec('hnsw.addWrongDim', () => { idx.add(999999n, randMatrix(1, 512)); return idx.size(); });
rec('hnsw.addWrongDimMultiple', () => { idx.add(999998n, randMatrix(1, 2048)); return { size: idx.size(), contains: idx.contains(999998n) }; });
rec('hnsw.searchWrongDim', () => [...idx.search(randMatrix(1, 512), 3, 0).keys].map(Number));
rec('hnsw.remove', () => { const n = idx.remove(10n); const r = idx.search(data.subarray(10 * DIM, 11 * DIM), 1, 0); return { removed: n, size: idx.size(), top: Number(r.keys[0]), contains: idx.contains(10n) }; });
rec('hnsw.bigKey', () => { const k = 2n ** 63n + 5n; idx.add(k, randMatrix(1, DIM)); return bi(idx.contains(k)); });
rec('hnsw.kGreaterThanSize', () => { const s = new Index({ dimensions: 4, metric: MetricKind.IP }); s.add(1n, new Float32Array([1, 0, 0, 0])); const r = s.search(new Float32Array([1, 0, 0, 0]), 5, 0); return { keys: [...r.keys].map(Number), distances: [...r.distances], count: r.count ?? null }; });
rec('hnsw.emptySearch', () => { const s = new Index({ dimensions: 4, metric: MetricKind.IP }); const r = s.search(new Float32Array(4), 3, 0); return { keys: [...r.keys].map(Number) }; });

// 零向量与非有限值
rec('zero.cos', () => { const s = new Index({ dimensions: 4, metric: MetricKind.Cos }); s.add(1n, new Float32Array([1, 0, 0, 0])); s.add(2n, new Float32Array([0, 0, 0, 0])); const r = s.search(new Float32Array([0, 0, 0, 0]), 2, 0); return { keys: [...r.keys].map(Number), distances: [...r.distances].map(String) }; });
rec('zero.exactCos', () => { const r = exactSearch(new Float32Array([1, 0, 0, 0, 0, 0, 0, 0]), new Float32Array([0, 0, 0, 0]), 4, 2, MetricKind.Cos); return { keys: [...r.keys].map(Number), distances: [...r.distances].map(String) }; });
rec('nan.add', () => { const s = new Index({ dimensions: 4, metric: MetricKind.IP }); s.add(1n, new Float32Array([1, 0, 0, 0])); s.add(2n, new Float32Array([NaN, 0, 0, 0])); s.add(3n, new Float32Array([Infinity, 0, 0, 0])); const r = s.search(new Float32Array([1, 0, 0, 0]), 3, 0); return { size: s.size(), keys: [...r.keys].map(Number), distances: [...r.distances].map(String) }; });
rec('nan.query', () => { const r = exactSearch(new Float32Array([1, 0, 0, 0, 0, 1, 0, 0]), new Float32Array([NaN, 0, 0, 0]), 4, 2, MetricKind.IP); return { keys: [...r.keys].map(Number), distances: [...r.distances].map(String) }; });
rec('float64Input', () => { const s = new Index({ dimensions: 2, metric: MetricKind.IP }); s.add(1n, new Float64Array([1, 0])); return s.size(); });
rec('plainArrayInput', () => { const s = new Index({ dimensions: 2, metric: MetricKind.IP }); s.add(1n, [1, 0]); return s.size(); });

// 保存与加载
rec('save.load', () => {
  idx.save(f('idx.usearch'));
  const size = fs.statSync(f('idx.usearch')).size;
  const a = new Index({ dimensions: DIM, metric: MetricKind.IP });
  a.load(f('idx.usearch'));
  const same = [...a.search(q, 5, 0).keys].join() === [...idx.search(q, 5, 0).keys].join();
  return { bytes: size, rawVectorBytes: N * DIM * 4, size: a.size(), same };
});
rec('load.wrongDims', () => { const a = new Index({ dimensions: 512, metric: MetricKind.IP }); a.load(f('idx.usearch')); return { dims: a.dimensions(), size: a.size() }; });
rec('load.wrongMetric', () => { const a = new Index({ dimensions: DIM, metric: MetricKind.L2sq }); a.load(f('idx.usearch')); return { dims: a.dimensions(), top: Number(a.search(q, 1, 0).keys[0]), dist: a.search(q, 1, 0).distances[0] }; });
rec('load.missing', () => { const a = new Index({ dimensions: DIM }); a.load(f('nope.usearch')); return a.size(); });
rec('load.truncated', () => {
  const buf = fs.readFileSync(f('idx.usearch')); fs.writeFileSync(f('trunc.usearch'), buf.subarray(0, Math.floor(buf.length / 2)));
  const a = new Index({ dimensions: DIM, metric: MetricKind.IP }); a.load(f('trunc.usearch')); return { size: a.size(), top: Number(a.search(q, 1, 0).keys[0]) };
});
rec('load.garbage', () => { fs.writeFileSync(f('garbage.usearch'), Buffer.alloc(4096, 0x5a)); const a = new Index({ dimensions: DIM }); a.load(f('garbage.usearch')); return a.size(); });
rec('load.empty', () => { fs.writeFileSync(f('empty.usearch'), Buffer.alloc(0)); const a = new Index({ dimensions: DIM }); a.load(f('empty.usearch')); return a.size(); });
rec('load.bitflipTail', () => {
  const buf = Buffer.from(fs.readFileSync(f('idx.usearch'))); for (let i = buf.length - 5000; i < buf.length - 4000; i++) buf[i] ^= 0xff;
  fs.writeFileSync(f('flip.usearch'), buf); const a = new Index({ dimensions: DIM, metric: MetricKind.IP }); a.load(f('flip.usearch'));
  return { size: a.size(), same: [...a.search(q, 5, 0).keys].join() === [...idx.search(q, 5, 0).keys].join() };
});
rec('view.thenFileReplaced', () => {
  fs.copyFileSync(f('idx.usearch'), f('view.usearch'));
  const a = new Index({ dimensions: DIM, metric: MetricKind.IP }); a.view(f('view.usearch'));
  const before = Number(a.search(q, 1, 0).keys[0]);
  let addOnView; try { a.add(123456n, q); addOnView = 'ok'; } catch (e) { addOnView = d(e); }
  fs.renameSync(f('trunc.usearch'), f('view.usearch'));
  return { before, after: Number(a.search(q, 1, 0).keys[0]), addOnView };
});

// 性能（单次）：精确 vs HNSW
rec('perf', () => {
  const big = randMatrix(10000, DIM); const bk = BigUint64Array.from({ length: 10000 }, (_, i) => BigInt(i));
  let t = performance.now(); for (let i = 0; i < 20; i++) exactSearch(big, q, DIM, 10, MetricKind.IP); const exact = (performance.now() - t) / 20;
  t = performance.now(); const h = new Index({ dimensions: DIM, metric: MetricKind.IP }); h.add(bk, big); const build = performance.now() - t;
  t = performance.now(); for (let i = 0; i < 200; i++) h.search(q, 10, 0); const ann = (performance.now() - t) / 200;
  return { n: 10000, dim: DIM, exactMs: +exact.toFixed(2), hnswBuildMs: Math.round(build), hnswMs: +ann.toFixed(3) };
});

// Worker 中加载
out.worker = await new Promise((resolve) => {
  const w = new Worker(`const {createRequire}=require('module');const r=createRequire(${JSON.stringify(path.join(path.resolve(base), 'package.json'))});const u=r('usearch');const i=new u.Index({dimensions:2,metric:'ip'});i.add(1n,new Float32Array([1,0]));require('worker_threads').parentPort.postMessage(i.size());`, { eval: true });
  w.on('message', (m) => resolve({ size: m })); w.on('error', (e) => resolve({ threw: d(e) }));
});

console.log(JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? `${v}n` : v), 1));

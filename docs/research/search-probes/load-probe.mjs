// 从 SQLite 读出向量拼矩阵再精确搜索的成本；文件写在 PROBE_DIR。
import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { createRequire } from 'node:module'; import { DatabaseSync } from 'node:sqlite';
const require = createRequire(path.join(path.resolve(process.argv[2] ?? '.'), 'package.json'));
const { exactSearch, MetricKind } = require('usearch');
const dir = process.env.PROBE_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'vec-load-'));
const f = path.join(dir, 'vec.db'); for (const s of ['', '-wal', '-shm']) fs.rmSync(f + s, { force: true });
const DIM = 1024, N = 10000; const db = new DatabaseSync(f);
db.exec('PRAGMA journal_mode=WAL; CREATE TABLE v(id INTEGER PRIMARY KEY, scope TEXT, vec BLOB NOT NULL); CREATE INDEX v_scope ON v(scope)');
const ins = db.prepare('INSERT INTO v VALUES (?,?,?)'); db.exec('BEGIN');
for (let i = 1; i <= N; i++) { const a = new Float32Array(DIM); for (let j = 0; j < DIM; j++) a[j] = Math.random() - 0.5; ins.run(i, i % 10 === 0 ? 'small' : 'big', new Uint8Array(a.buffer)); }
db.exec('COMMIT');
const q = new Float32Array(DIM).fill(0.01);
function run(scope) {
  let t = performance.now();
  const rows = db.prepare(scope ? 'SELECT id, vec FROM v WHERE scope=?' : 'SELECT id, vec FROM v').all(...(scope ? [scope] : []));
  const m = new Float32Array(rows.length * DIM); const ids = new BigInt64Array(rows.length);
  rows.forEach((r, i) => { m.set(new Float32Array(r.vec.buffer, r.vec.byteOffset, DIM), i * DIM); ids[i] = BigInt(r.id); });
  const loadMs = performance.now() - t; t = performance.now();
  exactSearch(m, q, DIM, 10, MetricKind.IP); return { n: rows.length, loadMs: +loadMs.toFixed(1), searchMs: +(performance.now() - t).toFixed(2) };
}
run(); console.log(JSON.stringify({ all: run(), small: run('small'), dbBytes: fs.statSync(f).size + (fs.existsSync(f+'-wal')?fs.statSync(f+'-wal').size:0) }));

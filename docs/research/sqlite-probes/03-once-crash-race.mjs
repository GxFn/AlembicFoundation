// 操作凭据实验：提交前退出、提交后回执前退出、重复提交、指纹冲突、多进程竞争、清理。
// 用法：node 03-once-crash-race.mjs   （数据库放在 PROBE_DIR，缺省为新建的系统临时目录；子进程由本脚本自行启动和杀死）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomic, commitOnce, ensureReceipts, isBusy, openDatabase, pruneReceipts } from './once-proto.mjs';

const self = fileURLToPath(import.meta.url);
const here = process.env.PROBE_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-probe-'));
process.env.PROBE_DIR = here;
const dbFile = path.join(here, 'tmp-03.db');
const SCOPE = 'orders';

function business(db, op, payload) {
  db.prepare('INSERT INTO orders(op, payload) VALUES (?, ?)').run(op, payload);
  return { orderCount: Number(db.prepare('SELECT count(*) c FROM orders WHERE op = ?').get(op).c), payload };
}

// ---------- 子进程 ----------
if (process.argv[2] === 'child') {
  const [, , , mode, ...rest] = process.argv;
  const db = openDatabase(dbFile, { timeoutMs: Number(process.env.TIMEOUT_MS ?? 3000) });
  if (mode === 'kill-before-commit') {
    atomic(db, () => {
      db.prepare('INSERT INTO orders(op, payload) VALUES (?, ?)').run('op-k1', 'p');
      db.prepare('INSERT INTO foundation_operation_receipt VALUES (?, ?, ?, ?, ?)').run(SCOPE, 'op-k1', 'fp', '{}', Date.now());
      process.kill(process.pid, 'SIGKILL');
    });
  } else if (mode === 'kill-after-commit') {
    commitOnce(db, { scope: SCOPE, id: 'op-k2', fingerprint: 'fp-k2' }, () => business(db, 'op-k2', 'first'));
    process.kill(process.pid, 'SIGKILL'); // 已提交，回执（stdout）还没发出
  } else if (mode === 'race') {
    const [label, keys, fpMode, startAt] = rest;
    while (Date.now() < Number(startAt)) {}
    const tally = { applied: 0, replayed: 0, conflict: 0, busy: 0, other: 0 };
    for (let i = 0; i < Number(keys); i++) {
      const id = `race-${i}`;
      const fingerprint = fpMode === 'same' ? `fp-${i}` : `fp-${i}-${label}`;
      try {
        const r = commitOnce(db, { scope: SCOPE, id, fingerprint }, () => business(db, id, label));
        tally[r.status]++;
      } catch (e) {
        if (isBusy(e.cause ?? e)) tally.busy++;
        else { tally.other++; tally.lastOther = String(e.cause?.message ?? e.message); }
      }
    }
    process.stdout.write(JSON.stringify(tally));
  } else if (mode === 'race-deferred') {
    // 反例：不用 BEGIN IMMEDIATE，先读后写。
    const [label, keys, startAt] = rest;
    while (Date.now() < Number(startAt)) {}
    const tally = { applied: 0, replayed: 0, busySnapshot: 0, busy: 0, constraint: 0, other: 0 };
    for (let i = 0; i < Number(keys); i++) {
      const id = `def-${i}`;
      try {
        db.exec('BEGIN DEFERRED');
        const row = db.prepare('SELECT 1 FROM foundation_operation_receipt WHERE scope=? AND operation_id=?').get(SCOPE, id);
        if (row) { db.exec('COMMIT'); tally.replayed++; continue; }
        business(db, id, label);
        db.prepare('INSERT INTO foundation_operation_receipt VALUES (?, ?, ?, ?, ?)').run(SCOPE, id, 'fp', null, Date.now());
        db.exec('COMMIT');
        tally.applied++;
      } catch (e) {
        if (db.isTransaction) db.exec('ROLLBACK');
        if (e.errcode === 517) tally.busySnapshot++;
        else if (isBusy(e)) tally.busy++;
        else if ((e.errcode & 0xff) === 19) tally.constraint++;
        else { tally.other++; tally.lastOther = e.message; }
      }
    }
    process.stdout.write(JSON.stringify(tally));
  }
  db.close();
  process.exit(0);
}

// ---------- 父进程 ----------
function runChild(args, env = {}) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [self, 'child', ...args], { env: { ...process.env, ...env } });
    let stdout = '';
    p.stdout.on('data', (c) => (stdout += c));
    p.stderr.on('data', (c) => process.stderr.write(c));
    p.on('exit', (code, signal) => resolve({ code, signal, stdout }));
  });
}
function reset() {
  for (const s of ['', '-wal', '-shm']) fs.rmSync(dbFile + s, { force: true });
  const db = openDatabase(dbFile);
  db.exec('CREATE TABLE orders(id INTEGER PRIMARY KEY, op TEXT NOT NULL, payload TEXT)');
  ensureReceipts(db);
  db.close();
}
const count = (db, sql, ...p) => Number(db.prepare(sql).get(...p).c);
const out = {};

// 1. 提交前退出
reset();
{
  const r = await runChild(['kill-before-commit']);
  const db = openDatabase(dbFile);
  out.killBeforeCommit = {
    childSignal: r.signal,
    orders: count(db, "SELECT count(*) c FROM orders WHERE op='op-k1'"),
    receipts: count(db, "SELECT count(*) c FROM foundation_operation_receipt WHERE operation_id='op-k1'"),
    integrity: db.prepare('PRAGMA integrity_check').get().integrity_check,
  };
  out.killBeforeCommit.resubmit = commitOnce(db, { scope: SCOPE, id: 'op-k1', fingerprint: 'fp' }, () => business(db, 'op-k1', 'retry')).status;
  db.close();
}

// 2. 提交后、回执前退出；3. 重复提交；4. 指纹冲突
{
  const r = await runChild(['kill-after-commit']);
  const db = openDatabase(dbFile);
  const ordersBefore = count(db, "SELECT count(*) c FROM orders WHERE op='op-k2'");
  let workCalls = 0;
  const again = commitOnce(db, { scope: SCOPE, id: 'op-k2', fingerprint: 'fp-k2' }, () => { workCalls++; return business(db, 'op-k2', 'second'); });
  const third = commitOnce(db, { scope: SCOPE, id: 'op-k2', fingerprint: 'fp-k2' }, () => { workCalls++; return business(db, 'op-k2', 'third'); });
  const conflict = commitOnce(db, { scope: SCOPE, id: 'op-k2', fingerprint: 'fp-OTHER' }, () => { workCalls++; return business(db, 'op-k2', 'conflict'); });
  out.killAfterCommit = {
    childSignal: r.signal, childStdout: r.stdout, ordersBefore,
    resubmit: again, duplicate: third.status, conflict, workCalls,
    ordersAfter: count(db, "SELECT count(*) c FROM orders WHERE op='op-k2'"),
  };
  // 业务回调抛错：凭据和业务写入一起撤销，可用同一标识重提
  try { commitOnce(db, { scope: SCOPE, id: 'op-err', fingerprint: 'f' }, () => { business(db, 'op-err', 'x'); throw new Error('business failed'); }); } catch (e) { out.workThrows = { message: e.message }; }
  out.workThrows.orders = count(db, "SELECT count(*) c FROM orders WHERE op='op-err'");
  out.workThrows.retry = commitOnce(db, { scope: SCOPE, id: 'op-err', fingerprint: 'f' }, () => business(db, 'op-err', 'y')).status;
  // 嵌套：在外层事务里调用，外层回滚则凭据一起消失
  try { atomic(db, () => { commitOnce(db, { scope: SCOPE, id: 'op-nested', fingerprint: 'f' }, () => business(db, 'op-nested', 'x')); throw new Error('outer failed'); }); } catch {}
  out.nestedOuterRollback = { receipts: count(db, "SELECT count(*) c FROM foundation_operation_receipt WHERE operation_id='op-nested'"), orders: count(db, "SELECT count(*) c FROM orders WHERE op='op-nested'") };
  db.close();
}

// 5. 多进程竞争：同指纹
async function race(fpMode, procs, keys, env) {
  reset();
  const startAt = Date.now() + 400;
  const results = await Promise.all(Array.from({ length: procs }, (_, i) => runChild(['race', `p${i}`, String(keys), fpMode, String(startAt)], env)));
  const tallies = results.map((r) => JSON.parse(r.stdout || '{}'));
  const db = openDatabase(dbFile);
  const sum = (k) => tallies.reduce((s, t) => s + (t[k] ?? 0), 0);
  const res = {
    procs, keys, applied: sum('applied'), replayed: sum('replayed'), conflict: sum('conflict'), busy: sum('busy'), other: sum('other'),
    lastOther: tallies.map((t) => t.lastOther).filter(Boolean)[0],
    keysWithMoreThanOneOrder: count(db, 'SELECT count(*) c FROM (SELECT op FROM orders GROUP BY op HAVING count(*) > 1)'),
    receipts: count(db, 'SELECT count(*) c FROM foundation_operation_receipt'),
  };
  db.close();
  return res;
}
out.raceSameFingerprint = await race('same', 4, 60);
out.raceDifferentFingerprint = await race('diff', 4, 60);
out.raceShortTimeout = await race('same', 4, 60, { TIMEOUT_MS: '0' });

// 6. 反例：DEFERRED 先读后写
{
  reset();
  const startAt = Date.now() + 400;
  const results = await Promise.all(Array.from({ length: 4 }, (_, i) => runChild(['race-deferred', `p${i}`, '60', String(startAt)])));
  const tallies = results.map((r) => JSON.parse(r.stdout || '{}'));
  const db = openDatabase(dbFile);
  out.raceDeferredCounterexample = {
    tallies,
    keysWithMoreThanOneOrder: count(db, 'SELECT count(*) c FROM (SELECT op FROM orders GROUP BY op HAVING count(*) > 1)'),
  };
  db.close();
}

// 7. 清理：按时间分批删除；删除后同一标识会被当作首次
{
  reset();
  const db = openDatabase(dbFile);
  for (let i = 0; i < 5; i++) commitOnce(db, { scope: SCOPE, id: `old-${i}`, fingerprint: 'f' }, () => business(db, `old-${i}`, 'x'), { now: () => 1000 + i });
  commitOnce(db, { scope: SCOPE, id: 'fresh', fingerprint: 'f' }, () => business(db, 'fresh', 'x'), { now: () => 9000 });
  const pruned = [pruneReceipts(db, { scope: SCOPE, olderThanMs: 5000, limit: 3 }), pruneReceipts(db, { scope: SCOPE, olderThanMs: 5000, limit: 3 })];
  const afterPrune = commitOnce(db, { scope: SCOPE, id: 'old-0', fingerprint: 'f' }, () => business(db, 'old-0', 'again'));
  out.prune = { pruned, left: count(db, 'SELECT count(*) c FROM foundation_operation_receipt'), afterPruneStatus: afterPrune.status, ordersForOld0: count(db, "SELECT count(*) c FROM orders WHERE op='old-0'") };
  db.close();
}

console.log(JSON.stringify(out, null, 1));

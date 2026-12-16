// 对照 node:sqlite 与 better-sqlite3 的基础行为差异。
// 用法：node 01-api-diff.mjs [better-sqlite3 包目录，可省略]
// 数据库放在 PROBE_DIR（缺省为新建的系统临时目录）。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

const here = process.env.PROBE_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-probe-'));
process.env.PROBE_DIR = here;
const tmp = (n) => path.join(here, `tmp-01-${n}`);
const out = {};
const rec = (k, f) => {
  try { out[k] = f(); } catch (e) { out[k] = { threw: describe(e) }; }
};
function describe(e) {
  return { name: e?.constructor?.name, code: e?.code, errcode: e?.errcode, errstr: e?.errstr, message: e?.message };
}
for (const f of fs.readdirSync(here)) if (f.startsWith('tmp-01-')) fs.rmSync(path.join(here, f), { force: true });

let BS3 = null;
const bs3Dir = process.argv[2];
if (bs3Dir) BS3 = createRequire(path.join(bs3Dir, 'package.json'))(bs3Dir);

const n = new DatabaseSync(':memory:');
n.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT UNIQUE, b BLOB)');

// run 返回值与大整数
rec('node.run', () => n.prepare('INSERT INTO t(v,b) VALUES (?,?)').run('a', Buffer.from([1, 2])));
rec('node.runTypes', () => {
  const r = n.prepare('INSERT INTO t(id,v) VALUES (?,?)').run(2 ** 53 + 10, 'big');
  return { changes: typeof r.changes, lastInsertRowid: typeof r.lastInsertRowid, value: String(r.lastInsertRowid) };
});
rec('node.bigRead.default', () => { try { return n.prepare('SELECT id FROM t WHERE v=?').get('big'); } catch (e) { return { threw: describe(e) }; } });
rec('node.bigRead.readBigInts', () => {
  const s = n.prepare('SELECT id FROM t WHERE v=?'); s.setReadBigInts(true); return String(s.get('big').id) + ' ' + typeof s.get('big').id;
});
rec('node.countType', () => typeof n.prepare('SELECT COUNT(*) c FROM t').get().c);
rec('node.bindBigInt', () => n.prepare('SELECT ? + 1 AS x').get(10n));
rec('node.blobType', () => { const r = n.prepare('SELECT b FROM t WHERE v=?').get('a'); return { ctor: r.b.constructor.name, proto: Object.getPrototypeOf(r) }; });
rec('node.bindBoolean', () => n.prepare('SELECT ? AS x').get(true));
rec('node.bindUndefined', () => n.prepare('SELECT ? AS x').get(undefined));
rec('node.namedParams', () => n.prepare('SELECT :a AS x').get({ a: 1 }));
rec('node.raw/setReturnArrays', () => { const s = n.prepare('SELECT id, v FROM t ORDER BY id'); s.setReturnArrays(true); return s.all().map(String); });
rec('node.pluck', () => typeof n.prepare('SELECT 1').pluck);
rec('node.iterate', () => [...n.prepare('SELECT v FROM t ORDER BY id').iterate()].map((r) => r.v));
rec('node.columns', () => n.prepare('SELECT id, v AS vv FROM t').columns().map((c) => c.name));
rec('node.getMissing', () => n.prepare('SELECT 1 FROM t WHERE 0').get());
rec('node.pragmaViaGet', () => n.prepare('PRAGMA journal_mode').get());
rec('node.pragmaData_version', () => n.prepare('PRAGMA data_version').get());
rec('node.isTransaction/isOpen', () => ({ isTransaction: n.isTransaction, isOpen: n.isOpen }));
rec('node.function', () => { n.function('twice', (x) => x * 2); return n.prepare('SELECT twice(21) x').get(); });
rec('node.fts5', () => { n.exec("CREATE VIRTUAL TABLE f USING fts5(body); INSERT INTO f VALUES ('hello world')"); return n.prepare("SELECT count(*) c FROM f WHERE f MATCH 'hello'").get(); });
rec('node.loadExtensionDefault', () => { n.loadExtension('/nonexistent'); });
rec('node.limits', () => n.limits ? { variableNumber: n.limits.variableNumber } : 'none');
rec('node.execMulti', () => { n.exec('CREATE TABLE m(x); INSERT INTO m VALUES (1); INSERT INTO m VALUES (2);'); return n.prepare('SELECT count(*) c FROM m').get(); });

// 打开选项
rec('node.readOnlyMissing', () => { new DatabaseSync(tmp('missing.db'), { readOnly: true }); });
rec('node.readOnlyMissing.created', () => fs.existsSync(tmp('missing.db')));
rec('node.openDefaults', () => {
  const d = new DatabaseSync(tmp('defaults.db'));
  const r = {
    foreign_keys: d.prepare('PRAGMA foreign_keys').get(),
    busy_timeout: d.prepare('PRAGMA busy_timeout').get(),
    journal_mode: d.prepare('PRAGMA journal_mode').get(),
  };
  d.close();
  return r;
});
rec('node.openTimeoutOption', () => {
  const d = new DatabaseSync(tmp('defaults.db'), { timeout: 1234, enableForeignKeyConstraints: true });
  const r = d.prepare('PRAGMA busy_timeout').get(); d.close(); return r;
});
rec('node.writeReadOnly', () => {
  const d = new DatabaseSync(tmp('defaults.db'), { readOnly: true });
  try { d.exec('CREATE TABLE x(y)'); } finally { d.close(); }
});

// 关闭后使用
rec('node.afterClose', () => {
  const d = new DatabaseSync(':memory:'); const s = d.prepare('SELECT 1 x'); d.close();
  const r = {};
  try { s.get(); r.stmt = 'ok'; } catch (e) { r.stmt = describe(e); }
  try { d.prepare('SELECT 1'); r.prepare = 'ok'; } catch (e) { r.prepare = describe(e); }
  try { d.close(); r.doubleClose = 'ok'; } catch (e) { r.doubleClose = describe(e); }
  r.isOpen = d.isOpen;
  return r;
});

// 迭代器未读完时写入
rec('node.iterateThenWrite', () => {
  const d = new DatabaseSync(':memory:');
  d.exec('CREATE TABLE q(x); INSERT INTO q VALUES (1),(2),(3)');
  const it = d.prepare('SELECT x FROM q ORDER BY x').iterate();
  const first = it.next().value.x;
  const r = { first };
  try { d.prepare('INSERT INTO q VALUES (4)').run(); r.writeDuringIter = 'ok'; } catch (e) { r.writeDuringIter = describe(e); }
  try { r.rest = [...it].map((x) => x.x); } catch (e) { r.rest = describe(e); }
  // 同一语句在迭代未完成时再次执行
  const s = d.prepare('SELECT x FROM q ORDER BY x');
  const it2 = s.iterate(); it2.next();
  try { r.sameStmtAll = s.all().length; } catch (e) { r.sameStmtAll = describe(e); }
  try { r.it2After = [...it2].length; } catch (e) { r.it2After = describe(e); }
  // 迭代中途 close 数据库
  const it3 = d.prepare('SELECT x FROM q').iterate(); it3.next();
  try { d.close(); r.closeDuringIter = 'ok'; } catch (e) { r.closeDuringIter = describe(e); }
  try { it3.next(); r.iterAfterClose = 'ok'; } catch (e) { r.iterAfterClose = describe(e); }
  return r;
});

// 错误形态
rec('node.errors', () => {
  const r = {};
  try { n.prepare('INSERT INTO t(v) VALUES (?)').run('a'); } catch (e) { r.unique = describe(e); }
  try { n.prepare('SELEC 1'); } catch (e) { r.syntax = describe(e); }
  try { n.exec('CREATE TABLE p(id PRIMARY KEY); CREATE TABLE c(p REFERENCES p(id)); PRAGMA foreign_keys=ON; INSERT INTO c VALUES (9)'); } catch (e) { r.fk = describe(e); }
  try { n.prepare('SELECT ?').get({}); } catch (e) { r.bindBad = describe(e); }
  return r;
});

// backup
rec('node.backup', () => {
  const d = new DatabaseSync(tmp('src.db')); d.exec('CREATE TABLE z(x); INSERT INTO z VALUES (1)');
  const p = backup(d, tmp('bak.db'));
  return p.then((pages) => { d.close(); const b = new DatabaseSync(tmp('bak.db'), { readOnly: true }); const c = b.prepare('SELECT count(*) c FROM z').get(); b.close(); return { pages, c }; });
});

if (BS3) {
  const b = new BS3(':memory:');
  b.exec('CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT UNIQUE, b BLOB)');
  rec('bs3.run', () => b.prepare('INSERT INTO t(v,b) VALUES (?,?)').run('a', Buffer.from([1, 2])));
  rec('bs3.runTypes', () => { const r = b.prepare('INSERT INTO t(id,v) VALUES (?,?)').run(BigInt(2 ** 53) + 10n, 'big'); return { changes: typeof r.changes, lastInsertRowid: typeof r.lastInsertRowid, value: String(r.lastInsertRowid) }; });
  rec('bs3.bigRead.default', () => { try { return String(b.prepare('SELECT id FROM t WHERE v=?').get('big').id); } catch (e) { return { threw: describe(e) }; } });
  rec('bs3.blobType', () => b.prepare('SELECT b FROM t WHERE v=?').get('a').b.constructor.name);
  rec('bs3.bindBoolean', () => b.prepare('SELECT ? AS x').get(true));
  rec('bs3.getMissing', () => b.prepare('SELECT 1 FROM t WHERE 0').get());
  rec('bs3.errors', () => {
    const r = {};
    try { b.prepare('INSERT INTO t(v) VALUES (?)').run('a'); } catch (e) { r.unique = describe(e); }
    try { b.prepare('SELEC 1'); } catch (e) { r.syntax = describe(e); }
    return r;
  });
  rec('bs3.openDefaults', () => { const d = new BS3(tmp('bs3.db')); const r = { busy_timeout: d.pragma('busy_timeout', { simple: true }), foreign_keys: d.pragma('foreign_keys', { simple: true }) }; d.close(); return r; });
  rec('bs3.readOnlyMissing', () => { new BS3(tmp('missing2.db'), { readonly: true, fileMustExist: true }); });
  rec('bs3.iterateThenWrite', () => {
    const d = new BS3(':memory:'); d.exec('CREATE TABLE q(x); INSERT INTO q VALUES (1),(2),(3)');
    const it = d.prepare('SELECT x FROM q').iterate(); it.next();
    try { d.prepare('INSERT INTO q VALUES (4)').run(); return 'ok'; } catch (e) { return describe(e); }
  });
  rec('bs3.afterClose', () => { const d = new BS3(':memory:'); const s = d.prepare('SELECT 1 x'); d.close(); try { s.get(); return 'ok'; } catch (e) { return describe(e); } });
}

for (const [k, v] of Object.entries(out)) if (v && typeof v.then === 'function') out[k] = await v.catch((e) => ({ threw: describe(e) }));
console.log(JSON.stringify(out, (k, v) => (typeof v === 'bigint' ? `${v}n` : v), 1));

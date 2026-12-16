// FTS5 探测：预分词词元、表形态、查询转义、过滤先于截断、同事务与过期发现。
// 用法：node fts-probe.mjs   （数据库放在 PROBE_DIR，缺省为新建的系统临时目录）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = process.env.PROBE_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'fts-probe-'));
const out = {};
const d = (e) => ({ errcode: e?.errcode, message: String(e?.message).slice(0, 120) });
const rec = (k, fn) => { try { out[k] = fn(); } catch (e) { out[k] = { threw: d(e) }; } };

// 词元转 MATCH：每个词元加双引号，内部双引号加倍；空列表不发 MATCH
const quote = (t) => `"${t.replaceAll('"', '""')}"`;
const anyOf = (tokens) => tokens.map(quote).join(' OR ');

const db = new DatabaseSync(':memory:');

// 1. 分词器是否保留 Core 预分好的词元
for (const tk of ['unicode61', "unicode61 remove_diacritics 0", 'ascii']) {
  rec(`tokenizer.${tk}`, () => {
    db.exec('DROP TABLE IF EXISTS v; DROP TABLE IF EXISTS t');
    db.exec(`CREATE VIRTUAL TABLE t USING fts5(body, tokenize = '${tk}')`);
    db.exec("CREATE VIRTUAL TABLE v USING fts5vocab(t, 'row')");
    db.prepare('INSERT INTO t(body) VALUES (?)').run('网络 络请 网络请求 url session urlsession café Ünïcode');
    return db.prepare('SELECT term FROM v ORDER BY term').all().map((r) => r.term).join(' ');
  });
}

// 2. 查询转义
db.exec('DROP TABLE IF EXISTS t; CREATE VIRTUAL TABLE t USING fts5(body)');
db.prepare('INSERT INTO t(body) VALUES (?)').run('near and or not 网络 a-b');
for (const [name, expr] of [
  ['raw NEAR', 'NEAR'], ['raw a-b', 'a-b'], ['raw star', 'net*'], ['raw colon', 'body:网络'], ['raw quote', 'say "hi'],
  ['empty', ''], ['quoted NEAR', quote('NEAR')], ['quoted with quote', quote('say "hi')], ['quoted list', anyOf(['and', '网络', 'x"y'])],
]) rec(`match.${name}`, () => db.prepare('SELECT count(*) c FROM t WHERE t MATCH ?').get(expr).c);

// 3. 三种表形态：普通、外部内容、无内容可删除
function shapes() {
  const r = {};
  db.exec(`
    CREATE TABLE doc(id INTEGER PRIMARY KEY, doc_id TEXT UNIQUE NOT NULL, revision TEXT NOT NULL, scope TEXT NOT NULL, title TEXT, body TEXT);
    CREATE VIRTUAL TABLE f_ext USING fts5(title, body, content='doc', content_rowid='id');
    CREATE VIRTUAL TABLE f_cl USING fts5(title, body, content='', contentless_delete=1);
    CREATE VIRTUAL TABLE f_cl_nodel USING fts5(title, body, content='');`);
  db.prepare("INSERT INTO doc VALUES (1,'r1','v1','a','网络 请求','old words')").run();
  db.exec("INSERT INTO f_ext(rowid,title,body) SELECT id,title,body FROM doc");
  db.exec("INSERT INTO f_cl(rowid,title,body) SELECT id,title,body FROM doc");
  db.exec("INSERT INTO f_cl_nodel(rowid,title,body) SELECT id,title,body FROM doc");
  // 主表更新但没有同步外部内容索引
  db.prepare("UPDATE doc SET body='new words', revision='v2' WHERE id=1").run();
  r.extStaleOld = db.prepare("SELECT count(*) c FROM f_ext WHERE f_ext MATCH 'old'").get().c;
  r.extStaleNew = db.prepare("SELECT count(*) c FROM f_ext WHERE f_ext MATCH 'new'").get().c;
  r.extStaleReturnedBody = db.prepare("SELECT body FROM f_ext WHERE f_ext MATCH 'old'").get()?.body;
  try { db.exec("INSERT INTO f_ext(f_ext, rank) VALUES ('integrity-check', 1)"); r.extIntegrity = 'ok'; } catch (e) { r.extIntegrity = d(e); }
  db.exec("INSERT INTO f_ext(f_ext) VALUES ('rebuild')");
  r.extAfterRebuild = db.prepare("SELECT count(*) c FROM f_ext WHERE f_ext MATCH 'new'").get().c;
  // 无内容表：按 rowid 删除再插入
  try { db.prepare('DELETE FROM f_cl WHERE rowid=1').run(); db.prepare("INSERT INTO f_cl(rowid,title,body) VALUES (1,'网络 请求','new words')").run(); r.clReplace = db.prepare("SELECT count(*) c FROM f_cl WHERE f_cl MATCH 'old'").get().c + '/' + db.prepare("SELECT count(*) c FROM f_cl WHERE f_cl MATCH 'new'").get().c; } catch (e) { r.clReplace = d(e); }
  try { db.prepare('DELETE FROM f_cl_nodel WHERE rowid=1').run(); r.clNoDelete = 'ok'; } catch (e) { r.clNoDelete = d(e); }
  r.clSelectColumn = db.prepare("SELECT title FROM f_cl WHERE f_cl MATCH 'new'").get()?.title ?? null;
  try { r.clIntegrity = (db.exec("INSERT INTO f_cl(f_cl, rank) VALUES ('integrity-check', 1)"), 'ok'); } catch (e) { r.clIntegrity = d(e); }
  try { r.clHighlight = db.prepare("SELECT highlight(f_cl,1,'[',']') h FROM f_cl WHERE f_cl MATCH 'new'").get().h; } catch (e) { r.clHighlight = d(e); }
  r.bm25 = db.prepare("SELECT bm25(f_cl, 2.0, 1.0) s FROM f_cl WHERE f_cl MATCH 'new'").get().s;
  return r;
}
rec('shapes', shapes);

// 4. 过滤先于截断（20,000 篇，目标范围只占 1%，且分数较低）
rec('filterBeforeTruncate', () => {
  const f = path.join(dir, 'fts-scale.db');
  for (const s of ['', '-wal', '-shm']) fs.rmSync(f + s, { force: true });
  const s = new DatabaseSync(f);
  s.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE doc(id INTEGER PRIMARY KEY, doc_id TEXT UNIQUE NOT NULL, revision TEXT NOT NULL, scope TEXT NOT NULL, lifecycle TEXT NOT NULL);
    CREATE INDEX doc_scope ON doc(scope, lifecycle);
    CREATE VIRTUAL TABLE fx USING fts5(title, body, content='', contentless_delete=1);`);
  const insDoc = s.prepare('INSERT INTO doc VALUES (?,?,?,?,?)');
  const insF = s.prepare('INSERT INTO fx(rowid,title,body) VALUES (?,?,?)');
  let t = performance.now();
  s.exec('BEGIN');
  for (let i = 1; i <= 20000; i++) {
    const inScope = i % 100 === 0;
    insDoc.run(i, `r${i}`, 'v1', inScope ? 'target' : 'other', i % 10 === 3 ? 'deprecated' : 'active');
    // 范围外文档把 cache 重复多次，分数更高
    insF.run(i, inScope ? 'cache' : 'cache cache cache', `filler${i % 37} 网络 请求 body text`);
  }
  s.exec('COMMIT');
  const buildMs = Math.round(performance.now() - t);
  const q = anyOf(['cache']);
  t = performance.now();
  const joined = s.prepare(`SELECT d.doc_id, bm25(fx) score FROM fx JOIN doc d ON d.id = fx.rowid
      WHERE fx MATCH ? AND d.scope = ? AND d.lifecycle = 'active' ORDER BY score LIMIT 10`).all(q, 'target');
  const joinedMs = +(performance.now() - t).toFixed(2);
  t = performance.now();
  const naive = s.prepare('SELECT rowid, bm25(fx) score FROM fx WHERE fx MATCH ? ORDER BY score LIMIT 50').all(q)
    .filter((r) => s.prepare('SELECT scope, lifecycle FROM doc WHERE id=?').get(r.rowid).scope === 'target').slice(0, 10);
  const naiveMs = +(performance.now() - t).toFixed(2);
  // 用子查询先取范围内 rowid 再 MATCH（范围很小时）
  t = performance.now();
  const scoped = s.prepare(`SELECT d.doc_id, bm25(fx) score FROM fx JOIN doc d ON d.id = fx.rowid
      WHERE fx MATCH ? AND fx.rowid IN (SELECT id FROM doc WHERE scope = ? AND lifecycle='active') ORDER BY score LIMIT 10`).all(q, 'target');
  const scopedMs = +(performance.now() - t).toFixed(2);
  const plan = s.prepare(`EXPLAIN QUERY PLAN SELECT d.doc_id FROM fx JOIN doc d ON d.id = fx.rowid WHERE fx MATCH ? AND d.scope = ? ORDER BY bm25(fx) LIMIT 10`).all(q, 'target').map((r) => r.detail);
  const size = fs.statSync(f).size + (fs.existsSync(f + '-wal') ? fs.statSync(f + '-wal').size : 0);
  s.close();
  return { buildMs, joined: joined.length, joinedMs, naiveTop50ThenFilter: naive.length, naiveMs, scoped: scoped.length, scopedMs, plan, bytes: size };
});

// 5. 同事务与过期发现
rec('sameTxAndStaleness', () => {
  const s = new DatabaseSync(':memory:');
  s.exec(`CREATE TABLE doc(id INTEGER PRIMARY KEY, doc_id TEXT UNIQUE, revision TEXT, scope TEXT);
    CREATE TABLE fts_meta(key TEXT PRIMARY KEY, value TEXT);
    CREATE VIRTUAL TABLE fx USING fts5(body, content='', contentless_delete=1);
    CREATE TABLE source(id TEXT PRIMARY KEY, revision TEXT);`);
  s.exec("INSERT INTO fts_meta VALUES ('tokenizer_version','core-tok-1')");
  s.exec('BEGIN IMMEDIATE');
  s.prepare("INSERT INTO source VALUES ('r1','v1')").run();
  s.prepare("INSERT INTO doc VALUES (1,'r1','v1','a')").run();
  s.prepare("INSERT INTO fx(rowid, body) VALUES (1, 'alpha')").run();
  s.exec('ROLLBACK');
  const afterRollback = { source: s.prepare('SELECT count(*) c FROM source').get().c, doc: s.prepare('SELECT count(*) c FROM doc').get().c, fts: s.prepare("SELECT count(*) c FROM fx WHERE fx MATCH 'alpha'").get().c };
  // 源表前进而索引没跟上：修订不一致和缺失都能用一条查询发现
  s.exec("INSERT INTO source VALUES ('r1','v2'),('r2','v1'); INSERT INTO doc VALUES (1,'r1','v1','a'), (3,'gone','v1','a'); INSERT INTO fx(rowid, body) VALUES (1,'alpha'), (3,'beta')");
  const stale = s.prepare(`SELECT 'stale' k, s.id FROM source s JOIN doc d ON d.doc_id = s.id WHERE d.revision <> s.revision
     UNION ALL SELECT 'missing', s.id FROM source s LEFT JOIN doc d ON d.doc_id = s.id WHERE d.doc_id IS NULL
     UNION ALL SELECT 'orphan', d.doc_id FROM doc d LEFT JOIN source s ON s.id = d.doc_id WHERE s.id IS NULL`).all().map((r) => `${r.k}:${r.id}`);
  return { afterRollback, stale };
});

console.log(JSON.stringify(out, null, 1));

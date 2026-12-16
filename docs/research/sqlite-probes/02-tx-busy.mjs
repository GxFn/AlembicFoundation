// 事务、保存点、抛错后的连接状态、busy 超时、data_version。
// 用法：node 02-tx-busy.mjs   （数据库放在 PROBE_DIR，缺省为新建的系统临时目录）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const here = process.env.PROBE_DIR ?? fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-probe-'));
process.env.PROBE_DIR = here;
const file = path.join(here, 'tmp-02.db');
for (const s of ['', '-wal', '-shm']) fs.rmSync(file + s, { force: true });
const d = (e) => ({ code: e?.code, errcode: e?.errcode, message: e?.message });
const out = {};

const a = new DatabaseSync(file, { timeout: 0 });
a.exec('PRAGMA journal_mode=WAL; CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT UNIQUE)');

// 1. 显式事务中语句失败：事务仍然打开，前面的写入仍在
a.exec('BEGIN');
a.prepare('INSERT INTO t(v) VALUES (?)').run('x');
try { a.prepare('INSERT INTO t(v) VALUES (?)').run('x'); } catch (e) { out.stmtErrInTx = d(e); }
out.afterStmtErr = { isTransaction: a.isTransaction, rows: a.prepare('SELECT count(*) c FROM t').get().c };
a.exec('ROLLBACK');

// 2. 触发器 RAISE(ROLLBACK) 让 SQLite 自行结束事务
a.exec("CREATE TRIGGER tr BEFORE INSERT ON t WHEN NEW.v='boom' BEGIN SELECT RAISE(ROLLBACK, 'boom'); END");
a.exec('BEGIN');
a.prepare('INSERT INTO t(v) VALUES (?)').run('y');
try { a.prepare('INSERT INTO t(v) VALUES (?)').run('boom'); } catch (e) { out.raiseRollback = d(e); }
out.afterRaiseRollback = { isTransaction: a.isTransaction, rows: a.prepare('SELECT count(*) c FROM t').get().c };
try { a.exec('ROLLBACK'); out.rollbackAfterAuto = 'ok'; } catch (e) { out.rollbackAfterAuto = d(e); }
a.exec('DROP TRIGGER tr');

// 3. 保存点嵌套：内层回滚、外层提交；外层回滚撤销已释放的内层
a.exec('BEGIN IMMEDIATE');
a.prepare('INSERT INTO t(v) VALUES (?)').run('outer1');
a.exec('SAVEPOINT s1');
a.prepare('INSERT INTO t(v) VALUES (?)').run('inner-rolled');
a.exec('SAVEPOINT s2');
a.prepare('INSERT INTO t(v) VALUES (?)').run('inner2-released');
a.exec('RELEASE s2');
a.exec('ROLLBACK TO s1; RELEASE s1');
a.prepare('INSERT INTO t(v) VALUES (?)').run('outer2');
a.exec('COMMIT');
out.savepointCommit = a.prepare("SELECT v FROM t WHERE v LIKE 'outer%' OR v LIKE 'inner%' ORDER BY id").all().map((r) => r.v);
a.exec('BEGIN');
a.exec('SAVEPOINT s1'); a.prepare('INSERT INTO t(v) VALUES (?)').run('released-then-outer-rollback'); a.exec('RELEASE s1');
a.exec('ROLLBACK');
out.outerRollbackUndoesReleased = a.prepare("SELECT count(*) c FROM t WHERE v='released-then-outer-rollback'").get().c === 0;
// 无外层事务时 SAVEPOINT 自己开启事务
a.exec('SAVEPOINT lone'); out.loneSavepointIsTx = a.isTransaction; a.exec('RELEASE lone'); out.loneReleased = !a.isTransaction;

// 4. busy：同进程两个连接
const b = new DatabaseSync(file, { timeout: 150 });
a.exec('BEGIN IMMEDIATE');
let t0 = performance.now();
try { b.exec('BEGIN IMMEDIATE'); out.busyBegin = 'acquired?!'; } catch (e) { out.busyBegin = { ...d(e), waitedMs: Math.round(performance.now() - t0), bIsTransaction: b.isTransaction }; }
t0 = performance.now();
try { b.prepare('INSERT INTO t(v) VALUES (?)').run('b-autocommit'); out.busyAutocommit = 'ok'; } catch (e) { out.busyAutocommit = { ...d(e), waitedMs: Math.round(performance.now() - t0) }; }
// 读取在 WAL 下不阻塞
out.readerDuringWrite = b.prepare('SELECT count(*) c FROM t').get().c;
// deferred 事务读后升级写：带等待也立即得到 BUSY_SNAPSHOT 类错误
a.exec('COMMIT');
b.exec('BEGIN'); b.prepare('SELECT count(*) c FROM t').get();
a.prepare('INSERT INTO t(v) VALUES (?)').run('a-after-b-read');
t0 = performance.now();
try { b.prepare('INSERT INTO t(v) VALUES (?)').run('b-upgrade'); out.deferredUpgrade = 'ok'; } catch (e) { out.deferredUpgrade = { ...d(e), waitedMs: Math.round(performance.now() - t0), bIsTransaction: b.isTransaction }; }
if (b.isTransaction) b.exec('ROLLBACK');

// 5. data_version：本连接提交不变，其他连接提交递增
const dv = (db) => db.prepare('PRAGMA data_version').get().data_version;
const before = { a: dv(a), b: dv(b) };
a.prepare('INSERT INTO t(v) VALUES (?)').run('dv');
out.dataVersion = { before, after: { a: dv(a), b: dv(b) } };

// 6. run 的 BigInt：按次切换 readBigInts 不影响该语句后续读取
a.exec('CREATE TABLE big(id INTEGER PRIMARY KEY, v)');
const s = a.prepare('INSERT INTO big(id, v) VALUES (?, ?)');
s.setReadBigInts(true); const r = s.run(2n ** 60n, 'huge'); s.setReadBigInts(false);
out.toggledRun = { changes: typeof r.changes, rowid: `${r.lastInsertRowid}` };
// 表中已有大 rowid 后，普通 run 自动分配的 rowid 也超界：写入已发生但 run 抛错
try { a.prepare('INSERT INTO big(v) VALUES (?)').run('next'); out.nextAutoRowid = 'ok'; } catch (e) { out.nextAutoRowid = { ...d(e), rowLanded: a.prepare("SELECT count(*) c FROM big WHERE v='next'").get().c }; }

// 7. 同步回调里 await：事务在 await 之前已提交/仍打开的状态
const fakeAsync = async () => { a.exec('BEGIN'); a.prepare('INSERT INTO t(v) VALUES (?)').run('async1'); await null; return a.isTransaction; };
out.asyncLeavesTxOpen = await fakeAsync();
a.exec('ROLLBACK');

// 8. COMMIT 失败（有活动语句时 COMMIT 不受影响，但 ROLLBACK 会让迭代器失效）
a.exec('BEGIN');
const it = a.prepare('SELECT v FROM t').iterate(); it.next();
try { a.exec('COMMIT'); out.commitWithOpenIterator = 'ok'; } catch (e) { out.commitWithOpenIterator = d(e); }
try { it.next(); out.iterAfterCommit = 'ok'; } catch (e) { out.iterAfterCommit = d(e); }
try { a.exec('ROLLBACK'); } catch {}

a.close(); b.close();
console.log(JSON.stringify(out, null, 1));

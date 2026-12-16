// 原型：同步事务、保存点嵌套、按操作标识只执行一次。不是正式实现。
import { DatabaseSync } from 'node:sqlite';

const SQLITE_BUSY = 5;

export function openDatabase(file, { timeoutMs = 3000, readOnly = false } = {}) {
  const db = new DatabaseSync(file, { timeout: timeoutMs, readOnly });
  if (!readOnly) db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON');
  return db;
}

export function isBusy(error) {
  return typeof error?.errcode === 'number' && (error.errcode & 0xff) === SQLITE_BUSY;
}

// effect 标记：none 表示本次事务没有留下任何写入；possible 表示 COMMIT 本身失败，结果需核对。
class TxError extends Error {
  constructor(effect, cause) {
    super(`transaction failed (effect=${effect})`, { cause });
    this.effect = effect;
  }
}

let seq = 0;
export function atomic(db, work) {
  if (typeof work !== 'function' || work.constructor.name === 'AsyncFunction') {
    throw new TypeError('atomic() 只接受同步回调');
  }
  if (db.isTransaction) {
    const name = `fx_sp_${++seq}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const result = work();
      if (result && typeof result.then === 'function') throw new TypeError('回调返回了 Promise');
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      // 若 SQLite 已自行结束外层事务（如 RAISE(ROLLBACK)），保存点也不存在了。
      if (db.isTransaction) db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw error;
    }
  }
  try {
    db.exec('BEGIN IMMEDIATE');
  } catch (error) {
    throw new TxError('none', error); // 未取得写锁，什么也没做
  }
  let result;
  try {
    result = work();
    if (result && typeof result.then === 'function') throw new TypeError('回调返回了 Promise');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  try {
    db.exec('COMMIT');
  } catch (error) {
    const stillOpen = db.isTransaction;
    if (stillOpen) db.exec('ROLLBACK');
    throw new TxError(stillOpen ? 'none' : 'possible', error);
  }
  return result;
}

export const RECEIPT_DDL = `
CREATE TABLE IF NOT EXISTS foundation_operation_receipt (
  scope        TEXT    NOT NULL,
  operation_id TEXT    NOT NULL,
  fingerprint  TEXT    NOT NULL,
  result       TEXT,
  committed_at INTEGER NOT NULL,
  PRIMARY KEY (scope, operation_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS foundation_operation_receipt_age
  ON foundation_operation_receipt (scope, committed_at);`;

export function ensureReceipts(db) {
  db.exec(RECEIPT_DDL);
}

export function commitOnce(db, op, work, { now = Date.now } = {}) {
  const { scope, id, fingerprint } = op;
  return atomic(db, () => {
    const row = db
      .prepare('SELECT fingerprint, result FROM foundation_operation_receipt WHERE scope = ? AND operation_id = ?')
      .get(scope, id);
    if (row) {
      if (row.fingerprint !== fingerprint) return { status: 'conflict', storedFingerprint: row.fingerprint };
      return { status: 'replayed', result: row.result === null ? undefined : JSON.parse(row.result) };
    }
    const result = work();
    if (result && typeof result.then === 'function') throw new TypeError('回调返回了 Promise');
    db.prepare(
      'INSERT INTO foundation_operation_receipt (scope, operation_id, fingerprint, result, committed_at) VALUES (?, ?, ?, ?, ?)'
    ).run(scope, id, fingerprint, result === undefined ? null : JSON.stringify(result), now());
    return { status: 'applied', result };
  });
}

export function pruneReceipts(db, { scope, olderThanMs, limit = 1000 }) {
  // 分批删除，避免长时间持有写锁。
  return atomic(db, () =>
    Number(
      db
        .prepare(
          `DELETE FROM foundation_operation_receipt WHERE (scope, operation_id) IN (
             SELECT scope, operation_id FROM foundation_operation_receipt
             WHERE scope = ? AND committed_at < ? ORDER BY committed_at LIMIT ?)`
        )
        .run(scope, olderThanMs, limit).changes
    )
  );
}

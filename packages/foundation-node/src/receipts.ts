import type { SqliteConnection } from './sqlite.js';

// ONCE-2：返回值经 JSON 保存与还原，类型上限定为 JSON 值。
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue | undefined };
export interface OperationKey {
  scope: string;
  id: string;
  fingerprint: string;
}
export type OnceResult<T> =
  | { status: 'applied'; result: T }
  | { status: 'replayed'; result: T }
  | { status: 'conflict' };

// 表名与列归 Foundation，scope、id、fingerprint 的含义归 Core。
const TABLE = `CREATE TABLE IF NOT EXISTS foundation_operation_receipt (
  scope TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result TEXT,
  committed_at INTEGER NOT NULL,
  PRIMARY KEY (scope, operation_id)
) STRICT, WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS foundation_operation_receipt_age
  ON foundation_operation_receipt (scope, committed_at);`;

const restore = (json: string | null) => (json === null ? undefined : JSON.parse(json));

export function createReceipts(connection: SqliteConnection): {
  commitOnce<T extends JsonValue | undefined>(key: OperationKey, work: () => T): OnceResult<T>;
  prune(options: { scope: string; committedBefore: number; limit: number }): number;
} {
  connection.atomic(() => connection.exec(TABLE));
  return {
    // 先查凭据、再执行、再写凭据，全在一个 atomic 里：写锁保证 ONCE-6，事务保证 ONCE-1、ONCE-4。
    commitOnce<T extends JsonValue | undefined>(
      { scope, id, fingerprint }: OperationKey,
      work: () => T
    ): OnceResult<T> {
      // ONCE-9：node:sqlite 把孤立代理项替换为 U+FFFD，不同的标识会落到同一条凭据上。
      if (![scope, id, fingerprint].every((text) => text.isWellFormed())) {
        throw new TypeError('operation key must be well-formed UTF-16');
      }
      return connection.atomic(() => {
        const found = connection
          .prepare<{ fingerprint: string; result: string | null }>(
            'SELECT fingerprint, result FROM foundation_operation_receipt WHERE scope = ? AND operation_id = ?'
          )
          .get(scope, id);
        if (found) {
          return found.fingerprint === fingerprint
            ? { status: 'replayed', result: restore(found.result) }
            : { status: 'conflict' };
        }
        const result = work();
        if (typeof (result as { then?: unknown } | null)?.then === 'function') {
          throw new TypeError('commitOnce work must be synchronous'); // ONCE-4，理由同 SQL-6
        }
        // ONCE-4：JSON.stringify 抛错（循环引用；类型之外的 bigint）时整个事务回滚。
        const json = JSON.stringify(result) ?? null;
        connection
          .prepare('INSERT INTO foundation_operation_receipt VALUES (?, ?, ?, ?, ?)')
          .run(scope, id, fingerprint, json, Date.now());
        // ONCE-2：首次也返回 JSON 还原值，Date 之类会变形的值在首次提交时就暴露，不等到重放。
        return { status: 'applied', result: restore(json) };
      });
    },
    prune({ scope, committedBefore, limit }) {
      // ONCE-8：SQLite 把负数 LIMIT 当作不限，必须先拦住。
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new RangeError('invalid prune limit');
      }
      return connection.atomic(
        () =>
          connection
            .prepare(
              `DELETE FROM foundation_operation_receipt WHERE (scope, operation_id) IN (
                SELECT scope, operation_id FROM foundation_operation_receipt
                WHERE scope = ? AND committed_at < ? ORDER BY committed_at LIMIT ?)`
            )
            .run(scope, committedBefore, limit).changes
      );
    },
  };
}

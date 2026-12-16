// 决定 S4 的对照：Core 侧 Drizzle 同步会话适配，查询、写入、按数组取行和事务都落到 SqliteConnection。
import type { SqliteConnection, SqlValue } from '@alembic/foundation-node/sqlite';
import * as orm from 'drizzle-orm';
import {
  BaseSQLiteDatabase,
  type SelectedFieldsOrdered,
  type SQLiteExecuteMethod,
  SQLitePreparedQuery,
  SQLiteSession,
  SQLiteSyncDialect,
  SQLiteTransaction,
} from 'drizzle-orm/sqlite-core';

// 0.45.2 的各驱动都用它把数组行映射成对象；运行时已导出，类型声明里标为 internal。
const { mapResultRow } = orm as unknown as {
  mapResultRow(fields: SelectedFieldsOrdered, row: unknown[], joins: unknown): unknown;
};
type Run = { changes: number; lastInsertRowid: bigint };
type Values = Record<string, unknown> | undefined;
type Config = { type: 'sync'; run: Run; all: unknown; get: unknown; values: any; execute: unknown };
class Prepared extends SQLitePreparedQuery<Config> {
  declare joinsNotNullableMap?: Record<string, boolean>; // 由 Drizzle 的 select 构造器赋值
  constructor(
    private connection: SqliteConnection,
    query: orm.Query,
    method: SQLiteExecuteMethod,
    private fields: SelectedFieldsOrdered | undefined,
    private mapper: ((rows: unknown[][]) => unknown) | undefined
  ) {
    super('sync', method, query);
  }
  private call(kind: 'run' | 'get' | 'all', values: Values, arrays = false): any {
    const params = orm.fillPlaceholders(this.query.params, values ?? {}) as SqlValue[];
    return this.connection.prepare(this.query.sql, { arrays })[kind](...params);
  }
  private map(rows: unknown[][]) {
    const joins = this.joinsNotNullableMap;
    return this.mapper?.(rows) ?? rows.map((row) => mapResultRow(this.fields!, row, joins));
  }
  run(values?: Values) {
    return this.call('run', values);
  }
  values(values?: Values) {
    return this.call('all', values, true);
  }
  all(values?: Values) {
    return this.fields || this.mapper ? this.map(this.values(values)) : this.call('all', values);
  }
  get(values?: Values) {
    if (!this.fields && !this.mapper) {
      return this.call('get', values);
    }
    const row = this.call('get', values, true);
    return row && (this.mapper ? this.mapper([row]) : (this.map([row]) as unknown[])[0]);
  }
}
class Session extends SQLiteSession<'sync', Run, any, any> {
  constructor(
    readonly connection: SqliteConnection,
    readonly sync: SQLiteSyncDialect
  ) {
    super(sync);
  }
  prepareQuery(q: orm.Query, fields: any, method: SQLiteExecuteMethod, _: boolean, map?: any) {
    return new Prepared(this.connection, q, method, fields, map);
  }
  // 外层与嵌套事务都交给 atomic()，只有一套事务机制（决定 S3）；Drizzle 的 behavior 选项不再需要。
  // Drizzle 的签名不约束 T，这里断言为同步结果；回调返回 Promise 时 atomic() 在运行时仍抛 TypeError（SQL-6）。
  transaction<T>(work: (tx: Transaction) => T): T {
    return this.connection.atomic(
      () =>
        work(new Transaction('sync', this.sync, this, undefined)) as T extends PromiseLike<unknown>
          ? never
          : T
    );
  }
}
class Transaction extends SQLiteTransaction<'sync', Run, any, any> {
  override transaction<T>(work: (tx: Transaction) => T): T {
    return (this as unknown as { session: Session }).session.transaction(work);
  }
}
export function drizzleOn(connection: SqliteConnection) {
  const dialect = new SQLiteSyncDialect();
  return new BaseSQLiteDatabase('sync', dialect, new Session(connection, dialect), undefined);
}

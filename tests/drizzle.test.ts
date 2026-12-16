import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openSqlite, type SqliteConnection } from '@alembic/foundation-node/sqlite';
import { eq, sql } from 'drizzle-orm';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { drizzleOn } from './drizzle-session.ts';

const notes = sqliteTable('notes', {
  id: integer('id').primaryKey(),
  title: text('title').notNull(),
  done: integer('done', { mode: 'boolean' }).notNull().default(false),
});
const tags = sqliteTable('tags', {
  id: integer('id').primaryKey(),
  noteId: integer('note_id').references(() => notes.id),
  name: text('name').notNull(),
});

let dir: string;
let connection: SqliteConnection;
const statements: string[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'alembic-drizzle-'));
  const real = openSqlite({
    path: join(dir, 'db.sqlite'),
    mode: 'write',
    create: true,
    busyTimeoutMs: 0,
  });
  real.exec(`CREATE TABLE notes(id INTEGER PRIMARY KEY, title TEXT NOT NULL, done INTEGER NOT NULL);
    CREATE TABLE tags(id INTEGER PRIMARY KEY, note_id INTEGER REFERENCES notes(id), name TEXT NOT NULL)`);
  // 记录经过连接的每次 prepare 与 atomic，证明 Drizzle 没有绕开连接。
  connection = Object.create(real, {
    prepare: {
      value: (text: string, options?: object) => {
        statements.push(text);
        return real.prepare(text, options);
      },
    },
    atomic: {
      value: <T>(work: () => T extends PromiseLike<unknown> ? never : T) => {
        statements.push('atomic');
        return real.atomic<T>(work);
      },
    },
  });
});
afterEach(async () => {
  statements.length = 0;
  await Object.getPrototypeOf(connection).close();
  rmSync(dir, { recursive: true, force: true });
});

describe('drizzle 会话适配', () => {
  test('SQL-5 Drizzle 的查询、写入、按数组取行和嵌套事务都经过 SqliteConnection', () => {
    const db = drizzleOn(connection);
    const inserted = db.insert(notes).values({ title: 'a' }).run();
    expect(inserted).toEqual({ changes: 1, lastInsertRowid: 1n });
    db.insert(tags).values({ noteId: 1, name: 'x' }).run();
    expect(db.select().from(notes).all()).toEqual([{ id: 1, title: 'a', done: false }]);
    expect(db.select({ title: notes.title }).from(notes).where(eq(notes.id, 1)).get()).toEqual({
      title: 'a',
    });
    expect(db.select().from(notes).leftJoin(tags, eq(tags.noteId, notes.id)).all()).toMatchObject([
      { notes: { title: 'a' }, tags: { name: 'x' } },
    ]);
    expect(db.all(sql`SELECT title FROM notes`)).toEqual([{ title: 'a' }]);
    expect(db.values(sql`SELECT id, title FROM notes`)).toEqual([[1, 'a']]);

    db.transaction((tx) => {
      tx.insert(notes).values({ title: 'outer' }).run();
      expect(() =>
        tx.transaction((inner) => {
          inner.insert(notes).values({ title: 'inner' }).run();
          throw new Error('inner failed');
        })
      ).toThrow('inner failed');
      tx.transaction((inner) => inner.update(notes).set({ done: true }).run());
    });
    expect(() =>
      db.transaction((tx) => {
        tx.insert(notes).values({ title: 'lost' }).run();
        tx.transaction((inner) => inner.insert(notes).values({ title: 'lost-inner' }).run());
        tx.rollback();
      })
    ).toThrow();
    expect(db.select({ title: notes.title, done: notes.done }).from(notes).all()).toEqual([
      { title: 'a', done: true },
      { title: 'outer', done: true },
    ]);
    expect(statements.filter((s) => s === 'atomic')).toHaveLength(5);
    expect(statements.every((s) => s === 'atomic' || !/^\s*(begin|savepoint)/i.test(s))).toBe(true);
    expect(connection.inTransaction).toBe(false);
  });
});

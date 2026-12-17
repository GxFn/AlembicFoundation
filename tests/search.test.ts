import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import {
  type Expected,
  openTextIndexes,
  openVectorIndexes,
  type SearchResult,
  type VectorIdentity,
} from '@alembic/foundation-node/search';
import { openSqlite, type SqliteConnection } from '@alembic/foundation-node/sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { seeded } from './helpers.ts';

let dir: string;
const opened: SqliteConnection[] = [];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'alembic-search-'));
});
afterEach(async () => {
  await Promise.allSettled(opened.splice(0).map((c) => c.close()));
  rmSync(dir, { recursive: true, force: true });
});

function open(options: Partial<Parameters<typeof openSqlite>[0]> = {}) {
  const connection = openSqlite({
    path: join(dir, 'db.sqlite'),
    mode: 'write',
    create: true,
    busyTimeoutMs: 0,
    ...options,
  });
  opened.push(connection);
  return connection;
}

const D = 4;
const vectorIdentity: VectorIdentity = {
  provider: 'local',
  model: 'embed',
  modelRevision: 'sha256:1',
  dimension: D,
  inputProfile: 'doc-v1',
  projectionVersion: 'proj-1',
};
// 内容 n 的向量：第 n 维为 1，彼此正交。
const unit = (n: number) => Float32Array.from({ length: D }, (_, i) => (i === n ? 1 : 0));

// IDX 断言对两种索引各跑一遍。内容 n 在全文里是词元 tn，在向量里是 unit(n)；
// all() 取回全部可见条目（全文的公共词元 all，向量对每条都给出分数），matching(n) 取回内容为 n 的条目。
function kinds(connection: SqliteConnection, version = 1) {
  const texts = openTextIndexes(connection, { name: 'kb' });
  const text = texts.use({ fields: ['title', 'body'], tokenizerVersion: `tok-${version}` });
  const vectors = openVectorIndexes(connection, { name: 'kb' });
  const vector = vectors.use({ ...vectorIdentity, modelRevision: `sha256:${version}` });
  return [
    {
      kind: 'text',
      indexes: texts,
      index: text,
      put: (id: string, revision: string, n = 0) =>
        text.put({ id, revision, terms: { title: [`t${n}`], body: ['all'] } }),
      all: (limit = 100, among?: ReadonlySet<string>) =>
        text.search({ terms: ['all'], limit, ...(among ? { among } : {}) }),
      matching: (n: number) => ids(text.search({ terms: [`t${n}`], limit: 100 })),
    },
    {
      kind: 'vector',
      indexes: vectors,
      index: vector,
      put: (id: string, revision: string, n = 0) => vector.put({ id, revision, vector: unit(n) }),
      all: (limit = 100, among?: ReadonlySet<string>) =>
        vector.search({ vector: unit(0), limit, ...(among ? { among } : {}) }),
      matching(n: number) {
        const result = vector.search({ vector: unit(n), limit: 100 });
        return result.status === 'ok'
          ? result.hits.filter((hit) => hit.score > 0.5).map((hit) => hit.id)
          : result.status;
      },
    },
  ];
}
const ids = (result: SearchResult) =>
  result.status === 'ok' ? result.hits.map((hit) => hit.id) : result.status;
// 可见内容：id:revision，按字典序排列，便于比较集合。
const seen = (result: SearchResult) =>
  result.status === 'ok'
    ? result.hits.map((hit) => `${hit.id}:${hit.revision}`).sort()
    : result.status;
const tables = (connection: SqliteConnection) =>
  connection
    .prepare<{ name: string }>("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all()
    .map((row) => row.name);
// 只能迭代的 among：迭代时先执行 effect，再给出 values；调用 has 即失败。
function watched(values: string[], effect: () => void): ReadonlySet<string> {
  const set = new Set(values);
  Object.defineProperty(set, Symbol.iterator, {
    *value() {
      effect();
      yield* values;
    },
  });
  Object.defineProperty(set, 'has', {
    value() {
      throw new Error('among.has called');
    },
  });
  return set;
}
const canonical = (identity: object) =>
  JSON.stringify(Object.fromEntries(Object.entries(identity).sort(([a], [b]) => (a < b ? -1 : 1))));

describe('search', () => {
  test('IDX-1 身份相同得到同一个索引，不同则内容互不可见，use 不写库，第一次 put 或 markReady 才建表登记', () => {
    const connection = open();
    const [text, vector] = kinds(connection);
    const same = kinds(connection);
    const other = kinds(connection, 2);
    expect(tables(connection)).toEqual([]);

    // 身份按规范化 JSON 计算：属性顺序不影响 id。
    expect(text!.index.id).toBe(
      createHash('sha256')
        .update(canonical({ tokenizerVersion: 'tok-1', fields: ['title', 'body'] }))
        .digest('hex')
        .slice(0, 16)
    );
    const shuffled = Object.fromEntries(Object.entries(vectorIdentity).reverse()) as VectorIdentity;
    expect(openVectorIndexes(connection, { name: 'kb' }).use(shuffled).id).toBe(vector!.index.id);
    expect(vector!.index.id).toBe(
      createHash('sha256').update(canonical(vectorIdentity)).digest('hex').slice(0, 16)
    );

    [text, vector].forEach((k, i) => {
      expect(same[i]!.index.id, k!.kind).toBe(k!.index.id);
      expect(other[i]!.index.id, k!.kind).not.toBe(k!.index.id);
      expect(k!.index.id).toMatch(/^[0-9a-f]{16}$/);
      k!.put('a', 'r1');
      expect(tables(connection).some((t) => t.includes(k!.index.id))).toBe(true);
      same[i]!.index.markReady();
      expect(seen(same[i]!.all()), k!.kind).toEqual(['a:r1']);
      expect(seen(k!.all()), k!.kind).toEqual(['a:r1']);
      // 另一个身份：markReady 也会建表登记，但看不到前一个身份的内容。
      expect(tables(connection).some((t) => t.includes(other[i]!.index.id))).toBe(false);
      other[i]!.index.markReady();
      expect(tables(connection).some((t) => t.includes(other[i]!.index.id))).toBe(true);
      expect(seen(other[i]!.all()), k!.kind).toEqual([]);
      expect(k!.indexes.list().map((info) => info.id)).toEqual(
        [k!.index.id, other[i]!.index.id].sort()
      );
    });
    expect(text!.indexes.list().find((info) => info.id === text!.index.id)).toEqual({
      id: text!.index.id,
      identity: { fields: ['title', 'body'], tokenizerVersion: 'tok-1' },
      ready: true,
      items: 1,
    });
    expect(vector!.indexes.list().find((info) => info.id === vector!.index.id)?.identity).toEqual(
      vectorIdentity
    );
  });

  test('IDX-1 未登记的索引上 remove 不做任何事：不抛错，不建表，也不登记', () => {
    const connection = open();
    for (const k of kinds(connection)) {
      k.index.remove('a');
      expect(k.indexes.list(), k.kind).toEqual([]);
    }
    expect(tables(connection)).toEqual([]);
  });

  test('IDX-1 use() 的参数在调用时复制，之后调用方修改原对象不影响索引', () => {
    const connection = open();
    const texts = openTextIndexes(connection, { name: 'kb' });
    const vectors = openVectorIndexes(connection, { name: 'kb' });
    const fields = ['title', 'body'];
    const textIdentity = { fields, tokenizerVersion: 't' };
    const identity = { ...vectorIdentity };
    const text = texts.use(textIdentity);
    const vector = vectors.use(identity);
    text.put({ id: 'a', revision: 'r1', terms: { title: ['x'], body: ['y'] } });
    vector.put({ id: 'a', revision: 'r1', vector: unit(0) });
    // 调用方随后改掉原对象：字段的次序与个数、分词版本、维度与模型。
    fields.reverse();
    fields.push('extra');
    textIdentity.tokenizerVersion = 'changed';
    identity.dimension = 8;
    identity.model = 'changed';
    text.put({ id: 'b', revision: 'r1', terms: { title: ['x'], body: ['y'] } });
    vector.put({ id: 'b', revision: 'r1', vector: unit(0) });
    text.markReady();
    vector.markReady();
    // 仍是调用时的身份：id 与登记的身份不变，两条都按原来的字段写入。
    expect(text.id).toBe(texts.use({ fields: ['title', 'body'], tokenizerVersion: 't' }).id);
    expect(vector.id).toBe(vectors.use(vectorIdentity).id);
    expect(texts.list().map((info) => info.identity)).toEqual([
      { fields: ['title', 'body'], tokenizerVersion: 't' },
    ]);
    expect(vectors.list().map((info) => info.identity)).toEqual([vectorIdentity]);
    const result = text.search({ terms: ['x'], limit: 5, weights: { title: 1, body: 0 } });
    expect(ids(result)).toEqual(['a', 'b']);
    const scores = result.status === 'ok' ? result.hits.map((hit) => hit.score) : [];
    expect(scores[0]).toBeGreaterThan(0);
    expect(scores[1]).toBe(scores[0]);
    expect(ids(vector.search({ vector: unit(0), limit: 5 }))).toEqual(['a', 'b']);
  });

  test('IDX-11 search、list、verify 返回普通对象，只含签名中的字段，归调用方所有，修改它们不影响之后的结果', () => {
    const connection = open();
    for (const k of kinds(connection)) {
      // 普通对象：原型为 Object.prototype（node:sqlite 的行对象原型为 null），自有键恰好是签名中的字段。
      const plain = (value: object, fields: string[]) => {
        expect(Object.getPrototypeOf(value), k.kind).toBe(Object.prototype);
        expect(Object.keys(value).sort(), k.kind).toEqual(fields.sort());
      };
      // 未就绪的结果也归调用方：改掉它，下一次仍是 not-ready。
      const pending = k.all() as { status: string };
      plain(pending, ['status']);
      pending.status = 'ok';
      expect(k.all(), k.kind).toEqual({ status: 'not-ready' });
      k.put('a', 'r1', 1);
      k.put('b', 'r1', 2);
      k.index.markReady();
      const expected = [
        { id: 'a', revision: 'r1' },
        { id: 'z', revision: 'r1' },
      ];
      const results = () => ({
        search: k.all(),
        list: k.indexes.list(),
        verify: k.index.verify(expected),
      });
      const first = results();
      plain(first.search, ['status', 'hits', 'exhausted']);
      const hits = first.search.status === 'ok' ? first.search.hits : [];
      expect(hits, k.kind).toHaveLength(2);
      for (const hit of hits) {
        plain(hit, ['id', 'revision', 'score']);
      }
      expect(first.list, k.kind).toHaveLength(1);
      for (const info of first.list) {
        plain(info, ['id', 'identity', 'ready', 'items']);
        plain(
          info.identity,
          k.kind === 'text'
            ? ['fields', 'tokenizerVersion']
            : [
                'provider',
                'model',
                'modelRevision',
                'dimension',
                'inputProfile',
                'projectionVersion',
              ]
        );
      }
      plain(first.verify, ['missing', 'stale', 'orphan']);
      const before = structuredClone(first);
      // 改掉返回的每一层：结果与其中的命中数组、命中对象，登记信息与其中的身份，核对报告的数组。
      if (first.search.status === 'ok') {
        first.search.hits[0]!.id = 'changed';
        first.search.hits[0]!.score = -1;
        first.search.hits.reverse().push({ id: 'x', revision: 'x', score: 0 });
        first.search.exhausted = !first.search.exhausted;
      }
      first.list[0]!.items = -1;
      first.list[0]!.ready = false;
      Object.assign(first.list[0]!.identity, { changed: true });
      (first.list as unknown[]).push(first.list[0]);
      first.verify.missing.push('changed');
      first.verify.orphan.length = 0;
      expect(results(), k.kind).toEqual(before);
    }
  });

  test('IDX-2 未 markReady 或只读连接上索引不存在时得到 not-ready，其他连接标记后同一对象下次可用', () => {
    const writer = open();
    const reader = open({ mode: 'read' });
    const written = kinds(writer);
    const read = kinds(reader);
    written.forEach((w, i) => {
      const r = read[i]!;
      expect(r.all(), w.kind).toEqual({ status: 'not-ready' });
      w.put('a', 'r1');
      expect(w.all(), w.kind).toEqual({ status: 'not-ready' });
      expect(r.all(), w.kind).toEqual({ status: 'not-ready' });
      w.index.markReady();
      expect(seen(r.all()), w.kind).toEqual(['a:r1']);
      // 就绪后其他连接继续写入，同一对象的下一次搜索看到新内容。
      w.put('b', 'r1');
      w.put('a', 'r2');
      expect(seen(r.all()), w.kind).toEqual(['a:r2', 'b:r1']);
    });
  });

  test('IDX-2 未就绪时空词元列表同样得到 not-ready', () => {
    const connection = open();
    const index = openTextIndexes(connection, { name: 'kb' }).use({
      fields: ['body'],
      tokenizerVersion: 't',
    });
    expect(index.search({ terms: [], limit: 5 })).toEqual({ status: 'not-ready' });
    index.put({ id: 'a', revision: 'r1', terms: { body: ['x'] } });
    expect(index.search({ terms: [], limit: 5 })).toEqual({ status: 'not-ready' });
    index.markReady();
    expect(index.search({ terms: [], limit: 5 })).toEqual({
      status: 'ok',
      hits: [],
      exhausted: true,
    });
  });

  test('IDX-3 put 整体替换同一 id 的旧内容，写操作经过 atomic 随外层事务提交或回滚', () => {
    const connection = open();
    for (const k of kinds(connection)) {
      k.put('a', 'r1', 1);
      k.index.markReady();
      k.put('a', 'r2', 2);
      expect(seen(k.all()), k.kind).toEqual(['a:r2']);
      expect(k.matching(1), k.kind).toEqual([]);
      expect(k.matching(2), k.kind).toEqual(['a']);

      // 外层回滚撤销 put、remove、drop。
      expect(() =>
        connection.atomic(() => {
          k.put('b', 'r1');
          k.index.remove('a');
          k.indexes.drop(k.index.id);
          throw new Error('rollback');
        })
      ).toThrow('rollback');
      expect(seen(k.all()), k.kind).toEqual(['a:r2']);
      // 内层失败只撤销内层，外层提交后其余写入生效。
      connection.atomic(() => {
        expect(() =>
          connection.atomic(() => {
            k.put('c', 'r1');
            throw new Error('inner');
          })
        ).toThrow('inner');
        k.put('b', 'r1');
        k.index.remove('a');
        k.index.remove('missing');
      });
      expect(seen(k.all()), k.kind).toEqual(['b:r1']);
    }
    // markReady 也随外层回滚：新身份既没有登记，也没有就绪。
    const fresh = kinds(connection, 2);
    for (const k of fresh) {
      expect(() =>
        connection.atomic(() => {
          k.index.markReady();
          throw new Error('rollback');
        })
      ).toThrow('rollback');
      expect(k.all(), k.kind).toEqual({ status: 'not-ready' });
      expect(k.indexes.list().some((info) => info.id === k.index.id)).toBe(false);
    }
  });

  test('IDX-3 内层建出或重建全文索引后回滚，外层之后的写入与提交照常，业务表的行保留', () => {
    const connection = open();
    connection.exec('CREATE TABLE notes (v TEXT NOT NULL)');
    const note = (v: string) => connection.prepare('INSERT INTO notes (v) VALUES (?)').run(v);
    const texts = openTextIndexes(connection, { name: 'kb' });
    const text = (version: string) => texts.use({ fields: ['body'], tokenizerVersion: version });
    const put = (version: string, id: string) =>
      text(version).put({ id, revision: 'r1', terms: { body: ['x'] } });
    const vector = openVectorIndexes(connection, { name: 'kb' }).use(vectorIdentity);
    const rolledBack = (work: () => void) =>
      expect(() =>
        connection.atomic(() => {
          work();
          throw new Error('inner');
        })
      ).toThrow('inner');
    const found = (version: string) => {
      text(version).markReady();
      return ids(text(version).search({ terms: ['x'], limit: 10 }));
    };

    // 新身份的第一次 put 在内层回滚：外层继续写业务表、全文、向量与嵌套的 atomic，然后提交。
    connection.atomic(() => {
      note('first-put');
      rolledBack(() => put('new', 'inner'));
      note('first-put-after');
      put('new', 'outer');
      vector.put({ id: 'outer', revision: 'r1', vector: unit(0) });
      connection.atomic(() => note('first-put-nested'));
    });
    // 外层在内层回滚后直接提交；三层时中间层回滚（最内层的 put 已释放）。
    connection.atomic(() => {
      note('direct');
      rolledBack(() => put('direct', 'inner'));
    });
    connection.atomic(() => {
      rolledBack(() => connection.atomic(() => put('three', 'inner')));
      note('three');
    });

    // 已提交的身份在内层先 drop 再 put，回滚后外层继续写入并提交；以及外层直接提交。
    put('committed', 'kept');
    connection.atomic(() => {
      rolledBack(() => {
        texts.drop(text('committed').id);
        put('committed', 'inner');
      });
      note('rebuilt');
      put('committed', 'outer');
    });
    connection.atomic(() => {
      note('rebuilt-direct');
      rolledBack(() => {
        texts.drop(text('committed').id);
        put('committed', 'inner');
      });
    });

    expect(
      connection
        .prepare<{ v: string }>('SELECT v FROM notes ORDER BY rowid')
        .all()
        .map((row) => row.v)
    ).toEqual([
      'first-put',
      'first-put-after',
      'first-put-nested',
      'direct',
      'three',
      'rebuilt',
      'rebuilt-direct',
    ]);
    expect(found('new')).toEqual(['outer']);
    expect(texts.list().map((info) => info.identity.tokenizerVersion)).toEqual(
      expect.arrayContaining(['new', 'committed'])
    );
    expect(found('direct')).toEqual([]);
    expect(found('three')).toEqual([]);
    expect(found('committed')).toEqual(['kept', 'outer']);
    vector.markReady();
    expect(ids(vector.search({ vector: unit(0), limit: 10 }))).toEqual(['outer']);
    expect(connection.prepare('PRAGMA integrity_check').all()).toEqual([{ integrity_check: 'ok' }]);
  });

  test('IDX-3 顶层的 put、remove、markReady、drop 各经过一次 atomic，上报一条 sqlite.atomic 事实', () => {
    const facts: string[] = [];
    const connection = open({ onFact: (fact) => facts.push(`${fact.op}:${fact.outcome}`) });
    for (const k of kinds(connection)) {
      const steps: [string, () => void][] = [
        ['put', () => k.put('a', 'r1')],
        ['put again', () => k.put('a', 'r2')],
        ['remove', () => k.index.remove('a')],
        ['markReady', () => k.index.markReady()],
        ['drop', () => k.indexes.drop(k.index.id)],
      ];
      for (const [name, step] of steps) {
        facts.length = 0;
        step();
        expect(facts, `${k.kind} ${name}`).toEqual(['sqlite.atomic:OK']);
      }
    }
  });

  test('IDX-4 among 在排序截断之前生效，满足条件的命中不少于 limit 时恰好返回 limit 条', () => {
    const connection = open();
    const texts = openTextIndexes(connection, { name: 'kb' }).use({
      fields: ['body'],
      tokenizerVersion: 't',
    });
    const vectors = openVectorIndexes(connection, { name: 'kb' }).use(vectorIdentity);
    // 每 100 条中只有 1 条在允许范围内，而且它们的分数都低于范围外的条目。
    const allowed = new Set<string>();
    connection.atomic(() => {
      for (let i = 0; i < 2000; i++) {
        const id = `d${String(i).padStart(4, '0')}`;
        const target = i % 100 === 0;
        if (target) {
          allowed.add(id);
        }
        texts.put({
          id,
          revision: 'r1',
          terms: { body: target ? ['cache', 'x', 'y'] : ['cache', 'cache', 'cache'] },
        });
        vectors.put({
          id,
          revision: 'r1',
          vector: Float32Array.from([target ? 0.2 : 0.9, 1, (i % 7) / 10, 0]),
        });
      }
    });
    texts.markReady();
    vectors.markReady();
    const query = {
      text: (limit: number, among?: ReadonlySet<string>) =>
        texts.search({ terms: ['cache'], limit, ...(among ? { among } : {}) }),
      vector: (limit: number, among?: ReadonlySet<string>) =>
        vectors.search({ vector: unit(0), limit, ...(among ? { among } : {}) }),
    };
    for (const [kind, search] of Object.entries(query)) {
      const top = search(10);
      expect(ids(top), kind).toHaveLength(10);
      expect(
        (ids(top) as string[]).some((id) => allowed.has(id)),
        kind
      ).toBe(false);
      const scoped = search(10, allowed);
      expect(ids(scoped), kind).toHaveLength(10);
      expect(
        (ids(scoped) as string[]).every((id) => allowed.has(id)),
        kind
      ).toBe(true);
      expect(scoped, kind).toMatchObject({ exhausted: false });
      expect(search(50, allowed), kind).toMatchObject({ exhausted: true });
      expect(ids(search(50, allowed)), kind).toHaveLength(20);
      expect(search(5, new Set()), kind).toEqual({ status: 'ok', hits: [], exhausted: true });
      for (const limit of [0, -1, 1.5, Number.NaN, 2 ** 53]) {
        expect(() => search(limit), `${kind} ${limit}`).toThrow(RangeError);
      }
    }
    // among 中不良构的 id 不会被当成库里含 U+FFFD 的 id。
    for (const k of kinds(connection, 2)) {
      k.put('x\uFFFD', 'r1');
      k.put('x', 'r1');
      k.index.markReady();
      expect(ids(k.all(10, new Set(['x\uD83D']))), k.kind).toEqual([]);
      expect(ids(k.all(10, new Set(['x\uFFFD', 'y']))), k.kind).toEqual(['x\uFFFD']);
    }
  });

  test('IDX-4 among 在读取索引之前只迭代一次，不调用 has，在它的方法里修改同一索引等同于在搜索之前修改', () => {
    const connection = open();
    for (const k of kinds(connection)) {
      k.put('a', 'r1');
      k.put('b', 'r1');
      k.index.markReady();
      // 迭代时写入 c、删除 b：搜索看到的是修改之后的索引。
      let iterations = 0;
      const among = watched(['a', 'b', 'c'], () => {
        iterations++;
        k.put('c', 'r1');
        k.index.remove('b');
      });
      expect(seen(k.all(10, among)), k.kind).toEqual(['a:r1', 'c:r1']);
      expect(iterations, k.kind).toBe(1);
      // 只看迭代给出的 id：集合里另有 b 也不会被当作允许。
      k.put('b', 'r2');
      expect(
        seen(
          k.all(
            10,
            watched(['a'], () => undefined)
          )
        ),
        k.kind
      ).toEqual(['a:r1']);
      // 迭代时删除整个索引：等同于在搜索之前删除。
      expect(
        k.all(
          10,
          watched(['a'], () => k.indexes.drop(k.index.id))
        ),
        k.kind
      ).toEqual({
        status: 'not-ready',
      });
    }
  });

  test('IDX-5 score 越大越好，同分按 id 的码点次序升序，exhausted 表示满足条件的命中已全部返回', () => {
    const connection = open();
    // 按码点比较：U+D7FF、U+E000、U+FF01、U+1F600 依次排列。
    // JavaScript 的默认比较按 UTF-16 码元，会把 U+1F600 排在 U+E000 之前。
    const tied = ['d', '\u{1F600}', 'B', 'a', '\uFF01', 'c', '\uE000', 'a\u0000', '\uD7FF'];
    const ordered = ['B', 'a', 'a\u0000', 'c', 'd', '\uD7FF', '\uE000', '\uFF01', '\u{1F600}'];
    const texts = openTextIndexes(connection, { name: 'kb' }).use({
      fields: ['body'],
      tokenizerVersion: 't',
    });
    const vectors = openVectorIndexes(connection, { name: 'kb' }).use(vectorIdentity);
    texts.put({ id: 'top', revision: 'r1', terms: { body: ['cache', 'cache', 'cache'] } });
    vectors.put({ id: 'top', revision: 'r1', vector: Float32Array.from([1, 0.1, 0, 0]) });
    for (const id of tied) {
      texts.put({ id, revision: 'r1', terms: { body: ['cache', 'other'] } });
      vectors.put({ id, revision: 'r1', vector: Float32Array.from([1, 1, 0, 0]) });
    }
    // 不相关的文档不计入命中；向量的每一条都有分数。
    texts.put({ id: 'unrelated', revision: 'r1', terms: { body: ['other'] } });
    vectors.put({ id: 'unrelated', revision: 'r1', vector: Float32Array.from([-1, 0, 0, 0]) });
    texts.markReady();
    vectors.markReady();
    const query = {
      text: (limit: number) => texts.search({ terms: ['cache'], limit }),
      vector: (limit: number) => vectors.search({ vector: unit(0), limit }),
    };
    for (const [kind, search] of Object.entries(query)) {
      const all = search(20);
      if (all.status !== 'ok') {
        throw new Error(kind);
      }
      const matched = tied.length + (kind === 'text' ? 1 : 2);
      expect(all.hits.map((hit) => hit.id).slice(0, tied.length + 1), kind).toEqual([
        'top',
        ...ordered,
      ]);
      for (let i = 1; i < all.hits.length; i++) {
        expect(all.hits[i]!.score, kind).toBeLessThanOrEqual(all.hits[i - 1]!.score);
      }
      expect(all.hits[0]!.score, kind).toBeGreaterThan(all.hits[1]!.score);
      expect(new Set(all.hits.slice(1, tied.length + 1).map((hit) => hit.score)).size, kind).toBe(
        1
      );
      expect(all, kind).toMatchObject({ exhausted: true });
      expect(all.hits, kind).toHaveLength(matched);
      expect(search(matched), kind).toMatchObject({ exhausted: true });
      expect(search(matched - 1), kind).toMatchObject({ exhausted: false });
      // 截断落在同分条目中间时，同样按 id 升序取。
      expect(ids(search(3)), kind).toEqual(['top', 'B', 'a']);
    }
  });

  test('IDX-6 搜索反映本连接可见的内容，包括未提交的写入，回滚后不再看到已撤销的内容', () => {
    const connection = open();
    for (const k of kinds(connection)) {
      k.put('a', 'r1', 1);
      k.index.markReady();
      expect(seen(k.all()), k.kind).toEqual(['a:r1']);
      expect(() =>
        connection.atomic(() => {
          k.put('b', 'r1', 2);
          expect(seen(k.all()), k.kind).toEqual(['a:r1', 'b:r1']);
          throw new Error('rollback');
        })
      ).toThrow('rollback');
      expect(seen(k.all()), k.kind).toEqual(['a:r1']);

      // 回滚后不搜索，直接写入同样多次的不同内容：向量的 version 退回后又前进到事务中的值，
      // 事务中读到的矩阵若被留下，此时就会被当作最新的内容。
      expect(() =>
        connection.atomic(() => {
          k.put('b', 'r1', 2);
          expect(k.matching(2), k.kind).toEqual(['b']);
          throw new Error('rollback');
        })
      ).toThrow('rollback');
      k.put('c', 'r1', 3);
      expect(seen(k.all()), k.kind).toEqual(['a:r1', 'c:r1']);
      expect(k.matching(2), k.kind).toEqual([]);

      // 已提交的内容在事务中被替换、删除，同样只在回滚前可见。
      expect(() =>
        connection.atomic(() => {
          k.put('a', 'r2', 2);
          k.index.remove('c');
          expect(seen(k.all()), k.kind).toEqual(['a:r2']);
          throw new Error('rollback');
        })
      ).toThrow('rollback');
      k.put('d', 'r1');
      k.put('e', 'r1');
      expect(seen(k.all()), k.kind).toEqual(['a:r1', 'c:r1', 'd:r1', 'e:r1']);
      expect(k.matching(2), k.kind).toEqual([]);
      connection.atomic(() => k.put('b', 'r9', 2));
      expect(k.matching(2), k.kind).toEqual(['b']);
    }
  });

  test('IDX-6 另一个线程反复删除并重建索引时，search、list、verify 不抛错，各自看到某一时刻的完整索引', async () => {
    const path = join(dir, 'db.sqlite');
    const connection = open({ busyTimeoutMs: 5000 });
    const textIdentity = { fields: ['body'], tokenizerVersion: 't' };
    const identity = { ...vectorIdentity, dimension: 2 };
    const cells = new Int32Array(new SharedArrayBuffer(12));
    const worker = new Worker(new URL('./fixtures/search-churn.mjs', import.meta.url), {
      workerData: { path, cells: cells.buffer, textIdentity, vectorIdentity: identity },
    });
    const exited = once(worker, 'exit');
    const texts = openTextIndexes(connection, { name: 'kb' });
    const vectors = openVectorIndexes(connection, { name: 'kb' });
    const text = texts.use(textIdentity);
    // 另一个线程每轮先提交删除，再提交重建（两条、就绪）。任何时刻的完整索引只有这两种样子。
    const absent = { missing: ['a', 'b'], stale: [], orphan: [] };
    const complete = { missing: [], stale: [], orphan: [] };
    const expected = [
      { id: 'a', revision: 'r1' },
      { id: 'b', revision: 'r1' },
    ];
    const operations: [string, () => unknown, unknown[]][] = [
      ['text', () => ids(text.search({ terms: ['x'], limit: 5 })), ['not-ready', ['a', 'b']]],
      // 每次用新的索引对象：没有留下的矩阵，每次搜索都读表。
      [
        'vector',
        () => ids(vectors.use(identity).search({ vector: Float32Array.from([1, 0]), limit: 5 })),
        ['not-ready', ['a', 'b']],
      ],
      ['list', () => texts.list().map((info) => [info.ready, info.items]), [[], [[true, 2]]]],
      ['verify', () => text.verify(expected), [absent, complete]],
    ];
    const failures: string[] = [];
    try {
      await once(worker, 'message');
      // 每种操作单独连续执行，直到另一个线程又完成 100 轮删除与重建。
      for (const [name, operation, allowed] of operations) {
        const start = Atomics.load(cells, 1);
        while (Atomics.load(cells, 1) - start < 100) {
          // 另一个线程出错退出后轮数不再增加。它的错误在 finally 等待退出时抛出。
          if (Atomics.load(cells, 2) !== 0) {
            throw new Error('churn worker failed');
          }
          try {
            const result = JSON.stringify(operation());
            if (!allowed.some((value) => JSON.stringify(value) === result)) {
              failures.push(`${name}: ${result}`);
            }
          } catch (e) {
            failures.push(`${name}: ${(e as Error).message}`);
          }
        }
      }
    } finally {
      Atomics.store(cells, 0, 1);
      await exited;
    }
    expect(failures).toEqual([]);
  });

  test('IDX-6 不在事务中搜索时载入的矩阵留作后用，在事务中读到的矩阵用完即弃', () => {
    const connection = open();
    const other = open();
    const index = openVectorIndexes(connection, { name: 'kb' }).use(vectorIdentity);
    for (const id of ['a', 'b', 'c']) {
      index.put({ id, revision: 'r1', vector: unit(0) });
    }
    index.markReady();
    const all = () => ids(index.search({ vector: unit(0), limit: 10 }));
    // 绕过索引直接删行，version 不变：之后的搜索看到的是重读的内容还是留下的矩阵，由此可以分辨。
    const behind = (id: string) =>
      other.prepare(`DELETE FROM kb_vector_${index.id} WHERE id = ?`).run(id);
    // 调用方的读事务与写事务中读到的矩阵都不留下。
    expect(connection.read(() => all())).toEqual(['a', 'b', 'c']);
    behind('a');
    expect(connection.atomic(() => all())).toEqual(['b', 'c']);
    behind('b');
    // 不在事务中：重读并留下矩阵，之后 version 不变就不再重读。
    expect(all()).toEqual(['c']);
    behind('c');
    expect(all()).toEqual(['c']);
    // 经过索引的写入让 version 前进，下一次搜索重读。
    index.put({ id: 'd', revision: 'r1', vector: unit(0) });
    expect(all()).toEqual(['d']);
  });

  test('IDX-6 搜索之后单独 remove，下一次搜索不再返回被删的条目', () => {
    const connection = open();
    for (const k of kinds(connection)) {
      k.put('a', 'r1');
      k.put('b', 'r1');
      k.index.markReady();
      expect(seen(k.all()), k.kind).toEqual(['a:r1', 'b:r1']);
      k.index.remove('a');
      expect(seen(k.all()), k.kind).toEqual(['b:r1']);
    }
  });

  test('IDX-7 verify 按 id 与 revision 给出缺失、过期和多余项，不修复，expected 中 id 重复时抛 TypeError', () => {
    const connection = open();
    for (const k of kinds(connection)) {
      // 索引尚不存在：期望的条目全部缺失。
      expect(k.index.verify([{ id: 'a', revision: 'r1' }]), k.kind).toEqual({
        missing: ['a'],
        stale: [],
        orphan: [],
      });
      expect(tables(connection).some((t) => t.includes(k.index.id))).toBe(false);
      for (const [id, revision] of [
        ['a', 'r1'],
        ['f', 'r1'],
        ['c', 'r2'],
        ['b', 'r1'],
        ['h', 'r1'],
        ['e', 'r1'],
      ]) {
        k.put(id!, revision!);
      }
      // missing 与 stale 按 expected 的次序，orphan 按 id 升序，与写入次序无关。
      function* expected(): Generator<Expected> {
        yield { id: 'z', revision: 'r1' };
        yield { id: 'a', revision: 'r1' };
        yield { id: 'h', revision: 'r2' };
        yield { id: 'c', revision: 'r3' };
        yield { id: 'd', revision: 'r1' };
      }
      const report = { missing: ['z', 'd'], stale: ['h', 'c'], orphan: ['b', 'e', 'f'] };
      expect(k.index.verify(expected()), k.kind).toEqual(report);
      expect(k.index.verify(expected()), k.kind).toEqual(report);
      // 重复的 id：无论 revision 是否相同、条目是否存在，都抛 TypeError。
      for (const duplicated of [
        [
          { id: 'a', revision: 'r1' },
          { id: 'a', revision: 'r1' },
        ],
        [
          { id: 'a', revision: 'r1' },
          { id: 'z', revision: 'r1' },
          { id: 'a', revision: 'r2' },
        ],
        [
          { id: 'm', revision: 'r1' },
          { id: 'm', revision: 'r1' },
        ],
      ]) {
        expect(() => k.index.verify(duplicated), JSON.stringify(duplicated)).toThrow(TypeError);
      }
      k.index.markReady();
      expect(seen(k.all()), k.kind).toEqual(['a:r1', 'b:r1', 'c:r2', 'e:r1', 'f:r1', 'h:r1']);
    }
  });

  test('IDX-8 drop 删除该索引的全部数据与登记，不影响其他索引，之后同一身份搜索得到 not-ready', () => {
    const connection = open();
    const kept = kinds(connection, 2);
    kinds(connection).forEach((k, i) => {
      const other = kept[i]!;
      k.put('x', 'r1');
      k.index.markReady();
      other.put('y', 'r1');
      other.index.markReady();
      expect(seen(k.all()), k.kind).toEqual(['x:r1']);

      k.indexes.drop(k.index.id);
      expect(k.all(), k.kind).toEqual({ status: 'not-ready' });
      expect(seen(other.all()), k.kind).toEqual(['y:r1']);
      expect(k.indexes.list().map((info) => info.id)).toEqual([other.index.id]);
      expect(tables(connection).some((t) => t.includes(k.index.id))).toBe(false);
      expect(k.index.verify([]), k.kind).toEqual({ missing: [], stale: [], orphan: [] });
      // 已删除或从未登记的 id 不做任何事，也不会被拼进 SQL。
      k.indexes.drop(k.index.id);
      k.indexes.drop(`${other.index.id}; DROP TABLE kb_text`);
      expect(seen(other.all()), k.kind).toEqual(['y:r1']);

      // 用同一身份重建，写入次数与删除前相同：同一对象看到的是重建后的内容。
      k.put('z', 'r1');
      expect(k.all(), k.kind).toEqual({ status: 'not-ready' });
      k.index.markReady();
      expect(seen(k.all()), k.kind).toEqual(['z:r1']);
    });
  });

  test('IDX-8 删除最后登记的身份后用同一身份重建，写入次数相同也不沿用删除前的内容', () => {
    const connection = open();
    // 登记表里只有这一个身份：删除后登记表为空，重建时的登记行不能沿用删除前的编号。
    for (const k of kinds(connection)) {
      k.put('old', 'r1');
      k.index.markReady();
      expect(seen(k.all()), k.kind).toEqual(['old:r1']);
      k.indexes.drop(k.index.id);
      k.put('new', 'r1');
      k.index.markReady();
      expect(seen(k.all()), k.kind).toEqual(['new:r1']);
    }
  });

  test('IDX-9 id 与 revision 不良构时，put 与 remove 抛 TypeError 且不写入', () => {
    const connection = open();
    const bad = ['x\uD83D', '\uDE00x', 'a\uDBFF\uDBFF'];
    for (const k of kinds(connection)) {
      // 第一次写入就被拒绝：没有登记，也没有建表。
      for (const value of bad) {
        expect(() => k.put(value, 'r1'), k.kind).toThrow(TypeError);
        expect(() => k.put('a', value), k.kind).toThrow(TypeError);
        expect(() => k.index.remove(value), k.kind).toThrow(TypeError);
      }
      expect(k.indexes.list(), k.kind).toEqual([]);
      expect(
        tables(connection).some((t) => t.includes(k.index.id)),
        k.kind
      ).toBe(false);

      // 库里已有含 U+FFFD 的 id：不良构的 id 不会覆盖或删除它。
      k.put('x\uFFFD', 'r1');
      k.index.markReady();
      for (const value of bad) {
        expect(() => k.put(value, 'r2'), k.kind).toThrow(TypeError);
        expect(() => k.put('x\uFFFD', value), k.kind).toThrow(TypeError);
        expect(() => k.index.remove(value), k.kind).toThrow(TypeError);
      }
      expect(seen(k.all()), k.kind).toEqual(['x\uFFFD:r1']);
      expect(k.index.verify([{ id: 'x\uFFFD', revision: 'r1' }]), k.kind).toEqual({
        missing: [],
        stale: [],
        orphan: [],
      });
      // 良构的 id 可以含 U+0000。
      k.put('a\u0000b', 'r1');
      expect(seen(k.all()), k.kind).toEqual(['a\u0000b:r1', 'x\uFFFD:r1']);
    }
  });

  test('IDX-10 name 与身份在入口校验：保留的名字、空的或重复的字段、过多的字段、不是正的安全整数的 dimension', () => {
    const connection = open();
    // name 拼进表名，只允许小写字母开头的 [a-z0-9_]，SQLite 保留 sqlite 与 sqlite_ 开头的名字。
    for (const name of [
      '',
      'Kb',
      '1kb',
      'kb-x',
      'kb; DROP TABLE t',
      'sqlite',
      'sqlite_',
      'sqlite_x',
    ]) {
      expect(() => openTextIndexes(connection, { name }), name).toThrow(TypeError);
      expect(() => openVectorIndexes(connection, { name }), name).toThrow(TypeError);
    }
    for (const name of ['sqlitex', 'sqlite1']) {
      const index = openTextIndexes(connection, { name }).use({
        fields: ['body'],
        tokenizerVersion: 't',
      });
      index.put({ id: 'a', revision: 'r1', terms: { body: ['x'] } });
      index.markReady();
      expect(ids(index.search({ terms: ['x'], limit: 5 })), name).toEqual(['a']);
    }

    const texts = openTextIndexes(connection, { name: 'kb' });
    const names = (n: number) => Array.from({ length: n }, (_, i) => `f${i}`);
    for (const fields of [[], ['a', 'a'], ['a', 'b', 'a'], names(1000)]) {
      expect(() => texts.use({ fields, tokenizerVersion: 't' }), String(fields)).toThrow(TypeError);
    }
    // 999 个字段时写入与搜索都可以。
    const wide = texts.use({ fields: names(999), tokenizerVersion: 't' });
    wide.put({
      id: 'a',
      revision: 'r1',
      terms: Object.fromEntries(names(999).map((field) => [field, ['x']])),
    });
    wide.markReady();
    expect(ids(wide.search({ terms: ['x'], limit: 5, weights: { f998: 2 } }))).toEqual(['a']);

    // NaN 与 Infinity 在 JSON 中都是 null，此前会得到同一个 id。
    const vectors = openVectorIndexes(connection, { name: 'kb' });
    for (const dimension of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53]) {
      expect(() => vectors.use({ ...vectorIdentity, dimension }), String(dimension)).toThrow(
        RangeError
      );
    }
    expect(vectors.list()).toEqual([]);
  });

  test('FTS-1 词元原样成为索引词，大小写折叠、重音保留，空词元、含空白或 U+0000、不良构、超过 21845 字节时抛 TypeError 且不写入', () => {
    const connection = open();
    const index = openTextIndexes(connection, { name: 'kb' }).use({
      fields: ['body'],
      tokenizerVersion: 't',
    });
    const tokens = [
      'my_func',
      'c++',
      '网络',
      '络请',
      'Café',
      'ΣΑΣ',
      '👩\u200D💻', // 零宽连接符组成的表情
      'soft\u00ADhyphen', // 软连字符
      'a\u2060b', // 词连接符
      'x\u180Ey', // 蒙古文元音分隔符
      'v1.2.3',
      'x\uFFFD',
      'a\uFEFFb', // U+FEFF 不是 Unicode 空白，JavaScript 的 \s 却包括它
      // 恰好 21845 字节的词元原样保存，只差最后一个字符的不会混同。
      `${'x'.repeat(21844)}a`,
      `${'x'.repeat(21844)}b`,
      `${'网'.repeat(7281)}ab`,
      `${'\u{1F600}'.repeat(5461)}a`,
      // U+023A 折叠为 U+2C65，由 2 字节变为 3 字节：折叠后 32767 字节，仍在 FTS5 的 32768 字节之内。
      `${'\u023A'.repeat(10922)}a`,
      `${'\u023A'.repeat(10922)}b`,
    ];
    tokens.forEach((token, i) => {
      index.put({ id: `d${i}`, revision: 'r1', terms: { body: [token] } });
    });
    index.markReady();
    const find = (term: string) => ids(index.search({ terms: [term], limit: 50 }));
    tokens.forEach((token, i) => {
      expect(find(token), token.slice(0, 20)).toEqual([`d${i}`]);
    });
    expect(find('MY_FUNC')).toEqual(['d0']);
    expect(find('C++')).toEqual(['d1']);
    expect(find('CAFÉ')).toEqual(['d4']);
    expect(find('σασ')).toEqual(['d5']);
    for (const part of [
      'my',
      'func',
      'c',
      '网',
      '络',
      'cafe',
      '👩',
      '💻',
      'soft',
      'a',
      'x',
      'v1',
    ]) {
      expect(find(part), part).toEqual([]);
    }

    // U+0000 与孤立代理项：FTS5 会在 U+0000 处切开词元、截断查询，node:sqlite 会把孤立代理项换成 U+FFFD。
    const rejected = [
      '',
      ' ',
      'a b',
      'a\tb',
      'a\nb',
      'a\u00A0b',
      'a\u3000b',
      'a\u2028b',
      'a\u0085b',
    ];
    rejected.push('\u0000', 'a\u0000b', 'x\uD83D', '\uDE00');
    // 超过 21845 字节的词元折叠后可能超过 32768 字节而被截断，与前缀相同的词元混同：
    // 12000 个 U+023A 加 x 与加 y（24001 字节）在旧上限 32768 之下实测混同。
    rejected.push('x'.repeat(21846), '网'.repeat(7282), `${'\u{1F600}'.repeat(5461)}ab`);
    rejected.push(`${'\u023A'.repeat(10922)}ab`, `${'\u023A'.repeat(12000)}x`, 'x'.repeat(32768));
    for (const bad of rejected) {
      const label = JSON.stringify(bad.slice(0, 20));
      expect(
        () => index.put({ id: 'bad', revision: 'r1', terms: { body: ['ok', bad] } }),
        label
      ).toThrow(TypeError);
      expect(() => index.search({ terms: ['ok', bad], limit: 1 }), label).toThrow(TypeError);
    }
    expect(index.verify([{ id: 'bad', revision: 'r1' }]).missing).toEqual(['bad']);
    // 第一次写入就被拒绝时，连表都不建。
    const fresh = openTextIndexes(connection, { name: 'kb' }).use({
      fields: ['body'],
      tokenizerVersion: 'fresh',
    });
    for (const bad of ['a b', 'a\u0000b', 'x\uD83D']) {
      expect(() => fresh.put({ id: 'a', revision: 'r1', terms: { body: [bad] } })).toThrow(
        TypeError
      );
    }
    expect(tables(connection).some((t) => t.includes(fresh.id))).toBe(false);
  });

  test('FTS-2 查询词元不会被当作查询语法，词元列表为空时返回空结果且 exhausted 为真', () => {
    const connection = open();
    const index = openTextIndexes(connection, { name: 'kb' }).use({
      fields: ['title', 'body'],
      tokenizerVersion: 't',
    });
    const syntax = [
      'NEAR',
      'AND',
      'OR',
      'NOT',
      'a-b',
      'net*',
      '*',
      'body:网络',
      'c0:x',
      '{c0}:x',
      'say"hi',
      '"',
      '(x',
      'x)',
      '^x',
      '+x',
      'NEAR/2',
    ];
    syntax.forEach((token, i) => {
      index.put({ id: `d${i}`, revision: 'r1', terms: { title: [token], body: ['filler'] } });
    });
    index.put({ id: 'plain', revision: 'r1', terms: { title: ['net', 'x', 'b', 'hi'], body: [] } });
    index.markReady();
    syntax.forEach((token, i) => {
      expect(ids(index.search({ terms: [token], limit: 50 })), token).toEqual([`d${i}`]);
    });
    expect(ids(index.search({ terms: syntax, limit: 50 }))).toHaveLength(syntax.length);
    expect(index.search({ terms: [], limit: 5 })).toEqual({
      status: 'ok',
      hits: [],
      exhausted: true,
    });
  });

  test('FTS-3 排序使用按字段加权的 BM25', () => {
    const connection = open();
    const index = openTextIndexes(connection, { name: 'kb' }).use({
      fields: ['title', 'body'],
      tokenizerVersion: 't',
    });
    const docs: Record<string, { title: string[]; body: string[] }> = {
      a: { title: ['cache'], body: ['x', 'y', 'z', 'w'] },
      b: { title: ['x'], body: ['cache', 'cache', 'y'] },
      c: { title: ['y', 'y'], body: ['z'] },
      d: { title: ['w'], body: ['cache', 'q'] },
    };
    for (let i = 0; i < 8; i++) {
      docs[`f${i}`] = { title: [`n${i}`], body: ['q', 'r', 's'].slice(0, (i % 3) + 1) };
    }
    for (const [id, terms] of Object.entries(docs)) {
      index.put({ id, revision: 'r1', terms });
    }
    index.markReady();

    // FTS5 的 bm25：k1 = 1.2，b = 0.75，idf 不大于 0 时取 1e-6；
    // 词频按字段权重加权，文档长度是全部字段的词元数。
    const expected = (terms: string[], weights: { title: number; body: number }) => {
      const rows = Object.values(docs);
      const avgdl = rows.reduce((n, d) => n + d.title.length + d.body.length, 0) / rows.length;
      const scores = Object.entries(docs).map(([id, d]) => {
        let score = 0;
        for (const term of terms) {
          const hits = rows.filter((r) => r.title.includes(term) || r.body.includes(term)).length;
          const idf = Math.log((rows.length - hits + 0.5) / (hits + 0.5));
          const freq =
            weights.title * d.title.filter((t) => t === term).length +
            weights.body * d.body.filter((t) => t === term).length;
          const length = d.title.length + d.body.length;
          score +=
            ((idf > 0 ? idf : 1e-6) * (freq * 2.2)) /
            (freq + 1.2 * (0.25 + (0.75 * length) / avgdl));
        }
        const matched = terms.some((t) => d.title.includes(t) || d.body.includes(t));
        return { id, score, matched };
      });
      return scores
        .filter((s) => s.matched)
        .sort((x, y) => y.score - x.score || (x.id < y.id ? -1 : 1));
    };
    for (const [terms, weights] of [
      [['cache'], { title: 1, body: 1 }],
      [['cache'], { title: 10, body: 1 }],
      [['cache'], { title: 1, body: 10 }],
      [['cache', 'y'], { title: 2.5, body: 0.5 }],
      // 权重为 0 的字段不贡献分数：只在该字段命中的文档分数为 0，但仍是命中。
      [['cache'], { title: 0, body: 1 }],
      [['cache', 'y'], { title: 1, body: 0 }],
    ] as const) {
      const result = index.search({ terms, limit: 20, weights });
      if (result.status !== 'ok') {
        throw new Error('not ready');
      }
      const want = expected([...terms], weights);
      expect(result.hits.map((hit) => hit.id)).toEqual(want.map((w) => w.id));
      result.hits.forEach((hit, i) => {
        expect(hit.score).toBeCloseTo(want[i]!.score, 10);
      });
    }
    // 缺省权重为 1，可以只给一部分字段。
    expect(index.search({ terms: ['cache'], limit: 20 })).toEqual(
      index.search({ terms: ['cache'], limit: 20, weights: { title: 1 } })
    );
    expect(ids(index.search({ terms: ['cache'], limit: 1, weights: { title: 10 } }))).toEqual([
      'a',
    ]);
    expect(ids(index.search({ terms: ['cache'], limit: 1, weights: { body: 10 } }))).toEqual(['b']);

    // 只取自有属性：继承来的值不算，取到的值须为 0 到 1000000 之间的数。
    const inherited = Object.create({ title: 10 }) as { title: number };
    expect(index.search({ terms: ['cache'], limit: 20, weights: inherited })).toEqual(
      index.search({ terms: ['cache'], limit: 20 })
    );
    for (const value of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      -1e-9,
      // 上限 1000000：此前取 1e308 时 BM25 的中间值溢出，score 不再是有限数。
      1e308,
      Number.MAX_VALUE,
      1_000_000.0000001,
    ]) {
      expect(
        () => index.search({ terms: ['cache'], limit: 5, weights: { body: value } }),
        String(value)
      ).toThrow(RangeError);
    }
    // 恰好 1000000 可以，所有字段都取上限时 score 仍是有限数。
    for (const weights of [{ title: 1_000_000 }, { title: 1_000_000, body: 1_000_000 }]) {
      const result = index.search({ terms: ['cache', 'sqlite'], limit: 20, weights });
      expect(result.status === 'ok' && result.hits.length).toBeGreaterThan(0);
      expect(
        result.status === 'ok' && result.hits.every((hit) => Number.isFinite(hit.score)),
        JSON.stringify(weights)
      ).toBe(true);
    }
    for (const value of [undefined, '2', null]) {
      const weights = { title: value } as unknown as { title: number };
      expect(() => index.search({ terms: ['cache'], limit: 5, weights }), String(value)).toThrow(
        RangeError
      );
    }
  });

  test('FTS-3 字段名与 Object.prototype 的成员同名时，weights 缺省或只给出其他字段都按 1 计算', () => {
    const connection = open();
    const fields = ['constructor', 'toString', '__proto__', 'body'] as const;
    const index = openTextIndexes(connection, { name: 'kb' }).use({
      fields,
      tokenizerVersion: 't',
    });
    const terms = (values: string[]) =>
      Object.fromEntries(fields.map((field, i) => [field, [values[i]!]])) as Record<
        (typeof fields)[number],
        string[]
      >;
    index.put({ id: 'a', revision: 'r1', terms: terms(['x', 'y', 'z', 'w']) });
    index.put({ id: 'b', revision: 'r1', terms: terms(['y', 'x', 'w', 'z']) });
    index.markReady();
    // TypeScript 会拿 Object.prototype 的成员检查这些可选属性，只能断言类型。
    const weights = (value: object) => value as Partial<Record<(typeof fields)[number], number>>;
    const plain = index.search({ terms: ['x', 'z'], limit: 5 });
    expect(ids(plain)).toEqual(['a', 'b']);
    expect(index.search({ terms: ['x', 'z'], limit: 5, weights: {} })).toEqual(plain);
    expect(index.search({ terms: ['x', 'z'], limit: 5, weights: weights({ body: 1 }) })).toEqual(
      plain
    );
    // 给出的同名字段照常生效。
    expect(
      ids(index.search({ terms: ['x'], limit: 5, weights: weights({ toString: 5 }) }))
    ).toEqual(['b', 'a']);
  });

  test('VEC-1 向量长度等于 dimension、分量有限且范数大于 0，否则抛 TypeError 且不写入', () => {
    const connection = open();
    const indexes = openVectorIndexes(connection, { name: 'kb' });
    const index = indexes.use(vectorIdentity);
    const bad = [
      new Float32Array(D - 1).fill(1),
      new Float32Array(D + 1).fill(1),
      new Float32Array(D * 2).fill(1),
      Float32Array.from([1, Number.NaN, 0, 0]),
      Float32Array.from([1, Number.POSITIVE_INFINITY, 0, 0]),
      Float32Array.from([Number.NEGATIVE_INFINITY, 0, 0, 0]),
      new Float32Array(D),
    ];
    for (const vector of bad) {
      expect(() => index.put({ id: 'bad', revision: 'r1', vector }), String(vector)).toThrow(
        TypeError
      );
      expect(() => index.search({ vector, limit: 1 }), String(vector)).toThrow(TypeError);
    }
    // 第一次写入就被拒绝：没有登记，也没有建表。
    expect(indexes.list()).toEqual([]);
    expect(tables(connection)).toEqual([]);

    // 范数大于 0 的最小值、float32 的最大值都可以写入。
    index.put({ id: 'tiny', revision: 'r1', vector: Float32Array.from([1e-45, 0, 0, 0]) });
    index.put({ id: 'huge', revision: 'r1', vector: Float32Array.from([3.4e38, 3.4e38, 0, 0]) });
    index.put({ id: 'kept', revision: 'r1', vector: unit(1) });
    for (const vector of bad) {
      expect(() => index.put({ id: 'kept', revision: 'r2', vector })).toThrow(TypeError);
    }
    index.markReady();
    for (const vector of bad) {
      expect(() => index.search({ vector, limit: 1 })).toThrow(TypeError);
    }
    expect(index.verify([{ id: 'kept', revision: 'r1' }])).toMatchObject({ stale: [] });
    const result = index.search({ vector: unit(0), limit: 3 });
    if (result.status !== 'ok') {
      throw new Error('not ready');
    }
    expect(result.hits.map((hit) => hit.id)).toEqual(['tiny', 'huge', 'kept']);
    expect(result.hits.map((hit) => hit.score)).toEqual([
      expect.closeTo(1, 12),
      expect.closeTo(Math.SQRT1_2, 12),
      0,
    ]);
  });

  test('VEC-2 score 与双精度暴力计算之差不超过 (d+2)·2^-51，暴力计算中分数差超过该界两倍的两条先后与之相同', () => {
    const connection = open();
    // 双精度暴力计算：点积与两个平方和都按分量次序累加，点积除以两个范数之积。
    const cosine = (a: Float32Array, b: Float32Array) => {
      let dot = 0;
      let na = 0;
      let nb = 0;
      for (let j = 0; j < a.length; j++) {
        dot += a[j]! * b[j]!;
        na += a[j]! * a[j]!;
        nb += b[j]! * b[j]!;
      }
      return dot / (Math.sqrt(na) * Math.sqrt(nb));
    };
    // 返回一次搜索违反契约之处：条数不对；分数与暴力计算之差超过 ε；
    // 排在后面或落在结果之外的一条，暴力计算的分数高出 2ε 以上。
    const violations = (
      stored: ReadonlyMap<string, Float32Array>,
      query: { vector: Float32Array; limit: number; among?: ReadonlySet<string> },
      result: SearchResult
    ) => {
      if (result.status !== 'ok') {
        return ['not-ready'];
      }
      const epsilon = (query.vector.length + 2) * 2 ** -51;
      const brute = new Map(
        [...stored]
          .filter(([id]) => !query.among || query.among.has(id))
          .map(([id, vector]) => [id, cosine(vector, query.vector)])
      );
      const found: string[] = [];
      if (result.hits.length !== Math.min(query.limit, brute.size)) {
        found.push(`${result.hits.length} hits`);
      }
      const rank = new Map(result.hits.map((hit, i) => [hit.id, i]));
      result.hits.forEach((hit, i) => {
        const want = brute.get(hit.id)!;
        if (!(Math.abs(hit.score - want) <= epsilon)) {
          found.push(`${hit.id}: ${hit.score} vs ${want}`);
        }
        for (const [other, score] of brute) {
          if ((rank.get(other) ?? Number.POSITIVE_INFINITY) > i && score - want > 2 * epsilon) {
            found.push(`${other} after ${hit.id}`);
          }
        }
      });
      return found;
    };
    const random = seeded(42);

    // 近似重复：每 50 条共用一个中心，只差 1e-4 量级的扰动，余弦彼此只差约 1e-8。
    const dimension = 32;
    const index = openVectorIndexes(connection, { name: 'kb' }).use({
      ...vectorIdentity,
      dimension,
    });
    const centers = Array.from({ length: 8 }, () =>
      Float32Array.from({ length: dimension }, () => random() - 0.5)
    );
    const stored = new Map<string, Float32Array>();
    connection.atomic(() => {
      for (let i = 0; i < 400; i++) {
        const center = centers[i % centers.length]!;
        const scale = 0.5 + random() * 4;
        const vector = Float32Array.from(center, (v) => (v + (random() - 0.5) * 2e-4) * scale);
        const id = `v${i}`;
        stored.set(id, vector);
        index.put({ id, revision: 'r1', vector });
      }
    });
    index.markReady();
    const subset = new Set([...stored.keys()].filter((_, i) => i % 3 === 0));
    for (let q = 0; q < 40; q++) {
      const center = centers[q % centers.length]!;
      const vector = Float32Array.from(center, (v) => v + (random() - 0.5) * 1e-3);
      for (const query of [
        { vector, limit: 10 },
        { vector, limit: 10, among: subset },
      ]) {
        expect(violations(stored, query, index.search(query)), String(q)).toEqual([]);
      }
    }

    // 高维：误差随维度增长，常数向量的舍入误差同向累积，最接近误差界；
    // 常数向量之间、同向的倍数之间余弦在数学上相等，先后不作保证，只查误差界。
    const wide = 4096;
    const high = openVectorIndexes(connection, { name: 'high' }).use({
      ...vectorIdentity,
      dimension: wide,
    });
    const base = Float32Array.from({ length: wide }, () => random() - 0.5);
    const kinds = [
      () => new Float32Array(wide).fill(0.05 + random()),
      () => {
        const level = 0.05 + random();
        return Float32Array.from({ length: wide }, () => level * (1 + random() * 1e-3));
      },
      () => Float32Array.from({ length: wide }, () => random() - 0.5),
      () =>
        Float32Array.from(base, (v) => v * [1, 2, 0.5, 1024, 3, 0.1, 7][Math.floor(random() * 7)]!),
    ];
    const rows = new Map<string, Float32Array>();
    connection.atomic(() => {
      for (let i = 0; i < 48; i++) {
        const vector = kinds[i % kinds.length]!();
        rows.set(`h${i}`, vector);
        high.put({ id: `h${i}`, revision: 'r1', vector });
      }
    });
    high.markReady();
    for (const make of kinds) {
      const vector = make();
      for (const query of [
        { vector, limit: 48 },
        { vector, limit: 5 },
      ]) {
        expect(violations(rows, query, high.search(query))).toEqual([]);
      }
    }

    // 余弦只看方向：同向为 1，反向为 -1，正交为 0，与长度无关。
    const basis = openVectorIndexes(connection, { name: 'basis' }).use(vectorIdentity);
    basis.put({ id: 'same', revision: 'r1', vector: Float32Array.from([3, 4, 0, 0]) });
    basis.put({ id: 'opposite', revision: 'r1', vector: Float32Array.from([-0.3, -0.4, 0, 0]) });
    basis.put({ id: 'orthogonal', revision: 'r1', vector: Float32Array.from([4, -3, 0, 0]) });
    basis.markReady();
    const result = basis.search({ vector: Float32Array.from([0.6, 0.8, 0, 0]), limit: 5 });
    expect(result.status === 'ok' && result.hits.map((hit) => hit.id)).toEqual([
      'same',
      'orthogonal',
      'opposite',
    ]);
    const scores = result.status === 'ok' ? result.hits.map((hit) => hit.score) : [];
    expect(scores[0]).toBeCloseTo(1, 12);
    expect(scores[1]).toBeCloseTo(0, 7);
    expect(scores[2]).toBeCloseTo(-1, 12);
  });
});

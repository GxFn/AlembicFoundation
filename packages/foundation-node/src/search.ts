import { createHash } from 'node:crypto';
import type { FactSink, Outcome } from '@alembic/foundation/observe';
import type { SqliteConnection } from './sqlite.js';

export interface Hit {
  id: string;
  revision: string;
  score: number;
}
export type SearchResult =
  | { status: 'ok'; hits: Hit[]; exhausted: boolean }
  | { status: 'not-ready' };
export interface Expected {
  id: string;
  revision: string;
}
export interface IndexInfo<I> {
  id: string;
  identity: I;
  ready: boolean;
  items: number;
}
export interface Index {
  readonly id: string;
  remove(id: string): void;
  markReady(): void;
  verify(expected: Iterable<Expected>): { missing: string[]; stale: string[]; orphan: string[] };
}

export interface TextIdentity<F extends string> {
  fields: readonly F[];
  tokenizerVersion: string;
}
export interface TextIndex<F extends string> extends Index {
  put(doc: { id: string; revision: string; terms: Record<F, readonly string[]> }): void;
  search(query: {
    terms: readonly string[];
    limit: number;
    weights?: Partial<Record<F, number>>;
    among?: ReadonlySet<string>;
  }): SearchResult;
}
export interface TextIndexes {
  use<F extends string>(identity: TextIdentity<F>): TextIndex<F>;
  list(): IndexInfo<TextIdentity<string>>[];
  drop(id: string): void;
}

export interface VectorIdentity {
  provider: string;
  model: string;
  modelRevision: string;
  dimension: number;
  inputProfile: string;
  projectionVersion: string;
}
export interface VectorIndex extends Index {
  put(item: { id: string; revision: string; vector: Float32Array }): void;
  search(query: { vector: Float32Array; limit: number; among?: ReadonlySet<string> }): SearchResult;
}
export interface VectorIndexes {
  use(identity: VectorIdentity): VectorIndex;
  list(): IndexInfo<VectorIdentity>[];
  drop(id: string): void;
}

// 每个身份一行。serial 每次登记都取新值，删除后重建也不重复；它与 version 一起判断向量矩阵是否过期。
const REGISTRY = `(
  serial INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  identity TEXT NOT NULL,
  ready INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 0
) STRICT`;
// FTS-1：除连接词元用的空格外，所有字符都是词元字符，词元不会被再次切分；大小写折叠，重音保留。
const TOKENIZE = `unicode61 remove_diacritics 0 categories 'L* M* N* P* S* Z* C*' separators ' '`;

interface State {
  serial: number;
  ready: number;
  version: number;
}

const digest = (canonical: string) =>
  createHash('sha256').update(canonical).digest('hex').slice(0, 16);

// IDX-10：name 拼进表名，SQLite 保留 sqlite 与 sqlite_ 开头的名字，等到第一次写入才会出错。
function checkName(name: string) {
  if (!/^(?!sqlite(?:_|$))[a-z][a-z0-9_]*$/.test(name)) {
    throw new TypeError(
      'search index name must match [a-z][a-z0-9_]* and not be sqlite or sqlite_*'
    );
  }
}
// IDX-4：SQLite 把负数 LIMIT 当作不限，恰好返回 limit 条就无从谈起。
function checkLimit(limit: number) {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new RangeError('search limit must be a positive integer');
  }
}
// IDX-9：node:sqlite 绑定时把孤立代理项换成 U+FFFD，不同的 id 或 revision 会变成同一个。
function checkKeys(...keys: string[]) {
  if (!keys.every((key) => key.isWellFormed())) {
    throw new TypeError('search ids and revisions must be well-formed UTF-16');
  }
}
// FTS-1：空词元、含空白（Unicode White_Space）或 U+0000 的词元会被 FTS5 切分或改变查询语义，
// 孤立代理项会被换成 U+FFFD；FTS5 把大小写折叠后超过 32768 字节的词元截断，前缀相同的不同词元
// 因此混同。折叠最多让编码变长到 1.5 倍（U+023A、U+023E），21845 字节以内的词元不会被截断。
function checkTokens(tokens: readonly string[]) {
  const bad = (token: string) =>
    token === '' ||
    /[\p{White_Space}\0]/u.test(token) ||
    !token.isWellFormed() ||
    Buffer.byteLength(token) > 21845;
  if (tokens.some(bad)) {
    throw new TypeError(
      'search token is empty, ill-formed, over 21845 bytes or has whitespace or U+0000'
    );
  }
  return tokens.join(' ');
}
// VEC-1：返回双精度范数，长度不符、分量非有限或范数为 0 时拒绝。
function norm(vector: Float32Array, dimension: number) {
  if (vector.length !== dimension) {
    throw new TypeError(`vector length must equal dimension ${dimension}`);
  }
  let sum = 0;
  for (const value of vector) {
    sum += value * value;
  }
  const result = Math.sqrt(sum);
  if (!(result > 0 && result < Number.POSITIVE_INFINITY)) {
    throw new TypeError('vector components must be finite with a non-zero norm');
  }
  return result;
}

// 每次搜索上报一条事实：返回结果记 OK，抛错记 FAILED；dispatched 表示参数有效且索引已就绪。
function observed(
  onFact: FactSink | undefined,
  op: 'search.text' | 'search.vector',
  run: (dispatch: () => void) => SearchResult
): SearchResult {
  const began = performance.now();
  let outcome: Outcome = 'FAILED';
  let dispatched = false;
  try {
    const result = run(() => {
      dispatched = true;
    });
    outcome = 'OK';
    return result;
  } finally {
    try {
      onFact?.({ op, outcome, dispatched, waitMs: 0, runMs: performance.now() - began });
    } catch {
      // OBS-3：观测失败不能影响搜索结果。
    }
  }
}

// 两种索引共用的登记、就绪、核对与删除。items(id) 是该索引存 id 与 revision 的表。
function catalog<I>(
  connection: SqliteConnection,
  registry: string,
  items: (id: string) => string,
  tables: (id: string) => string[]
) {
  // IDX-1、IDX-2：第一次写入前，或只读连接上，登记表可能还不存在。
  const exists = () =>
    connection
      .prepare('SELECT 1 FROM sqlite_schema WHERE type = ? AND name = ?')
      .get('table', registry) !== undefined;
  const state = (id: string) =>
    exists()
      ? connection
          .prepare<State>(`SELECT serial, ready, version FROM ${registry} WHERE id = ?`)
          .get(id)
      : undefined;
  // IDX-1：第一次 put 或 markReady 时才建表和登记，与写入同在一个 atomic 里。
  const ensure = (id: string, identity: string, create: string) => {
    if (!state(id)) {
      connection.exec(`CREATE TABLE IF NOT EXISTS ${registry} ${REGISTRY}; ${create}`);
      // IDX-3：FTS5 表在保存点内建出并写入后回滚到该保存点，同一事务之后的 SAVEPOINT 与 COMMIT
      // 都会失败（SQLite 3.54.1，只用 node:sqlite 即可复现：BEGIN; SAVEPOINT s; 建表; 写入;
      // ROLLBACK TO s; RELEASE s; SAVEPOINT s 得到 SQL logic error）。建表后先开关一次空保存点就不会。
      connection.atomic(() => undefined);
      connection.prepare(`INSERT INTO ${registry} (id, identity) VALUES (?, ?)`).run(id, identity);
    }
  };
  return {
    state,
    ensure,
    bump: (id: string) =>
      connection.prepare(`UPDATE ${registry} SET version = version + 1 WHERE id = ?`).run(id),
    markReady(id: string, identity: string, create: string) {
      connection.atomic(() => {
        ensure(id, identity, create);
        connection.prepare(`UPDATE ${registry} SET ready = 1 WHERE id = ?`).run(id);
      });
    },
    // IDX-7：只报告，不修复。IDX-6：库中的条目在一个读快照中读出，expected 在快照之外遍历。
    verify(id: string, expected: Iterable<Expected>) {
      const stored = new Map(
        connection.read(() =>
          state(id)
            ? connection
                .prepare<Expected>(`SELECT id, revision FROM ${items(id)} ORDER BY id`)
                .all()
                .map((row): [string, string] => [row.id, row.revision])
            : []
        )
      );
      const wanted = new Set<string>();
      const missing: string[] = [];
      const stale: string[] = [];
      for (const item of expected) {
        // IDX-7：同一 id 出现两次时，缺失会报两次，过期与否也可能前后矛盾。
        if (wanted.has(item.id)) {
          throw new TypeError('search verify expected ids must be unique');
        }
        wanted.add(item.id);
        const revision = stored.get(item.id);
        if (revision === undefined) {
          missing.push(item.id);
        } else if (revision !== item.revision) {
          stale.push(item.id);
        }
      }
      return { missing, stale, orphan: [...stored.keys()].filter((key) => !wanted.has(key)) };
    },
    // IDX-6：登记行与各表的条目数在同一个读快照中读出。
    list: () =>
      connection.read((): IndexInfo<I>[] => {
        if (!exists()) {
          return [];
        }
        const count = (id: string) =>
          connection.prepare<{ n: number }>(`SELECT count(*) AS n FROM ${items(id)}`).get()!.n;
        return connection
          .prepare<{ id: string; identity: string; ready: number }>(
            `SELECT id, identity, ready FROM ${registry} ORDER BY id`
          )
          .all()
          .map((row) => ({
            id: row.id,
            identity: JSON.parse(row.identity) as I,
            ready: row.ready === 1,
            items: count(row.id),
          }));
      }),
    // IDX-8：只删除登记过的身份，拼进表名的 id 因此总是自己算出的十六进制串。
    drop(id: string) {
      connection.atomic(() => {
        if (state(id)) {
          connection.exec(
            tables(id)
              .map((table) => `DROP TABLE ${table};`)
              .join(' ')
          );
          connection.prepare(`DELETE FROM ${registry} WHERE id = ?`).run(id);
        }
      });
    },
  };
}

export function openTextIndexes(
  connection: SqliteConnection,
  options: { name: string; onFact?: FactSink }
): TextIndexes {
  const { name, onFact } = options;
  checkName(name);
  const docs = (id: string) => `${name}_text_${id}`;
  const fts = (id: string) => `${name}_text_${id}_fts`;
  const shared = catalog<TextIdentity<string>>(connection, `${name}_text`, docs, (id) => [
    fts(id),
    docs(id),
  ]);

  function use<F extends string>(identity: TextIdentity<F>): TextIndex<F> {
    const fields = [...identity.fields];
    // IDX-10：没有字段时 FTS5 拒绝建表；bm25() 最多 1000 个参数，表本身占一个；重复的名字对应两列。
    if (fields.length === 0 || fields.length > 999 || new Set(fields).size !== fields.length) {
      throw new TypeError('search text fields must be 1 to 999 distinct names');
    }
    const canonical = JSON.stringify({ fields, tokenizerVersion: identity.tokenizerVersion });
    const id = digest(canonical);
    const [docTable, ftsTable] = [docs(id), fts(id)];
    // 字段按位置命名列，任何字段名都不会与 FTS5 的保留列冲突。
    const columns = fields.map((_, i) => `c${i}`).join(', ');
    const create = `CREATE TABLE ${docTable} (doc INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, revision TEXT NOT NULL) STRICT;
      CREATE VIRTUAL TABLE ${ftsTable} USING fts5(${columns}, content='', contentless_delete=1, tokenize="${TOKENIZE}");`;
    const unlink = (docId: string) => {
      const old = connection
        .prepare<{ doc: number }>(`SELECT doc FROM ${docTable} WHERE id = ?`)
        .get(docId);
      if (old) {
        connection.prepare(`DELETE FROM ${ftsTable} WHERE rowid = ?`).run(old.doc);
        connection.prepare(`DELETE FROM ${docTable} WHERE doc = ?`).run(old.doc);
      }
    };
    const select = (among: boolean) =>
      `SELECT d.id, d.revision, -bm25(${ftsTable}, ${fields.map(() => '?').join(', ')}) AS score
        FROM ${ftsTable} JOIN ${docTable} d ON d.doc = ${ftsTable}.rowid
        WHERE ${ftsTable} MATCH ?${among ? ' AND d.id IN (SELECT value FROM json_each(?))' : ''}
        ORDER BY score DESC, d.id LIMIT ?`;

    return {
      id,
      put({ id: docId, revision, terms }) {
        checkKeys(docId, revision);
        const values = fields.map((field) => checkTokens(terms[field]));
        connection.atomic(() => {
          shared.ensure(id, canonical, create);
          unlink(docId); // IDX-3：整体替换旧内容
          const { lastInsertRowid } = connection
            .prepare(`INSERT INTO ${docTable} (id, revision) VALUES (?, ?)`)
            .run(docId, revision);
          connection
            .prepare(
              `INSERT INTO ${ftsTable} (rowid, ${columns}) VALUES (?, ${fields.map(() => '?').join(', ')})`
            )
            .run(lastInsertRowid, ...values);
        });
      },
      remove(docId) {
        checkKeys(docId);
        connection.atomic(() => {
          if (shared.state(id)) {
            unlink(docId);
          }
        });
      },
      markReady: () => shared.markReady(id, canonical, create),
      verify: (expected) => shared.verify(id, expected),
      search: ({ terms, limit, weights, among }) =>
        observed(onFact, 'search.text', (dispatch) => {
          checkLimit(limit);
          checkTokens(terms);
          // FTS-3：只取自有属性，字段名与 Object.prototype 的成员同名时不会读到继承的函数；
          // 负数让命中越多分数越低；BM25 按命中累加权重，过大（如 1e308）时溢出，score 不再有限。
          const scale = fields.map((field) =>
            weights !== undefined && Object.hasOwn(weights, field) ? weights[field] : 1
          );
          if (!scale.every((value) => typeof value === 'number' && value >= 0 && value <= 1e6)) {
            throw new RangeError('search weights must be numbers from 0 to 1000000');
          }
          // IDX-4：among 在读取索引之前只迭代一次，它的方法不会在读快照中被调用。
          const allowed = among === undefined ? undefined : JSON.stringify([...among]);
          // IDX-6：就绪检查与查询在同一个读快照中。
          return connection.read((): SearchResult => {
            if (!shared.state(id)?.ready) {
              return { status: 'not-ready' };
            }
            dispatch();
            if (terms.length === 0) {
              return { status: 'ok', hits: [], exhausted: true }; // FTS-2
            }
            // FTS-2：每个词元加双引号，内部双引号加倍，任何词元都不会被当作查询语法。
            const match = terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' OR ');
            const rows = connection
              .prepare<Hit>(select(allowed !== undefined))
              .all(
                ...(scale as number[]),
                match,
                ...(allowed === undefined ? [] : [allowed]),
                limit + 1
              );
            return {
              status: 'ok',
              // IDX-11：node:sqlite 的行对象原型为 null，复制成普通对象；查询只选出签名中的三列。
              hits: rows.slice(0, limit).map((row) => ({ ...row })),
              exhausted: rows.length <= limit,
            };
          });
        }),
    };
  }

  return { use, list: () => shared.list(), drop: (id) => shared.drop(id) };
}

interface Matrix {
  serial: number;
  version: number;
  ids: string[];
  revisions: string[];
  values: Float32Array;
  inverse: Float64Array; // 每行范数的倒数
}

export function openVectorIndexes(
  connection: SqliteConnection,
  options: { name: string; onFact?: FactSink }
): VectorIndexes {
  const { name, onFact } = options;
  checkName(name);
  const table = (id: string) => `${name}_vector_${id}`;
  const shared = catalog<VectorIdentity>(connection, `${name}_vector`, table, (id) => [table(id)]);

  function use(identity: VectorIdentity): VectorIndex {
    const { dimension, inputProfile, model, modelRevision, projectionVersion, provider } = identity;
    // IDX-10：NaN 与 Infinity 在规范化 JSON 中都是 null；不是正整数时任何向量都写不进去。
    if (!Number.isSafeInteger(dimension) || dimension < 1) {
      throw new RangeError('search vector dimension must be a positive integer');
    }
    const canonical = JSON.stringify({
      dimension,
      inputProfile,
      model,
      modelRevision,
      projectionVersion,
      provider,
    });
    const id = digest(canonical);
    const items = table(id);
    // VEC-2：原样保存 float32 分量与双精度范数，余弦在双精度下计算，不因预先归一化的舍入改变排序。
    const create = `CREATE TABLE ${items} (id TEXT PRIMARY KEY, revision TEXT NOT NULL, vector BLOB NOT NULL, norm REAL NOT NULL) STRICT;`;
    let cached: Matrix | undefined;

    // 登记的 serial 与 version 都没变才沿用内存矩阵。
    function matrix(state: State, keep: boolean): Matrix {
      if (cached?.serial === state.serial && cached.version === state.version) {
        return cached;
      }
      cached = undefined; // 先放掉旧矩阵，重读时的峰值约为矩阵的两倍而不是三倍
      const rows = connection
        .prepare<{ id: string; revision: string; vector: Uint8Array; norm: number }>(
          `SELECT id, revision, vector, norm FROM ${items} ORDER BY id`
        )
        .all();
      const values = new Float32Array(rows.length * dimension);
      const bytes = new Uint8Array(values.buffer);
      const inverse = new Float64Array(rows.length);
      rows.forEach((row, i) => {
        bytes.set(row.vector, i * dimension * 4);
        inverse[i] = 1 / row.norm;
      });
      const loaded = {
        serial: state.serial,
        version: state.version,
        ids: rows.map((row) => row.id),
        revisions: rows.map((row) => row.revision),
        values,
        inverse,
      };
      // IDX-6：调用方事务中读到的矩阵用完即弃。回滚后 version 会退回并被下一次写入重新使用。
      if (keep) {
        cached = loaded;
      }
      return loaded;
    }

    return {
      id,
      put({ id: itemId, revision, vector }) {
        checkKeys(itemId, revision);
        const length = norm(vector, dimension);
        connection.atomic(() => {
          shared.ensure(id, canonical, create);
          connection
            .prepare(`INSERT OR REPLACE INTO ${items} VALUES (?, ?, ?, ?)`)
            .run(
              itemId,
              revision,
              new Uint8Array(vector.buffer, vector.byteOffset, vector.byteLength),
              length
            );
          shared.bump(id);
        });
      },
      remove(itemId) {
        checkKeys(itemId);
        connection.atomic(() => {
          if (
            shared.state(id) &&
            connection.prepare(`DELETE FROM ${items} WHERE id = ?`).run(itemId).changes > 0
          ) {
            shared.bump(id);
          }
        });
      },
      markReady: () => shared.markReady(id, canonical, create),
      verify: (expected) => shared.verify(id, expected),
      search: ({ vector, limit, among }) =>
        observed(onFact, 'search.vector', (dispatch) => {
          checkLimit(limit);
          const length = norm(vector, dimension);
          // IDX-4：among 在读取索引之前只迭代一次，之后只查这份副本。
          const allowed = among === undefined ? undefined : new Set([...among]);
          // IDX-6：调用前不在事务中，read() 开启的快照只含已提交内容，读到的矩阵可以留下。
          const keep = !connection.inTransaction;
          return connection.read((): SearchResult => {
            const state = shared.state(id);
            if (!state?.ready) {
              return { status: 'not-ready' };
            }
            dispatch();
            const query = Float64Array.from(vector, (value) => value / length);
            const { ids, revisions, values, inverse } = matrix(state, keep);
            // 行按 id 升序载入，按行号顺序扫描：同分时先到的 id 较小，排在前面（IDX-5）。
            const top: number[] = [];
            const scores: number[] = [];
            let matched = 0;
            for (let row = 0; row < ids.length; row++) {
              if (allowed !== undefined && !allowed.has(ids[row]!)) {
                continue; // IDX-4：过滤先于截断
              }
              matched++;
              let dot = 0;
              for (let j = 0, offset = row * dimension; j < dimension; j++) {
                dot += values[offset + j]! * query[j]!;
              }
              const score = dot * inverse[row]!;
              if (top.length === limit && score <= scores[limit - 1]!) {
                continue;
              }
              let at = top.length;
              while (at > 0 && scores[at - 1]! < score) {
                at--;
              }
              top.splice(at, 0, row);
              scores.splice(at, 0, score);
              if (top.length > limit) {
                top.pop();
                scores.pop();
              }
            }
            return {
              status: 'ok',
              hits: top.map((row, i) => ({
                id: ids[row]!,
                revision: revisions[row]!,
                score: scores[i]!,
              })),
              exhausted: matched <= limit,
            };
          });
        }),
    };
  }

  return { use, list: () => shared.list(), drop: (id) => shared.drop(id) };
}

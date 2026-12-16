// Agent 记忆事务对照：用 Agent 已编译的 MemoryStore / MemoryConsolidator，分别接三种 node:sqlite 连接。
// 用法：HOME=<临时目录> node 04-agent-memory.mjs <AlembicAgent 目录>
// 只用内存库；只读导入 Agent 的 dist，不写入 Agent 仓库。
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const agentDir = process.argv[2];
const { MemoryStore, MemoryConsolidator } = await import(path.join(agentDir, 'dist/index.js'));

// A：原样 DatabaseSync（没有 transaction 方法）
const plain = () => new DatabaseSync(':memory:');

// B：只包一层 BEGIN/COMMIT，不处理嵌套
function flat() {
  const db = new DatabaseSync(':memory:');
  return Object.assign(Object.create(null), {
    prepare: (s) => db.prepare(s), exec: (s) => db.exec(s), close: () => db.close(),
    transaction: (fn) => (...args) => {
      db.exec('BEGIN');
      try { const r = fn(...args); db.exec('COMMIT'); return r; } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
    },
  });
}

// C：外层 BEGIN IMMEDIATE，内层 SAVEPOINT（建议的 atomic 语义）
function nested() {
  const db = new DatabaseSync(':memory:');
  let n = 0;
  return Object.assign(Object.create(null), {
    prepare: (s) => db.prepare(s), exec: (s) => db.exec(s), close: () => db.close(),
    transaction: (fn) => (...args) => {
      if (db.isTransaction) {
        const sp = `sp${++n}`;
        db.exec(`SAVEPOINT ${sp}`);
        try { const r = fn(...args); db.exec(`RELEASE ${sp}`); return r; } catch (e) { if (db.isTransaction) db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`); throw e; }
      }
      db.exec('BEGIN IMMEDIATE');
      try { const r = fn(...args); db.exec('COMMIT'); return r; } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e; }
    },
  });
}

function scenarios(open) {
  const res = {};
  const run = (name, f) => { const db = open(); try { res[name] = f(db); } catch (e) { res[name] = `THREW ${e.code ?? ''} ${e.message}`.slice(0, 120); } finally { try { db.close(); } catch {} } };
  run('constructAndAdd', (db) => { const s = new MemoryStore(db); s.add({ type: 'fact', content: 'Prefer node sqlite in foundation' }); return s.size(); });
  run('rollbackOnLaterFailure', (db) => {
    const s = new MemoryStore(db);
    const original = 'Use a transaction to update persistent memories';
    const { id } = s.add({ type: 'fact', content: original });
    const add = s.add.bind(s);
    s.add = () => { throw new Error('simulated write failure'); };
    try {
      new MemoryConsolidator(s).consolidate([
        { type: 'fact', content: 'Do not use a transaction to update persistent memories', importance: 8 },
        { type: 'fact', content: 'Quartz geometry defines a blue triangle', importance: 5 },
      ]);
      return 'NO THROW';
    } catch (e) {
      s.add = add;
      return `${e.message.slice(0, 40)} -> ` + (s.get(id)?.content === original ? 'rolled back' : `NOT rolled back: ${s.get(id)?.content}`);
    }
  });
  run('bootstrapReplaceNestedCompact', (db) => {
    const s = new MemoryStore(db);
    s.add({ type: 'fact', content: 'Old bootstrap fact from previous generation', source: 'bootstrap' });
    s.add({ type: 'preference', content: 'User pinned preference must survive', source: 'user' });
    new MemoryConsolidator(s).consolidate(
      [{ type: 'fact', content: 'New bootstrap fact one about module layout', importance: 6 }, { type: 'fact', content: 'Second fresh bootstrap fact about storage engine', importance: 6 }],
      { bootstrapSession: 'b2', clearPreviousBootstrap: true }
    );
    return { total: s.size(), bootstrap: s.size({ source: 'bootstrap' }), user: s.size({ source: 'user' }) };
  });
  run('bootstrapReplaceFailsMidway', (db) => {
    const s = new MemoryStore(db);
    s.add({ type: 'fact', content: 'Old bootstrap fact from previous generation', source: 'bootstrap' });
    s.add({ type: 'preference', content: 'User pinned preference must survive', source: 'user' });
    let calls = 0; const add = s.add.bind(s);
    s.add = (m) => { if (++calls === 2) throw new Error('second insert fails'); return add(m); };
    try {
      new MemoryConsolidator(s).consolidate(
        [{ type: 'fact', content: 'New bootstrap fact one about module layout', importance: 6 }, { type: 'fact', content: 'Second fresh bootstrap fact about storage engine', importance: 6 }],
        { bootstrapSession: 'b2', clearPreviousBootstrap: true }
      );
    } catch (e) { var err = e.message; }
    s.add = add;
    return { err, total: s.size(), bootstrap: s.size({ source: 'bootstrap' }), user: s.size({ source: 'user' }) };
  });
  return res;
}

console.log(JSON.stringify({ plain: scenarios(plain), flat: scenarios(flat), nested: scenarios(nested) }, null, 1));

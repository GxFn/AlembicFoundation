// 契约编号对照：architecture.md 第 5 节、contract.json、测试标题三者的编号集合必须完全一致。
import { join } from 'node:path';
import ts from 'typescript';
import { finish, read, readJson, rel, root, walk } from './lib.mjs';

const problems = [];
const pattern = /\b[A-Z]+-\d+\b/g;

const doc = read('docs/architecture.md');
const start = doc.search(/^## 5 /m);
const end = doc.search(/^## 6 /m);
if (start < 0 || end < start) {
  problems.push('docs/architecture.md: cannot locate section 5');
}
const docIds = [...doc.slice(start, end).matchAll(/^- `([A-Z]+-\d+)`/gm)].map((m) => m[1]);

const contractIds = [];
for (const [name, mod] of Object.entries(readJson('contract.json').modules)) {
  for (const [id, meaning] of Object.entries(mod.contracts)) {
    contractIds.push(id);
    if (typeof meaning !== 'string' || meaning.length === 0) {
      problems.push(`contract.json: ${name}.${id} needs a one-line meaning`);
    }
  }
}

// 只认 test(...) / it(...) 的标题，注释或普通字符串里的编号不算覆盖。
const testIds = new Set();
for (const file of walk(join(root, 'tests'), (p) => p.endsWith('.test.ts'))) {
  const source = ts.createSourceFile(file, read(rel(file)), ts.ScriptTarget.Latest, true);
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee)
        ? callee.text
        : ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
          ? callee.expression.text
          : '';
      const title = node.arguments[0];
      if ((name === 'test' || name === 'it') && title && ts.isStringLiteralLike(title)) {
        for (const m of title.text.matchAll(pattern)) {
          testIds.add(m[0]);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
}

const compare = (label, a, b) => {
  const missing = [...new Set(a)].filter((id) => !b.includes(id));
  if (missing.length > 0) {
    problems.push(`${label}: ${missing.join(', ')}`);
  }
};
const duplicates = (label, ids) => {
  const seen = ids.filter((id, i) => ids.indexOf(id) !== i);
  if (seen.length > 0) {
    problems.push(`${label} duplicates: ${seen.join(', ')}`);
  }
};
duplicates('architecture.md', docIds);
duplicates('contract.json', contractIds);
compare('in architecture.md but not contract.json', docIds, contractIds);
compare('in contract.json but not architecture.md', contractIds, docIds);
compare('in architecture.md but no test title', docIds, [...testIds]);
compare('in test titles but not architecture.md', [...testIds], docIds);

finish(
  'contracts',
  problems,
  `${docIds.length} contract ids matched in doc, contract.json and tests`
);

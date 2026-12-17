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
// 测试标题里只有前缀已登记的才是契约编号：UTF-8、UTF-16 之类的写法不是。
const prefixes = new Set(contractIds.map((id) => id.replace(/-\d+$/, '')));

// 只认会真正执行的 test(...) / it(...)：直接调用、带回调、选项里没有 skip/todo/fails，
// 外层 describe 也没有修饰。注释、普通字符串和 test.skip 等修饰调用里的编号都不算覆盖。
// 可复用的契约测试套件（tests/*-contract.ts，由各包的 .test.ts 调用）同样计入。
const skipped = new Set(['skip', 'todo', 'fails']);
const testIds = new Set();
const suite = (p) => p.endsWith('.test.ts') || /^tests\/[^/]+-contract\.ts$/.test(rel(p));
for (const file of walk(join(root, 'tests'), suite)) {
  const source = ts.createSourceFile(file, read(rel(file)), ts.ScriptTarget.Latest, true);
  const visit = (node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) {
        if (['describe', 'test', 'it'].includes(callee.expression.text)) {
          return; // 修饰调用：不计入，也不看其中嵌套的测试
        }
      }
      const [title, ...rest] = node.arguments;
      const runs =
        rest.some((a) => ts.isFunctionLike(a)) &&
        !rest.some(
          (a) =>
            ts.isObjectLiteralExpression(a) &&
            a.properties.some((p) => p.name && skipped.has(p.name.getText(source)))
        );
      if (
        ts.isIdentifier(callee) &&
        (callee.text === 'test' || callee.text === 'it') &&
        title &&
        ts.isStringLiteralLike(title) &&
        runs
      ) {
        for (const m of title.text.matchAll(pattern)) {
          if (prefixes.has(m[0].replace(/-\d+$/, ''))) {
            testIds.add(m[0]);
          }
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

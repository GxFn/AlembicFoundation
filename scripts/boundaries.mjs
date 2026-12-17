// 依赖边界：基于 TypeScript 语法树扫描源码与产物，拒绝未声明的第三方导入、反向导入、
// 未声明的内部运行时导入，以及基础包里的任何 node: 导入。同时核对清单、精确版本与错误码。
// 另按架构文档 6.1 强制两条：每处捕获错误的代码注明契约编号；每个模块不超过行数预算。
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { finish, read, readJson, root, sameSet } from './lib.mjs';

const contract = readJson('contract.json');
const version = readJson('package.json').version;
const problems = [];
const names = Object.keys(contract.packages);

// 架构 6.1：catch 子句、.catch() 和带第二个参数的 .then() 必须在所在语句前后或内部的注释里写明契约编号。
// 编号须属于本模块（含它实现的模块，如适配器实现 language），或属于 OBS：上报失败隔离是跨模块契约。
function catchesWithoutContract(file, source, own) {
  const text = source.getFullText();
  const missing = [];
  const commentsOf = (node) => {
    const ranges = [
      ...(ts.getLeadingCommentRanges(text, node.getFullStart()) ?? []),
      ...(ts.getTrailingCommentRanges(text, node.end) ?? []),
    ];
    const inner = text.slice(node.getStart(source), node.end);
    return (
      ranges.map((r) => text.slice(r.pos, r.end)).join('\n') +
      (inner.match(/\/\/.*|\/\*[\s\S]*?\*\//g) ?? []).join('\n')
    );
  };
  const statementOf = (node) => {
    let at = node;
    while (at.parent && !ts.isBlock(at.parent) && !ts.isSourceFile(at.parent)) {
      at = at.parent;
    }
    return at;
  };
  const visit = (node) => {
    let target;
    if (ts.isCatchClause(node)) {
      target = [node, node.parent];
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (method === 'catch' || (method === 'then' && node.arguments.length > 1)) {
        target = [statementOf(node)];
      }
    }
    if (target) {
      const found =
        target
          .map(commentsOf)
          .join('\n')
          .match(/\b[A-Z]+-\d+\b/g) ?? [];
      if (!found.some((id) => id in own || id in contract.modules.observe.contracts)) {
        const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
        missing.push(
          `${file}:${line}: error handling without a contract id of this module in its comments`
        );
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return missing;
}

// 行数预算只计代码行：空行和纯注释行不计。
function codeLines(text) {
  let inBlock = false;
  let count = 0;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (inBlock) {
      inBlock = !line.includes('*/');
    } else if (line.startsWith('/*')) {
      inBlock = !line.includes('*/');
    } else if (line !== '' && !line.startsWith('//')) {
      count++;
    }
  }
  return count;
}
let scanned = 0;

// 返回 { runtime, types, faults }：运行时导入、仅类型导入、new Fault('X') 中的错误码。
function scan(file) {
  const text = read(file);
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out = { runtime: [], types: [], faults: [] };
  if (file.endsWith('.ts') && !file.endsWith('.d.ts')) {
    const mod = contract.modules[file.split('/').pop().replace('.ts', '')];
    const own = { ...mod.contracts, ...contract.modules[mod.implements]?.contracts };
    problems.push(...catchesWithoutContract(file, source, own));
    const maxLines = mod.maxLines;
    const lines = codeLines(text);
    if (!(lines <= maxLines)) {
      problems.push(`${file}: ${lines} code lines exceed budget ${maxLines}; trim first (6.1)`);
    }
  }
  const add = (node, typeOnly) => {
    if (!node || !ts.isStringLiteralLike(node)) {
      problems.push(`${file}: non-literal module specifier`);
      return;
    }
    (typeOnly || file.endsWith('.d.ts') ? out.types : out.runtime).push(node.text);
  };
  const visit = (node) => {
    if (ts.isImportDeclaration(node)) {
      add(node.moduleSpecifier, node.importClause?.isTypeOnly === true);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      add(node.moduleSpecifier, node.isTypeOnly);
    } else if (ts.isImportTypeNode(node)) {
      add(node.argument.literal, true);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      add(node.moduleReference.expression, node.isTypeOnly);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      add(node.arguments[0], false);
    } else if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'Fault'
    ) {
      const code = node.arguments?.[0];
      if (code && ts.isStringLiteralLike(code)) {
        out.faults.push(code.text);
      } else {
        problems.push(`${file}: Fault code must be a string literal`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  scanned++;
  return out;
}

// 判断一个导入说明符在给定包内是否被允许（不论运行时还是类型）。
// 本仓库的包只能按公开入口导入声明过的依赖；第三方包只能以包名导入，且须声明为依赖。
const entries = new Set(Object.values(contract.modules).map((m) => m.entry));
function judge(file, pkg, spec, modules) {
  const base = pkg === '@alembic/foundation';
  const { dependencies } = contract.packages[pkg];
  if (spec.startsWith('./')) {
    const name = spec.slice(2).replace(/\.js$/, '');
    if (!modules[pkg].includes(name)) {
      problems.push(`${file}: relative import outside package modules: ${spec}`);
    }
  } else if (spec.startsWith('node:')) {
    if (base) {
      problems.push(`${file}: foundation must not import ${spec}`);
    }
  } else if (spec.startsWith('@alembic/')) {
    const name = spec.split('/').slice(0, 2).join('/');
    if (name === pkg || !dependencies.includes(name)) {
      problems.push(`${file}: reverse or self import by name: ${spec}`);
    } else if (!entries.has(spec)) {
      problems.push(`${file}: unknown entry: ${spec}`);
    }
  } else if (!dependencies.includes(spec)) {
    problems.push(`${file}: third-party or upper-layer import: ${spec}`);
  }
}

const modules = Object.fromEntries(names.map((n) => [n, []]));
for (const [name, mod] of Object.entries(contract.modules)) {
  if (!modules[mod.package]) {
    problems.push(`contract.json: module ${name} names unknown package ${mod.package}`);
    continue;
  }
  modules[mod.package].push(name);
  // 入口是子路径、包本身（根入口），或 null（包内脚本，不导出）。
  if (![`${mod.package}/${name}`, mod.package, null].includes(mod.entry)) {
    problems.push(`contract.json: module ${name} entry should be ${mod.package}/${name}`);
  }
  if (mod.implements !== undefined && !contract.modules[mod.implements]) {
    problems.push(`contract.json: module ${name} implements unknown module ${mod.implements}`);
  }
}

for (const name of names) {
  const { dir, dependencies } = contract.packages[name];
  const pkg = readJson(`${dir}/package.json`);
  const own = modules[name];
  if (pkg.name !== name) {
    problems.push(`${dir}: name ${pkg.name} != ${name}`);
  }
  if (pkg.version !== version) {
    problems.push(`${dir}: version must equal root ${version}`);
  }
  if (pkg.private !== true || pkg.type !== 'module' || pkg.sideEffects !== false) {
    problems.push(`${dir}: must be private, ESM and sideEffects: false`);
  }
  for (const field of ['devDependencies', 'peerDependencies', 'optionalDependencies', 'scripts']) {
    if (pkg[field]) {
      problems.push(`${dir}: unexpected ${field}`);
    }
  }
  if (!sameSet(Object.keys(pkg.dependencies ?? {}), dependencies)) {
    problems.push(`${dir}: dependencies must be exactly [${dependencies}]`);
  }
  // 本仓库的包取根版本，第三方取精确版本：适配器的工具链版本进入分析结果的身份。
  for (const dep of dependencies) {
    const range = pkg.dependencies?.[dep];
    if (contract.packages[dep] ? range !== version : !/^\d+\.\d+\.\d+$/.test(range ?? '')) {
      problems.push(`${dir}: dependency ${dep} must be pinned to an exact version, got ${range}`);
    }
  }
  const exported = own.filter((m) => contract.modules[m].entry !== null);
  const key = (m) => (contract.modules[m].entry === name ? '.' : `./${m}`);
  if (!sameSet(Object.keys(pkg.exports ?? {}), exported.map(key))) {
    problems.push(`${dir}: exports must be exactly the contract entries`);
  }
  for (const m of exported) {
    const e = pkg.exports?.[key(m)];
    if (e?.types !== `./dist/${m}.d.ts` || e?.import !== `./dist/${m}.js`) {
      problems.push(`${dir}: export ${key(m)} must map to dist/${m}.{d.ts,js}`);
    }
  }
  // 隐藏文件不参与比对：访达会在目录里留下 .DS_Store。
  const src = readdirSync(join(root, dir, 'src'))
    .filter((f) => !f.startsWith('.'))
    .sort();
  if (
    !sameSet(
      src,
      own.map((m) => `${m}.ts`)
    )
  ) {
    problems.push(`${dir}/src: files must be exactly the contract modules, got [${src}]`);
  }
  const distDir = join(root, dir, 'dist');
  const dist = existsSync(distDir)
    ? readdirSync(distDir).filter((f) => f.endsWith('.js') || f.endsWith('.d.ts'))
    : [];
  if (
    !sameSet(
      dist,
      own.flatMap((m) => [`${m}.js`, `${m}.d.ts`])
    )
  ) {
    problems.push(`${dir}/dist: run the build; expected one .js and .d.ts per module`);
  }
  for (const m of own) {
    const declared = contract.modules[m].imports;
    for (const file of [`${dir}/src/${m}.ts`, `${dir}/dist/${m}.js`, `${dir}/dist/${m}.d.ts`]) {
      if (!existsSync(join(root, file))) {
        continue;
      }
      const found = scan(file);
      for (const spec of [...found.runtime, ...found.types]) {
        judge(file, name, spec, modules);
      }
      if (!file.endsWith('.d.ts') && !sameSet(found.runtime, declared)) {
        problems.push(
          `${file}: runtime imports [${[...new Set(found.runtime)]}] != declared [${declared}]`
        );
      }
      if (file.endsWith('.ts') && !file.endsWith('.d.ts')) {
        if (!sameSet(found.faults, contract.modules[m].faults)) {
          problems.push(
            `${file}: Fault codes [${[...new Set(found.faults)]}] != declared [${contract.modules[m].faults}]`
          );
        }
      }
    }
  }
}

finish('boundaries', problems, `${names.length} packages, ${scanned} files scanned`);

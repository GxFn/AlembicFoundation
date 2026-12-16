// TS 适配器原型：只读授权文件，输出调用位置→目标声明，未解析给出原因；测量冷启动、单文件重算与取消。
import fs from 'node:fs'; import path from 'node:path'; import { createRequire } from 'node:module';
const [tsDir, tsconfigPath] = process.argv.slice(2);
const ts = createRequire(path.join(tsDir, 'package.json'))('./lib/typescript.js');
const root = path.dirname(path.resolve(tsconfigPath));
const reads = new Set(); const readFile = (f) => { reads.add(f); return ts.sys.readFile(f); };
const parsed = ts.parseJsonConfigFileContent(ts.readConfigFile(tsconfigPath, readFile).config, { ...ts.sys, readFile }, root);
const files = parsed.fileNames.filter((f) => !f.endsWith('.d.ts'));
const versions = new Map(files.map((f) => [f, 1])); const overlay = new Map(); let cancel = false;
const host = { getCompilationSettings: () => parsed.options, getScriptFileNames: () => files, getScriptVersion: (f) => String(versions.get(f) ?? 1),
  getScriptSnapshot: (f) => { const t = overlay.get(f) ?? (fs.existsSync(f) ? readFile(f) : undefined); return t === undefined ? undefined : ts.ScriptSnapshot.fromString(t); },
  getCurrentDirectory: () => root, getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o), fileExists: ts.sys.fileExists, readFile, readDirectory: ts.sys.readDirectory,
  directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories, getCancellationToken: () => ({ isCancellationRequested: () => cancel }) };
const ls = ts.createLanguageService(host, ts.createDocumentRegistry());
function scan(only) { const program = ls.getProgram(); const checker = program.getTypeChecker(); const out = { sites: 0, resolved: 0, toDeclarationOnly: 0, unresolved: {} };
  for (const sf of program.getSourceFiles()) { if (sf.isDeclarationFile || !versions.has(sf.fileName) || (only && sf.fileName !== only)) continue;
    const visit = (n) => { if (ts.isCallExpression(n) || ts.isNewExpression(n)) { out.sites++;
        const sig = checker.getResolvedSignature(n); const d = sig?.getDeclaration();
        if (!d) { const why = checker.getTypeAtLocation(n.expression).flags & ts.TypeFlags.Any ? 'receiver-any' : 'no-signature'; out.unresolved[why] = (out.unresolved[why] ?? 0) + 1; }
        else if (d.getSourceFile().isDeclarationFile && !versions.has(d.getSourceFile().fileName)) { out.unresolved['target-outside-input'] = (out.unresolved['target-outside-input'] ?? 0) + 1; }
        else if (!('body' in d) || !d.body) { out.toDeclarationOnly++; } else out.resolved++; }
      ts.forEachChild(n, visit); }; visit(sf); }
  return out; }
let t = performance.now(); const full = scan(); const cold = performance.now() - t;
const target = files.find((f) => f.includes('SourceGraphIndexer')) ?? files[0];
const text = fs.readFileSync(target, 'utf8'); overlay.set(target, `${text}\nexport function __probe(){ return __probe(); }\n`); versions.set(target, 2);
t = performance.now(); const one = scan(target); const incr = performance.now() - t;
// 取消：语言服务内部操作会检查令牌；我们自己的遍历不会，需要按文件检查。
const tryOp = (name, fn) => { cancel = true; try { fn(); return `${name}:not-thrown`; } catch (e) { return `${name}:${e instanceof ts.OperationCanceledException ? 'cancelled' : e.message}`; } finally { cancel = false; } };
overlay.set(files[3], `${fs.readFileSync(files[3], 'utf8')}\n// x\n`); versions.set(files[3], 2);
const cancelled = [tryOp('getProgram-after-edit', () => ls.getProgram()), tryOp('semanticDiagnostics', () => ls.getSemanticDiagnostics(files[5])), tryOp('findReferences', () => ls.findReferences(target, 10)), tryOp('getDefinition', () => ls.getDefinitionAtPosition(target, 10))];
const programBuildChecks = 'n/a';
console.log(JSON.stringify({ ts: ts.version, files: files.length, configReads: [...reads].filter((f) => /tsconfig|package\.json/.test(f)).map((f) => path.relative(root, f)),
  full, coldMs: Math.round(cold), oneFile: one, oneFileMs: Math.round(incr), cancelled, rssMiB: Math.round(process.memoryUsage().rss / 2 ** 20) }, null, 1));

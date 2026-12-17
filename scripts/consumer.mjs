// 空目录安装：用 npm pack 的包在没有 workspace 链接的临时目录安装，
// 覆盖“只装基础包”和“全部包都装”，验证公开入口、封闭路径、只有声明过的第三方包、
// 消费者类型检查，以及适配器从安装位置启动子进程完成一次分析。
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { finish, readJson, root, tools } from './lib.mjs';

const contract = readJson('contract.json');
const problems = [];
const temp = mkdtempSync(join(tmpdir(), 'alembic-consumer-'));
const run = (cmd, args, cwd) =>
  execFileSync(cmd, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const npm = (args, cwd) =>
  run('npm', [...args, '--ignore-scripts', '--no-audit', '--no-fund'], cwd);

// 每个场景的消费者文件：只用该场景安装的包，覆盖每个公开子路径。
const consumers = {
  base: `import { Fault, isFault } from '@alembic/foundation/fault';
import type { AnalysisResult, LanguageAdapter } from '@alembic/foundation/language';
import { createLogger } from '@alembic/foundation/logging';
import { mapBounded } from '@alembic/foundation/map';
import { createCache } from '@alembic/foundation/cache';
import { type Fact, createObservationChannel } from '@alembic/foundation/observe';
const facts: Fact[] = [];
const cache = createCache<{ n: number }>({ max: 1, ttlMs: 10, load: () => ({ n: 1 }), onFact: (f) => facts.push(f) });
const log = createLogger<string>({ project: ({ event }) => event, write: () => {} });
log.info('x');
const n: number = (await cache.get('k')).n + (await mapBounded([1], 1, (x) => x))[0]!;
const ok: boolean = isFault(new Fault('BUSY')) && typeof createObservationChannel === 'function';
const none: AnalysisResult['coverage'] = [];
export type Adapter = LanguageAdapter<unknown>;
export { n, ok, none };
`,
  node: `import { createContext } from '@alembic/foundation-node/context';
import { createScope, type Scope } from '@alembic/foundation-node/scope';
import { createGate } from '@alembic/foundation-node/gate';
import { createWorker, serveWorker } from '@alembic/foundation-node/worker';
import { openSqlite } from '@alembic/foundation-node/sqlite';
import { createReceipts } from '@alembic/foundation-node/receipts';
import { type ProcessEnd, runProcess } from '@alembic/foundation-node/process';
import { gitFailure, openRepository } from '@alembic/foundation-node/git';
import { openInputRoot, type ReadOutcome } from '@alembic/foundation-node/input';
import { openTextIndexes, openVectorIndexes, type SearchResult } from '@alembic/foundation-node/search';
import { type EventPage, openJournal } from '@alembic/foundation-node/journal';
const scope: Scope = createScope();
const db = openSqlite({ path: ':memory:', mode: 'write', busyTimeoutMs: 0 });
const once = createReceipts(db).commitOnce({ scope: 's', id: 'i', fingerprint: 'f' }, () => 1);
const text = openTextIndexes(db, { name: 'kb' }).use({ fields: ['title'], tokenizerVersion: 't' });
text.put({ id: 'a', revision: 'r', terms: { title: ['x'] } });
text.markReady();
const found: SearchResult = text.search({ terms: ['x'], limit: 1, weights: { title: 2 } });
const vectors = openVectorIndexes(db, { name: 'kb' }).use({ provider: 'p', model: 'm', modelRevision: 'r', dimension: 2, inputProfile: 'i', projectionVersion: 'v' });
const near: SearchResult = vectors.search({ vector: new Float32Array([1, 0]), limit: 1 });
const journal = openJournal<{ n: number }, string>({ connection: db, host: 'h', lockDirectory: 'locks', maxEvents: 1 });
const page: EventPage<string> = journal.events('k', { after: 0, limit: 1 });
await journal.close();
await db.close();
const gate = createGate({ concurrency: 1, maxPending: 0 });
const ctx = createContext<{ id: string }>();
const v: number = await gate.run(() => ctx.run({ id: 'a' }, () => 1));
await scope.close();
const run = await runProcess({ file: process.execPath, args: ['-e', ''], cwd: '.', env: {}, maxOutputBytes: 1, signal: AbortSignal.timeout(5000) });
const end: ProcessEnd = run.end;
const repo = await openRepository('.', { git: 'git', env: {}, maxOutputBytes: 1, signal: AbortSignal.timeout(5000) }).catch(gitFailure);
const read: ReadOutcome = await (await openInputRoot('.')).readFile('package.json', { maxBytes: 1 << 20 });
export { v, once, page, end, repo, read, found, near, createWorker, serveWorker };
`,
  typescript: `import { createTypeScriptAdapter, probe, type TypeScriptVariant } from '@alembic/lang-typescript';
const adapter: LanguageAdapter<TypeScriptVariant> = createTypeScriptAdapter();
const probed = await probe({ root: process.cwd(), allow: ['read'], env: {}, signal: AbortSignal.timeout(5000) });
await adapter.close();
export { probed };
`,
  apple: `import { type AppleVariant, createAppleAdapter, probe as probeApple } from '@alembic/lang-apple';
const apple: LanguageAdapter<AppleVariant> = createAppleAdapter();
const variants: readonly AppleVariant[] = (await probeApple({ root: process.cwd(), allow: [], env: {}, signal: AbortSignal.timeout(5000) })).variants;
await apple.close();
export { variants };
`,
};

// 运行时探针：公开入口可导入且无副作用，只有类型的入口没有运行时导出；根路径与内部路径不可导入。
const probe = (specs, typesOnly, blocked) => `
const handles = () => process.getActiveResourcesInfo().join();
const before = handles();
for (const spec of ${JSON.stringify(specs)}) {
  const empty = Object.keys(await import(spec)).length === 0;
  if (empty !== ${JSON.stringify(typesOnly)}.includes(spec)) throw new Error('unexpected exports in ' + spec);
}
if (handles() !== before) throw new Error('import created resources');
for (const spec of ${JSON.stringify(blocked)}) {
  try {
    await import(spec);
    throw new Error('importable: ' + spec);
  } catch (error) {
    if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error;
  }
}
`;
// 适配器从安装位置找到包内的子进程脚本与 typescript，完成一次分析并在关闭后不留子进程。
const analysis = `
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createTypeScriptAdapter, probe as find } from '@alembic/lang-typescript';
const root = process.cwd() + '/project';
mkdirSync(root);
const text = 'export function f() {}\\nf();\\n';
writeFileSync(root + '/a.ts', text);
writeFileSync(root + '/tsconfig.json', '{}');
const signal = AbortSignal.timeout(60000);
const found = await find({ root, allow: ['read'], env: {}, signal });
const adapter = createTypeScriptAdapter();
const files = [{ path: 'a.ts', digest: 'sha256:' + createHash('sha256').update(text).digest('hex') }];
const result = await adapter.analyze({ root, files, readRoots: [], variant: found.variants[0], toolchain: found.toolchains[0], privateDir: root, signal });
await adapter.close();
if (result.occurrences.map((o) => o.targets.join()).join() !== 'a.ts#f') throw new Error('analysis: ' + JSON.stringify(result));
`;

// macOS 上现场编译一个 Swift 文件的索引，放在模仿 Xcode 默认派生目录的位置；
// 适配器从安装位置找到读取程序，探测出变体并完成一次分析。
const appleAnalysis = `
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createAppleAdapter, probe as find } from '@alembic/lang-apple';
const root = process.cwd() + '/apple';
const derived = root + '/user/Library/Developer/Xcode/DerivedData/A-abcdefghijklmnopqrstuvwxyzab';
mkdirSync(derived + '/Index.noindex', { recursive: true });
writeFileSync(derived + '/info.plist', '<plist><dict><key>WorkspacePath</key><string>' + root + '/A.xcodeproj</string></dict></plist>');
const text = 'func f() {}\\nfunc g() { f() }\\n';
writeFileSync(root + '/a.swift', text);
const arch = process.arch === 'arm64' ? 'arm64' : 'x86_64';
const map = { [root + '/a.swift']: { object: root + '/a.o', 'index-unit-output-path': '/A.build/Debug/A.build/Objects-normal/' + arch + '/a.o' } };
writeFileSync(root + '/map.json', JSON.stringify(map));
execFileSync('xcrun', ['swiftc', '-c', '-module-name', 'A', '-target', arch + '-apple-macos14', '-output-file-map', root + '/map.json', '-index-store-path', derived + '/Index.noindex/DataStore', '-index-ignore-system-modules', root + '/a.swift'], { stdio: 'pipe' });
const signal = AbortSignal.timeout(60000);
const found = await find({ root, allow: ['read', 'tool'], env: { HOME: root + '/user' }, signal });
const adapter = createAppleAdapter();
const files = [{ path: 'a.swift', digest: 'sha256:' + createHash('sha256').update(text).digest('hex') }];
const result = await adapter.analyze({ root, files, readRoots: [root + '/user'], variant: found.variants[0], toolchain: found.toolchains[0], privateDir: root, signal });
await adapter.close();
const calls = result.occurrences.filter((o) => o.role === 'call').map((o) => o.targets.join());
if (calls.join() !== 'a.swift#f()') throw new Error('analysis: ' + JSON.stringify(result));
`;

try {
  const tarballs = {};
  for (const [name, { dir }] of Object.entries(contract.packages)) {
    const [info] = JSON.parse(npm(['pack', '--json', '--pack-destination', temp], join(root, dir)));
    for (const file of info.files) {
      // lang-apple 的读取程序是构建时编译的本机程序，随包发布。
      if (
        !/^(package\.json|README\.md|LICENSE|dist\/[a-z-]+\.(js|d\.ts)|dist\/apple-index-reader)$/.test(
          file.path
        )
      ) {
        problems.push(`${name}: unexpected packed file ${file.path}`);
      }
    }
    tarballs[name] = join(temp, info.filename);
  }
  const base = '@alembic/foundation';
  const scenarios = [
    { label: 'base', packages: [base] },
    { label: 'all', packages: Object.keys(contract.packages) },
  ];
  // 第三方依赖随包安装，此外不得有任何包。
  const thirdParty = (packages) =>
    packages.flatMap((p) => contract.packages[p].dependencies.filter((d) => !contract.packages[d]));
  for (const { label, packages } of scenarios) {
    const dest = join(temp, label);
    mkdirSync(dest);
    writeFileSync(
      join(dest, 'package.json'),
      JSON.stringify({ name: `consumer-${label}`, private: true, type: 'module' })
    );
    npm(['install', '--prefer-offline', ...packages.map((p) => tarballs[p])], dest);

    const installed = [];
    for (const entry of readdirSync(join(dest, 'node_modules'))) {
      if (entry.startsWith('.')) {
        continue;
      }
      const names = entry.startsWith('@')
        ? readdirSync(join(dest, 'node_modules', entry)).map((n) => `${entry}/${n}`)
        : [entry];
      installed.push(...names);
    }
    const expected = [...packages, ...thirdParty(packages)];
    const extra = installed.filter((n) => !expected.includes(n));
    if (extra.length > 0 || installed.length !== expected.length) {
      problems.push(`${label}: installed [${installed}] but expected exactly [${expected}]`);
    }
    for (const p of packages) {
      if (lstatSync(join(dest, 'node_modules', p)).isSymbolicLink()) {
        problems.push(`${label}: ${p} is a workspace link, not an installed tarball`);
      }
    }

    const modules = Object.entries(contract.modules).filter(([, m]) =>
      packages.includes(m.package)
    );
    const specs = modules.filter(([, m]) => m.entry !== null).map(([, m]) => m.entry);
    const typesOnly = modules.filter(([, m]) => m.typesOnly).map(([, m]) => m.entry);
    // 没有根入口的包，根路径不可导入；每个包的产物文件与清单都不可直接导入。
    const blocked = packages.flatMap((p) => [
      ...(specs.includes(p) ? [] : [p]),
      `${p}/dist/${modules.find(([, m]) => m.package === p)[0]}.js`,
      `${p}/package.json`,
    ]);
    writeFileSync(join(dest, 'probe.mjs'), probe(specs, typesOnly, blocked));
    const checks = ['probe.mjs'];
    if (packages.includes('@alembic/lang-typescript')) {
      writeFileSync(join(dest, 'analysis.mjs'), analysis);
      checks.push('analysis.mjs');
    }
    if (packages.includes('@alembic/lang-apple') && process.platform === 'darwin') {
      writeFileSync(join(dest, 'apple-analysis.mjs'), appleAnalysis);
      checks.push('apple-analysis.mjs');
    }
    for (const check of checks) {
      try {
        run(process.execPath, [check], dest);
      } catch (error) {
        problems.push(`${label}: ${check} failed: ${error.stderr || error.message}`);
      }
    }

    // 类型检查：基础包按浏览器式环境（无 Node 类型）检查，全部包的场景加 Node 类型与示例宿主。
    const files = ['consumer.ts'];
    writeFileSync(
      join(dest, 'consumer.ts'),
      label === 'base'
        ? consumers.base
        : consumers.base + consumers.node + consumers.typescript + consumers.apple
    );
    const options = [
      '--strict',
      '--exactOptionalPropertyTypes',
      '--noEmit',
      '--skipLibCheck',
      'false',
    ];
    options.push('--module', 'nodenext', '--target', 'es2024');
    if (label === 'base') {
      options.push('--lib', 'es2024,dom'); // 目录里没有任何 @types，等于不带 Node 类型
    } else {
      for (const f of ['host.ts', 'worker.ts']) {
        copyFileSync(join(root, 'examples', f), join(dest, f));
      }
      files.push('host.ts', 'worker.ts');
      options.push('--lib', 'es2024,esnext.disposable', '--allowImportingTsExtensions');
      options.push('--types', 'node', '--typeRoots', join(tools, 'node_modules', '@types'));
    }
    try {
      run(
        process.execPath,
        [join(tools, 'node_modules/typescript/bin/tsc'), ...options, ...files],
        dest
      );
    } catch (error) {
      problems.push(`${label}: consumer type check failed:\n${error.stdout}${error.stderr}`);
    }
  }
} finally {
  rmSync(temp, { recursive: true, force: true });
}

finish('consumer', problems, 'base-only and all-package installs verified');

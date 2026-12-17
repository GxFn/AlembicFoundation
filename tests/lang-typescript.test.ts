// TypeScript 适配器：通用契约套件，加上只属于 TypeScript 的约定（架构 5.17）。
import { constants } from 'node:buffer';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AnalysisInput,
  AnalysisResult,
  FileDigest,
  LanguageAdapter,
  Toolchain,
} from '@alembic/foundation/language';
import { createTypeScriptAdapter, probe, type TypeScriptVariant } from '@alembic/lang-typescript';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { digestsOf, languageContract, toolProcesses, until } from './language-contract.ts';

const project = join(import.meta.dirname, 'fixtures', 'lang-typescript');
const tool = 'typescript-service.js';

languageContract<TypeScriptVariant>({
  name: '@alembic/lang-typescript',
  createAdapter: createTypeScriptAdapter,
  probe,
  project,
  readRoots: ['node_modules'],
  variant: { tsconfig: 'tsconfig.json' },
  otherVariant: { tsconfig: 'tsconfig.other.json' },
  tool,
  traps: {
    env: { NODE_OPTIONS: '--require {root}/trap.cjs' },
    markers: ['TRAP-node-options', 'TRAP-typescript', 'TRAP-plugin'],
  },
  change: {
    file: 'src/shapes.ts',
    text: '\nexport function added(): number {\n  return 1;\n}\n',
    name: 'added',
  },
  unsupported: 'notes.md',
  excluded: 'src/excluded/only-other.ts',
  spans: [
    { file: 'src/main.ts', role: 'import', line: 3, column: 56, endColumn: 67 },
    { file: 'src/main.ts', role: 'base', line: 5, column: 29, endColumn: 35 },
    { file: 'src/main.ts', role: 'construct', line: 8, column: 27, endColumn: 33 },
    { file: 'src/main.ts', role: 'call', line: 9, column: 8, endColumn: 12 },
    { file: 'src/main.ts', role: 'call', line: 19, column: 11, endColumn: 16 },
  ],
  sites: {
    union: { file: 'src/main.ts', line: 9, column: 8 },
    untyped: { file: 'src/main.ts', line: 10, column: 8 },
    outside: { file: 'src/main.ts', line: 11, column: 2 },
    unknown: { file: 'src/main.ts', line: 12, column: 2 },
    switched: {
      file: 'src/main.ts',
      line: 18,
      column: 2,
      main: 'src/lib-a/util.ts',
      other: 'src/lib-b/util.ts',
    },
  },
});

describe('@alembic/lang-typescript specifics', () => {
  let root: string;
  let privateDir: string;
  let files: FileDigest[];
  let toolchain: Toolchain;
  let adapter: LanguageAdapter<TypeScriptVariant>;
  let result: AnalysisResult;
  const temps: string[] = [];
  const input = (
    patch: Partial<AnalysisInput<TypeScriptVariant>> = {}
  ): AnalysisInput<TypeScriptVariant> => ({
    root,
    files,
    readRoots: [join(root, 'node_modules')],
    variant: { tsconfig: 'tsconfig.json' },
    toolchain,
    privateDir,
    signal: AbortSignal.timeout(60_000),
    ...patch,
  });
  const temp = () => {
    const dir = mkdtempSync(join(tmpdir(), 'alembic-ts-'));
    temps.push(dir);
    return dir;
  };
  const copy = () => {
    const dir = temp();
    cpSync(project, dir, { recursive: true });
    return dir;
  };
  const occurrence = (line: number, column: number) =>
    result.occurrences.find(
      (o) => o.file === 'src/main.ts' && o.span.startLine === line && o.span.startColumn === column
    );

  beforeAll(async () => {
    root = copy();
    privateDir = temp();
    files = digestsOf(root);
    const found = await probe({
      root,
      allow: ['read'],
      env: {},
      signal: AbortSignal.timeout(60_000),
    });
    toolchain = found.toolchains[0] as Toolchain;
    adapter = createTypeScriptAdapter();
    result = await adapter.analyze(input());
  });
  afterAll(async () => {
    await adapter.close();
    for (const dir of temps) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('LANG-11 a probed variant is a plain object with only tsconfig', async () => {
    const signal = AbortSignal.timeout(60_000);
    const found = await probe({ root, allow: ['read'], env: {}, signal });
    expect(found.variants.length).toBeGreaterThan(0);
    for (const v of found.variants) {
      expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
      expect(Object.keys(v)).toEqual(['tsconfig']);
    }
  });

  test('LANG-10 variants are the tsconfig*.json under root, skipping node_modules and dot directories', async () => {
    const dir = copy();
    mkdirSync(join(dir, 'packages/app'), { recursive: true });
    writeFileSync(join(dir, 'packages/app/tsconfig.build.json'), '{}');
    writeFileSync(join(dir, 'node_modules/dep/tsconfig.json'), '{}');
    mkdirSync(join(dir, '.cache'));
    writeFileSync(join(dir, '.cache/tsconfig.json'), '{}');
    const signal = AbortSignal.timeout(60_000);
    const found = await probe({ root: dir, allow: ['read'], env: {}, signal });
    expect(found.variants.map((v) => v.tsconfig).sort()).toEqual([
      'packages/app/tsconfig.build.json',
      'tsconfig.json',
      'tsconfig.other.json',
    ]);
    expect(found.missing).toEqual([]);
    const none = await probe({ root: temp(), allow: ['read'], env: {}, signal });
    expect(none.variants).toEqual([]);
    expect(none.missing).toEqual([{ reason: 'variant-mismatch' }]);
  });

  test('LANG-1 a variant tsconfig outside root is an input error', async () => {
    await expect(
      adapter.analyze(input({ variant: { tsconfig: '../tsconfig.json' } }))
    ).rejects.toThrow(TypeError);
  });

  test('LANG-3 over the string limit is too-large, nesting too deep to parse is parse-failed', async () => {
    const dir = copy();
    const depth = 20_000;
    writeFileSync(
      join(dir, 'src/deep.ts'),
      `const a = (x: number) => x;\nexport const v = ${'a('.repeat(depth)}1${')'.repeat(depth)};\n`
    );
    const listed = digestsOf(dir);
    // 稀疏文件：读取前按大小拒绝，内容与摘要都不会被读取。
    writeFileSync(join(dir, 'src/huge.ts'), '');
    truncateSync(join(dir, 'src/huge.ts'), constants.MAX_STRING_LENGTH + 1);
    const huge = { path: 'src/huge.ts', sha256: '0'.repeat(64) };
    const all = [...listed, huge].sort((a, b) => (a.path < b.path ? -1 : 1));
    const big = await adapter.analyze(
      input({ root: dir, files: all, readRoots: [join(dir, 'node_modules')] })
    );
    const gap = (path: string) => big.coverage.find((c) => c.path === path)?.gap;
    expect(gap('src/huge.ts')).toBe('too-large');
    expect(gap('src/deep.ts')).toBe('parse-failed');
    expect(gap('src/main.ts')).toBeUndefined();
    expect(big.declarations.some((d) => d.file === 'src/main.ts')).toBe(true);
  });

  test('LANG-3 a tool process that dies mid-analysis leaves every file tool-failed', async () => {
    const before = toolProcesses(tool);
    const fresh = createTypeScriptAdapter();
    try {
      const pending = fresh.analyze(input());
      const started = () => toolProcesses(tool).filter((pid) => !before.includes(pid));
      await until(() => started().length > 0);
      for (const pid of started()) {
        process.kill(Number(pid), 'SIGKILL');
      }
      const crashed = await pending;
      expect(new Set(crashed.coverage.map((c) => c.gap))).toEqual(new Set(['tool-failed']));
      expect(crashed.declarations).toEqual([]);
      expect(crashed.occurrences).toEqual([]);
      // 下一次分析重新启动子进程。
      expect(await fresh.analyze(input())).toEqual(result);
    } finally {
      await fresh.close();
    }
  });

  test('LANG-3 a variant whose tsconfig cannot be read marks every file variant-mismatch', async () => {
    const missing = await adapter.analyze(input({ variant: { tsconfig: 'tsconfig.absent.json' } }));
    const gaps = new Map(missing.coverage.map((c) => [c.path, c.gap]));
    expect(gaps.get('src/main.ts')).toBe('variant-mismatch');
    expect(gaps.get('notes.md')).toBe('unsupported-language');
    expect(missing.declarations).toEqual([]);
  });

  test('LANG-3 scope limits the records; every file stays in coverage', async () => {
    const scoped = await adapter.analyze(input({ scope: ['src/main.ts'] }));
    expect(scoped.coverage.map((c) => c.path)).toEqual(files.map((f) => f.path));
    expect(scoped.coverage.filter((c) => c.declarations).map((c) => c.path)).toEqual([
      'src/main.ts',
    ]);
    expect(new Set(scoped.declarations.map((d) => d.file))).toEqual(new Set(['src/main.ts']));
    expect(scoped.occurrences).toEqual(result.occurrences.filter((o) => o.file === 'src/main.ts'));
  });

  test('LANG-4 an overloaded call targets only the overload signature the tool resolved', () => {
    expect(occurrence(19, 11)?.targets).toEqual(['src/shapes.ts#total']);
    expect(occurrence(20, 9)?.targets).toEqual(['src/shapes.ts#total~2']);
    const implementation = result.declarations.find((d) => d.key === 'src/shapes.ts#total~3');
    expect(implementation).toMatchObject({ name: 'total', kind: 'function', body: true });
  });

  test('LANG-4 a target inside a function body is declared with its position in the key', () => {
    expect(occurrence(16, 2)?.targets).toEqual(['src/main.ts#local@13:11']);
    expect(result.declarations.find((d) => d.key === 'src/main.ts#local@13:11')).toMatchObject({
      name: 'local',
      kind: 'function',
      container: 'src/main.ts#main',
      signature: '(): number',
      body: true,
    });
  });

  test('LANG-4 a member declared only as a type, or as abstract, has no body even inside a function', () => {
    expect(occurrence(30, 16)?.targets).toEqual(['src/main.ts#emit@23:32']);
    expect(occurrence(27, 18)?.targets).toEqual(['src/main.ts#read@25:13']);
    for (const key of ['src/main.ts#emit@23:32', 'src/main.ts#read@25:13']) {
      expect(result.declarations.find((d) => d.key === key)).toMatchObject({
        kind: 'property',
        container: 'src/main.ts#relay',
        body: false,
      });
    }
  });

  test('LANG-4 an occurrence carries its enclosing declaration and a member call its receiver type', () => {
    expect(occurrence(9, 8)).toMatchObject({
      from: 'src/main.ts#main',
      receiver: 'Circle | Square',
    });
    expect(occurrence(17, 6)).toMatchObject({ receiver: '{ run(): string; }' });
    expect(occurrence(16, 2)?.receiver).toBeUndefined();
    const imports = result.occurrences.filter((o) => o.role === 'import');
    expect(imports.length).toBeGreaterThan(0);
    for (const o of imports) {
      expect(o.from).toBeUndefined();
    }
  });

  test('LANG-6 keys: the path for a file, path#qualified name, ~N for repeated names', () => {
    const keys = result.declarations.map((d) => d.key);
    for (const key of [
      'src/shapes.ts',
      'src/shapes.ts#Circle.area',
      'src/shapes.ts#Circle.r',
      'src/shapes.ts#total',
      'src/shapes.ts#total~2',
      'src/shapes.ts#total~3',
      'src/shapes.ts#api.run',
      'src/shapes.ts#Util.twice',
    ]) {
      expect(keys).toContain(key);
    }
    expect(result.declarations.find((d) => d.key === 'src/shapes.ts#Shape.area')).toMatchObject({
      kind: 'method',
      container: 'src/shapes.ts#Shape',
      body: false,
    });
    expect(result.declarations.find((d) => d.key === 'src/shapes.ts')).toMatchObject({
      kind: 'module',
      body: true,
    });
    // exported 只对模块文件与命名空间中的声明给出。
    const exported = (key: string) => result.declarations.find((d) => d.key === key)?.exported;
    expect(exported('src/shapes.ts#Circle')).toBe(true);
    expect(exported('src/shapes.ts#Util.twice')).toBe(true);
    expect(exported('src/shapes.ts#Circle.area')).toBeUndefined();
    expect(exported('src/main.ts#local@13:11')).toBeUndefined();
  });

  test('LANG-6 a root reached through a symlink gives the same result', async () => {
    const link = join(temp(), 'link');
    symlinkSync(root, link);
    const linked = await adapter.analyze(
      input({ root: link, readRoots: [join(link, 'node_modules')] })
    );
    expect(linked).toEqual(result);
  });

  test('LANG-6 a tsconfig outside files is read under root and recorded in reads', async () => {
    const withoutConfig = files.filter((f) => f.path !== 'tsconfig.json');
    const read = await adapter.analyze(input({ files: withoutConfig }));
    expect(read.reads.map((r) => r.path)).toContain('tsconfig.json');
    expect(read.occurrences).toEqual(result.occurrences);
  });
});

// TypeScript 适配器：通用契约套件，加上只属于 TypeScript 的约定（架构 5.17）。
import { constants } from 'node:buffer';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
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
import { pathToFileURL } from 'node:url';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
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
const built = join(import.meta.dirname, '..', 'packages', 'lang-typescript');
const tool = 'typescript-service.js';

// LANG-5：BOM，第 1 行以 CRLF 结束；第 2 行的注释里有单独的 CR、U+2028、U+2029 与无效字节 FF；
// 第 3 行用单独的 CR 分隔函数体内的声明与调用。
const lines = {
  file: 'src/lines.ts',
  bytes: Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from('a(); function a() {}\r\n/* \r \u2028 \u2029 '),
    Buffer.from([0xff]),
    Buffer.from(' */ a();\nfunction outer() {\r  function inner() {}\r  inner();\r}\n'),
  ]),
  spans: [
    { file: 'src/lines.ts', role: 'call', line: 1, column: 0, endColumn: 1 },
    { file: 'src/lines.ts', role: 'call', line: 2, column: 14, endColumn: 15 },
    { file: 'src/lines.ts', role: 'call', line: 3, column: 43, endColumn: 48 },
  ],
} as const;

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
  lines,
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
    partial: { file: 'src/main.ts', line: 34, column: 15 },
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

describe('lang-typescript 专有约定', () => {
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
  const copy = (dir = temp()) => {
    cpSync(project, dir, { recursive: true });
    return dir;
  };
  const occurrence = (line: number, column: number, file = 'src/main.ts') =>
    result.occurrences.find(
      (o) => o.file === file && o.span.startLine === line && o.span.startColumn === column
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

  test('LANG-11 探测得到的变体是只含 tsconfig 的普通对象', async () => {
    const signal = AbortSignal.timeout(60_000);
    const found = await probe({ root, allow: ['read'], env: {}, signal });
    expect(found.variants.length).toBeGreaterThan(0);
    for (const v of found.variants) {
      expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
      expect(Object.keys(v)).toEqual(['tsconfig']);
    }
  });

  test('LANG-10 变体是 root 下的 tsconfig*.json，跳过 node_modules 与点目录', async () => {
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

  test('LANG-10 probe 跳过没有权限列出的目录，其余照常找出变体', async () => {
    const dir = copy();
    mkdirSync(join(dir, 'locked'));
    writeFileSync(join(dir, 'locked/tsconfig.json'), '{}');
    chmodSync(join(dir, 'locked'), 0o000);
    try {
      const signal = AbortSignal.timeout(60_000);
      const found = await probe({ root: dir, allow: ['read'], env: {}, signal });
      expect(found.variants.map((v) => v.tsconfig).sort()).toEqual([
        'tsconfig.json',
        'tsconfig.other.json',
      ]);
    } finally {
      chmodSync(join(dir, 'locked'), 0o755);
    }
  });

  test('LANG-10 probe 列目录途中取消时以 reason 拒绝，不当作读不了的目录跳过', async () => {
    const control = new AbortController();
    const reason = new Error('stop');
    // 调用时 signal 尚未触发；列第一个目录之前触发。
    const pending = probe({ root, allow: ['read'], env: {}, signal: control.signal });
    control.abort(reason);
    await expect(pending).rejects.toBe(reason);
  });

  test('LANG-1 变体的 tsconfig 在 root 之外是输入错误', async () => {
    await expect(
      adapter.analyze(input({ variant: { tsconfig: '../tsconfig.json' } }))
    ).rejects.toThrow(TypeError);
  });

  test('LANG-3 超过字符串长度上限记 too-large，嵌套过深无法解析记 parse-failed', async () => {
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
    const huge = { path: 'src/huge.ts', digest: `sha256:${'0'.repeat(64)}` } as const;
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

  test('LANG-3 很长的二元表达式（2 万项拼接）照常分析：遍历用显式的栈，不耗尽调用栈', async () => {
    const dir = copy();
    const terms = Array.from({ length: 20_000 }, (_, i) => `"p${i}"`).join(' + ');
    const text = `import { total } from './shapes.js';\nexport const s = ${terms};\ntotal([]);\n`;
    writeFileSync(join(dir, 'src/long.ts'), text);
    const long = await adapter.analyze(
      input({
        root: dir,
        files: digestsOf(dir),
        readRoots: [join(dir, 'node_modules')],
        scope: ['src/long.ts'],
      })
    );
    expect(long.coverage.find((c) => c.path === 'src/long.ts')?.gap).toBeUndefined();
    expect(long.occurrences.find((o) => o.role === 'call')).toMatchObject({
      span: { startLine: 3, startColumn: 0, endLine: 3, endColumn: 5 },
      targets: ['src/shapes.ts#total'],
    });
  });

  test('LANG-4 目标在不输出记录的 .js、.json 文件中时有键，不记 outside-input，声明不在结果中', async () => {
    const dir = temp();
    const options = {
      module: 'NodeNext',
      strict: true,
      types: [],
      allowJs: true,
      resolveJsonModule: true,
    };
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: options }));
    writeFileSync(join(dir, 'legacy.js'), 'export function legacy() {\n  return 1;\n}\n');
    writeFileSync(join(dir, 'data.json'), '{ "a": 1 }\n');
    writeFileSync(
      join(dir, 'use.ts'),
      "import { legacy } from './legacy.js';\nimport data from './data.json' with { type: 'json' };\nlegacy();\nexport const a = data.a;\n"
    );
    const mixed = await adapter.analyze(input({ root: dir, files: digestsOf(dir), readRoots: [] }));
    expect(mixed.occurrences.map((o) => [o.role, o.targets, o.unresolved])).toEqual([
      ['import', ['legacy.js'], undefined],
      ['import', ['data.json'], undefined],
      ['call', ['legacy.js#legacy'], undefined],
    ]);
    for (const path of ['legacy.js', 'data.json']) {
      expect(mixed.coverage.find((c) => c.path === path)?.gap).toBe('unsupported-language');
    }
    expect(mixed.declarations.every((d) => d.file === 'use.ts')).toBe(true);
  });

  test('LANG-3 LANG-6 工具进程在分析途中退出时全部文件记 tool-failed，身份与正常结果不同', async () => {
    const before = toolProcesses(tool);
    const fresh = createTypeScriptAdapter();
    // 不给 readRoots：正常结果也没有 reads，两次的身份只可能因缺口而不同。
    const bare = () => input({ readRoots: [] });
    try {
      const pending = fresh.analyze(bare());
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
      const normal = await fresh.analyze(bare());
      expect(normal.coverage.some((c) => c.gap === 'tool-failed')).toBe(false);
      expect(normal.reads).toEqual(crashed.reads);
      expect(crashed.identity).not.toBe(normal.identity);
      expect(await fresh.analyze(input())).toEqual(result);
    } finally {
      await fresh.close();
    }
  }, 60_000);

  test('LANG-3 子进程无法启动（EMFILE）时以启动的错误拒绝，不是 TypeError，也不记 tool-failed', () => {
    // 子宿主降低描述符上限并占满，再空出 1 至 3 个：创建 IPC 通道要 2 个，空出 1 个时必然失败。
    // Linux 上 libuv 建好通道后还要再建一个管道等待 exec，这一步失败时 Node 不关闭通道的宿主一端
    // （每次泄漏一个描述符，见 5.17 已知限制），所以每轮之后重新占满，不按数量放回。
    const entry = pathToFileURL(join(built, 'dist', 'lang-typescript.js')).href;
    const shared = { root, files, readRoots: [join(root, 'node_modules')], toolchain, privateDir };
    const code = `
      import { closeSync, openSync } from 'node:fs';
      import { createTypeScriptAdapter } from ${JSON.stringify(entry)};
      const shared = ${JSON.stringify(shared)};
      process.stdout;
      const held = [];
      try { for (;;) held.push(openSync('/dev/null', 'r')); } catch {}
      const outcomes = [];
      for (let free = 1; free <= 3; free++) {
        for (let i = 0; i < free; i++) closeSync(held.pop());
        const adapter = createTypeScriptAdapter();
        const signal = AbortSignal.timeout(30000);
        const input = { ...shared, variant: { tsconfig: 'tsconfig.json' }, signal };
        outcomes.push(await adapter.analyze(input).then(() => 'result', (e) => e.code ?? e.name));
        await adapter.close();
        try { for (;;) held.push(openSync('/dev/null', 'r')); } catch {}
      }
      for (const fd of held) closeSync(fd);
      console.log(JSON.stringify(outcomes));`;
    const run = spawnSync(
      '/bin/sh',
      ['-c', 'ulimit -n 128 && exec "$0" --input-type=module -e "$1"', process.execPath, code],
      { encoding: 'utf8', timeout: 60_000 }
    );
    expect(run.status, run.stderr).toBe(0);
    const outcomes: string[] = JSON.parse(run.stdout);
    expect(outcomes[0]).toBe('EMFILE');
    for (const outcome of outcomes) {
      expect(['EMFILE', 'result']).toContain(outcome);
    }
  }, 60_000);

  test('5.17 files 之外只读普通文件：extends、/// <reference>、tsconfig 的 files、变体本身是 FIFO 时不阻塞，视为不存在', async () => {
    const dir = copy();
    for (const path of ['base.json', 'tsconfig.fifo.json', 'node_modules/dep/fifo.d.ts']) {
      execFileSync('mkfifo', [join(dir, path)]);
    }
    writeFileSync(join(dir, 'tsconfig.extends.json'), JSON.stringify({ extends: './base.json' }));
    const listing = { extends: './tsconfig.json', files: ['node_modules/dep/fifo.d.ts'] };
    writeFileSync(join(dir, 'tsconfig.files.json'), JSON.stringify(listing));
    const reference = '/// <reference path="../node_modules/dep/fifo.d.ts" />\n';
    writeFileSync(join(dir, 'src/ref.ts'), `${reference}export const r = 1;\n`);
    // FIFO 不是普通文件，不在 files 中。
    const listed = digestsOf(dir);
    const run = (tsconfig: string) =>
      adapter.analyze(
        input({
          root: dir,
          files: listed,
          readRoots: [join(dir, 'node_modules')],
          variant: { tsconfig },
        })
      );
    for (const tsconfig of ['tsconfig.extends.json', 'tsconfig.fifo.json']) {
      const gaps = new Set((await run(tsconfig)).coverage.map((c) => c.gap));
      expect(gaps, tsconfig).toEqual(new Set(['variant-mismatch', 'unsupported-language']));
    }
    for (const tsconfig of ['tsconfig.json', 'tsconfig.files.json']) {
      const analyzed = await run(tsconfig);
      expect(analyzed.coverage.find((c) => c.path === 'src/ref.ts')?.gap, tsconfig).toBeUndefined();
      expect(analyzed.reads.map((r) => r.path)).not.toContain('node_modules/dep/fifo.d.ts');
      expect(analyzed.reads.map((r) => r.path)).toContain('node_modules/dep/index.d.ts');
    }
  }, 60_000);

  test('5.17 经 readRoots 中的链接到达 files 中的文件（工作区包）时，按 files 中的那个文件对待', async () => {
    const dir = temp();
    const write = (path: string, text: string) => {
      mkdirSync(join(dir, path, '..'), { recursive: true });
      writeFileSync(join(dir, path), text);
    };
    const options = { module: 'NodeNext', strict: true, types: [] };
    write('tsconfig.json', JSON.stringify({ compilerOptions: options, include: ['packages'] }));
    const exports = { '.': './src/index.ts' };
    write('packages/shared/package.json', JSON.stringify({ name: '@scope/shared', exports }));
    write('packages/shared/src/index.ts', 'export function shared(): number {\n  return 1;\n}\n');
    write('packages/app/src/main.ts', "import { shared } from '@scope/shared';\nshared();\n");
    mkdirSync(join(dir, 'node_modules/@scope'), { recursive: true });
    symlinkSync('../../packages/shared', join(dir, 'node_modules/@scope/shared'));
    const listed = digestsOf(dir);
    const run = (list: FileDigest[]) =>
      adapter.analyze(input({ root: dir, files: list, readRoots: [join(dir, 'node_modules')] }));
    const linked = await run(listed);
    const uses = linked.occurrences.filter((o) => o.file === 'packages/app/src/main.ts');
    expect(uses.map((o) => [o.role, o.targets, o.unresolved])).toEqual([
      ['import', ['packages/shared/src/index.ts'], undefined],
      ['call', ['packages/shared/src/index.ts#shared'], undefined],
    ]);
    // 包清单与源码都取 files 中核对过摘要的那一份，不记入 reads。
    expect(linked.reads).toEqual([]);
    // files 中的那一份与摘要不符时，经链接也视为不存在。
    const wrong = `sha256:${'0'.repeat(64)}` as const;
    const changed = listed.map((f) =>
      f.path === 'packages/shared/src/index.ts' ? { ...f, digest: wrong } : f
    );
    const missing = await run(changed);
    const call = missing.occurrences.find((o) => o.role === 'call');
    expect(call).toMatchObject({ targets: [], unresolved: 'no-target' });
    expect(missing.reads).toEqual([]);
  });

  test('LANG-5 LANG-6 按需输出的键中的行列与 span 相同，单独的 CR 不换行', async () => {
    const dir = copy();
    writeFileSync(join(dir, lines.file), lines.bytes);
    const analyzed = await adapter.analyze(
      input({ root: dir, files: digestsOf(dir), readRoots: [join(dir, 'node_modules')] })
    );
    const call = analyzed.occurrences.find((o) => o.file === lines.file && o.span.startLine === 3);
    expect(call?.targets).toEqual(['src/lines.ts#inner@3:30']);
    expect(analyzed.declarations.find((d) => d.key === 'src/lines.ts#inner@3:30')?.span).toEqual({
      startLine: 3,
      startColumn: 21,
      endLine: 3,
      endColumn: 40,
    });
  });

  test('LANG-5 以字节 FF FE 开头的文件按 UTF-8 解码为两个 U+FFFD，不当作 UTF-16', async () => {
    const dir = copy();
    // 按 UTF-16LE 解读是两个字符加一个 U+FFFD，没有换行，文件的范围止于第 1 行第 3 列。
    writeFileSync(join(dir, 'src/utf16.ts'), Buffer.from([0xff, 0xfe, ...Buffer.from('b();\n')]));
    const decoded = await adapter.analyze(
      input({ root: dir, files: digestsOf(dir), readRoots: [join(dir, 'node_modules')] })
    );
    expect(decoded.declarations.find((d) => d.key === 'src/utf16.ts')?.span).toEqual({
      startLine: 1,
      startColumn: 0,
      endLine: 2,
      endColumn: 0,
    });
  });

  test('LANG-3 变体的 tsconfig 读不到时全部文件记 variant-mismatch', async () => {
    const missing = await adapter.analyze(input({ variant: { tsconfig: 'tsconfig.absent.json' } }));
    const gaps = new Map(missing.coverage.map((c) => [c.path, c.gap]));
    expect(gaps.get('src/main.ts')).toBe('variant-mismatch');
    expect(gaps.get('notes.md')).toBe('unsupported-language');
    expect(missing.declarations).toEqual([]);
  });

  test('LANG-4 重载调用的目标只有工具解析出的那个重载签名', () => {
    expect(occurrence(19, 11)?.targets).toEqual(['src/shapes.ts#total']);
    expect(occurrence(20, 9)?.targets).toEqual(['src/shapes.ts#total~2']);
    const implementation = result.declarations.find((d) => d.key === 'src/shapes.ts#total~3');
    expect(implementation).toMatchObject({ name: 'total', kind: 'function', body: true });
  });

  test('LANG-4 下标不是字面量的调用没有目标，记 no-target', () => {
    // api[key]()：检查器能解析出签名，但下标是变量，不知道调用的是哪个成员。
    expect(occurrence(38, 13)).toMatchObject({
      role: 'call',
      targets: [],
      unresolved: 'no-target',
      receiver: '{ run(): string; }',
      from: 'src/main.ts#pickRun',
    });
    // 字面量下标照常取被调成员。
    expect(occurrence(38, 27)).toMatchObject({ role: 'call', targets: ['src/shapes.ts#api.run'] });
  });

  test('5.17 signature 没有返回类型时止于右括号，参数后注释里的括号不算', () => {
    const commented = result.declarations.find((d) => d.key === 'src/signatures.ts#commented');
    expect(commented?.signature).toBe('(x: number /* ) */)');
  });

  test('LANG-4 函数体内的目标按需输出，键含名字的位置', () => {
    expect(occurrence(16, 2)?.targets).toEqual(['src/main.ts#local@13:11']);
    expect(result.declarations.find((d) => d.key === 'src/main.ts#local@13:11')).toMatchObject({
      name: 'local',
      kind: 'function',
      container: 'src/main.ts#main',
      signature: '(): number',
      body: true,
    });
  });

  test('LANG-4 只作为类型声明或为抽象的成员，在函数内也没有实现体', () => {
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

  test('LANG-4 出现带外层声明，成员调用带接收者类型', () => {
    expect(occurrence(9, 8)).toMatchObject({
      from: 'src/main.ts#main',
      receiver: 'Circle | Square',
    });
    expect(occurrence(17, 6)).toMatchObject({ receiver: '{ run(): string; }' });
    expect(occurrence(16, 2)?.receiver).toBeUndefined();
    // 文件顶层的 import 语句没有外层声明；类型位置的 import('...') 属于所在的声明。
    const statements = result.occurrences.filter(
      (o) => o.role === 'import' && o.file === 'src/main.ts' && o.span.startLine <= 3
    );
    expect(statements).toHaveLength(3);
    for (const o of statements) {
      expect(o.from).toBeUndefined();
    }
    expect(occurrence(33, 47)).toMatchObject({ role: 'import', from: 'src/main.ts#either' });
  });

  test('LANG-6 项目复制到更深的目录后，分析结果连同 reads 和 identity 完全相同', async () => {
    const deeper = copy(join(temp(), 'nested'));
    const copied = await adapter.analyze(
      input({ root: deeper, readRoots: [join(deeper, 'node_modules')] })
    );
    expect(copied).toEqual(result);
  });

  test('LANG-6 模块类型的接收者写成相对出现位置的导入路径，不含绝对路径', () => {
    const at = (line: number, column: number) => occurrence(line, column, 'src/modules.ts');
    // 这条测试守着 typeToTypeNode 的内部标志 DoNotIncludeSymbolChain（typescript-service.ts 的
    // receiverText），去掉它或升级 typescript 后它不再起作用时先在这里失败。
    // await import() 的值、类型参数中的 typeof import：出现的位置没有可用的别名，不带这个标志时
    // 写成含 root 的绝对路径。AlembicCore 快照的 27 处就是这两类（2 处与 25 处）。
    expect(at(7, 39)?.receiver).toBe('typeof import("./main.js")');
    expect(at(7, 62)?.receiver).toBe('Map<string, typeof import("./lib-a/util.js")>');
    expect(at(7, 72)?.receiver).toBe('typeof import("./lib-a/util.js") | undefined');
    // 命名空间导入：不带这个标志时写成局部别名 typeof shapes。
    expect(at(7, 16)?.receiver).toBe('typeof import("./shapes.js")');
    // 构造没有接收者，被构造的类经命名空间访问也如此。
    expect(at(6, 28)).toMatchObject({
      role: 'construct',
      targets: ['src/shapes.ts#Circle.constructor'],
    });
    expect(at(6, 28)?.receiver).toBeUndefined();
  });

  test('LANG-6 接收者类型与 typeToString 一样，达到 320 个字符时截成 317 个字符加 ...', async () => {
    const dir = copy();
    const name = 'p'.repeat(400);
    writeFileSync(
      join(dir, 'src/wide.ts'),
      `export function wide(value: { ${name}(): number }): number {\n  return value.${name}();\n}\n`
    );
    const wide = await adapter.analyze(
      input({
        root: dir,
        files: digestsOf(dir),
        readRoots: [join(dir, 'node_modules')],
        scope: ['src/wide.ts'],
      })
    );
    const call = wide.occurrences.find((o) => o.role === 'call');
    // 完整的文字是 `{ ${name}(): number; }`，414 个字符。
    expect(call?.receiver).toBe(`{ ${name.slice(0, 315)}...`);
  });

  test('LANG-6 本包的运行代码改变时身份改变，版本号不变也如此', async () => {
    // 把构建好的包复制到临时目录，依赖经符号链接取本仓库的 node_modules。
    const dir = temp();
    const pkg = join(dir, 'lang-typescript');
    cpSync(join(built, 'dist'), join(pkg, 'dist'), { recursive: true });
    cpSync(join(built, 'package.json'), join(pkg, 'package.json'));
    symlinkSync(join(import.meta.dirname, '..', 'node_modules'), join(dir, 'node_modules'));
    const copy: typeof import('@alembic/lang-typescript') = await import(
      pathToFileURL(join(pkg, 'dist', 'lang-typescript.js')).href
    );
    // 摘要在创建适配器时计算：same 取的是改动之前的代码。
    const same = copy.createTypeScriptAdapter();
    appendFileSync(join(pkg, 'dist', 'typescript-service.js'), '\n// 行为修正\n');
    const fixed = copy.createTypeScriptAdapter();
    try {
      const [before, after] = await Promise.all([same.analyze(input()), fixed.analyze(input())]);
      expect(before).toEqual(result);
      expect(after.identity).not.toBe(before.identity);
      expect({ ...after, identity: '' }).toEqual({ ...before, identity: '' });
    } finally {
      await Promise.all([same.close(), fixed.close()]);
    }
  }, 60_000);

  test('LANG-6 子进程加载的仓库模块（/input 的实现）改变时身份改变，安装位置不同而内容相同时身份不变', async () => {
    // 本包与 foundation-node 复制到临时目录，foundation 与 typescript 经符号链接取本仓库的。
    const dir = temp();
    const pkg = join(dir, 'lang-typescript');
    const repo = join(import.meta.dirname, '..');
    const node = join(dir, 'node_modules/@alembic/foundation-node');
    cpSync(join(built, 'dist'), join(pkg, 'dist'), { recursive: true });
    cpSync(join(built, 'package.json'), join(pkg, 'package.json'));
    cpSync(join(repo, 'packages/foundation-node/dist'), join(node, 'dist'), { recursive: true });
    cpSync(join(repo, 'packages/foundation-node/package.json'), join(node, 'package.json'));
    symlinkSync(join(repo, 'packages/foundation'), join(dir, 'node_modules/@alembic/foundation'));
    symlinkSync(join(repo, 'node_modules/typescript'), join(dir, 'node_modules/typescript'));
    const copy: typeof import('@alembic/lang-typescript') = await import(
      pathToFileURL(join(pkg, 'dist', 'lang-typescript.js')).href
    );
    // 摘要在创建适配器时计算：same 取的是改动之前的代码。
    const same = copy.createTypeScriptAdapter();
    appendFileSync(join(node, 'dist', 'input.js'), '\n// 行为修正\n');
    const fixed = copy.createTypeScriptAdapter();
    try {
      const [before, after] = await Promise.all([same.analyze(input()), fixed.analyze(input())]);
      expect(before).toEqual(result);
      expect(after.identity).not.toBe(before.identity);
      expect({ ...after, identity: '' }).toEqual({ ...before, identity: '' });
    } finally {
      await Promise.all([same.close(), fixed.close()]);
    }
  }, 60_000);

  test('LANG-6 键：文件为路径，声明为 路径#限定名，同名依次加 ~N', () => {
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
    // export = 导出的实体算导出，模块中没有导出的为假。
    expect(exported('src/service.cts#Service')).toBe(true);
    expect(exported('src/service.cts#helper')).toBe(false);
  });

  test('5.17 键中名字的 % # . ~ @ 与孤立代理项、路径中的 % # 写成 %XX，不与重载、嵌套的键混淆；name 不转义', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
    const options = { module: 'NodeNext', strict: true, types: [] };
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: options }));
    const source = [
      'export class C {',
      '  a(): void;',
      '  a(x: number): void;',
      '  a(x?: number) {}',
      "  'a~2'() {}",
      "  'a.b'() {}",
      "  '@x'() {}",
      "  '50%'() {}",
      "  '#y'() {}",
      "  '\\uD800'() {}",
      '}',
      "export const o = { a: { b: 1 }, 'a.b': 2 };",
      'export function g() {',
      "  const t = { 'm.n'() {} };",
      "  t['m.n']();",
      '}',
      '',
    ];
    writeFileSync(join(dir, 'we#ird%.ts'), source.join('\n'));
    const odd = await adapter.analyze(input({ root: dir, files: digestsOf(dir), readRoots: [] }));
    const keys = odd.declarations.map((d) => d.key.replace('we%23ird%25.ts', '<file>'));
    expect(keys).toEqual([
      '<file>',
      '<file>#C',
      '<file>#C.a',
      '<file>#C.a~2',
      '<file>#C.a~3',
      '<file>#C.a%7E2',
      '<file>#C.a%2Eb',
      '<file>#C.%40x',
      '<file>#C.50%25',
      '<file>#C.%23y',
      '<file>#C.%uD800',
      '<file>#o',
      '<file>#o.a',
      '<file>#o.a.b',
      '<file>#o.a%2Eb',
      '<file>#g',
      '<file>#m%2En@14:14',
    ]);
    expect(odd.occurrences.map((o) => o.targets)).toEqual([['we%23ird%25.ts#m%2En@14:14']]);
    const names = new Map(odd.declarations.map((d) => [d.key, d.name]));
    expect(names.get('we%23ird%25.ts')).toBe('we#ird%.ts');
    expect(names.get('we%23ird%25.ts#C.a%7E2')).toBe('a~2');
    // name 中的孤立代理项换成 U+FFFD（下一条）。
    expect(names.get('we%23ird%25.ts#C.%uD800')).toBe('\uFFFD');
  });

  test('5.17 name 与 receiver 是良构字符串：孤立代理项换成 U+FFFD，原样的名字在键中写成 %uD800', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
    const options = { module: 'NodeNext', strict: true, types: [] };
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: options }));
    const long = `${'a'.repeat(310)}\u{1F600}`;
    const source = [
      "export const o = { '\\uD800': 1, '\\uDC00x': 2 };",
      "const pair = ['\\uD801'] as const;",
      'export const w = { a: pair[0], f() {} };',
      'w.f();',
      `export const v = { s: '${long}' as const, f() {} };`,
      'v.f();',
      "export function g() { const q = { '\\uDC01'() {} }; q['\\uDC01'](); }",
      '',
    ];
    writeFileSync(join(dir, 's.ts'), source.join('\n'));
    const odd = await adapter.analyze(input({ root: dir, files: digestsOf(dir), readRoots: [] }));
    const names = new Map(odd.declarations.map((d) => [d.key, d.name]));
    expect(names.get('s.ts#o.%uD800')).toBe('\uFFFD');
    expect(names.get('s.ts#o.%uDC00x')).toBe('\uFFFDx');
    expect(names.get('s.ts#%uDC01@7:34')).toBe('\uFFFD');
    // 字面量类型中的孤立代理项原样打印；截成 317 个字符时切开了代理对，留下半个。
    expect(odd.occurrences.map((o) => o.receiver)).toEqual([
      '{ a: "\uFFFD"; f(): void; }',
      `{ s: "${'a'.repeat(310)}\uFFFD...`,
      "{ '\\uDC01'(): void; }",
    ]);
    for (const d of odd.declarations) {
      expect(d.name.isWellFormed(), d.key).toBe(true);
    }
  });

  test('5.17 角色：import type、export from、类型与表达式中的 import()、import = 是 import；标签模板、装饰器、JSX 组件是 call；构造不带 receiver', () => {
    const roles = (file: string) =>
      result.occurrences
        .filter((o) => o.file === file)
        .map((o) => [o.role, o.span.startLine, o.span.startColumn, o.targets, o.receiver]);
    expect(roles('src/roles/use.tsx')).toEqual([
      ['import', 1, 28, ['src/shapes.ts'], undefined],
      ['import', 2, 47, ['src/roles/parts.ts'], undefined],
      ['import', 4, 25, ['src/shapes.ts'], undefined],
      ['import', 5, 23, ['src/shapes.ts'], undefined],
      ['import', 8, 29, ['src/roles/parts.ts'], undefined],
      ['import', 8, 58, ['src/roles/parts.ts'], undefined],
      // <div /> 是内置元素，不输出。
      ['call', 10, 14, ['src/roles/parts.ts#Comp'], undefined],
      ['call', 11, 19, ['src/roles/parts.ts#tag'], undefined],
      ['construct', 11, 40, ['src/roles/parts.ts#Base'], undefined],
      ['call', 14, 1, ['src/roles/parts.ts#dec'], undefined],
      // @factory() 中的调用照常是 call，装饰器本身不再输出。
      ['call', 15, 1, ['src/roles/parts.ts#factory'], undefined],
    ]);
    expect(roles('src/roles/legacy.cts')).toEqual([
      ['import', 1, 26, ['src/service.cts'], undefined],
      ['construct', 3, 27, ['src/service.cts#Service'], undefined],
    ]);
  });

  test('5.17 带 declare 的属性没有实现体，有初值的属性有', () => {
    const body = (key: string) => result.declarations.find((d) => d.key === key)?.body;
    expect(body('src/roles/parts.ts#Base.id')).toBe(false);
    expect(body('src/roles/parts.ts#Base.name')).toBe(true);
  });

  test('5.17 extends 指向的配置不存在时全部文件记 variant-mismatch', async () => {
    const dir = copy();
    writeFileSync(join(dir, 'tsconfig.missing.json'), '{ "extends": "./absent.json" }');
    writeFileSync(join(dir, 'tsconfig.package.json'), '{ "extends": "@absent/base/tsconfig" }');
    const all = digestsOf(dir);
    for (const tsconfig of ['tsconfig.missing.json', 'tsconfig.package.json']) {
      const failed = await adapter.analyze(input({ root: dir, files: all, variant: { tsconfig } }));
      const gaps = new Map(failed.coverage.map((c) => [c.path, c.gap]));
      expect(gaps.get('src/main.ts')).toBe('variant-mismatch');
      expect(failed.declarations).toEqual([]);
    }
  });

  test('5.17 root 之上的 node_modules（含自动包含的 @types）不读：reads 为空，导入与调用没有目标', async () => {
    const outer = temp();
    const pkg = join(outer, 'node_modules/outside-pkg');
    const types = join(outer, 'node_modules/@types/globalthing');
    mkdirSync(pkg, { recursive: true });
    mkdirSync(types, { recursive: true });
    writeFileSync(join(pkg, 'package.json'), '{ "name": "outside-pkg", "types": "index.d.ts" }');
    writeFileSync(join(pkg, 'index.d.ts'), 'export declare function fromOutside(): void;\n');
    writeFileSync(join(types, 'package.json'), '{ "name": "@types/globalthing" }');
    writeFileSync(join(types, 'index.d.ts'), 'declare function globalThing(): void;\n');
    const dir = join(outer, 'project');
    mkdirSync(join(dir, 'node_modules'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
    // 没有 "types": []：TypeScript 自动包含 @types 下的包，并向上级目录查找。
    const options = { module: 'NodeNext', strict: true };
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: options }));
    const source = "import { fromOutside } from 'outside-pkg';\nfromOutside();\nglobalThing();\n";
    writeFileSync(join(dir, 'main.ts'), source);
    const readRoots = [join(dir, 'node_modules')];
    const bounded = await adapter.analyze(input({ root: dir, files: digestsOf(dir), readRoots }));
    expect(bounded.reads).toEqual([]);
    expect(bounded.occurrences.map((o) => [o.role, o.targets, o.unresolved])).toEqual([
      ['import', [], 'no-target'],
      ['call', [], 'no-target'],
      ['call', [], 'no-target'],
    ]);
  });

  test('5.17 路径与真实路径都在允许的目录内才读：经 readRoots 中的链接到达其外、经其外的链接到达其中，都不读', async () => {
    const outer = temp();
    const dir = join(outer, 'project');
    // 包在 readRoots 之外，经 node_modules 中的链接到达。
    mkdirSync(join(outer, 'pkg'));
    writeFileSync(join(outer, 'pkg/package.json'), '{ "name": "linked", "types": "index.d.ts" }');
    writeFileSync(join(outer, 'pkg/index.d.ts'), 'export declare function fromLinked(): void;\n');
    mkdirSync(join(dir, 'node_modules/dep'), { recursive: true });
    symlinkSync(join(outer, 'pkg'), join(dir, 'node_modules/linked'));
    // readRoots 之外的路径，链接到 readRoots 中的文件。
    writeFileSync(
      join(dir, 'node_modules/dep/index.d.ts'),
      'declare function fromAlias(): void;\n'
    );
    symlinkSync(join(dir, 'node_modules/dep/index.d.ts'), join(outer, 'alias.d.ts'));
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
    const options = { module: 'NodeNext', strict: true, types: [] };
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: options }));
    const source = [
      `/// <reference path=${JSON.stringify(join(outer, 'alias.d.ts'))} />`,
      "import { fromLinked } from 'linked';",
      'fromLinked();',
      'fromAlias();',
      '',
    ];
    writeFileSync(join(dir, 'main.ts'), source.join('\n'));
    const readRoots = [join(dir, 'node_modules')];
    const bounded = await adapter.analyze(input({ root: dir, files: digestsOf(dir), readRoots }));
    expect(bounded.reads).toEqual([]);
    expect(bounded.occurrences.map((o) => [o.role, o.targets, o.unresolved])).toEqual([
      ['import', [], 'no-target'],
      ['call', [], 'no-target'],
      ['call', [], 'no-target'],
    ]);
  });

  test('LANG-3 遍历一个文件时检查器栈溢出（2 万层类型别名）只把这个文件记为 tool-failed', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
    const options = { module: 'NodeNext', strict: true, types: [] };
    writeFileSync(join(dir, 'tsconfig.json'), JSON.stringify({ compilerOptions: options }));
    // 解析与绑定都不递归；检查 x.m() 时逐层解析别名，递归深度与链长成正比。
    const chain = ['export function deep(): void {', '  let x!: T20000;', '  x.m();'];
    chain.push('  type T0 = { m(): void };');
    for (let i = 1; i <= 20_000; i++) {
      chain.push(`  type T${i} = T${i - 1};`);
    }
    writeFileSync(join(dir, 'deep.ts'), [...chain, '}', ''].join('\n'));
    writeFileSync(join(dir, 'other.ts'), 'export function ok(): void {}\nok();\n');
    const failed = await adapter.analyze(
      input({ root: dir, files: digestsOf(dir), readRoots: [] })
    );
    const gaps = new Map(failed.coverage.map((c) => [c.path, c.gap]));
    expect(gaps.get('deep.ts')).toBe('tool-failed');
    expect(gaps.get('other.ts')).toBeUndefined();
    expect(failed.declarations.map((d) => d.key)).toEqual(['other.ts', 'other.ts#ok']);
    expect(failed.occurrences.map((o) => o.targets)).toEqual([['other.ts#ok']]);
  });

  test('LANG-6 同一个常驻子进程上切换 moduleDetection 不同的变体时，语法树缓存不混用，身份不同', async () => {
    const dir = temp();
    writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
    const options = { module: 'NodeNext', strict: true, types: [] };
    const config = (moduleDetection: string) =>
      JSON.stringify({ compilerOptions: { ...options, moduleDetection } });
    writeFileSync(join(dir, 'tsconfig.json'), config('force'));
    writeFileSync(join(dir, 'tsconfig.legacy.json'), config('legacy'));
    writeFileSync(join(dir, 'script.ts'), 'function f(): void {}\nf();\n');
    const all = digestsOf(dir);
    const warm = createTypeScriptAdapter();
    const run = (tsconfig: string) =>
      warm.analyze(input({ root: dir, files: all, readRoots: [], variant: { tsconfig } }));
    try {
      // force：没有导入导出的文件也是模块，顶层声明给出 exported；legacy：是脚本，不给。
      const forced = await run('tsconfig.json');
      const legacy = await run('tsconfig.legacy.json');
      expect(forced.declarations.find((d) => d.key === 'script.ts#f')?.exported).toBe(false);
      expect(legacy.declarations.find((d) => d.key === 'script.ts#f')).not.toHaveProperty(
        'exported'
      );
      expect(await run('tsconfig.json')).toEqual(forced);
      // 两个变体的 files、reads 与缺口都相同，身份只因所选的变体不同而不同。
      expect(legacy.reads).toEqual(forced.reads);
      expect(legacy.coverage).toEqual(forced.coverage);
      expect(legacy.identity).not.toBe(forced.identity);
    } finally {
      await warm.close();
    }
  });

  test('5.17 常驻的子进程上，分析结束后宿主不再保留这次的 signal 与请求，不随分析次数累积', async () => {
    setFlagsFromString('--expose-gc');
    const gc = runInNewContext('gc') as () => void;
    const warm = createTypeScriptAdapter();
    const once = async () => {
      const signal = new AbortController().signal;
      await warm.analyze(input({ signal }));
      return new WeakRef(signal);
    };
    try {
      await once();
      // 第二次用的是常驻的子进程。
      const ref = await once();
      await new Promise((resolve) => setImmediate(resolve));
      gc();
      expect(ref.deref()).toBeUndefined();
    } finally {
      await warm.close();
    }
  });

  test('LANG-6 files 之外的 tsconfig 在 root 内读取并记入 reads', async () => {
    const withoutConfig = files.filter((f) => f.path !== 'tsconfig.json');
    const read = await adapter.analyze(input({ files: withoutConfig }));
    expect(read.reads.map((r) => r.path)).toContain('tsconfig.json');
    expect(read.occurrences).toEqual(result.occurrences);
  });
});

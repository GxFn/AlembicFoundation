// lang-apple 的测试：共用的契约套件，以及读取编译索引特有的规则（架构 5.17“lang-apple 的约定”）。
// 样例索引用 Xcode 的 swiftc 与 clang 现场生成，只能在 macOS 上运行。
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AnalysisInput,
  AnalysisResult,
  FileDigest,
  Occurrence,
  Toolchain,
} from '@alembic/foundation/language';
import { type AppleVariant, createAppleAdapter, probe } from '@alembic/lang-apple';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  buildIndex,
  DEVICE,
  FIXTURE,
  type IndexTarget,
  onMacOS,
  pad,
  SIMULATOR,
  STORE,
} from './lang-apple-index.ts';
import { digestsOf, languageContract } from './language-contract.ts';

const fixture = join(import.meta.dirname, 'fixtures/lang-apple');
const READER = join(import.meta.dirname, '../packages/lang-apple/dist/apple-index-reader');
const sha256 = (data: Uint8Array | string) =>
  `sha256:${createHash('sha256').update(data).digest('hex')}` as const;
const place = (variant: AppleVariant, root: string) => ({
  ...variant,
  indexStore: join(root, STORE),
});

// LANG-5：Objective-C 文件开头有 BOM，有 CRLF，注释中有 U+2028、U+2029 与两个无效字节（各解码为一个
// U+FFFD），一行中间有单独的 CR（clang 把它当作换行）。LINES 是按 LANG-5 解码、分行后的文字。
const LINES = [
  '#import "Stores.h"\r',
  'int a(Store *s) { return [s readKey]; } // \u2028 \u2029',
  'int b(Store *s) {\r return [s readKey]; } /* \uFFFD\uFFFD */ int c(Store *s) { return [s readKey]; }',
];
const LINE_BYTES = Buffer.concat([
  Buffer.from([0xef, 0xbb, 0xbf]),
  Buffer.from(`${LINES[0]}\n${LINES[1]}\n`),
  Buffer.from((LINES[2] as string).split('\uFFFD\uFFFD')[0] as string),
  Buffer.from([0xff, 0xfe]),
  Buffer.from(`${(LINES[2] as string).split('\uFFFD\uFFFD')[1]}\n`),
]);
const readKeyAt = (line: number, column: number) => ({
  file: 'App/Consumer.m',
  line,
  column,
  endColumn: column + 'readKey'.length,
  role: 'call' as const,
});

if (onMacOS()) {
  // 各次构建共用的目标文件、模块缓存与填充用的单元，在项目之外。
  const work = mkdtempSync(join(tmpdir(), 'alembic-apple-work-'));
  afterAll(() => rmSync(work, { recursive: true, force: true }));

  languageContract<AppleVariant>({
    name: 'lang-apple',
    createAdapter: createAppleAdapter,
    probe,
    project: fixture,
    // 在项目的真实路径下编译，如同 Xcode 从真实路径打开工程：单元中的路径只与 root 及其真实路径
    // 比较（5.17 已知限制），套件经符号链接进入项目时按真实路径找到单元。
    prepare: (root) => {
      buildIndex(realpathSync(root), work);
      pad(root, work, 2000);
    },
    readRoots: ['home'],
    variant: { indexStore: STORE, ...DEVICE },
    otherVariant: { indexStore: STORE, ...SIMULATOR },
    place,
    discovery: { allow: ['read', 'tool'], env: { HOME: '{root}/home' } },
    tool: 'apple-index-reader',
    resident: false,
    traps: {
      // 读取程序继承这两个变量时，dyld 把加载的库写进 dyld-trap.txt；构建清单被求值时留下 manifest-evaluated。
      env: {
        HOME: '{root}/home',
        DYLD_PRINT_TO_FILE: '{root}/dyld-trap.txt',
        DYLD_PRINT_LIBRARIES: '1',
      },
      markers: ['dyld-trap.txt', 'manifest-evaluated'],
    },
    unsupported: 'Legacy/util.c',
    excluded: 'App/SimulatorOnly.swift',
    excludedGap: 'index-missing',
    spans: [
      { file: 'App/Main.swift', line: 4, column: 30, endColumn: 37, role: 'call' },
      { file: 'App/Main.swift', line: 5, column: 17, endColumn: 23, role: 'construct' },
      { file: 'App/Shapes.swift', line: 1, column: 7, endColumn: 12, role: 'import' },
      { file: 'App/Shapes.swift', line: 8, column: 15, endColumn: 20, role: 'base' },
    ],
    lines: {
      file: 'App/Consumer.m',
      bytes: LINE_BYTES,
      spans: [
        readKeyAt(2, (LINES[1] as string).indexOf('readKey')),
        readKeyAt(3, (LINES[2] as string).indexOf('readKey')),
        readKeyAt(3, (LINES[2] as string).lastIndexOf('readKey')),
      ],
    },
    change: {
      file: 'App/Shapes.swift',
      text: '\nfunc addedLater() -> Int { 1 }\n',
      name: 'addedLater()',
    },
    sites: {
      union: { file: 'App/Main.swift', line: 8, column: 8 },
      outside: { file: 'App/Main.swift', line: 7, column: 4 },
      switched: {
        file: 'App/Main.swift',
        line: 9,
        column: 8,
        main: 'App/DeviceOnly.swift',
        other: 'App/SimulatorOnly.swift',
      },
    },
  });

  describe('lang-apple 的索引规则', () => {
    let root: string;
    let toolchain: Toolchain;
    let main: AnalysisResult;
    const adapter = createAppleAdapter();
    const files = (at = root) => digestsOf(at, ['home', '.git']);
    const input = (patch: Partial<AnalysisInput<AppleVariant>> = {}) => ({
      root,
      files: patch.files ?? files(patch.root ?? root),
      readRoots: [join(patch.root ?? root, 'home')],
      variant: place({ indexStore: STORE, ...DEVICE }, patch.root ?? root),
      toolchain,
      privateDir: work,
      signal: AbortSignal.timeout(60_000),
      ...patch,
    });
    const copy = () => {
      const dir = mkdtempSync(join(work, 'project-'));
      cpSync(fixture, dir, { recursive: true });
      buildIndex(dir, work);
      return dir;
    };
    // 另建一个只有 files 的项目并编出索引。
    const project = (sources: Record<string, string | Uint8Array>, targets: IndexTarget[]) => {
      const dir = mkdtempSync(join(work, 'extra-'));
      for (const [path, content] of Object.entries(sources)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
      buildIndex(dir, work, targets);
      return dir;
    };
    // 直接运行读取程序：先列出单元，再读 names 中的记录。只取完整的行（崩溃时最后一行可能不完整）。
    const rawReader = (store: string, names: readonly string[] = []) =>
      spawnSync(READER, [toolchain.executable as string, store, String(process.pid)], {
        input: names.map((name) => `${name}\0`).join(''),
        encoding: 'utf8',
        maxBuffer: 1 << 28,
      })
        .stdout.split('\n')
        .slice(0, -1)
        .map((line) => JSON.parse(line));
    const gaps = (result: AnalysisResult) =>
      Object.fromEntries(result.coverage.map((c) => [c.path, c.gap ?? null]));
    const at = (result: AnalysisResult, file: string, line: number, column: number) =>
      result.occurrences.filter(
        (o) => o.file === file && o.span.startLine === line && o.span.startColumn === column
      );
    const keys = (result: AnalysisResult, file: string) =>
      result.declarations.filter((d) => d.file === file).map((d) => `${d.key} ${d.kind} ${d.body}`);

    beforeAll(async () => {
      root = copy();
      const found = await probe({
        root,
        allow: ['read'],
        env: {},
        signal: AbortSignal.timeout(60_000),
      });
      toolchain = found.toolchains[0] as Toolchain;
      main = await adapter.analyze(input());
    }, 60_000);
    afterAll(() => adapter.close());

    test('LANG-10 probe：read 级找到工具链与索引库，tool 级从单元列出变体', async () => {
      const signal = AbortSignal.timeout(60_000);
      const env = { HOME: join(root, 'home') };
      const found = await probe({ root, allow: ['read', 'tool'], env, signal });
      expect(found.toolchains).toEqual([toolchain]);
      expect(toolchain).toMatchObject({
        id: 'xcode',
        version: expect.stringMatching(/^\d+(\.\d+)+ \(\w+\)$/),
        executable: expect.stringMatching(
          /\/Toolchains\/XcodeDefault\.xctoolchain\/usr\/lib\/libIndexStore\.dylib$/
        ),
        digest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      });
      expect(found.variants).toEqual([
        place({ indexStore: STORE, ...DEVICE }, root),
        place({ indexStore: STORE, ...SIMULATOR }, root),
      ]);
      expect(found.missing).toEqual([]);
      const read = await probe({ root, allow: ['read'], env, signal });
      expect(read).toEqual({
        toolchains: [toolchain],
        variants: [],
        missing: [{ reason: 'variant-mismatch', needs: 'tool' }],
      });
      const homeless = await probe({ root, allow: ['read', 'tool'], env: {}, signal });
      expect(homeless.missing).toEqual([{ reason: 'index-missing' }]);
      const absent = await probe({
        root,
        allow: ['read', 'tool'],
        env: { ...env, DEVELOPER_DIR: join(work, 'no-xcode') },
        signal,
      });
      expect(absent).toEqual({
        toolchains: [],
        variants: [],
        missing: [{ reason: 'toolchain-missing' }],
      });
    });

    test('LANG-10 probe 找开发者目录：.app 与指向开发者目录的符号链接同默认；在 root 之内的不用，LANG-2 探测与分析都不加载它', async () => {
      const signal = AbortSignal.timeout(60_000);
      const library = 'Toolchains/XcodeDefault.xctoolchain/usr/lib/libIndexStore.dylib';
      const developer = (toolchain.executable as string).slice(0, -library.length - 1);
      expect(developer.endsWith('/Contents/Developer')).toBe(true);
      const link = join(mkdtempSync(join(work, 'developer-')), 'Developer');
      symlinkSync(developer, link);
      for (const given of [dirname(dirname(developer)), link]) {
        const found = await probe({ root, allow: ['read'], env: { DEVELOPER_DIR: given }, signal });
        expect(found.toolchains, given).toEqual([toolchain]);
      }
      // 项目中的“Xcode”：动态库加载时建一个标记文件。
      const dir = project({ 'T/T.swift': 'func t() {}\n' }, [
        { module: 'T', variants: ['device'], swift: ['T/T.swift'] },
      ]);
      const app = join(dir, 'Tools/Xcode.app');
      const fake = join(app, 'Contents/Developer', library);
      mkdirSync(dirname(fake), { recursive: true });
      writeFileSync(
        join(app, 'Contents/version.plist'),
        '<plist><dict><key>CFBundleShortVersionString</key><string>99.0</string></dict></plist>\n'
      );
      const marker = join(work, 'fake-loaded');
      const source = join(work, 'fake-index-store.c');
      writeFileSync(
        source,
        `#include <fcntl.h>\n__attribute__((constructor)) static void loaded(void) { open("${marker}", O_CREAT | O_WRONLY, 0644); }\n`
      );
      execFileSync('xcrun', ['clang', '-dynamiclib', '-o', fake, source]);
      const env = { DEVELOPER_DIR: app, HOME: join(dir, 'home') };
      for (const allow of [['read'], ['read', 'tool']] as const) {
        const found = await probe({ root: dir, allow: [...allow], env, signal });
        expect(found).toEqual({
          toolchains: [],
          variants: [],
          missing: [{ reason: 'toolchain-missing' }],
        });
      }
      const inside = {
        id: 'xcode',
        version: '99.0',
        executable: fake,
        digest: sha256(readFileSync(fake)),
      };
      const result = await adapter.analyze(input({ root: dir, toolchain: inside }));
      expect(new Set(result.coverage.map((c) => c.gap))).toEqual(new Set(['toolchain-missing']));
      expect(existsSync(marker)).toBe(false);
    }, 60_000);

    test('LANG-10 probe 读派生目录：info.plist 是 FIFO 或目录、派生目录没有权限、HOME 不是绝对路径时跳过；主文件在 root 之外的单元不给出变体', async () => {
      const signal = AbortSignal.timeout(60_000);
      const outside = mkdtempSync(join(work, 'outside-'));
      writeFileSync(join(outside, 'O.swift'), 'func o() {}\n');
      const dir = project({ 'R/R.swift': 'func r() {}\n' }, [
        { module: 'R', variants: ['device'], swift: ['R/R.swift'] },
        { module: 'O', variants: ['release'], swift: [`../${basename(outside)}/O.swift`] },
      ]);
      const env = { HOME: join(dir, 'home') };
      const derived = join(dir, 'home/Library/Developer/Xcode/DerivedData');
      mkdirSync(join(derived, 'Fifo-a'));
      execFileSync('mkfifo', [join(derived, 'Fifo-a/info.plist')]);
      mkdirSync(join(derived, 'Directory-b/info.plist'), { recursive: true });
      const found = await probe({ root: dir, allow: ['read', 'tool'], env, signal });
      expect(found.variants).toEqual([{ indexStore: join(dir, STORE), ...DEVICE }]);
      chmodSync(derived, 0o000);
      try {
        const denied = await probe({ root: dir, allow: ['read', 'tool'], env, signal });
        expect(denied.missing).toEqual([{ reason: 'index-missing' }]);
      } finally {
        chmodSync(derived, 0o755);
      }
      const previous = process.cwd();
      process.chdir(dir);
      try {
        const relativeHome = await probe({
          root: dir,
          allow: ['read', 'tool'],
          env: { HOME: 'home' },
          signal,
        });
        expect(relativeHome.missing).toEqual([{ reason: 'index-missing' }]);
      } finally {
        process.chdir(previous);
      }
    }, 60_000);

    test('LANG-7 只用与变体匹配的单元：缺单元、多个目标、头文件的宏不同各记缺口', () => {
      expect(gaps(main)).toEqual({
        'App/Bridging.h': null,
        'App/Consumer.m': null,
        'App/DeviceOnly.swift': null,
        'App/Main.swift': null,
        'App/Shapes.swift': null,
        'App/SimulatorOnly.swift': 'index-missing', // 只属于模拟器
        'App/Stores.h': null,
        'App/Stores.m': null,
        'Flags/Flags.h': 'variant-mismatch', // 两个单元按不同的宏编译
        'Flags/FlagsA.m': null,
        'Flags/FlagsB.m': null,
        'Legacy/util.c': 'unsupported-language',
        'Package.swift': 'index-missing',
        'README.md': 'unsupported-language',
        'Shared/Shared.swift': 'variant-mismatch', // 同时编进 App 与 Widget
        'Tests/AppTests.swift': 'index-missing',
        'Widget/Widget.swift': null,
      });
      // 没有符号的桥接头只有 module 声明。
      expect(keys(main, 'App/Bridging.h')).toEqual(['App/Bridging.h module false']);
    });

    test('LANG-4 声明与键：扩展、类别、类扩展、重复的限定名与实现体', () => {
      expect(keys(main, 'App/Shapes.swift')).toEqual([
        'App/Shapes.swift module true',
        'App/Shapes.swift#Shape interface true',
        'App/Shapes.swift#Shape.sides property false',
        'App/Shapes.swift#Shape.area() method false',
        'App/Shapes.swift#Square struct true',
        'App/Shapes.swift#Square.side property true',
        'App/Shapes.swift#Square.sides property true',
        'App/Shapes.swift#Square.area() method true',
        'App/Shapes.swift#Circle class true',
        'App/Shapes.swift#Circle.radius property true',
        'App/Shapes.swift#Circle.init(radius:) constructor true',
        'App/Shapes.swift#Circle.sides property true',
        'App/Shapes.swift#Circle.area() method true',
        'App/Shapes.swift#Circle.subscript(_:) method true',
        'App/Shapes.swift#Circle.+(_:_:) method true',
        'App/Shapes.swift#Circle~2 class true',
        'App/Shapes.swift#Circle.doubled() method true',
        'App/Shapes.swift#Mode enum true',
        'App/Shapes.swift#Mode.on property true',
        'App/Shapes.swift#Mode.off(reason:) property true',
        'App/Shapes.swift#Doubler struct true',
        'App/Shapes.swift#Doubler.callAsFunction(_:) method true',
        'App/Shapes.swift#default() function true',
      ]);
      expect(keys(main, 'App/Stores.m')).toEqual([
        'App/Stores.m module true',
        'App/Stores.m#Store class false', // 类扩展在索引中没有名字，取类名
        'App/Stores.m#Store.hidden method false',
        'App/Stores.m#Store~2 class true',
        'App/Stores.m#Store.readKey method true',
        'App/Stores.m#Store.saveKey:value: method true',
        'App/Stores.m#Store.hidden~2 method true',
        'App/Stores.m#Extra class true', // 类别取类别名
        'App/Stores.m#Extra.extra method true',
        'App/Stores.m#LocalStore class true',
        'App/Stores.m#LocalStore.load method true',
        'App/Stores.m#activeStore function true',
      ]);
      const extension = main.declarations.find(
        (d) => d.key === 'App/Shapes.swift#Circle.doubled()'
      );
      expect(extension?.container).toBe('App/Shapes.swift#Circle~2');
    });

    test('LANG-4 出现：目标、隐式构造器、动态派发与接收者、包围的声明', () => {
      const one = (file: string, line: number, column: number) =>
        at(main, file, line, column)[0] as Occurrence;
      // 成员逐一构造器是隐式声明，以所属的类型为目标。
      expect(one('App/Main.swift', 11, 8)).toMatchObject({
        role: 'construct',
        targets: ['App/Shapes.swift#Square'],
        from: 'App/Main.swift#run(shape:store:)',
      });
      expect(one('App/Main.swift', 13, 17)).toMatchObject({
        role: 'call',
        targets: ['App/Shapes.swift#Shape.area()'],
        dynamic: true,
        receiver: 'Shape',
      });
      // 对 id 发消息：动态派发，没有接收者类型。
      const load = one('App/Consumer.m', 4, 13);
      expect(load).toMatchObject({
        role: 'call',
        targets: ['App/Stores.h#Loader.load'],
        dynamic: true,
      });
      expect(load.receiver).toBeUndefined();
      // 宏展开中的消息，位置与范围是宏名。
      expect(one('App/Consumer.m', 10, 40)).toMatchObject({
        role: 'call',
        span: { startLine: 10, startColumn: 40, endLine: 10, endColumn: 48 },
        targets: ['App/Stores.h#Store.readKey', 'App/Stores.m#Store.readKey'],
        from: 'App/Consumer.m#consumeMacro',
      });
      expect(one('App/Main.swift', 7, 26)).toMatchObject({
        role: 'call',
        targets: ['App/Shapes.swift#Doubler.callAsFunction(_:)'],
        span: { startLine: 7, startColumn: 26, endLine: 7, endColumn: 27 },
      });
      // 类的继承与协议的遵循都是 base。
      expect(one('App/Stores.h', 16, 24)).toMatchObject({
        role: 'base',
        targets: ['App/Stores.h#Store', 'App/Stores.m#Store~2'],
        from: 'App/Stores.h#LocalStore',
      });
      expect(one('App/Stores.h', 16, 31)).toMatchObject({
        role: 'base',
        targets: ['App/Stores.h#Loader'],
        from: 'App/Stores.h#LocalStore',
      });
    });

    test('LANG-4 只读 files 中文件的记录，看不到 files 之外同一 USR 的声明：targets 非空时不带 unresolved', async () => {
      // 同一个 C 函数在 files 中的头文件与 files 之外（home/ 下）的头文件中各声明一次。
      const dir = mkdtempSync(join(work, 'outside-'));
      const outside = join('home', 'Vendor', 'Out.h');
      const sources = {
        'V/In.h': 'int shared(void);\n',
        [outside]: 'int shared(void);\n',
        'V/Use.m': `#import "In.h"\n#import "../${outside}"\nint use(void) { return shared(); }\n`,
      };
      for (const [path, text] of Object.entries(sources)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), text);
      }
      buildIndex(dir, work, [{ module: 'V', variants: ['device'], clang: [{ file: 'V/Use.m' }] }]);
      const result = await adapter.analyze(input({ root: dir }));
      expect(gaps(result)).toEqual({ 'V/In.h': null, 'V/Use.m': null });
      const [call, ...rest] = at(result, 'V/Use.m', 3, 23);
      expect(rest).toEqual([]);
      expect(call).toMatchObject({ role: 'call', targets: ['V/In.h#shared'] });
      expect(call?.unresolved).toBeUndefined();
    }, 60_000);

    test('LANG-7 位置上不是该符号的名字时记 index-stale，不输出记录', async () => {
      // 改动保持长度并把修改时间改回原值，只有名字核对能发现（如切换分支后时间回退）。
      const cases: [string, string, string][] = [
        ['App/Shapes.swift', 'import Swift', 'import Swifx'], // 模块
        ['App/Shapes.swift', 'protocol Shape {', 'protocol Shapx {'], // 协议
        ['App/Shapes.swift', 'func area() -> Int { side', 'func aria() -> Int { side'], // 方法
        ['App/Shapes.swift', 'init(radius: Int)', 'inix(radius: Int)'], // 构造器
        ['App/Shapes.swift', 'subscript(scale', 'subscripx(scale'], // 下标的定义
        ['App/Shapes.swift', 'static func + (', 'static func - ('], // 运算符
        ['App/Shapes.swift', 'extension Circle {', 'extension Circlx {'], // 扩展
        ['App/Shapes.swift', 'off(reason: Int)', 'oxf(reason: Int)'], // 枚举成员
        ['App/Shapes.swift', 'func callAsFunction(', 'func callAsFunctiox('], // callAsFunction 的定义
        ['App/Shapes.swift', '`default`', '`defaulx`'], // 反引号括起的名字
        ['App/Main.swift', 'Circle(radius: 2)', 'Circlx(radius: 2)'], // 构造
        ['App/Main.swift', 'Square(side: 1)', 'Squarx(side: 1)'], // 隐式构造器
        ['App/Main.swift', 'twice(n)', 'twice[n]'], // callAsFunction 的调用
        ['App/Stores.m', '@interface Store ()', '@interface Stxre ()'], // 类扩展
        ['App/Stores.m', '- (int)readKey {', '- (int)readKex {'], // 选择子
        ['App/Stores.m', '@implementation Store (Extra)', '@implementation Store (Extrx)'], // 类别
        ['App/Consumer.m', '[unknown load]', '[unknown loax]'], // 消息
      ];
      for (const [file, from, to] of cases) {
        const path = join(root, file);
        const original = readFileSync(path);
        const { atime, mtime } = statSync(path);
        writeFileSync(path, original.toString('utf8').replace(from, to));
        utimesSync(path, atime, mtime);
        try {
          const result = await adapter.analyze(input());
          expect(gaps(result)[file], `${file}: ${to}`).toBe('index-stale');
          expect(result.occurrences.filter((o) => o.file === file)).toEqual([]);
        } finally {
          writeFileSync(path, original);
          utimesSync(path, atime, mtime);
        }
      }
      expect(await adapter.analyze(input())).toEqual(main);
    }, 60_000);

    test('LANG-7 源文件比单元新时记 index-stale，重新编译之后恢复；LANG-4 有缺口的文件中的声明照常给目标取键', async () => {
      const dir = copy();
      const path = join(dir, 'App/Shapes.swift');
      utimesSync(path, new Date(), new Date());
      // 头文件比依赖它的全部单元都新。
      utimesSync(join(dir, 'App/Stores.h'), new Date(), new Date());
      const stale = await adapter.analyze(input({ root: dir }));
      expect(gaps(stale)['App/Shapes.swift']).toBe('index-stale');
      expect(gaps(stale)['App/Stores.h']).toBe('index-stale');
      expect(at(stale, 'App/Main.swift', 5, 17)[0]?.targets).toEqual([
        'App/Shapes.swift#Circle.init(radius:)',
      ]);
      buildIndex(dir, work);
      const rebuilt = await adapter.analyze(input({ root: dir }));
      expect(gaps(rebuilt)['App/Shapes.swift']).toBeNull();
      expect(gaps(rebuilt)['App/Stores.h']).toBeNull();
    }, 60_000);

    test('LANG-7 记录损坏、缺失或换成 FIFO 时，用到它的文件记 index-stale，读取不阻塞', async () => {
      const record = main.reads.find((r) => /\/records\/..\/Main\.swift-/.test(r.path));
      expect(record).toBeDefined();
      const path = join(root, (record as FileDigest).path);
      const original = readFileSync(path);
      const variants: [string, () => void][] = [
        ['corrupt', () => writeFileSync(path, original.subarray(0, original.length >> 1))],
        ['missing', () => rmSync(path)],
        [
          'fifo',
          () => {
            rmSync(path);
            execFileSync('mkfifo', [path]);
          },
        ],
      ];
      for (const [label, damage] of variants) {
        damage();
        try {
          const result = await adapter.analyze(input());
          expect(gaps(result)['App/Main.swift'], label).toBe('index-stale');
        } finally {
          rmSync(path, { force: true });
          writeFileSync(path, original);
        }
      }
    }, 60_000);

    test('LANG-7 单元的目标三元组与配置都要与变体相同：Release、x86_64 模拟器的单元不参与，macosx 记作 macos；.m 编进两个目标记 variant-mismatch；索引库不存在时记 index-missing', async () => {
      const dir = project(
        {
          'V/Both.swift': 'func both() {}\n',
          'V/Mac.swift': 'func mac() {}\n',
          'V/Native.m': 'int mac(void) { return 1; }\n',
          'V/Twice.m': 'int twice(void) { return 2; }\n',
        },
        [
          {
            module: 'V',
            variants: ['device', 'release', 'simulator', 'intel-simulator'],
            swift: ['V/Both.swift'],
          },
          // clang 把 macos 写成 macosx。
          {
            module: 'M',
            variants: ['mac'],
            swift: ['V/Mac.swift'],
            clang: [{ file: 'V/Native.m' }],
          },
          { module: 'X', variants: ['device'], clang: [{ file: 'V/Twice.m' }] },
          { module: 'Y', variants: ['device'], clang: [{ file: 'V/Twice.m' }] },
        ]
      );
      const variant = (v: { target: string; configuration: string }, store = STORE) => ({
        variant: { indexStore: join(dir, store), ...v },
      });
      const cases: [Partial<AnalysisInput<AppleVariant>>, Record<string, string | null>][] = [
        [
          variant(DEVICE),
          {
            'V/Both.swift': null,
            'V/Native.m': 'index-missing',
            'V/Mac.swift': 'index-missing',
            'V/Twice.m': 'variant-mismatch',
          },
        ],
        [
          variant(SIMULATOR),
          {
            'V/Both.swift': null,
            'V/Native.m': 'index-missing',
            'V/Mac.swift': 'index-missing',
            'V/Twice.m': 'index-missing',
          },
        ],
        [
          variant({ target: 'arm64-apple-macos', configuration: 'Debug' }),
          {
            'V/Both.swift': 'index-missing',
            'V/Native.m': null,
            'V/Mac.swift': null,
            'V/Twice.m': 'index-missing',
          },
        ],
        // 读取程序打不开索引库时以 3 退出。
        [
          variant(DEVICE, 'home/absent'),
          {
            'V/Both.swift': 'index-missing',
            'V/Native.m': 'index-missing',
            'V/Mac.swift': 'index-missing',
            'V/Twice.m': 'index-missing',
          },
        ],
      ];
      for (const [patch, expected] of cases) {
        expect(gaps(await adapter.analyze(input({ root: dir, ...patch })))).toEqual(expected);
      }
    }, 60_000);

    test('LANG-7 截断的记录都不算完整读出：读取程序对每一种长度都报告读不全', () => {
      const record = main.reads.find((r) => /\/records\/..\/Main\.swift-/.test(r.path));
      const bytes = readFileSync(join(root, (record as FileDigest).path));
      const store = mkdtempSync(join(work, 'truncated-'));
      mkdirSync(join(store, 'v5/units'), { recursive: true });
      mkdirSync(join(store, 'v5/records/ZZ'), { recursive: true });
      const names: string[] = [];
      for (let length = 1; length <= bytes.length; length++) {
        names.push(`${length}-ZZ`);
        writeFileSync(join(store, 'v5/records/ZZ', `${length}-ZZ`), bytes.subarray(0, length));
      }
      const complete = rawReader(store, names)
        .filter((row) => row[0] === 'R')
        .map(([, name, , whole]) => [name, whole]);
      expect(complete).toEqual(names.map((name, i) => [name, i === bytes.length - 1 ? 1 : 0]));
    });

    test('LANG-7 依赖没读全的单元不可用：主文件记 index-stale', async () => {
      const dir = copy();
      const store = join(dir, STORE);
      const main = join(dir, 'App/Main.swift');
      const [, name] = rawReader(store).find(
        (row) => row[0] === 'U' && row[3] === main && row[4].endsWith('ios17.0')
      );
      const path = join(store, 'v5/units', name);
      const original = readFileSync(path);
      // 逐个字节翻转最低位，找一处读得出主文件、但解析依赖到一半出错的损坏（有的损坏让 libIndexStore
      // 崩溃，读取程序没有输出，跳过）。要试几百次，在只有这一个单元的索引库中找，不每次列出整个索引库。
      const lone = mkdtempSync(join(work, 'unit-'));
      mkdirSync(join(lone, 'v5/units'), { recursive: true });
      let found: Buffer | undefined;
      for (let i = 4; i < original.length && found === undefined; i++) {
        const bytes = Buffer.from(original);
        bytes[i] = (bytes[i] as number) ^ 1;
        writeFileSync(join(lone, 'v5/units', name), bytes);
        const unit = rawReader(lone).find((row) => row[0] === 'U' && row[1] === name);
        found = unit?.[3] === main && unit?.[8] === 0 ? bytes : undefined;
      }
      expect(found).toBeDefined();
      writeFileSync(path, found as Buffer);
      const result = await adapter.analyze(input({ root: dir }));
      expect(gaps(result)['App/Main.swift']).toBe('index-stale');
      expect(result.occurrences.filter((o) => o.file === 'App/Main.swift')).toEqual([]);
    }, 60_000);

    test('LANG-7 文件名含换行与制表符：记录名照常传给读取程序，输出照常转义', async () => {
      const sources = {
        'N/new\nline.swift': 'func lined() -> Int { 1 }\nfunc useLined() -> Int { lined() }\n',
        'N/objc\nline.m':
          'int linedC(void) { return 1; }\nint useLinedC(void) { return linedC(); }\n',
        'N/tab\there.swift': 'func tabbed() -> Int { lined() }\n',
      };
      const dir = project(sources, [
        { module: 'N', variants: ['device'], swift: ['N/new\nline.swift', 'N/tab\there.swift'] },
        { module: 'N', variants: ['device'], clang: [{ file: 'N/objc\nline.m' }] },
      ]);
      const result = await adapter.analyze(input({ root: dir }));
      expect(gaps(result)).toEqual({
        'N/new\nline.swift': null,
        'N/objc\nline.m': null,
        'N/tab\there.swift': null,
      });
      expect(result.occurrences.map((o) => [o.file, o.targets])).toEqual([
        ['N/new\nline.swift', ['N/new\nline.swift#lined()']],
        ['N/objc\nline.m', ['N/objc\nline.m#linedC']],
        ['N/tab\there.swift', ['N/new\nline.swift#lined()']],
      ]);
    }, 60_000);

    test('LANG-6 reads 是单元与记录文件，摘要按 /input 的写法；只取决于索引与 files 的路径；files 与 scope 的顺序不影响结果', async () => {
      for (const part of ['/units/', '/records/']) {
        expect(main.reads.some((r) => r.path.includes(part))).toBe(true);
      }
      for (const r of main.reads) {
        expect(r.digest).toBe(sha256(readFileSync(join(root, r.path))));
      }
      const changed = files().map((f) =>
        f.path === 'App/Main.swift' ? { path: f.path, digest: sha256('x') } : f
      );
      const result = await adapter.analyze(input({ files: changed }));
      expect(gaps(result)['App/Main.swift']).toBe('input-changed');
      expect(result.reads).toEqual(main.reads);
      const scoped = await adapter.analyze(input({ scope: ['App/Main.swift', 'App/Stores.m'] }));
      const shuffled = await adapter.analyze(
        input({ files: files().reverse(), scope: ['App/Stores.m', 'App/Main.swift'] })
      );
      expect(shuffled).toEqual(scoped);
    });

    test('LANG-6 身份随缺口、读取摘要与输出的记录改变：只有缺口变化、只有单元文件变化、头文件换了记录', async () => {
      const dir = copy();
      const base = await adapter.analyze(input({ root: dir }));
      // 桥接头没有符号、没有记录：比单元新只改变它自己的缺口。
      const bridging = join(dir, 'App/Bridging.h');
      const { atime, mtime } = statSync(bridging);
      utimesSync(bridging, new Date(), new Date());
      const touched = await adapter.analyze(input({ root: dir }));
      expect(gaps(touched)).toEqual({ ...gaps(base), 'App/Bridging.h': 'index-stale' });
      expect(touched.reads).toEqual(base.reads);
      expect(touched.identity).not.toBe(base.identity);
      utimesSync(bridging, atime, mtime);
      // 单元记录完整的目标三元组，匹配变体时会去掉系统版本。只改部署版本，单元名、记录与输出不变。
      const widget = FIXTURE.find((t) => t.module === 'Widget') as IndexTarget;
      buildIndex(dir, work, [{ ...widget, variants: ['device-ios18'] }]);
      const rebuilt = await adapter.analyze(input({ root: dir }));
      expect(gaps(rebuilt)).toEqual(gaps(base));
      expect(rebuilt.declarations).toEqual(base.declarations);
      expect(rebuilt.occurrences).toEqual(base.occurrences);
      expect(rebuilt.reads.map((r) => r.path)).toEqual(base.reads.map((r) => r.path));
      expect(rebuilt.reads).not.toEqual(base.reads);
      expect(rebuilt.identity).not.toBe(base.identity);
      // 头文件的两个记录（两个单元的宏不同）中输出哪个取决于修改时间：files 与 reads 相同，记录不同。
      const flags = project(
        {
          'H/Flag.h': '#if FLAG\nint flagOn(void);\n#else\nint flagOff(void);\n#endif\n',
          'H/A.m': '#include "Flag.h"\nint a(void) { return flagOn(); }\n',
          'H/B.m': '#include "Flag.h"\nint b(void) { return flagOff(); }\n',
        },
        [
          {
            module: 'H',
            variants: ['device'],
            clang: [
              { file: 'H/A.m', defines: ['FLAG=1'] },
              { file: 'H/B.m', defines: ['FLAG=0'] },
            ],
          },
        ]
      );
      const units = join(flags, STORE, 'v5/units');
      const unit = (prefix: string) =>
        join(units, readdirSync(units).find((u) => u.startsWith(prefix)) as string);
      const now = Math.floor(Date.now() / 1000) - 1000;
      const set = (path: string, seconds: number) => utimesSync(path, seconds, seconds);
      set(join(flags, 'H/A.m'), now - 100);
      set(join(flags, 'H/B.m'), now - 100);
      set(join(flags, 'H/Flag.h'), now);
      const header = async (a: number, b: number) => {
        set(unit('A.o-'), a);
        set(unit('B.o-'), b);
        return adapter.analyze(input({ root: flags }));
      };
      const on = await header(now + 10, now - 10);
      const off = await header(now - 10, now + 10);
      const names = (r: AnalysisResult) =>
        r.declarations.filter((d) => d.file === 'H/Flag.h').map((d) => d.name);
      expect([names(on), names(off)]).toEqual([
        ['H/Flag.h', 'flagOn'],
        ['H/Flag.h', 'flagOff'],
      ]);
      expect(off.reads).toEqual(on.reads);
      expect(off.identity).not.toBe(on.identity);
    }, 60_000);

    test('LANG-6 适配器代码的摘要只缓存成功的结果：第一次读取遇到 EMFILE，之后新建的适配器照常分析', () => {
      const lang = pathToFileURL(
        join(import.meta.dirname, '../packages/lang-apple/dist/lang-apple.js')
      );
      const given = {
        root: work,
        files: [{ path: 'A.swift', digest: sha256('') }],
        readRoots: [work],
        variant: { indexStore: join(work, 'store'), ...DEVICE },
        toolchain: { id: 'xcode', version: '0' },
      };
      // 用尽文件描述符后分析一次，放回之后用新建的适配器再分析一次。
      const script = `
        import { closeSync, openSync } from 'node:fs';
        const { createAppleAdapter } = await import(${JSON.stringify(lang.href)});
        const input = ${JSON.stringify(given)};
        const analyze = () => createAppleAdapter().analyze({ ...input, signal: AbortSignal.timeout(60000) });
        const fds = [];
        try { for (;;) fds.push(openSync('/dev/null', 'r')); } catch {}
        const first = await analyze().then(() => 'ok', (error) => error.code);
        for (const fd of fds) closeSync(fd);
        const second = await analyze().then((r) => r.coverage[0].gap, (error) => error.code);
        process.stdout.write(JSON.stringify([first, second]));
      `;
      const output = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
      });
      expect(JSON.parse(output)).toEqual(['EMFILE', 'toolchain-missing']);
    });

    test('LANG-3 工具链的动态库摘要不符时全部文件记 toolchain-missing', async () => {
      const result = await adapter.analyze(
        input({ toolchain: { ...toolchain, digest: sha256('') } })
      );
      expect(new Set(result.coverage.map((c) => c.gap))).toEqual(new Set(['toolchain-missing']));
    });

    test('LANG-1 输入错误抛 TypeError：NUL、孤立代理项、重复的文件与 scope、scope 不在 files 中、摘要格式、索引库不规范或不在 readRoots 中', async () => {
      const digest = sha256('');
      const store = join(root, STORE);
      mkdirSync(join(root, 'elsewhere'), { recursive: true });
      const bad: Partial<AnalysisInput<AppleVariant>>[] = [
        { files: [...files(), { path: 'a\0.swift', digest }] },
        { files: [...files(), { path: '\uD800.swift', digest }] },
        { files: [...files(), ...files().slice(0, 1)] },
        { scope: ['App/Main.swift', 'App/Main.swift'] },
        { scope: ['App/Missing.swift'] },
        { files: [{ path: 'App/Main.swift', digest: 'XYZ' as `sha256:${string}` }] },
        { toolchain: { ...toolchain, digest: 'XYZ' as `sha256:${string}` } },
        { readRoots: [] },
        // 字面上在 readRoots 之内，实际在它之外。
        {
          readRoots: [join(root, 'elsewhere')],
          variant: { indexStore: `${root}/elsewhere/../${STORE}`, ...DEVICE },
        },
        // 不是 path.resolve 的结果，或以 / 结尾。
        { variant: { indexStore: `${store}/`, ...DEVICE } },
        { variant: { indexStore: store.replace('Library', './Library'), ...DEVICE } },
        { readRoots: ['/'], variant: { indexStore: '/', ...DEVICE } },
        { readRoots: [`${root}/ho`] },
      ];
      for (const patch of bad) {
        await expect(adapter.analyze(input(patch))).rejects.toThrow(TypeError);
      }
      // readRoots 是 / 或带结尾的 / 时按整段比较。
      for (const readRoots of [['/'], [`${root}/home/`]]) {
        expect(gaps(await adapter.analyze(input({ readRoots })))['App/Main.swift']).toBeNull();
      }
    });

    test('LANG-5 读不到的文件记 input-changed：权限为 000 的文件、所在目录没有搜索权限；超过字符串上限的记 too-large', async () => {
      const dir = project(
        {
          'P/Open.swift': 'func open() -> Int { 1 }\n',
          'P/Locked.swift': 'func locked() -> Int { 1 }\n',
          'P/Closed/Inner.swift': 'func inner() -> Int { 1 }\n',
        },
        [
          {
            module: 'P',
            variants: ['device'],
            swift: ['P/Open.swift', 'P/Locked.swift', 'P/Closed/Inner.swift'],
          },
        ]
      );
      const listed = files(dir);
      // 稀疏文件：大小超过上限，读取之前就按大小拒绝，摘要不必相符。
      writeFileSync(join(dir, 'P/Huge.swift'), '');
      truncateSync(join(dir, 'P/Huge.swift'), 600 * 2 ** 20);
      chmodSync(join(dir, 'P/Locked.swift'), 0o000);
      chmodSync(join(dir, 'P/Closed'), 0o600);
      try {
        const result = await adapter.analyze(
          input({ root: dir, files: [...listed, { path: 'P/Huge.swift', digest: sha256('') }] })
        );
        expect(gaps(result)).toEqual({
          'P/Closed/Inner.swift': 'input-changed',
          'P/Huge.swift': 'too-large',
          'P/Locked.swift': 'input-changed',
          'P/Open.swift': null,
        });
      } finally {
        chmodSync(join(dir, 'P/Locked.swift'), 0o644);
        chmodSync(join(dir, 'P/Closed'), 0o755);
      }
    }, 60_000);

    test('LANG-7 磁盘与索引中是 NFD 的文件名、files 给出 NFC 写法时照常匹配单元，结果用 files 中的写法', async () => {
      const nfd = 'N/Cafe\u0301.swift';
      const nfc = nfd.normalize('NFC');
      const dir = project(
        { [nfd]: 'func cafe() -> Int { 1 }\nfunc useCafe() -> Int { cafe() }\n' },
        [{ module: 'N', variants: ['device'], swift: [nfd] }]
      );
      const [listed] = files(dir);
      expect(listed?.path).toBe(nfd);
      const result = await adapter.analyze(
        input({ root: dir, files: [{ path: nfc, digest: (listed as FileDigest).digest }] })
      );
      expect(gaps(result)).toEqual({ [nfc]: null });
      expect(result.declarations.map((d) => d.key)).toEqual([
        nfc,
        `${nfc}#cafe()`,
        `${nfc}#useCafe()`,
      ]);
      expect(result.occurrences.map((o) => [o.file, o.targets])).toEqual([
        [nfc, [`${nfc}#cafe()`]],
      ]);
    }, 60_000);

    test('LANG-7 root 的路径中有 NFD 写法的字符时照常匹配单元，root 给出 NFC 写法也一样', async () => {
      // 目录名在磁盘上保持创建时的 NFD 写法，单元中的路径也是；与 root 都按 NFC 比较。
      const dir = mkdtempSync(join(work, 'Cafe\u0301-'));
      mkdirSync(join(dir, 'N'));
      writeFileSync(join(dir, 'N/A.swift'), 'func a() -> Int { 1 }\nfunc b() -> Int { a() }\n');
      buildIndex(dir, work, [{ module: 'N', variants: ['device'], swift: ['N/A.swift'] }]);
      for (const at of [dir, dir.normalize('NFC')]) {
        expect(gaps(await adapter.analyze(input({ root: at })))).toEqual({ 'N/A.swift': null });
      }
    }, 60_000);

    test('LANG-7 root 是指向项目的符号链接时照常定位文件，LANG-10 probe 照常找到索引库与变体；LANG-6 身份不随 root 的位置改变', async () => {
      // 索引中的路径是真实路径；调用方从符号链接进入项目。
      const real = realpathSync(mkdtempSync(join(work, 'real-')));
      cpSync(fixture, real, { recursive: true });
      buildIndex(real, work);
      const alias = join(mkdtempSync(join(work, 'alias-')), 'project');
      symlinkSync(real, alias);
      const viaAlias = await adapter.analyze(input({ root: alias }));
      const viaReal = await adapter.analyze(input({ root: real }));
      expect(gaps(viaAlias)).toEqual(gaps(main));
      expect(viaAlias.identity).toBe(viaReal.identity);
      expect(viaAlias.declarations).toEqual(viaReal.declarations);
      const found = await probe({
        root: alias,
        allow: ['read', 'tool'],
        env: { HOME: join(alias, 'home') },
        signal: AbortSignal.timeout(60_000),
      });
      expect(found.variants).toEqual([
        { indexStore: join(alias, STORE), ...DEVICE },
        { indexStore: join(alias, STORE), ...SIMULATOR },
      ]);
    }, 60_000);

    test('LANG-5 列按 UTF-16 码元，行只按 LF 分，开头的 BOM 不计；LANG-4 键中的名字与路径转义', async () => {
      const dir = mkdtempSync(join(work, 'extra-'));
      mkdirSync(join(dir, 'Extra'));
      // BOM 与 CRLF；clang 把单独的 CR 算作换行，LANG-5 不算。
      writeFileSync(
        join(dir, 'Extra/Marks.swift'),
        '﻿func marked() -> Int { 1 }\r\nfunc useMarked() -> Int { marked() }\r\n'
      );
      const lone = 'int lone(void) { return 1; }\rint useLone(void) { return lone(); }\n';
      writeFileSync(join(dir, 'Extra/Lone.m'), lone);
      // clang 把 CRLF 算作一次换行；末行不以换行结束、含补充平面字符时，module 的末列按 UTF-16。
      writeFileSync(
        join(dir, 'Extra/Crlf.m'),
        'int crlf(void) { return 1; }\r\nint useCrlf(void) { return crlf(); }\r\n// é\u{1F642}'
      );
      writeFileSync(
        join(dir, 'Extra/Odd#%.swift'),
        'infix operator .%~\nstruct Odd {\n    static func .%~ (lhs: Odd, rhs: Odd) -> Odd { lhs }\n}\nfunc useOdd() -> Odd { Odd() .%~ Odd() }\n'
      );
      const targets: IndexTarget[] = [
        {
          module: 'Extra',
          variants: ['device'],
          swift: ['Extra/Marks.swift', 'Extra/Odd#%.swift'],
        },
        {
          module: 'Extra',
          variants: ['device'],
          clang: [{ file: 'Extra/Lone.m' }, { file: 'Extra/Crlf.m' }],
        },
      ];
      buildIndex(dir, work, targets);
      const result = await adapter.analyze(input({ root: dir }));
      expect(new Set(result.coverage.map((c) => c.gap))).toEqual(new Set([undefined]));
      const span = (line: number, start: number, end: number) => ({
        startLine: line,
        startColumn: start,
        endLine: line,
        endColumn: end,
      });
      const declared = (key: string) => result.declarations.find((d) => d.key === key)?.span;
      expect(declared('Extra/Marks.swift#marked()')).toEqual(span(1, 5, 11));
      expect(at(result, 'Extra/Marks.swift', 2, 26)[0]?.span).toEqual(span(2, 26, 32));
      const column = lone.indexOf('lone()');
      expect(declared('Extra/Lone.m#useLone')).toEqual(
        span(1, lone.indexOf('useLone'), lone.indexOf('useLone') + 7)
      );
      expect(at(result, 'Extra/Lone.m', 1, column)[0]).toMatchObject({
        role: 'call',
        span: span(1, column, column + 4),
        targets: ['Extra/Lone.m#lone'],
      });
      expect(at(result, 'Extra/Crlf.m', 2, 27)[0]).toMatchObject({
        role: 'call',
        span: span(2, 27, 31),
        targets: ['Extra/Crlf.m#crlf'],
      });
      expect(declared('Extra/Crlf.m')).toEqual({
        startLine: 1,
        startColumn: 0,
        endLine: 3,
        endColumn: 6,
      });
      expect(result.declarations.map((d) => d.key)).toContain('Extra/Odd%23%25.swift');
      const operator = 'Extra/Odd%23%25.swift#Odd.%2E%25%7E(_:_:)';
      expect(declared(operator)).toEqual(span(3, 16, 19));
      expect(at(result, 'Extra/Odd#%.swift', 5, 29)[0]).toMatchObject({
        role: 'call',
        targets: [operator],
      });
    }, 60_000);

    // 名字的文字：span 在源码中对应的那一段。
    const textAt = (
      dir: string,
      file: string,
      span: { startLine: number; startColumn: number; endColumn: number }
    ) =>
      readFileSync(join(dir, file), 'utf8')
        .split('\n')
        [span.startLine - 1]?.slice(span.startColumn, span.endColumn);
    // 本文件中的声明与指向本文件的出现：[文件, 名字的文字]。
    const named = (result: AnalysisResult, dir: string) => [
      ...result.declarations
        .filter((d) => d.kind !== 'module' && !d.name.startsWith('use'))
        .map((d) => [d.file, textAt(dir, d.file, d.span)]),
      ...result.occurrences
        .filter((o) => o.targets.some((t) => t.startsWith(`${o.file}#`)))
        .map((o) => [o.file, textAt(dir, o.file, o.span)]),
    ];

    test('LANG-4 匿名的结构、联合与枚举：typedef 命名的取 typedef 的名字，其余不输出，成员以外层为容器', async () => {
      const dir = project(
        {
          'C/Types.h':
            'typedef struct { int x; } Point2;\ntypedef enum { ModeA } Mode;\ntypedef union { int i; } Num;\nenum { kLimit = 10 };\nstruct S { union { int a; }; struct { int c; } inner; };\n',
          'C/Types.m':
            '#import "Types.h"\nint useTypes(Point2 p, struct S s) { return p.x + kLimit + ModeA + s.a; }\n',
        },
        [{ module: 'C', variants: ['device'], clang: [{ file: 'C/Types.m' }] }]
      );
      const result = await adapter.analyze(input({ root: dir }));
      expect(gaps(result)).toEqual({ 'C/Types.h': null, 'C/Types.m': null });
      const header = result.declarations.filter(
        (d) => d.file === 'C/Types.h' && d.kind !== 'module'
      );
      expect(
        header.map((d) => [d.key, d.kind, d.container ?? null, textAt(dir, 'C/Types.h', d.span)])
      ).toEqual([
        ['C/Types.h#Point2', 'struct', null, 'struct'],
        ['C/Types.h#Point2.x', 'property', 'C/Types.h#Point2', 'x'],
        ['C/Types.h#Point2~2', 'type', null, 'Point2'],
        ['C/Types.h#Mode', 'enum', null, 'enum'],
        ['C/Types.h#Mode.ModeA', 'property', 'C/Types.h#Mode', 'ModeA'],
        ['C/Types.h#Mode~2', 'type', null, 'Mode'],
        ['C/Types.h#Num', 'struct', null, 'union'],
        ['C/Types.h#Num.i', 'property', 'C/Types.h#Num', 'i'],
        ['C/Types.h#Num~2', 'type', null, 'Num'],
        ['C/Types.h#kLimit', 'property', null, 'kLimit'],
        ['C/Types.h#S', 'struct', null, 'S'],
        ['C/Types.h#S.a', 'property', 'C/Types.h#S', 'a'],
        ['C/Types.h#S.c', 'property', 'C/Types.h#S', 'c'],
        ['C/Types.h#S.inner', 'property', 'C/Types.h#S', 'inner'],
      ]);
    }, 60_000);

    test('LANG-4 访问器归属于属性：对隐式声明、显式声明、在 .m 中显式定义的访问器的调用都以属性为目标', async () => {
      const dir = project(
        {
          'B/Box.h':
            '#import <Foundation/Foundation.h>\n@interface Box : NSObject\n@property (nonatomic) int count;\n@property (nonatomic) int size;\n- (int)size;\n@end\n',
          'B/Box.m':
            '#import "Box.h"\n@implementation Box\n- (void)setSize:(int)s { _size = s; }\n@end\n',
          'B/Use.m':
            '#import "Box.h"\nint use(Box *b) {\n  [b setCount:3];\n  [b setSize:2];\n  return [b count] + [b size];\n}\n',
        },
        [{ module: 'B', variants: ['device'], clang: [{ file: 'B/Box.m' }, { file: 'B/Use.m' }] }]
      );
      const result = await adapter.analyze(input({ root: dir }));
      expect(gaps(result)).toEqual({ 'B/Box.h': null, 'B/Box.m': null, 'B/Use.m': null });
      expect(keys(result, 'B/Box.h')).toEqual([
        'B/Box.h module false',
        'B/Box.h#Box class false',
        'B/Box.h#Box.count property false',
        'B/Box.h#Box.size property false',
      ]);
      expect(keys(result, 'B/Box.m')).toEqual(['B/Box.m module true', 'B/Box.m#Box class true']);
      const calls = result.occurrences.filter((o) => o.file === 'B/Use.m');
      expect(
        calls.map((o) => [textAt(dir, 'B/Use.m', o.span), o.targets, o.unresolved ?? null])
      ).toEqual([
        ['setCount', ['B/Box.h#Box.count'], null],
        ['setSize', ['B/Box.h#Box.size'], null],
        ['count', ['B/Box.h#Box.count'], null],
        ['size', ['B/Box.h#Box.size'], null],
      ]);
    }, 60_000);

    test('LANG-4 from 取本文件中不晚于出现的最后一个声明，没有时取第一个声明', async () => {
      const dir = project(
        {
          'F/Wrapper.swift':
            '@propertyWrapper\nstruct Clamped {\n    var wrappedValue: Int\n    init(wrappedValue: Int, limit: Int) { self.wrappedValue = min(wrappedValue, limit) }\n}\nfunc makeLimit() -> Int { 10 }\nstruct Settings {\n    @Clamped(limit: makeLimit()) var level: Int = 3\n}\n',
          'F/Redecl.m':
            'int g(void) { return 1; }\nint f(void);\nint f(void) { return g(); }\nint f(void);\n',
        },
        [
          { module: 'F', variants: ['device'], swift: ['F/Wrapper.swift'] },
          { module: 'F', variants: ['device'], clang: [{ file: 'F/Redecl.m' }] },
        ]
      );
      const result = await adapter.analyze(input({ root: dir }));
      expect(gaps(result)).toEqual({ 'F/Redecl.m': null, 'F/Wrapper.swift': null });
      // 属性包装器的参数在属性名之前：唯一的声明晚于出现。
      expect(at(result, 'F/Wrapper.swift', 8, 20)[0]?.from).toBe('F/Wrapper.swift#Settings.level');
      // f 有三个声明，调用在第二个（定义）之中。
      expect(at(result, 'F/Redecl.m', 3, 21)[0]?.from).toBe('F/Redecl.m#f~2');
    }, 60_000);

    test('LANG-4 泛型参数与局部符号不是声明，对局部符号的调用不是出现', async () => {
      const dir = project(
        {
          'G/G.swift':
            'struct Box<Element> { var item: Element }\nfunc outer() -> Int {\n    let local = 1\n    func inner() -> Int { local }\n    return inner()\n}\n',
        },
        [
          {
            module: 'G',
            variants: ['device'],
            swift: ['G/G.swift'],
            swiftFlags: ['-index-include-locals'],
          },
        ]
      );
      const result = await adapter.analyze(input({ root: dir }));
      expect(gaps(result)).toEqual({ 'G/G.swift': null });
      expect(keys(result, 'G/G.swift')).toEqual([
        'G/G.swift module true',
        'G/G.swift#Box struct true',
        'G/G.swift#Box.item property true',
        'G/G.swift#outer() function true',
      ]);
      expect(result.occurrences.filter((o) => o.file === 'G/G.swift')).toEqual([]);
    }, 60_000);

    test('LANG-7 名字核对接受编译器接受的标识符与运算符：组合附加符号、表情符号、天城文、泰文、U+30FB、€、原始标识符', async () => {
      // 同一模块中各文件的调用方名字不同；以 use 开头的声明不计入 named。
      const swift = (name: string, i: number) =>
        `func ${name}() -> Int { 1 }\nfunc use${i}() -> Int { ${name}() }\n`;
      const c = (name: string) =>
        `int ${name}(void) { return 1; }\nint useIt(void) { return ${name}(); }\n`;
      const names: Record<string, string> = {
        'I/Nfd.swift': 'cafe\u0301',
        'I/Emoji.swift': 'a\u{1F642}b',
        'I/Devanagari.swift': 'नमस्ते',
        'I/Thai.swift': 'สวัสดี',
        'I/Katakana.swift': 'a\u30FBb',
        'I/Euro.swift': 'price€',
        'I/Raw.swift': '`a(b:c`',
      };
      const sources: Record<string, string> = {
        ...Object.fromEntries(
          Object.entries(names).map(([file, name], i) => [file, swift(name, i)])
        ),
        'I/Operator.swift':
          'infix operator <•>\nfunc <•> (a: Int, b: Int) -> Int { a }\nfunc useIt() -> Int { 1 <•> 2 }\n',
        'C/Nfd.m': c('cafe\u0301'),
        'C/Devanagari.m': c('नमस्ते'),
      };
      const dir = project(sources, [
        {
          module: 'I',
          variants: ['device'],
          swift: Object.keys(sources).filter((f) => f.endsWith('.swift')),
        },
        {
          module: 'C',
          variants: ['device'],
          clang: [{ file: 'C/Nfd.m' }, { file: 'C/Devanagari.m' }],
        },
      ]);
      const result = await adapter.analyze(input({ root: dir }));
      expect(new Set(Object.values(gaps(result)))).toEqual(new Set([null]));
      const expected = [
        ['C/Devanagari.m', 'नमस्ते'],
        ['C/Nfd.m', 'cafe\u0301'],
        ...Object.entries({ ...names, 'I/Operator.swift': '<•>' }).sort(([a], [b]) =>
          a < b ? -1 : 1
        ),
      ];
      const found = named(result, dir).sort(([a], [b]) => ((a as string) < (b as string) ? -1 : 1));
      expect(found).toEqual(expected.flatMap((pair) => [pair, pair]));
    }, 60_000);

    test('LANG-7 运算符中的 . 只在以 . 开头的运算符里：-.pi 的运算符是 -，..< 与 ... 照常，..< 后面紧接 . 时不是它', async () => {
      const dir = project(
        {
          'P/Dots.swift':
            'func angle() -> Double { -.pi }\nfunc scaled(_ a: Double) -> Double { a * -.pi }\nfunc half() -> Range<Int> { 0..<2 }\nfunc closed() -> ClosedRange<Int> { 0...2 }\n',
        },
        [{ module: 'P', variants: ['device'], swift: ['P/Dots.swift'] }]
      );
      const result = await adapter.analyze(input({ root: dir }));
      expect(gaps(result)).toEqual({ 'P/Dots.swift': null });
      expect(
        result.occurrences.map((o) => [o.span.startLine, textAt(dir, o.file, o.span)])
      ).toEqual([
        [1, '-'],
        [2, '*'],
        [2, '-'],
        [3, '..<'],
        [4, '...'],
      ]);
      // 修改时间不变（同 Git 切换分支），只有名字核对能发现。
      const path = join(dir, 'P/Dots.swift');
      const { atime, mtime } = statSync(path);
      writeFileSync(path, readFileSync(path, 'utf8').replace('0..<2', '0..<.2'));
      utimesSync(path, atime, mtime);
      expect(gaps(await adapter.analyze(input({ root: dir })))['P/Dots.swift']).toBe('index-stale');
    }, 60_000);

    test('LANG-7 宏展开产生的声明与出现按宏名核对；Objective-C 点语法的赋值按属性名核对 setter', async () => {
      const dir = project(
        {
          'M/Paste.m':
            '#define DECLARE_GETTER(x) int get_##x(void);\n#define DEFINE_GETTER(x) int get_##x(void) { return 1; }\nDECLARE_GETTER(alpha)\nDEFINE_GETTER(alpha)\nint useIt(void) { return get_alpha(); }\n',
          'M/Body.h':
            '#import <Foundation/Foundation.h>\n#define UNAVAILABLE_INIT - (instancetype)init NS_UNAVAILABLE;\n@interface Thing : NSObject\nUNAVAILABLE_INIT\n- (instancetype)initWithName:(NSString *)name;\n@end\n',
          'M/Body.m':
            '#import "Body.h"\n@implementation Thing\n- (instancetype)initWithName:(NSString *)name { return [super init]; }\n@end\n',
          'M/Single.m':
            '#import <Foundation/Foundation.h>\n#define SHARED + (instancetype)shared { return nil; }\n@interface Single : NSObject\n+ (instancetype)shared;\n@end\n@implementation Single\nSHARED\n@end\nid useSingle(void) { return [Single shared]; }\n',
          'M/Setter.m':
            '#import <Foundation/Foundation.h>\n@interface Bag : NSObject\n- (int)size;\n- (void)setSize:(int)v;\n@end\n@implementation Bag\n- (int)size { return 1; }\n- (void)setSize:(int)v { }\n@end\nvoid useBag(Bag *b) { b.size = 2; }\n',
        },
        [
          {
            module: 'M',
            variants: ['device'],
            clang: [
              { file: 'M/Paste.m' },
              { file: 'M/Body.m' },
              { file: 'M/Single.m' },
              { file: 'M/Setter.m' },
            ],
          },
        ]
      );
      const result = await adapter.analyze(input({ root: dir }));
      expect(new Set(Object.values(gaps(result)))).toEqual(new Set([null]));
      const declared = (file: string) =>
        result.declarations
          .filter((d) => d.file === file && d.kind !== 'module')
          .map((d) => `${d.key} ${textAt(dir, file, d.span)}`);
      expect(declared('M/Paste.m')).toEqual([
        'M/Paste.m#get_alpha DECLARE_GETTER',
        'M/Paste.m#get_alpha~2 DEFINE_GETTER',
        'M/Paste.m#useIt useIt',
      ]);
      expect(declared('M/Body.h')).toContain('M/Body.h#Thing.init UNAVAILABLE_INIT');
      expect(declared('M/Single.m')).toContain('M/Single.m#Single.shared~2 SHARED');
      const calls = (file: string) =>
        result.occurrences
          .filter((o) => o.file === file && o.role === 'call')
          .map((o) => `${textAt(dir, file, o.span)} ${o.targets.join(' ')}`);
      expect(calls('M/Paste.m')).toEqual(['get_alpha M/Paste.m#get_alpha M/Paste.m#get_alpha~2']);
      expect(calls('M/Single.m')).toEqual([
        'shared M/Single.m#Single.shared M/Single.m#Single.shared~2',
      ]);
      expect(calls('M/Setter.m')).toEqual([
        'size M/Setter.m#Bag.setSize: M/Setter.m#Bag.setSize:~2',
      ]);
    }, 60_000);

    test('LANG-7 位置上的文字不是名字时记 index-stale：析构器不是 deinit，名字后面紧接标识符或运算符字符；Swift 文件中有单独的 CR 时也记 index-stale', async () => {
      const dir = project(
        {
          'S/Gone.swift': 'class Gone {\n    deinit { }\n}\n',
          'S/Word.swift': 'func foo() -> Int { 1 }\nfunc useFoo() -> Int { foo() }\n',
          'S/Op.swift':
            'infix operator <•>\nfunc <•> (a: Int, b: Int) -> Int { a }\nfunc useOp() -> Int { 1 <•> 2 }\n',
          'S/Cr.swift': 'func cr() -> Int { 1 }\nfunc useCr() {\n_ = cr()\r_ = cr()\n}\n',
        },
        [
          {
            module: 'S',
            variants: ['device'],
            swift: ['S/Gone.swift', 'S/Word.swift', 'S/Op.swift', 'S/Cr.swift'],
          },
        ]
      );
      const result = await adapter.analyze(input({ root: dir }));
      expect(gaps(result)).toEqual({
        'S/Cr.swift': 'index-stale',
        'S/Gone.swift': null,
        'S/Op.swift': null,
        'S/Word.swift': null,
      });
      expect(result.declarations.map((d) => d.key)).toContain('S/Gone.swift#Gone.deinit');
      // 改动之后修改时间不变（同 Git 切换分支），只有名字核对能发现。
      for (const [file, from, to] of [
        ['S/Gone.swift', 'deinit', 'deinix'],
        ['S/Word.swift', 'foo() }', 'fooé() }'],
        ['S/Op.swift', '1 <•> 2', '1 <•>• 2'],
      ] as const) {
        const path = join(dir, file);
        const { atime, mtime } = statSync(path);
        const original = readFileSync(path, 'utf8');
        writeFileSync(path, original.replace(from, to));
        utimesSync(path, atime, mtime);
        expect(gaps(await adapter.analyze(input({ root: dir })))[file]).toBe('index-stale');
        writeFileSync(path, original);
        utimesSync(path, atime, mtime);
      }
    }, 60_000);

    test('LANG-7 切换 Git 分支后不输出过期的位置，修改时间回退也一样', async () => {
      const dir = copy();
      const git = (...args: string[]) =>
        execFileSync('git', args, {
          cwd: dir,
          stdio: 'pipe',
          env: {
            ...process.env,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_AUTHOR_NAME: 't',
            GIT_AUTHOR_EMAIL: 't@localhost',
            GIT_COMMITTER_NAME: 't',
            GIT_COMMITTER_EMAIL: 't@localhost',
          },
        });
      writeFileSync(join(dir, '.gitignore'), 'home/\n');
      git('init', '-q', '-b', 'main');
      git('add', '-A');
      git('commit', '-q', '-m', 'main');
      git('checkout', '-q', '-b', 'moved');
      const shapes = join(dir, 'App/Shapes.swift');
      writeFileSync(shapes, `// moved\n// moved\n${readFileSync(shapes, 'utf8')}`);
      git('commit', '-q', '-am', 'moved');
      const analyze = () => adapter.analyze(input({ root: dir }));
      const fresh = await analyze();
      expect(gaps(fresh)['App/Shapes.swift']).toBe('index-stale'); // 本分支改过之后还没有编译
      buildIndex(dir, work);
      const moved = await analyze();
      expect(gaps(moved)['App/Shapes.swift']).toBeNull();
      expect(
        moved.declarations.find((d) => d.key === 'App/Shapes.swift#Circle')?.span.startLine
      ).toBe(16);
      git('checkout', '-q', 'main');
      expect(gaps(await analyze())['App/Shapes.swift']).toBe('index-stale');
      // 修改时间回退到单元之前：名字核对发现位置对不上。
      const old = new Date(Date.now() - 86_400_000);
      utimesSync(shapes, old, old);
      const rolledBack = await analyze();
      expect(gaps(rolledBack)['App/Shapes.swift']).toBe('index-stale');
      expect(rolledBack.declarations.filter((d) => d.file === 'App/Shapes.swift')).toEqual([]);
    }, 60_000);
  });
}

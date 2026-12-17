// lang-apple 测试用的编译索引：用 swiftc 与 clang 为样例项目生成，放在项目 home/ 下模仿 Xcode 的派生目录。
// 单元的输出路径与 Xcode 改写后的一样：/<工程>.build/<配置>/<目标>.build/Objects-normal/<架构>/<文件>.o。
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'vitest';

// lang-apple 的测试只在 macOS 上运行：读取程序只在 macOS 上构建，样例索引由 Xcode 的 swiftc 与 clang 生成。
// 两个测试文件都以它决定是否定义测试；其他平台上登记一条跳过的测试写明原因，返回假。
export function onMacOS() {
  if (process.platform !== 'darwin') {
    test.skip('lang-apple 需要 macOS：读取程序只在 macOS 上构建，样例索引由 Xcode 的 swiftc 与 clang 生成', () => {});
  }
  return process.platform === 'darwin';
}

export const STORE =
  'home/Library/Developer/Xcode/DerivedData/Fixture-abcdefghijklmnopqrstuvwxyzab/Index.noindex/DataStore';
export const DEVICE = { target: 'arm64-apple-ios', configuration: 'Debug-iphoneos' };
export const SIMULATOR = {
  target: 'arm64-apple-ios-simulator',
  configuration: 'Debug-iphonesimulator',
};

// 变体：目标三元组、SDK 与配置（单元输出路径中 <工程>.build 之后的一段）。
const VARIANTS = {
  device: ['arm64-apple-ios17.0', 'iphoneos', DEVICE.configuration],
  'device-ios18': ['arm64-apple-ios18.0', 'iphoneos', DEVICE.configuration],
  simulator: ['arm64-apple-ios17.0-simulator', 'iphonesimulator', SIMULATOR.configuration],
  release: ['arm64-apple-ios17.0', 'iphoneos', 'Release-iphoneos'],
  'intel-simulator': ['x86_64-apple-ios17.0-simulator', 'iphonesimulator', SIMULATOR.configuration],
  mac: ['arm64-apple-macos14.0', 'macosx', 'Debug'],
} as const;
type Variant = keyof typeof VARIANTS;
export interface IndexTarget {
  module: string;
  variants: readonly Variant[];
  swift?: readonly string[]; // 相对项目根
  swiftFlags?: readonly string[]; // 另加给 swiftc 的参数，如 -index-include-locals
  bridging?: string;
  clang?: readonly { file: string; defines?: readonly string[] }[];
}

// 样例项目 tests/fixtures/lang-apple 的目标：App 两个变体都编，平台相关的文件各编一份；
// Shared.swift 在 device 中同时编进 App 与 Widget；Flags.h 在 device 中按两组宏各编一次。
export const FIXTURE: readonly IndexTarget[] = [
  {
    module: 'App',
    variants: ['device'],
    swift: ['App/Main.swift', 'App/Shapes.swift', 'App/DeviceOnly.swift', 'Shared/Shared.swift'],
    bridging: 'App/Bridging.h',
  },
  {
    module: 'App',
    variants: ['simulator'],
    swift: ['App/Main.swift', 'App/Shapes.swift', 'App/SimulatorOnly.swift', 'Shared/Shared.swift'],
    bridging: 'App/Bridging.h',
  },
  {
    module: 'App',
    variants: ['device', 'simulator'],
    clang: [{ file: 'App/Stores.m' }, { file: 'App/Consumer.m' }, { file: 'Legacy/util.c' }],
  },
  { module: 'Widget', variants: ['device'], swift: ['Widget/Widget.swift', 'Shared/Shared.swift'] },
  {
    module: 'Flags',
    variants: ['device'],
    clang: [
      { file: 'Flags/FlagsA.m', defines: ['FLAG=1'] },
      { file: 'Flags/FlagsB.m', defines: ['FLAG=0'] },
    ],
  },
];

const sdks = new Map<string, string>();
const sdkOf = (name: string) => {
  const found = sdks.get(name);
  if (found !== undefined) {
    return found;
  }
  const path = execFileSync('xcrun', ['--sdk', name, '--show-sdk-path'], {
    encoding: 'utf8',
  }).trim();
  sdks.set(name, path);
  return path;
};

// work 在项目之外：目标文件、输出文件表与模块缓存（各次构建共用）都放在那里。
export function buildIndex(root: string, work: string, targets: readonly IndexTarget[] = FIXTURE) {
  mkdirSync(work, { recursive: true });
  const store = join(root, STORE);
  mkdirSync(store, { recursive: true });
  writeFileSync(
    join(store, '../../info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0">\n<dict>\n\t<key>WorkspacePath</key>\n\t<string>${root}/Fixture.xcodeproj</string>\n</dict>\n</plist>\n`
  );
  const cache = join(work, 'module-cache');
  const env = { ...process.env, TMPDIR: work };
  for (const t of targets) {
    for (const variant of t.variants) {
      const [triple, sdkName, config] = VARIANTS[variant];
      const sdk = sdkOf(sdkName);
      const out = mkdtempSync(join(work, 'out-'));
      const arch = triple.split('-')[0];
      const unit = (file: string) =>
        `/Fixture.build/${config}/${t.module}.build/Objects-normal/${arch}/${basename(file).replace(/\.\w+$/, '')}.o`;
      if (t.swift) {
        const map = Object.fromEntries(
          t.swift.map((f) => [
            join(root, f),
            { object: join(out, `${basename(f)}.o`), 'index-unit-output-path': unit(f) },
          ])
        );
        writeFileSync(join(out, 'map.json'), JSON.stringify(map));
        execFileSync(
          'xcrun',
          [
            'swiftc',
            '-c',
            '-module-name',
            t.module,
            '-target',
            triple,
            '-sdk',
            sdk,
            '-module-cache-path',
            cache,
            '-output-file-map',
            join(out, 'map.json'),
            '-index-store-path',
            store,
            '-index-ignore-system-modules',
            ...(t.bridging ? ['-import-objc-header', join(root, t.bridging)] : []),
            ...(t.swiftFlags ?? []),
            ...t.swift.map((f) => join(root, f)),
          ],
          { env, stdio: 'pipe' }
        );
      }
      for (const { file, defines = [] } of t.clang ?? []) {
        execFileSync(
          'xcrun',
          [
            'clang',
            '-target',
            triple,
            '-isysroot',
            sdk,
            '-fobjc-arc',
            '-fmodules',
            `-fmodules-cache-path=${cache}`,
            ...defines.map((d) => `-D${d}`),
            '-c',
            join(root, file),
            '-o',
            join(out, `${basename(file)}.o`),
            '-index-store-path',
            store,
            '-index-unit-output-path',
            unit(file),
          ],
          { env, stdio: 'pipe' }
        );
      }
    }
  }
}

// LANG-8 的测试要在分析途中看到读取程序：向索引库加 count 个单元，让读取程序列出单元的时间变长。
// 这些单元是 work 中同一个单元文件的硬链接，主文件在项目之外，不参与选择，也不在 reads 中。
// system 为真时用 SDK 模块的系统单元（读取程序列出它们时没有任何输出），否则用一个普通单元。
export function pad(root: string, work: string, count: number, system = false) {
  const prefix = system ? 'Sys' : 'Pad';
  const units = join(root, STORE, 'v5/units');
  if (existsSync(join(units, `${prefix}-0`))) {
    return;
  }
  const store = join(work, `${prefix.toLowerCase()}-store`);
  if (!existsSync(store)) {
    const source = join(work, `${prefix}.swift`);
    writeFileSync(source, `${system ? 'import Foundation\n' : ''}func padded() -> Int { 1 }\n`);
    const map = {
      [source]: {
        object: join(work, `${prefix}.o`),
        'index-unit-output-path': `/Pad.build/${DEVICE.configuration}/Pad.build/Objects-normal/arm64/Pad.o`,
      },
    };
    writeFileSync(join(work, `${prefix}-map.json`), JSON.stringify(map));
    execFileSync(
      'xcrun',
      [
        'swiftc',
        '-c',
        '-module-name',
        'Pad',
        '-target',
        'arm64-apple-ios17.0',
        '-sdk',
        sdkOf('iphoneos'),
        '-module-cache-path',
        join(work, 'module-cache'),
        '-output-file-map',
        join(work, `${prefix}-map.json`),
        '-index-store-path',
        store,
        ...(system ? [] : ['-index-ignore-system-modules']),
        source,
      ],
      { env: { ...process.env, TMPDIR: work }, stdio: 'pipe' }
    );
  }
  // 系统单元取最大的 SDK 模块单元（名字含 .pcm-），读起来最慢。
  const names = readdirSync(join(store, 'v5/units'));
  const size = (name: string) => statSync(join(store, 'v5/units', name)).size;
  const [unit] = system
    ? names.filter((n) => n.includes('.pcm-')).sort((a, b) => size(b) - size(a))
    : names;
  for (let i = 0; i < count; i++) {
    linkSync(join(store, 'v5/units', unit as string), join(units, `${prefix}-${i}`));
  }
}

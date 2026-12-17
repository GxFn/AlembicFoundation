// Apple 适配器（架构 5.17）：读取 Xcode 已有的编译索引，报告 Swift 与 Objective-C 的声明与出现。
// 索引由每次调用启动一次的读取程序 apple-index-reader 读出（裁定 2）；宿主选择单元、核对名字、换算位置。
import { constants as limits } from 'node:buffer';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants, open, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { Fault } from '@alembic/foundation/fault';
import type {
  AnalysisInput,
  AnalysisResult,
  FileCoverage,
  FileDigest,
  Gap,
  LanguageAdapter,
  ProbeInput,
  ProbeResult,
  Role,
  Toolchain,
} from '@alembic/foundation/language';
import { openInputRoot } from '@alembic/foundation-node/input';
import {
  configurationOf,
  type Dependency,
  dependencyOf,
  interpret,
  type Mention,
  mentionOf,
  plan,
  platformOf,
  type Row,
  type Source,
  type Unit,
  unitOf,
} from './apple-index.js';

export interface AppleVariant {
  indexStore: string; // 派生目录中 Index.noindex/DataStore 的规范绝对路径，按整段在 readRoots 内
  target: string; // 去掉系统版本的目标三元组，如 arm64-apple-ios-simulator
  configuration: string; // 输出路径中 <工程>.build 之后的一段，如 Debug-iphonesimulator
}

const LIBRARY = 'Toolchains/XcodeDefault.xctoolchain/usr/lib/libIndexStore.dylib';
const READER = join(import.meta.dirname, 'apple-index-reader');
const SWIFT_ROLES: Role[] = ['call', 'construct', 'import', 'base'];
// Objective-C 的 #import 不在索引中，import 记为未知。
const OBJC_ROLES: Role[] = ['call', 'construct', 'base'];
const supported = (path: string) => /\.(swift|m|h)$/.test(path);
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const absent = (error: unknown) =>
  ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '');

// files 之外的文件以 O_NONBLOCK 打开、fstat 之后才读，不是普通文件或读不到时得到 undefined。
async function readOutside(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((error) => {
    // LANG-3、LANG-10：Xcode、派生目录或读取程序不存在时如同没有。
    if (absent(error)) {
      return undefined;
    }
    throw error;
  });
  try {
    return (await handle?.stat())?.isFile() ? await handle?.readFile() : undefined;
  } finally {
    await handle?.close();
  }
}

const plistValue = (xml: string, key: string) =>
  new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`)
    .exec(xml)?.[1]
    ?.replace(/&(amp|lt|gt|quot|apos);/g, (_, e: string) =>
      e === 'amp' ? '&' : e === 'lt' ? '<' : e === 'gt' ? '>' : e === 'quot' ? '"' : "'"
    );

// 工具链是开发者目录中的 libIndexStore，版本取自 Xcode 的 version.plist（裁定 3）。开发者目录先取
// 真实路径，再找上一级的 version.plist（裁定 31）。root 是项目的真实路径：开发者目录在其中时没有
// 工具链（LANG-2：不加载项目中的动态库）。
async function xcodeAt(given: string, root: string): Promise<Toolchain | undefined> {
  const developer = await realpath(given).catch((error) => {
    // LANG-10：开发者目录不存在时如同没有 Xcode。
    if (absent(error)) {
      return undefined;
    }
    throw error;
  });
  if (developer === undefined || developer === root || developer.startsWith(`${root}/`)) {
    return undefined;
  }
  const executable = join(developer, LIBRARY);
  const [plist, library] = await Promise.all([
    readOutside(join(developer, '..', 'version.plist')),
    readOutside(executable),
  ]);
  const xml = plist?.toString('utf8') ?? '';
  const short = plistValue(xml, 'CFBundleShortVersionString');
  const build = plistValue(xml, 'ProductBuildVersion');
  if (library === undefined || short === undefined) {
    return undefined;
  }
  const version = build === undefined ? short : `${short} (${build})`;
  return { id: 'xcode', version, executable, digest: `sha256:${sha256(library)}` };
}

async function developerDir(env: Readonly<Record<string, string>>) {
  const given = env.DEVELOPER_DIR;
  if (given) {
    return given.endsWith('.app') ? join(given, 'Contents/Developer') : given;
  }
  // xcode-select 的选择：新版本记在 /var/select/developer_dir，旧版本记在 /var/db/xcode_select_link。
  for (const link of ['/var/select/developer_dir', '/var/db/xcode_select_link']) {
    const selected = await readlink(link).catch((error) => {
      // LANG-10：没有用 xcode-select 选过时链接不存在。
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    });
    if (selected !== undefined) {
      return selected;
    }
  }
  return '/Applications/Xcode.app/Contents/Developer';
}

// 默认派生目录中，info.plist 的 WorkspacePath 在 root（roots 是它的写法与真实路径）内的那些，各有
// 一个索引库。HOME 不是绝对路径时如同没有：相对路径会按进程的当前目录解析。
async function storesOf(roots: readonly string[], home: string | undefined) {
  if (!home || !isAbsolute(home)) {
    return [];
  }
  const base = join(home, 'Library/Developer/Xcode/DerivedData');
  const names = await readdir(base).catch((error) => {
    // LANG-10：没有派生目录，或列目录遇到 EACCES、EPERM 时跳过。
    if (absent(error)) {
      return [];
    }
    throw error;
  });
  const stores: string[] = [];
  for (const name of names.sort()) {
    const plist = await readOutside(join(base, name, 'info.plist'));
    const workspace = plistValue(plist?.toString('utf8') ?? '', 'WorkspacePath');
    const store = join(base, name, 'Index.noindex/DataStore');
    const inside = roots.some((r) => workspace === r || workspace?.startsWith(`${r}/`));
    const found = inside
      ? await stat(store).catch((error) => {
          // LANG-10：派生目录中没有索引库时跳过。
          if (absent(error)) {
            return undefined;
          }
          throw error;
        })
      : undefined;
    if (found?.isDirectory()) {
      stores.push(store);
    }
  }
  return stores;
}

interface Reading {
  version: number;
  units: Unit[];
  records: Map<string, { digest: string | null; readable: boolean; mentions: Mention[] }>;
  code: number | null;
}

// 运行读取程序：读完单元后由 choose 给出要读的记录。signal 或 closed 触发时以 SIGKILL 结束它；
// 无论怎样结束（包括解析输出出错），都先结束读取程序、等它退出再兑现或拒绝（LANG-8、LANG-9）。
async function runReader(
  library: string,
  store: string,
  choose: (units: Unit[]) => string[],
  signal: AbortSignal,
  closed: AbortSignal,
  track: Set<Promise<unknown>>
): Promise<Reading> {
  // 已取消或已关闭时不再启动；拒绝的原因由 settle 决定。
  signal.throwIfAborted();
  closed.throwIfAborted();
  // LANG-2：不经 shell，不继承宿主的环境变量（DYLD_* 等）。宿主的进程号让读取程序在宿主退出后自行退出。
  const child = spawn(READER, [library, store, String(process.pid)], {
    env: {},
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const started = new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  // 无法启动时 error 之后也有 close。只在退出时移出 track，close() 等的就是它（LANG-9）。
  const exited: Promise<number | null> = new Promise((resolve) =>
    child.once('close', (code: number | null) => {
      track.delete(exited);
      resolve(code);
    })
  );
  track.add(exited);
  const stop = () => child.kill('SIGKILL');
  signal.addEventListener('abort', stop);
  closed.addEventListener('abort', stop);
  // 创建子进程时同步执行的代码（如 diagnostics_channel 的订阅者）可能已经取消或关闭。
  if (signal.aborted || closed.aborted) {
    stop();
  }
  const reading: Reading = { version: 0, units: [], records: new Map(), code: null };
  try {
    await started;
    // 读取程序提前退出时写入会得到 EPIPE；结果由退出码决定。
    child.stdin.on('error', () => undefined);
    let mentions: Mention[] = [];
    let deps: Dependency[] = [];
    const take = (row: Row) => {
      if (row[0] === 'D') {
        deps.push(dependencyOf(row));
      } else if (row[0] === 'U') {
        reading.units.push(unitOf(row, deps));
        deps = [];
      } else if (row[0] === 'E') {
        reading.version = row[1];
        // 记录名取自源文件名，可能含换行，以 NUL 分隔。
        child.stdin.end(
          choose(reading.units)
            .map((name) => `${name}\0`)
            .join('')
        );
      } else if (row[0] === 'O') {
        mentions.push(mentionOf(row));
      } else {
        reading.records.set(row[1], { digest: row[2], readable: row[3] === 1, mentions });
        mentions = [];
      }
    };
    // 每行以换行结束；被终止时最后一段不完整，不解析，结果由退出码与 signal 决定。
    let rest = '';
    for await (const chunk of child.stdout.setEncoding('utf8')) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop() as string;
      for (const line of lines) {
        take(JSON.parse(line) as Row);
      }
    }
    reading.code = await exited;
  } finally {
    signal.removeEventListener('abort', stop);
    closed.removeEventListener('abort', stop);
    stop();
    await exited;
  }
  return reading;
}

// LANG-8、LANG-9：兑现或拒绝之前，signal 已触发则以 signal.reason 拒绝，否则已关闭则以 CLOSED 拒绝。
// 不启动读取程序的路径（工具链不符、root 不存在等）也经过这里。
async function settle<T>(work: Promise<T>, signal: AbortSignal, closed?: AbortSignal) {
  // LANG-8：成败都留到检查 signal 与关闭之后再交出。
  const outcome = await work.then(
    (value) => ({ value }),
    (error: unknown) => ({ error })
  );
  signal.throwIfAborted();
  if (closed?.aborted) {
    throw new Fault('CLOSED');
  }
  if ('error' in outcome) {
    throw outcome.error;
  }
  return outcome.value;
}

// 包自身的 package.json，读不到时原样抛错。
const versionAt = async (path: string): Promise<string> =>
  JSON.parse(await readFile(path, 'utf8')).version;
let code: string | undefined;
// LANG-6：适配器自身代码的摘要，含读取程序的产物（只在 macOS 上构建，其他平台没有）。只缓存成功的
// 结果，读取出错（如 EMFILE）时下次重新计算。
async function codeDigest() {
  if (code === undefined) {
    const hash = createHash('sha256');
    for (const name of ['lang-apple.js', 'apple-index.js', 'apple-index-reader']) {
      hash.update(name).update((await readOutside(join(import.meta.dirname, name))) ?? '');
    }
    code = hash.digest('hex');
  }
  return code;
}

// 5.17：路径越出 root、含 NUL、不是良构字符串，以及摘要格式不对，都是输入错误。
function text(value: string, what: string) {
  if (typeof value !== 'string' || value.includes('\0') || !value.isWellFormed()) {
    throw new TypeError(`${what} must be a well-formed string without NUL`);
  }
  return value;
}
function relativePath(path: string, what: string) {
  const parts = text(path, what).split('/');
  if (
    /^[A-Za-z]:/.test(path) ||
    parts.some((p) => p === '' || p === '.' || p === '..' || p.includes('\\'))
  ) {
    throw new TypeError(`${what} must be a POSIX path inside root: ${path}`);
  }
  return path;
}
// 摘要的写法与 /input 相同：sha256: 加 64 位小写十六进制。
function digestOf(digest: string) {
  if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
    throw new TypeError('digests must be sha256: followed by 64 lowercase hex digits');
  }
  return digest as FileDigest['digest'];
}
function absolutePath(path: string, what: string) {
  if (!isAbsolute(text(path, what))) {
    throw new TypeError(`${what} must be an absolute path`);
  }
  return path;
}

// LANG-6：调用时把输入复制成只含签名字段的普通值，请求与身份都用这一份。
function copyOf(input: AnalysisInput<AppleVariant>) {
  const files = input.files.map(({ path, digest }) => ({
    path: relativePath(path, 'file'),
    digest: digestOf(digest),
  }));
  const paths = new Set(files.map((f) => f.path));
  if (paths.size !== files.length) {
    throw new TypeError('duplicate file');
  }
  const scope = input.scope?.map((path) => relativePath(path, 'scope'));
  if (scope && (new Set(scope).size !== scope.length || !scope.every((p) => paths.has(p)))) {
    throw new TypeError('scope must list distinct paths from files');
  }
  const readRoots = input.readRoots.map((r) => absolutePath(r, 'readRoots'));
  const indexStore = absolutePath(input.variant.indexStore, 'variant.indexStore');
  // 索引库是规范的绝对路径（没有 .、..、多余的 /），按整段落在某个 readRoots 之内。
  const inside = (r: string) => {
    const rest = relative(r, indexStore);
    return rest === '' || !(rest === '..' || rest.startsWith('../') || isAbsolute(rest));
  };
  if (resolve(indexStore) !== indexStore || indexStore.endsWith('/') || !readRoots.some(inside)) {
    throw new TypeError('variant.indexStore must be a normalized path inside readRoots');
  }
  const { id, version, executable, digest } = input.toolchain;
  return {
    root: absolutePath(input.root, 'root'),
    files,
    readRoots,
    variant: {
      indexStore,
      target: text(input.variant.target, 'variant.target'),
      configuration: text(input.variant.configuration, 'variant.configuration'),
    },
    // LANG-11：结果中的工具链只取签名中的字段。
    toolchain: {
      id,
      version,
      ...(executable === undefined ? {} : { executable }),
      ...(digest === undefined ? {} : { digest: digestOf(digest) }),
    } as Toolchain,
    scope,
    signal: input.signal,
  };
}
type Input = ReturnType<typeof copyOf>;

// LANG-6：适配器版本与代码、工具链、变体、files 与 reads 的摘要、各文件的缺口、输出的记录、scope。
// 索引库的路径相对 root，结果不随 root 的位置改变。头文件输出哪个记录取决于修改时间，不由摘要决定，
// 所以记录名也计入身份。
function identity(
  input: Input,
  adapter: object,
  reads: FileDigest[],
  gaps: Map<string, Gap>,
  output: ReadonlyMap<string, string | undefined>
) {
  const digests = (list: readonly FileDigest[]) =>
    [...list].sort(byPath).map((f) => [f.path, f.digest]);
  const { id, version, executable = null, digest = null } = input.toolchain;
  const { indexStore, target, configuration } = input.variant;
  return sha256(
    JSON.stringify([
      adapter,
      [id, version, executable, digest],
      [relative(input.root, indexStore), target, configuration],
      digests(input.files),
      digests(reads),
      [...gaps].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      [...output].filter(([, r]) => r !== undefined).sort(([a], [b]) => (a < b ? -1 : 1)),
      input.scope ? [...input.scope].sort() : null,
    ])
  );
}

async function analyzeWith(
  input: Input,
  closed: AbortSignal,
  track: Set<Promise<unknown>>
): Promise<AnalysisResult> {
  const [version, codeHash] = await Promise.all([
    versionAt(join(import.meta.dirname, '..', 'package.json')),
    codeDigest(),
  ]);
  const adapter = { id: 'apple', version };
  const gaps = new Map<string, Gap>();
  let chosen: ReturnType<typeof plan> | undefined;
  const result = (
    reads: FileDigest[],
    records: Pick<AnalysisResult, 'declarations' | 'occurrences'> = {
      declarations: [],
      occurrences: [],
    }
  ): AnalysisResult => ({
    identity: identity(
      input,
      [adapter.id, version, codeHash],
      reads,
      gaps,
      chosen?.output ?? new Map()
    ),
    adapter,
    toolchain: input.toolchain,
    reads,
    ...records,
    coverage: [...input.files].sort(byPath).map(({ path }): FileCoverage => {
      const gap = gaps.get(path);
      if (gap !== undefined) {
        return { path, declarations: false, roles: [], gap };
      }
      const roles = path.endsWith('.swift') ? SWIFT_ROLES : OBJC_ROLES;
      return input.scope === undefined || input.scope.includes(path)
        ? { path, declarations: true, roles: [...roles] }
        : { path, declarations: false, roles: [] };
    }),
  });
  const everyFile = (gap: Gap, only = (_: string) => true) => {
    for (const { path } of input.files) {
      if (!gaps.has(path) && only(path)) {
        gaps.set(path, gap);
      }
    }
  };
  const root = await openInputRoot(input.root);
  const { executable } = input.toolchain;
  const own = executable?.endsWith(`/${LIBRARY}`)
    ? await xcodeAt(executable.slice(0, -LIBRARY.length - 1), root.path)
    : undefined;
  if (
    own === undefined ||
    input.toolchain.id !== own.id ||
    input.toolchain.version !== own.version ||
    input.toolchain.digest !== own.digest
  ) {
    everyFile('toolchain-missing');
    return result([]);
  }
  // files 中的文件各读一次，与摘要核对；支持的语言才需要内容与修改时间。
  const sources = new Map<string, Source>();
  for (const { path, digest } of input.files) {
    const read = supported(path)
      ? await root
          .readFile(path, { maxBytes: limits.MAX_STRING_LENGTH, signal: input.signal })
          .catch((error) => {
            // LANG-5：没有权限读（EACCES、EPERM）就无法与摘要核对，记 input-changed。
            if (absent(error)) {
              return { kind: 'changed' } as const;
            }
            throw error;
          })
      : undefined;
    if (read === undefined) {
      gaps.set(path, 'unsupported-language');
    } else if (read.kind === 'refused' && read.reason === 'too-large') {
      gaps.set(path, 'too-large');
    } else if (read.kind !== 'file' || read.digest !== digest) {
      gaps.set(path, 'input-changed');
    } else {
      const time = await stat(join(root.path, path), { bigint: true }).then(
        (s) => s.mtimeNs,
        (error) => {
          // LANG-5：读完之后文件被删除，修改时间与读到的内容不再对应，记 input-changed。
          if (absent(error)) {
            return undefined;
          }
          throw error;
        }
      );
      if (time !== undefined) {
        sources.set(path, { bytes: read.bytes, time });
        continue;
      }
      gaps.set(path, 'input-changed');
    }
    sources.set(path, {});
  }
  // 索引中的路径是编译时的写法，与 root、files 按 NFC 比较（APFS 保留文件创建时的规范化形式，
  // 调用方可能给出另一种）；结果用 files 中的写法。
  const known = new Map(input.files.map((f) => [f.path.normalize('NFC'), f.path]));
  const prefixes = [`${input.root}/`, `${root.path}/`].map((p) => p.normalize('NFC'));
  const locate = (absolute: string) => {
    const path = absolute.normalize('NFC');
    const prefix = prefixes.find((p) => path.startsWith(p));
    return prefix === undefined ? undefined : known.get(path.slice(prefix.length));
  };
  const reading = await runReader(
    own.executable as string,
    input.variant.indexStore,
    (units) => {
      chosen = plan(units, input.variant, sources, locate);
      const output = [...chosen.output.values()].filter((r) => r !== undefined);
      return [...new Set([...output, ...[...chosen.keyed.values()].flat()])];
    },
    input.signal,
    closed,
    track
  );
  if (reading.code !== 0 || chosen === undefined) {
    // 索引库打不开（目录不存在）时读取程序以 3 退出。
    everyFile(reading.code === 3 ? 'index-missing' : 'tool-failed', supported);
    return result([]);
  }
  const at = (path: string) => relative(input.root, join(input.variant.indexStore, path));
  const reads: FileDigest[] = [];
  for (const u of chosen.units) {
    if (u.digest !== null) {
      reads.push({ path: at(`v${reading.version}/units/${u.name}`), digest: `sha256:${u.digest}` });
    }
  }
  const mentions = new Map<string, Mention[]>();
  for (const [name, r] of reading.records) {
    if (r.digest !== null) {
      reads.push({
        path: at(`v${reading.version}/records/${name.slice(-2)}/${name}`),
        digest: `sha256:${r.digest}`,
      });
    }
    if (r.digest !== null && r.readable) {
      mentions.set(name, r.mentions);
    }
  }
  for (const [path, gap] of chosen.gaps) {
    if (!gaps.has(path)) {
      gaps.set(path, gap);
    }
  }
  // 记录缺失、读取途中被替换或 libIndexStore 拒绝解析时，用到它的文件记 index-stale。
  for (const [path, record] of chosen.output) {
    if (record !== undefined && !mentions.has(record)) {
      gaps.set(path, 'index-stale');
      chosen.output.delete(path);
    }
  }
  const scope = new Set(input.scope ?? known.values());
  const found = interpret(chosen, sources, mentions, scope);
  for (const path of found.stale) {
    gaps.set(path, 'index-stale');
  }
  return result(reads.sort(byPath), {
    declarations: found.declarations,
    occurrences: found.occurrences,
  });
}

export function createAppleAdapter(): LanguageAdapter<AppleVariant> {
  const closed = new AbortController();
  const track = new Set<Promise<unknown>>();
  let closing: Promise<void> | undefined;
  return {
    id: 'apple',
    languages: ['swift', 'objective-c'],
    async analyze(given) {
      given.signal.throwIfAborted();
      if (closing) {
        throw new Fault('CLOSED');
      }
      return settle(analyzeWith(copyOf(given), closed.signal, track), given.signal, closed.signal);
    },
    close() {
      closing ??= (async () => {
        // LANG-9：在途的分析等读取程序退出后以 CLOSED 拒绝。创建子进程时同步执行的代码也可能调用
        // close()，先让那次启动登记进 track 再等。
        closed.abort();
        await Promise.resolve();
        await Promise.all(track);
      })();
      return closing;
    },
  };
}

export async function probe(input: ProbeInput): Promise<ProbeResult<AppleVariant>> {
  input.signal.throwIfAborted();
  absolutePath(input.root, 'root');
  return settle(probeWith(input), input.signal);
}

async function probeWith(input: ProbeInput): Promise<ProbeResult<AppleVariant>> {
  // LANG-10：找 Xcode 与派生目录要读文件，属于 read 级别；列出变体要运行读取程序，属于 tool 级别。
  if (!input.allow.includes('read')) {
    return {
      toolchains: [],
      variants: [],
      missing: [
        { reason: 'toolchain-missing', needs: 'read' },
        { reason: 'variant-mismatch', needs: 'read' },
      ],
    };
  }
  const real = await realpath(input.root);
  const xcode = await xcodeAt(await developerDir(input.env), real);
  if (xcode === undefined) {
    return { toolchains: [], variants: [], missing: [{ reason: 'toolchain-missing' }] };
  }
  const stores = await storesOf([input.root, real], input.env.HOME);
  if (stores.length === 0) {
    return { toolchains: [xcode], variants: [], missing: [{ reason: 'index-missing' }] };
  }
  if (!input.allow.includes('tool')) {
    return {
      toolchains: [xcode],
      variants: [],
      missing: [{ reason: 'variant-mismatch', needs: 'tool' }],
    };
  }
  const roots = [`${input.root}/`, `${real}/`];
  const variants = new Map<string, AppleVariant>();
  for (const indexStore of stores) {
    const { units, code } = await runReader(
      xcode.executable as string,
      indexStore,
      () => [],
      input.signal,
      new AbortController().signal,
      new Set()
    );
    // 索引库打不开（读取程序以 3 退出）时没有单元；其他失败（含被信号终止）丢弃全部输出。
    if (code !== 0 && code !== 3) {
      return { toolchains: [xcode], variants: [], missing: [{ reason: 'tool-failed' }] };
    }
    for (const u of units) {
      const configuration = configurationOf(u.output);
      if (configuration !== undefined && roots.some((r) => u.main.startsWith(r))) {
        const target = platformOf(u.target);
        variants.set(JSON.stringify([indexStore, target, configuration]), {
          indexStore,
          target,
          configuration,
        });
      }
    }
  }
  const sorted = [...variants].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, v]) => v);
  return {
    toolchains: [xcode],
    variants: sorted,
    missing: sorted.length === 0 ? [{ reason: 'index-missing' }] : [],
  };
}

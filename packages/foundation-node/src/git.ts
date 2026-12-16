import { type ProcessEnd, type ProcessResult, runProcess } from './process.js';

export interface GitOptions {
  git: string;
  env: Readonly<Record<string, string>>;
  maxOutputBytes: number;
}
export interface Call {
  signal: AbortSignal;
}
export interface PathChange {
  status: 'A' | 'M' | 'D' | 'R' | 'C' | 'T' | 'U';
  path: string;
  oldPath?: string;
  similarity?: number;
}
export interface WorktreeEntry {
  path: string;
  oldPath?: string;
  index: string;
  worktree: string;
  submodule: boolean;
}
export interface PathList<T> {
  entries: T[];
  undecodable: Uint8Array[];
}
interface TreeEntry {
  mode: string;
  type: string;
  oid: string;
  path: string;
}
export interface Repository {
  readonly root: string;
  readonly gitDir: string;
  readonly commonDir: string;
  head(call: Call): Promise<{ commit: string | null; tree: string | null; ref: string | null }>;
  worktreeChanges(call: Call): Promise<PathList<WorktreeEntry>>;
  changedBetween(from: string, to: string, call: Call): Promise<PathList<PathChange>>;
  listFiles(which: 'tracked' | 'untracked' | 'ignored', call: Call): Promise<PathList<string>>;
  listTree(tree: string, call: Call): Promise<PathList<TreeEntry>>;
  readBlob(commit: string, path: string, call: Call): Promise<Uint8Array | null>;
  fileDiff(
    path: string,
    against: 'worktree' | { from: string; to: string },
    call: Call
  ): Promise<string>;
}
interface GitFailure {
  command: string;
  end: ProcessEnd;
  stderr: string;
}

// 用全局注册的符号挂失败细节：同一进程可能有多份包副本。
const failureKey = Symbol.for('alembic.foundation-node.git-failure');

type Pair = [string, string];

// GIT-3、GIT-5：只固定实测会启动外部程序或改变管道命令输出形状的配置，清单与依据见 design/runtime.md 第 3 节。
const fixed =
  'core.fsmonitor=false core.quotePath=false core.bigFileThreshold=512m diff.suppressBlankEmpty=false diff.indentHeuristic=true diff.renameLimit=1000 status.renameLimit=1000'
    .split(' ')
    .map((pair) => pair.split('=') as Pair);
// GIT-6：只比较子模块所指的提交，不进入子模块，submodule.<名>.ignore 也随之失效。
const submodules = '--ignore-submodules=dirty';

interface Context {
  git: string;
  cwd: string;
  env: Record<string, string>;
  maxOutputBytes: number;
}
interface Ran {
  command: string;
  result: ProcessResult;
  code: number | undefined;
}

async function exec(
  context: Context,
  command: string,
  args: readonly string[],
  call: Call,
  extra: readonly Pair[] = []
): Promise<Ran> {
  // GIT-3：配置覆盖用环境变量传递。-c 在第一个 = 处切开键和值，驱动名含 = 时会覆盖到别的键上。
  const config = [...fixed, ...extra];
  const env = { ...context.env, GIT_CONFIG_COUNT: String(config.length) };
  config.forEach(([key, value], i) => {
    Object.assign(env, { [`GIT_CONFIG_KEY_${i}`]: key, [`GIT_CONFIG_VALUE_${i}`]: value });
  });
  const result = await runProcess({
    file: context.git,
    args: [command, ...args],
    cwd: context.cwd,
    env,
    maxOutputBytes: context.maxOutputBytes,
    signal: call.signal,
  });
  return { command, result, code: result.end.kind === 'exit' ? result.end.code : undefined };
}

function fail({ command, result }: Ran): never {
  const error = new Error(`git ${command} failed`);
  const failure: GitFailure = { command, end: result.end, stderr: utf8(result.stderr) };
  Object.defineProperty(error, failureKey, { value: failure });
  throw error;
}

async function output(...args: Parameters<typeof exec>) {
  const ran = await exec(...args);
  if (ran.code !== 0) {
    fail(ran);
  }
  return ran.result.stdout;
}

export function gitFailure(error: unknown): GitFailure | undefined {
  if (typeof error !== 'object' || error === null) {
    return undefined;
  }
  return Object.getOwnPropertyDescriptor(error, failureKey)?.value;
}

const utf8 = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8');

// 按 NUL 切分 -z 输出，末尾的空段不算。
function fields(bytes: Uint8Array) {
  const all = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
  const out: Buffer[] = [];
  for (let start = 0; start < all.length; ) {
    const end = all.indexOf(0, start);
    const stop = end < 0 ? all.length : end;
    out.push(all.subarray(start, stop));
    start = stop + 1;
  }
  return out;
}

// 前 n 个空格分隔的字段是 ASCII，其余部分是原始路径字节。
function splitHead(token: Buffer, n: number) {
  let at = -1;
  for (let i = 0; i < n; i++) {
    at = token.indexOf(32, at + 1);
  }
  return {
    parts: token.subarray(0, at).toString('latin1').split(' '),
    path: token.subarray(at + 1),
  };
}

// GIT-4：任一路径无法按 UTF-8 无损解码时，条目不列出，它的全部原始路径（改名有两个）复制进 undecodable。
function collect<T>(list: PathList<T>, paths: Buffer[], make: (...texts: string[]) => T) {
  const texts = paths.map((raw) => raw.toString('utf8'));
  if (paths.every((raw, i) => Buffer.from(texts[i]!).equals(raw))) {
    list.entries.push(make(...texts));
  } else {
    list.undecodable.push(...paths.map((raw) => new Uint8Array(raw)));
  }
}

const empty = <T>(): PathList<T> => ({ entries: [], undecodable: [] });

// GIT-3：status 与 diff-index 读取工作区内容时会运行 filter.<名>.clean/process，
// 配置覆盖不能通配，只能先列出驱动名再逐个清空。
async function noFilters(context: Context, call: Call): Promise<Pair[]> {
  const args = ['-z', '--name-only', '--get-regexp', '^filter\\.'];
  const ran = await exec(context, 'config', args, call);
  if (ran.code === 1) {
    return [];
  }
  if (ran.code !== 0) {
    fail(ran);
  }
  const drivers = new Set(
    fields(ran.result.stdout).map((key) => {
      const name = key.toString('utf8');
      return name.slice('filter.'.length, name.lastIndexOf('.'));
    })
  );
  const values = { clean: '', smudge: '', process: '', required: 'false' };
  return [...drivers].flatMap((d) =>
    Object.entries(values).map(([key, value]): Pair => [`filter.${d}.${key}`, value])
  );
}

export async function openRepository(
  cwd: string,
  options: GitOptions & Call
): Promise<Repository | null> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) {
    if (!key.startsWith('GIT_')) {
      env[key] = value;
    }
  }
  // GIT-1：不写可选锁，部分克隆不按需下载对象。路径参数按字面匹配。
  // LC_ALL=C 让 stderr 保持英文，下面靠它区分“不是仓库”与其他失败（GIT-7）。
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_LITERAL_PATHSPECS: '1',
    LC_ALL: 'C',
  });
  const probe: Context = { git: options.git, cwd, env, maxOutputBytes: options.maxOutputBytes };
  const inside = await exec(probe, 'rev-parse', ['--is-inside-work-tree'], options);
  // GIT-7：不在任何仓库内，或位于 .git 目录、裸仓库中，都不在工作树内。
  if (inside.code === 128 && utf8(inside.result.stderr).startsWith('fatal: not a git repository')) {
    return null;
  }
  if (inside.code !== 0) {
    fail(inside);
  }
  if (utf8(inside.result.stdout) !== 'true\n') {
    return null;
  }
  // 三个目录分开查询：路径本身可能含换行。--path-format=absolute 给出的已是真实路径。
  const [root, gitDir, commonDir] = await Promise.all(
    ['--show-toplevel', '--git-dir', '--git-common-dir'].map(async (flag) =>
      utf8(await output(probe, 'rev-parse', ['--path-format=absolute', flag], options)).slice(0, -1)
    )
  );
  const context: Context = { ...probe, cwd: root! };
  const run = (command: string, args: readonly string[], call: Call, extra?: Pair[]) =>
    output(context, command, args, call, extra);

  return {
    root: root!,
    gitDir: gitDir!,
    commonDir: commonDir!,

    async head(call) {
      const symbolic = await exec(context, 'symbolic-ref', ['-q', 'HEAD'], call);
      if (symbolic.code !== 0 && symbolic.code !== 1) {
        fail(symbolic);
      }
      const ref = symbolic.code === 0 ? utf8(symbolic.result.stdout).trim() : null;
      // GIT-7：只有 HEAD 解析不出对象名（分支引用不存在）才是尚无提交。引用指向缺失的对象
      // 或不是提交时，下面不带 -q 的 HEAD^{commit} 以 128 失败并抛错。
      const born = await exec(context, 'rev-parse', ['-q', '--verify', 'HEAD'], call);
      if (born.code === 1) {
        return { commit: null, tree: null, ref };
      }
      if (born.code !== 0) {
        fail(born);
      }
      const commit = utf8(await run('rev-parse', ['--verify', 'HEAD^{commit}'], call)).trim();
      const tree = utf8(await run('rev-parse', ['--verify', `${commit}^{tree}`], call)).trim();
      return { commit, tree, ref };
    },

    async worktreeChanges(call) {
      const args = ['--porcelain=v2', '-z', '-uall', submodules, '--find-renames'];
      const tokens = fields(await run('status', args, call, await noFilters(context, call)));
      const list = empty<WorktreeEntry>();
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]!;
        const kind = String.fromCharCode(token[0]!);
        // GIT-3：status.showStash 等配置加的 # 头部行不是条目。
        if (kind === '#') {
          continue;
        }
        if (kind === '?') {
          collect(list, [token.subarray(2)], (path) => ({
            path,
            index: '?',
            worktree: '?',
            submodule: false,
          }));
          continue;
        }
        const { parts, path } = splitHead(token, kind === '1' ? 8 : kind === '2' ? 9 : 10);
        const [, xy, sub] = parts as [string, string, string];
        const make = (p: string, oldPath?: string) => ({
          path: p,
          ...(oldPath === undefined ? {} : { oldPath }),
          index: xy[0]!,
          worktree: xy[1]!,
          submodule: sub[0] === 'S',
        });
        collect(list, kind === '2' ? [path, tokens[++i]!] : [path], make);
      }
      return list;
    },

    async changedBetween(from, to, call) {
      const args = ['-r', '-z', '--name-status', '--find-renames', submodules];
      const tokens = fields(await run('diff-tree', [...args, '--end-of-options', from, to], call));
      const list = empty<PathChange>();
      for (let i = 0; i < tokens.length; ) {
        const code = tokens[i++]!.toString('latin1');
        const status = code[0] as PathChange['status'];
        if (status === 'R' || status === 'C') {
          const similarity = Number(code.slice(1));
          collect(list, [tokens[i + 1]!, tokens[i]!], (path, oldPath) => ({
            status,
            path,
            oldPath: oldPath!,
            similarity,
          }));
          i += 2;
        } else {
          collect(list, [tokens[i++]!], (path) => ({ status, path }));
        }
      }
      return list;
    },

    async listFiles(which, call) {
      // GIT-6：冲突中的路径在索引里有多个阶段；被忽略的目录折叠为一个条目。
      const args = {
        tracked: ['--deduplicate'],
        untracked: ['--others', '--exclude-standard'],
        ignored: ['--others', '--ignored', '--exclude-standard', '--directory'],
      }[which];
      const list = empty<string>();
      let folded: Buffer | undefined;
      for (const path of fields(await run('ls-files', ['-z', ...args], call))) {
        // GIT-6：目录本身不匹配忽略规则、内容全被忽略时，--directory 列出目录后仍列出其中每个条目。
        // 输出按字节排序，这些条目紧跟在目录条目之后，跳过以最近一个目录条目开头的路径。
        if (folded && path.subarray(0, folded.length).equals(folded)) {
          continue;
        }
        if (which === 'ignored' && path.at(-1) === 0x2f) {
          folded = path;
        }
        collect(list, [path], (p) => p);
      }
      return list;
    },

    async listTree(tree, call) {
      const out = await run('ls-tree', ['-r', '-z', '--full-tree', '--end-of-options', tree], call);
      const list = empty<TreeEntry>();
      for (const token of fields(out)) {
        const tab = token.indexOf(9);
        const [mode, type, oid] = token.subarray(0, tab).toString('latin1').split(' ') as string[];
        collect(list, [token.subarray(tab + 1)], (path) => ({
          mode: mode!,
          type: type!,
          oid: oid!,
          path,
        }));
      }
      return list;
    },

    async readBlob(commit, path, call) {
      // GIT-8：提交不存在时 ls-tree 失败并抛错。ls-tree 按路径规则匹配，d/ 列出目录内容、. 列出根，
      // 所以只取路径逐字节相同的条目；没有或不是 blob（目录、子模块）时返回 null。
      const args = ['-z', '--full-tree', '--end-of-options', `${commit}^{commit}`, '--', path];
      const wanted = Buffer.from(path);
      const entry = fields(await run('ls-tree', args, call)).find((token) =>
        token.subarray(token.indexOf(9) + 1).equals(wanted)
      );
      const [, type, oid] = entry?.toString('latin1').split(/[ \t]/) ?? [];
      return type === 'blob' ? run('cat-file', ['blob', oid!], call) : null;
    },

    async fileDiff(path, against, call) {
      if (against === 'worktree') {
        const filters = await noFilters(context, call);
        return utf8(await run('diff-index', ['-p', submodules, 'HEAD', '--', path], call, filters));
      }
      const args = ['-p', submodules, '--end-of-options', against.from, against.to, '--', path];
      return utf8(await run('diff-tree', args, call));
    },
  };
}

import { realpath } from 'node:fs/promises';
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

// GIT-1、GIT-3：不写可选锁，路径按字面匹配，固定会改变输出形状或启动外部程序的配置。
const isolation = [
  '--no-optional-locks',
  '--literal-pathspecs',
  ...'core.fsmonitor=false core.untrackedCache=false core.quotePath=false color.ui=false diff.noprefix=false diff.relative=false log.showSignature=false'
    .split(' ')
    .flatMap((pair) => ['-c', pair]),
];
const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-color'];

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
  config: readonly string[] = []
): Promise<Ran> {
  const result = await runProcess({
    file: context.git,
    args: [...isolation, ...config, command, ...args],
    cwd: context.cwd,
    env: context.env,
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

// GIT-4：无法按 UTF-8 无损解码的路径原样放进 undecodable，条目本身不再列出。
function collect<T>(list: PathList<T>, paths: Buffer[], make: (...texts: string[]) => T) {
  const texts = paths.map((raw) => raw.toString('utf8'));
  const bad = paths.filter((raw, i) => !Buffer.from(texts[i]!).equals(raw));
  if (bad.length > 0) {
    list.undecodable.push(...bad.map((raw) => new Uint8Array(raw)));
  } else {
    list.entries.push(make(...texts));
  }
}

const empty = <T>(): PathList<T> => ({ entries: [], undecodable: [] });

// GIT-3：status 与 diff-index 读取工作区内容时会运行 filter.<名>.clean/process，
// -c 不能通配，只能先列出驱动名再逐个清空。
async function noFilters(context: Context, call: Call) {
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
  return [...drivers].flatMap((d) =>
    [`clean=`, `smudge=`, `process=`, `required=false`].flatMap((v) => ['-c', `filter.${d}.${v}`])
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
  Object.assign(env, { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' });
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
  const where = await output(
    probe,
    'rev-parse',
    ['--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir'],
    options
  );
  const [root, gitDir, commonDir] = await Promise.all(
    utf8(where)
      .split('\n')
      .slice(0, 3)
      .map((p) => realpath(p))
  );
  const context: Context = { ...probe, cwd: root! };
  const run = (command: string, args: readonly string[], call: Call, config?: string[]) =>
    output(context, command, args, call, config);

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
      const verify = await exec(context, 'rev-parse', ['-q', '--verify', 'HEAD^{commit}'], call);
      if (verify.code === 1) {
        return { commit: null, tree: null, ref };
      }
      if (verify.code !== 0) {
        fail(verify);
      }
      const commit = utf8(verify.result.stdout).trim();
      const tree = utf8(await run('rev-parse', ['--verify', `${commit}^{tree}`], call)).trim();
      return { commit, tree, ref };
    },

    async worktreeChanges(call) {
      const args = ['--porcelain=v2', '-z', '-uall', '--ignore-submodules=none', '--find-renames'];
      const tokens = fields(await run('status', args, call, await noFilters(context, call)));
      const list = empty<WorktreeEntry>();
      for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i]!;
        const kind = String.fromCharCode(token[0]!);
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
      const args = ['-r', '-z', '--name-status', '--find-renames', ...diffFlags];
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
      const args = {
        tracked: [],
        untracked: ['--others', '--exclude-standard'],
        ignored: ['--others', '--ignored', '--exclude-standard'],
      }[which];
      const list = empty<string>();
      for (const path of fields(await run('ls-files', ['-z', ...args], call))) {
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
      // GIT-8：提交不存在时 ls-tree 失败并抛错；路径不存在或不是文件时输出为空或不是 blob。
      const args = ['-z', '--full-tree', '--end-of-options', `${commit}^{commit}`, '--', path];
      const [entry] = fields(await run('ls-tree', args, call));
      const [, type, oid] = entry?.toString('latin1').split(/[ \t]/) ?? [];
      return type === 'blob' ? run('cat-file', ['blob', oid!], call) : null;
    },

    async fileDiff(path, against, call) {
      if (against === 'worktree') {
        const config = await noFilters(context, call);
        return utf8(
          await run('diff-index', ['-p', ...diffFlags, 'HEAD', '--', path], call, config)
        );
      }
      const args = ['-p', ...diffFlags, '--end-of-options', against.from, against.to, '--', path];
      return utf8(await run('diff-tree', args, call));
    },
  };
}

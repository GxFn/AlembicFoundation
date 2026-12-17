// TypeScript 适配器（架构 5.17）。宿主进程只校验输入、管理子进程、计算身份，
// 不加载 typescript；分析在常驻子进程中运行（决定 L5）。
import { type ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { Fault } from '@alembic/foundation/fault';
import type {
  AnalysisInput,
  AnalysisResult,
  Declaration,
  FileCoverage,
  FileDigest,
  Gap,
  LanguageAdapter,
  Occurrence,
  ProbeInput,
  ProbeResult,
  Toolchain,
} from '@alembic/foundation/language';
import { openInputRoot } from '@alembic/foundation-node/input';
import type { Reply, Request } from './typescript-service.js';

export interface TypeScriptVariant {
  tsconfig: string; // 相对 root
}

const versionAt = (url: string): string => JSON.parse(readFileSync(new URL(url), 'utf8')).version;
// 工具链就是本包依赖的 typescript。只读它的清单，不加载编译器。
const bundled = (): Toolchain => ({
  id: 'typescript',
  version: versionAt(import.meta.resolve('typescript/package.json')),
});
const byPath = (a: { path: string }, b: { path: string }) =>
  a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
const hash = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

// LANG-6：运行代码的摘要：本包 dist 下各 .js 文件，加上它们（含子进程）经相对路径与 @alembic
// 包名传递导入的模块（如 /input 的实现）。行为修正即使没有改版本号，也改变身份。只取各文件
// 内容的摘要并排序，与安装位置无关。导入按 tsc 输出的 ESM 写法匹配。
const imports = /^(?:import|export)\s[^'"]*?from\s*'([^']+)'|^import\s*'([^']+)'/gm;
function runtimeDigest() {
  const seen = new Set<string>();
  const visit = (url: string) => {
    if (seen.has(url)) {
      return;
    }
    seen.add(url);
    for (const [, from, bare] of readFileSync(new URL(url), 'utf8').matchAll(imports)) {
      const specifier = (from ?? bare) as string;
      if (specifier.startsWith('.')) {
        visit(new URL(specifier, url).href);
      } else if (specifier.startsWith('@alembic/')) {
        visit(import.meta.resolve(specifier));
      }
    }
  };
  for (const name of readdirSync(import.meta.dirname).filter((n) => n.endsWith('.js'))) {
    visit(new URL(name, import.meta.url).href);
  }
  return hash(JSON.stringify([...seen].map((url) => hash(readFileSync(new URL(url)))).sort()));
}

// 5.17：调用时复制输入，只取签名中的字段（files 只取 path 与 digest）。校验、请求与身份都
// 基于副本，调用之后修改输入不影响这次分析（LANG-6）。files 与 scope 按路径排序：子进程按这个
// 顺序遍历，检查器创建类型的先后（决定联合类型成员的写法顺序）因此与输入的顺序无关。
function copy(input: AnalysisInput<TypeScriptVariant>) {
  const { id, version, executable, digest } = input.toolchain;
  // LANG-11：结果中的工具链也是这份副本，不放进宿主传入的对象。
  const toolchain: Toolchain = {
    id,
    version,
    ...(executable === undefined ? {} : { executable }),
    ...(digest === undefined ? {} : { digest }),
  };
  const request: Request = {
    root: input.root,
    files: input.files.map((f) => ({ path: f.path, digest: f.digest })).sort(byPath),
    readRoots: [...input.readRoots],
    tsconfig: input.variant.tsconfig,
    scope: input.scope === undefined ? null : [...input.scope].sort(),
  };
  return { request, toolchain };
}

// 5.17：路径越出 root 等输入错误以 TypeError 拒绝。
function relative(path: string, what: string) {
  const parts = path.split('/');
  if (
    /^[A-Za-z]:/.test(path) ||
    parts.some((p) => p === '' || p === '.' || p === '..' || p.includes('\\'))
  ) {
    throw new TypeError(`${what} must be a POSIX path inside root: ${path}`);
  }
}

function check({ root, files, readRoots, tsconfig, scope }: Request, toolchain: Toolchain) {
  const all = [root, ...readRoots, tsconfig, ...files.map((f) => f.path), ...(scope ?? [])];
  if (!all.every((path) => path.isWellFormed() && !path.includes('\0'))) {
    throw new TypeError('paths must be well-formed strings without NUL');
  }
  if (!isAbsolute(root) || !readRoots.every((r) => isAbsolute(r))) {
    throw new TypeError('root and readRoots must be absolute paths');
  }
  // 5.17：摘要写法与 /input 相同。
  const digests = files.map((f) => f.digest).concat(toolchain.digest ?? []);
  if (!digests.every((d) => /^sha256:[0-9a-f]{64}$/.test(d))) {
    throw new TypeError('digests must be sha256: followed by 64 lowercase hex digits');
  }
  for (const { path } of files) {
    relative(path, 'file');
  }
  relative(tsconfig, 'variant.tsconfig');
  const paths = new Set(files.map((f) => f.path));
  const scoped = scope ?? [];
  if (paths.size < files.length || new Set(scoped).size < scoped.length) {
    throw new TypeError('files and scope must not repeat a path');
  }
  if (!scoped.every((path) => paths.has(path))) {
    throw new TypeError('scope paths must be in files');
  }
}

// LANG-6：由适配器版本与运行代码的摘要、工具链、变体、files 与 reads 的摘要计算。scope 改变
// 输出的记录，也计入。
// 各文件的缺口也计入：input-changed、too-large、tool-failed 取决于读取时的文件与工具是否出错，
// 不由摘要决定。
function identity(
  request: Request,
  toolchain: Toolchain,
  self: readonly string[], // 适配器 id、版本、运行代码的摘要
  reads: readonly FileDigest[],
  coverage: readonly FileCoverage[]
) {
  // files、scope 由 copy 排序，reads 与 coverage 由子进程排序。
  const digests = (list: readonly FileDigest[]) => list.map((f) => [f.path, f.digest]);
  const { id, version, executable = null, digest = null } = toolchain;
  const gaps = coverage.flatMap((c) => (c.gap === undefined ? [] : [[c.path, c.gap]]));
  const parts = [
    self,
    [id, version, executable, digest],
    [request.tsconfig, digests(request.files), digests(reads), request.scope, gaps],
  ];
  return hash(JSON.stringify(parts));
}

// 子进程的回复按行编码（见 typescript-service 的 Reply），还原为契约中的对象，同一字符串共用。
function decode({ strings, declarations, occurrences }: Reply) {
  // 子进程只引用它放进字符串表的下标。
  const text = (i: number) => strings[i] as string;
  return {
    declarations: declarations.map((row): Declaration => {
      const [key, name, kind, file, sl, sc, el, ec, container, signature, exported, body] = row;
      return {
        key: text(key),
        name: text(name),
        kind,
        file: text(file),
        span: { startLine: sl, startColumn: sc, endLine: el, endColumn: ec },
        ...(container === -1 ? {} : { container: text(container) }),
        ...(signature === -1 ? {} : { signature: text(signature) }),
        ...(exported === null ? {} : { exported }),
        body,
      };
    }),
    occurrences: occurrences.map((row): Occurrence => {
      const [role, file, sl, sc, el, ec, from, targets, unresolved, receiver] = row;
      return {
        role,
        file: text(file),
        span: { startLine: sl, startColumn: sc, endLine: el, endColumn: ec },
        ...(from === -1 ? {} : { from: text(from) }),
        targets: targets.map(text),
        ...(unresolved === null ? {} : { unresolved }),
        ...(receiver === -1 ? {} : { receiver: text(receiver) }),
      };
    }),
  };
}

const everyFile = (files: readonly FileDigest[], gap: Gap): FileCoverage[] =>
  files.map(({ path }) => ({ path, declarations: false, roles: [], gap }));

interface Child {
  process: ChildProcess;
  exited: Promise<Error | undefined>; // 无法启动时为启动的错误
  // 子进程退出时交给正在进行的交换。exited 上只注册一次回调：常驻的子进程上每次交换都注册的话，
  // 回调连同它保留的请求一直累积到子进程退出（实测每次分析 5000 个文件时宿主堆增长 216 KB）。
  onExit?: ((failed: Error | undefined) => void) | undefined;
}

export function createTypeScriptAdapter(): LanguageAdapter<TypeScriptVariant> {
  // LANG-6：版本与运行代码的摘要在创建适配器时取一次。
  const release = versionAt(new URL('../package.json', import.meta.url).href);
  const code = runtimeDigest();
  const children = new Set<Child>();
  const closed = new AbortController();
  let idle: Child | undefined;
  let closing: Promise<void> | undefined;

  const start = (): Child => {
    // LANG-2：不经 shell，不带宿主的环境变量（NODE_OPTIONS 等）与启动参数。
    const child = spawn(process.execPath, [join(import.meta.dirname, 'typescript-service.js')], {
      env: {},
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
    });
    const exited = new Promise<Error | undefined>((resolve) => {
      child.once('exit', () => resolve(undefined));
      // 无法启动（如 EMFILE）时没有进程号，只有 error 事件；其余 error（信号送不到已退出的
      // 进程）之后仍有 exit。
      child.on('error', (error) => {
        if (child.pid === undefined) {
          resolve(error);
        }
      });
    });
    const entry: Child = { process: child, exited };
    // LANG-9：子进程退出（宿主收到 exit）后才移出集合，close() 等集合中的每一个都退出。
    // 空闲的子进程可能被系统终止（例如内存不足）：宿主处理 exit 之后的分析重新启动子进程；
    // 在那之前开始的分析仍交给它，按崩溃处理，全部文件记 tool-failed（5.17 已知限制）。
    void exited.then((failed) => {
      children.delete(entry);
      if (idle === entry) {
        idle = undefined;
      }
      entry.onExit?.(failed);
    });
    children.add(entry);
    return entry;
  };
  const end = (child: Child) => {
    child.process.kill('SIGKILL');
    return child.exited;
  };

  // 取消或关闭时终止子进程，等它退出后才拒绝（LANG-8、LANG-9）；signal 已触发时总以
  // signal.reason 拒绝，同时关闭也如此（LANG-8）。子进程自行退出时得到 undefined；无法启动时
  // 以启动的错误拒绝（5.17）。
  const exchange = (child: Child, request: Request, signal: AbortSignal) =>
    new Promise<Reply | undefined>((resolve, reject) => {
      let done = false;
      const settle = (then: () => void) => {
        if (!done) {
          done = true;
          signal.removeEventListener('abort', stop);
          closed.signal.removeEventListener('abort', stop);
          child.process.off('message', onMessage);
          child.onExit = undefined;
          then();
        }
      };
      const reason = () => (signal.aborted ? signal.reason : new Fault('CLOSED'));
      const stop = () => settle(() => void end(child).then(() => reject(reason())));
      // 子进程只发送 Reply。
      const onMessage = (reply: unknown) => settle(() => resolve(reply as Reply));
      signal.addEventListener('abort', stop);
      closed.signal.addEventListener('abort', stop);
      child.process.on('message', onMessage);
      child.onExit = (failed) => settle(() => (failed ? reject(failed) : resolve(undefined)));
      if (child.process.pid !== undefined) {
        child.process.send(request);
      }
    });

  async function analyze(input: AnalysisInput<TypeScriptVariant>): Promise<AnalysisResult> {
    input.signal.throwIfAborted();
    if (closing) {
      throw new Fault('CLOSED');
    }
    const { request, toolchain } = copy(input);
    check(request, toolchain);
    const adapter = { id: 'typescript', version: release };
    const result = (
      reads: readonly FileDigest[],
      records: Pick<AnalysisResult, 'declarations' | 'occurrences' | 'coverage'>
    ): AnalysisResult => ({
      identity: identity(
        request,
        toolchain,
        ['typescript', release, code],
        reads,
        records.coverage
      ),
      adapter,
      toolchain,
      reads,
      declarations: records.declarations,
      occurrences: records.occurrences,
      coverage: records.coverage,
    });
    const own = bundled();
    if (toolchain.id !== own.id || toolchain.version !== own.version) {
      const coverage = everyFile(request.files, 'toolchain-missing');
      return result([], { declarations: [], occurrences: [], coverage });
    }
    const child = idle ?? start();
    idle = undefined;
    const reply = await exchange(child, request, input.signal);
    if (reply === undefined) {
      // LANG-3：子进程崩溃（包括内存耗尽）时没有任何记录，全部文件记 tool-failed。
      const coverage = everyFile(request.files, 'tool-failed');
      return result([], { declarations: [], occurrences: [], coverage });
    }
    // 关闭途中收到的回复照常返回，子进程已由 close() 终止。
    if (!closing && idle === undefined) {
      idle = child;
    } else if (!closing) {
      void end(child);
    }
    return result(reply.reads, { ...decode(reply), coverage: reply.coverage });
  }

  return {
    id: 'typescript',
    languages: ['typescript'],
    analyze,
    close() {
      closing ??= (async () => {
        const all = [...children];
        idle = undefined;
        // LANG-9：在途的分析等子进程退出后以 CLOSED 拒绝。
        closed.abort();
        await Promise.all(all.map(end));
      })();
      return closing;
    },
  };
}

export async function probe(input: ProbeInput): Promise<ProbeResult<TypeScriptVariant>> {
  input.signal.throwIfAborted();
  if (!isAbsolute(input.root)) {
    throw new TypeError('root must be an absolute path');
  }
  const toolchains = [bundled()];
  // LANG-10：找 tsconfig 要列出项目目录，属于 read 级别。
  if (!input.allow.includes('read')) {
    return { toolchains, variants: [], missing: [{ reason: 'variant-mismatch', needs: 'read' }] };
  }
  const root = await openInputRoot(input.root);
  const variants: TypeScriptVariant[] = [];
  const visit = async (dir: string): Promise<void> => {
    const listing = await root.listDirectory(dir, { signal: input.signal }).catch((error) => {
      // LANG-10、5.17：没有权限列出的目录跳过；其他 IO 错误（INPUT-9 原样抛出）照常抛出。
      if (['EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) {
        return undefined;
      }
      throw error;
    });
    for (const { name, kind } of listing?.kind === 'directory' ? listing.entries : []) {
      const path = dir === '' ? name : `${dir}/${name}`;
      if (kind === 'directory' && name !== 'node_modules' && !name.startsWith('.')) {
        await visit(path);
      } else if (kind === 'file' && /^tsconfig.*\.json$/.test(name)) {
        variants.push({ tsconfig: path });
      }
    }
  };
  await visit('');
  const missing = variants.length === 0 ? [{ reason: 'variant-mismatch' as const }] : [];
  return { toolchains, variants, missing };
}

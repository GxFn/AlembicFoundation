// 语言适配器的契约测试套件（架构 5.17）。每个适配器包以适配器工厂、探测函数和样例项目调用 languageContract，
// 样例项目由该包自己设计，套件只依赖下面列出的位置与文件。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isFault } from '@alembic/foundation/fault';
import type {
  AnalysisInput,
  AnalysisResult,
  FileDigest,
  Gap,
  LanguageAdapter,
  Occurrence,
  ProbeInput,
  ProbeLevel,
  ProbeResult,
  Role,
  Span,
  Toolchain,
} from '@alembic/foundation/language';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

// 样例项目中一个出现的名字：行从 1 起，列从 0 起按 UTF-16。
export interface Site {
  file: string;
  line: number;
  column: number;
}

export type SpanSite = Site & { role: Role; endColumn: number };

export interface ContractSubject<V> {
  name: string;
  createAdapter(): LanguageAdapter<V>;
  probe(input: ProbeInput): Promise<ProbeResult<V>>;
  project: string; // 样例项目目录，测试复制后使用；files 是其中 node_modules 与 readRoots 以外的全部文件
  // 读取编译索引的适配器在复制项目之后、改动文件之后由它生成索引（放在 readRoots 中）。
  prepare?(root: string): void;
  readRoots: readonly string[]; // 相对项目根
  variant: V;
  otherVariant: V; // LANG-7
  // 变体中随项目位置改变的部分（如索引库的绝对路径）由它换算到 root，缺省原样使用。
  place?(variant: V, root: string): V;
  // LANG-10：列出 variant 与 otherVariant 所需的授权与环境变量（{root} 换成项目根），缺省为 read 与空环境。
  discovery?: { allow: readonly ProbeLevel[]; env: Record<string, string> };
  tool: string; // 适配器子进程命令行中的标识，用来确认子进程已经退出（LANG-8、LANG-9）
  resident?: boolean; // LANG-9：分析之后子进程常驻，缺省为真；每次分析启动一次的适配器为假
  traps: { env: Record<string, string>; markers: readonly string[] }; // LANG-2：env 中的 {root} 换成项目根
  unsupported: string; // LANG-3：适配器不支持的文件
  excluded: string; // LANG-3、LANG-7：只属于 otherVariant 的文件
  excludedGap?: Gap; // excluded 在 variant 下的缺口，缺省 variant-mismatch
  spans: readonly SpanSite[]; // LANG-5：名字的范围，含一处补充平面字符之后的位置
  // LANG-5：写进样例项目副本后分析的文件（字节）与其中名字的范围。字节中要有开头的 UTF-8 BOM、
  // CRLF、单独的 CR、U+2028、U+2029 与无效的 UTF-8 字节。
  lines: { file: string; bytes: Uint8Array; spans: readonly SpanSite[] };
  // LANG-6：追加到文件末尾的文字与它新增的声明名；这个文件与摘要不符时，reads 不变。
  change: { file: string; text: string; name: string };
  sites: {
    union: Site; // LANG-3、LANG-4：工具给出两个以上目标，都在别的文件中
    // LANG-4：工具给出的目标一部分在 files 之外；适配器看不到 files 之外同一目标的声明时省略
    partial?: Site;
    untyped?: Site; // LANG-4：untyped-receiver；工具不会给出时省略
    outside: Site; // LANG-4：outside-input
    unknown?: Site; // LANG-4：no-target；工具不会给出时省略
    switched: Site & { main: string; other: string }; // LANG-7：两个变体下目标所在的文件
  };
}

const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');
const digestOf = (data: Uint8Array | string): FileDigest['digest'] => `sha256:${sha256(data)}`;
const temps: string[] = [];
const temp = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
};

// 项目根之下的全部条目（含 node_modules）：类型、权限、大小、修改时间与内容摘要。
function snapshot(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .sort()
    .map((path) => {
      const s = lstatSync(join(root, path));
      const digest = s.isFile() ? sha256(readFileSync(join(root, path))) : '';
      return `${path} ${s.mode} ${s.size} ${s.mtimeMs} ${digest}`;
    });
}

// exclude 是相对 root 的目录（readRoots），其中的文件不计入。
export function digestsOf(root: string, exclude: readonly string[] = []): FileDigest[] {
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((path) => !path.split('/').includes('node_modules'))
    .filter((path) => !exclude.some((dir) => path === dir || path.startsWith(`${dir}/`)))
    .filter((path) => lstatSync(join(root, path)).isFile())
    .sort()
    .map((path) => ({ path, digest: digestOf(readFileSync(join(root, path))) }));
}

// 本测试进程的子进程中，命令行含 marker 的那些（进程号）。
export function toolProcesses(marker: string): string[] {
  return execFileSync('ps', ['-A', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .filter(
      ([, ppid, ...command]) => Number(ppid) === process.pid && command.join(' ').includes(marker)
    )
    .map(([pid]) => String(pid));
}

// 仍在进程表中的进程号：没有退出，或已退出而宿主尚未回收（僵尸进程）。命令行已不可见的
// 僵尸进程按命令行标记查不到，所以按进程号查。
export function present(pids: readonly string[]): string[] {
  return pids.filter((pid) => {
    try {
      process.kill(Number(pid), 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  });
}

// 等待外部条件成立（子进程出现）；只用于观察，不用来安排先后。
export async function until(check: () => boolean) {
  while (!check()) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const at = (result: AnalysisResult, site: Site, role: Role = 'call'): Occurrence => {
  const found = result.occurrences.filter(
    (o) =>
      o.file === site.file &&
      o.role === role &&
      o.span.startLine === site.line &&
      o.span.startColumn === site.column
  );
  expect(found).toHaveLength(1);
  return found[0] as Occurrence;
};
const compareSpan = (a: Span, b: Span) =>
  a.startLine - b.startLine ||
  a.startColumn - b.startColumn ||
  b.endLine - a.endLine ||
  b.endColumn - a.endColumn;
const sorted = <T>(list: readonly T[], compare: (a: T, b: T) => number) =>
  list.every((item, i) => i === 0 || compare(list[i - 1] as T, item) <= 0);
const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function languageContract<V>(subject: ContractSubject<V>) {
  describe(`${subject.name} 语言适配器契约`, () => {
    let root: string;
    let before: string[];
    let privateDir: string;
    let files: FileDigest[];
    let toolchain: Toolchain;
    let adapter: LanguageAdapter<V>;
    let main: AnalysisResult;
    const place = (variant: V, at: string) => subject.place?.(variant, at) ?? variant;
    const input = (patch: Partial<AnalysisInput<V>> = {}): AnalysisInput<V> => ({
      root,
      files,
      readRoots: subject.readRoots.map((r) => join(root, r)),
      toolchain,
      privateDir,
      signal: AbortSignal.timeout(60_000),
      ...patch,
      variant: place(patch.variant ?? subject.variant, patch.root ?? root),
    });
    const copyTo = (dir: string) => {
      cpSync(subject.project, dir, { recursive: true });
      subject.prepare?.(dir);
      return dir;
    };
    const copyProject = () => copyTo(temp('alembic-lang-'));
    const digests = (at: string) => digestsOf(at, subject.readRoots);

    beforeAll(async () => {
      root = copyProject();
      privateDir = temp('alembic-lang-private-');
      before = snapshot(root);
      files = digests(root);
      const found = await subject.probe({
        root,
        allow: ['read'],
        env: {},
        signal: AbortSignal.timeout(60_000),
      });
      toolchain = found.toolchains[0] as Toolchain;
      adapter = subject.createAdapter();
      main = await adapter.analyze(input());
    }, 60_000);
    afterAll(async () => {
      await adapter.close();
      for (const dir of temps.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    test('LANG-1 probe 与 analyze 前后项目逐字节不变', async () => {
      await adapter.analyze(input({ variant: subject.otherVariant }));
      await subject.probe({ root, allow: ['read'], env: {}, signal: AbortSignal.timeout(60_000) });
      expect(snapshot(root)).toEqual(before);
    });

    test('LANG-1 越出 root、含 NUL 或不良构的路径，重复的路径，写法不对的摘要都是输入错误：抛 TypeError，不分析任何文件', async () => {
      const [first, ...rest] = files as [FileDigest, ...FileDigest[]];
      const file = (path: string) => ({ path, digest: first.digest });
      const wrong: Partial<AnalysisInput<V>>[] = [
        { files: [...files, file('../outside.ts')] },
        { files: [...files, file('x\0.ts')] },
        { files: [...files, file('\uD800.ts')] },
        { files: [...files, first] },
        { scope: [first.path, first.path] },
        { readRoots: [join(root, 'x\0')] },
      ];
      for (const patch of wrong) {
        await expect(adapter.analyze(input(patch)), JSON.stringify(patch)).rejects.toThrow(
          TypeError
        );
      }
      // 摘要与 /input 写法相同：sha256: 加 64 位小写十六进制。
      const hex = first.digest.slice('sha256:'.length);
      for (const digest of [hex, `sha256:${hex.toUpperCase()}`, `sha256:${hex.slice(1)}`]) {
        const bad = [{ path: first.path, digest } as unknown as FileDigest, ...rest];
        await expect(adapter.analyze(input({ files: bad }))).rejects.toThrow(TypeError);
      }
      expect(snapshot(root)).toEqual(before);
    });

    test('LANG-2 没有 project-code 授权时不加载、不执行项目中的任何内容', async () => {
      const env = Object.fromEntries(
        Object.entries(subject.traps.env).map(([n, v]) => [n, v.replaceAll('{root}', root)])
      );
      const saved = Object.keys(env).map((n) => [n, process.env[n]] as const);
      Object.assign(process.env, env);
      // 子进程在宿主环境变量被设置之后启动。
      const fresh = subject.createAdapter();
      try {
        const allow = ['read', 'tool', 'compile'] as const;
        await subject.probe({ root, allow, env, signal: AbortSignal.timeout(60_000) });
        await fresh.analyze(input());
        await fresh.analyze(input({ variant: subject.otherVariant }));
      } finally {
        for (const [name, value] of saved) {
          if (value === undefined) {
            delete process.env[name];
          } else {
            process.env[name] = value;
          }
        }
        await fresh.close();
      }
      for (const marker of subject.traps.markers) {
        expect(existsSync(join(root, marker)), marker).toBe(false);
      }
    }, 60_000);

    test('LANG-3 每个文件在 coverage 中恰好出现一次，有缺口的文件没有记录', () => {
      expect(main.coverage.map((c) => c.path)).toEqual(files.map((f) => f.path));
      const gaps = new Map(main.coverage.map((c) => [c.path, c.gap]));
      expect(gaps.get(subject.unsupported)).toBe('unsupported-language');
      expect(gaps.get(subject.excluded)).toBe(subject.excludedGap ?? 'variant-mismatch');
      for (const c of main.coverage.filter((c) => c.gap !== undefined)) {
        expect(c).toMatchObject({ declarations: false, roles: [] });
        expect(main.declarations.filter((d) => d.file === c.path)).toEqual([]);
        expect(main.occurrences.filter((o) => o.file === c.path)).toEqual([]);
      }
      const reported = main.coverage.filter((c) => c.declarations);
      expect(reported.length).toBeGreaterThan(0);
    });

    test('LANG-3 LANG-4 给出 scope 时只输出其中文件的记录，targets 可以指向结果中没有的声明', async () => {
      const file = subject.sites.union.file;
      const scoped = await adapter.analyze(input({ scope: [file] }));
      expect(scoped.coverage.map((c) => c.path)).toEqual(main.coverage.map((c) => c.path));
      for (const c of scoped.coverage) {
        if (c.path === file) {
          expect(c.declarations).toBe(true);
        } else {
          expect(c, c.path).toMatchObject({ declarations: false, roles: [] });
        }
      }
      expect(new Set(scoped.declarations.map((d) => d.file))).toEqual(new Set([file]));
      expect(scoped.occurrences).toEqual(main.occurrences.filter((o) => o.file === file));
      const keys = new Set(scoped.declarations.map((d) => d.key));
      expect(at(scoped, subject.sites.union).targets.some((key) => !keys.has(key))).toBe(true);
    });

    test('LANG-3 收到适配器没有的工具链时全部文件记 toolchain-missing', async () => {
      const other = { ...toolchain, version: `${toolchain.version}-absent` };
      const result = await adapter.analyze(input({ toolchain: other }));
      expect(result.toolchain).toEqual(other);
      expect(new Set(result.coverage.map((c) => c.gap))).toEqual(new Set(['toolchain-missing']));
      expect(result.declarations).toEqual([]);
      expect(result.occurrences).toEqual([]);
    });

    test('LANG-4 目标是工具给出的 files 内的目标，为空或另有 files 之外的目标时带 unresolved', () => {
      expect(at(main, subject.sites.union).targets.length).toBeGreaterThanOrEqual(2);
      expect(at(main, subject.sites.union).unresolved).toBeUndefined();
      const { partial, untyped, unknown } = subject.sites;
      if (partial) {
        const found = at(main, partial);
        expect(found.targets.length).toBeGreaterThan(0);
        expect(found.unresolved).toBe('outside-input');
      }
      if (untyped) {
        expect(at(main, untyped)).toMatchObject({ targets: [], unresolved: 'untyped-receiver' });
      }
      expect(at(main, subject.sites.outside)).toMatchObject({
        targets: [],
        unresolved: 'outside-input',
      });
      if (unknown) {
        expect(at(main, unknown)).toMatchObject({ targets: [], unresolved: 'no-target' });
      }
      for (const o of main.occurrences) {
        if (o.targets.length === 0) {
          expect(o.unresolved, JSON.stringify(o)).toBeDefined();
        } else if (o.unresolved !== undefined) {
          expect(o.unresolved, JSON.stringify(o)).toBe('outside-input');
        }
      }
    });

    test('LANG-5 范围：行从 1 起，列按 UTF-16 码元，覆盖工具解析的名字', () => {
      for (const s of subject.spans) {
        expect(at(main, s, s.role).span).toEqual({
          startLine: s.line,
          startColumn: s.column,
          endLine: s.line,
          endColumn: s.endColumn,
        });
      }
    });

    test('LANG-5 按 UTF-8 解码，开头的 BOM 不计，无效字节为 U+FFFD；只有 LF 换行，单独的 CR、U+2028、U+2029 不换行', async () => {
      const copy = copyProject();
      writeFileSync(join(copy, subject.lines.file), subject.lines.bytes);
      subject.prepare?.(copy);
      const result = await adapter.analyze(
        input({
          root: copy,
          files: digests(copy),
          readRoots: subject.readRoots.map((r) => join(copy, r)),
          scope: [subject.lines.file],
        })
      );
      for (const s of subject.lines.spans) {
        expect(at(result, s, s.role).span, JSON.stringify(s)).toEqual({
          startLine: s.line,
          startColumn: s.column,
          endLine: s.line,
          endColumn: s.endColumn,
        });
      }
    }, 60_000);

    test('LANG-5 读不到、不是普通文件或内容与摘要不符的文件记 input-changed，没有记录', async () => {
      const copy = copyProject();
      const mismatch = subject.sites.union.file;
      const unreadable = subject.change.file;
      const directory = subject.sites.switched.main;
      chmodSync(join(copy, unreadable), 0o000);
      rmSync(join(copy, directory));
      mkdirSync(join(copy, directory));
      const changed = files.map((f) =>
        f.path === mismatch ? { path: f.path, digest: digestOf('x') } : f
      );
      try {
        const result = await adapter.analyze(
          input({
            root: copy,
            files: changed,
            readRoots: subject.readRoots.map((r) => join(copy, r)),
          })
        );
        for (const file of [mismatch, unreadable, directory]) {
          expect(result.coverage.find((c) => c.path === file)).toEqual({
            path: file,
            declarations: false,
            roles: [],
            gap: 'input-changed',
          });
          expect(result.declarations.filter((d) => d.file === file)).toEqual([]);
          expect(result.occurrences.filter((o) => o.file === file)).toEqual([]);
        }
      } finally {
        chmodSync(join(copy, unreadable), 0o644);
      }
    }, 60_000);

    test('LANG-6 摘要不变而读到的内容已变（input-changed）时，身份与正常结果不同', async () => {
      const copy = copyProject();
      const listed = digests(copy);
      const at = () =>
        input({
          root: copy,
          files: listed,
          readRoots: subject.readRoots.map((r) => join(copy, r)),
        });
      const normal = await adapter.analyze(at());
      const file = subject.change.file;
      appendFileSync(join(copy, file), '\n');
      const changed = await adapter.analyze(at());
      expect(changed.coverage.find((c) => c.path === file)?.gap).toBe('input-changed');
      // 读到的 files 之外的文件相同，身份只可能因缺口而不同。
      expect(changed.reads).toEqual(normal.reads);
      expect(changed.identity).not.toBe(normal.identity);
    }, 60_000);

    test('LANG-6 输入在调用时复制：调用之后修改 files、scope、variant、toolchain 不影响这次的结果与身份', async () => {
      const scope = [subject.sites.union.file];
      const mutable = {
        ...input({ scope }),
        files: files.map((f) => ({ ...f })),
        scope: [...scope],
        variant: structuredClone(place(subject.variant, root)),
        toolchain: { ...toolchain },
      };
      const pending = adapter.analyze(mutable);
      (mutable.files[0] as FileDigest).digest = digestOf('changed');
      mutable.files.reverse().pop();
      mutable.scope.push(subject.change.file);
      Object.assign(mutable.variant as object, place(subject.otherVariant, root));
      mutable.toolchain.version = `${toolchain.version}-changed`;
      expect(await pending).toEqual(await adapter.analyze(input({ scope })));
    });

    test('LANG-6 相同输入得到相同结果，与 files、scope 的顺序无关，数组（含 targets）顺序固定', async () => {
      expect(await adapter.analyze(input())).toEqual(main);
      const fresh = subject.createAdapter();
      try {
        expect(await fresh.analyze(input())).toEqual(main);
        expect(await fresh.analyze(input({ files: [...files].reverse() }))).toEqual(main);
        const scope = [subject.sites.union.file, subject.change.file].sort();
        expect(await fresh.analyze(input({ scope: [...scope].reverse() }))).toEqual(
          await fresh.analyze(input({ scope }))
        );
      } finally {
        await fresh.close();
      }
      for (const o of main.occurrences) {
        expect(sorted(o.targets, byText), JSON.stringify(o)).toBe(true);
      }
      expect(
        sorted(main.declarations, (a, b) => byText(a.file, b.file) || compareSpan(a.span, b.span))
      ).toBe(true);
      expect(
        sorted(main.occurrences, (a, b) => byText(a.file, b.file) || compareSpan(a.span, b.span))
      ).toBe(true);
      expect(sorted(main.coverage, (a, b) => byText(a.path, b.path))).toBe(true);
      expect(sorted(main.reads, (a, b) => byText(a.path, b.path))).toBe(true);
      expect(new Set(main.declarations.map((d) => d.key)).size).toBe(main.declarations.length);
    }, 60_000);

    test('LANG-6 结果不随 root 的位置变化：经符号链接到达时相同，复制到别处时除 reads 与 identity 外相同、reads 相同则 identity 相同，都不含 root 与 readRoots 的绝对路径', async () => {
      const readRootsAt = (at: string) => subject.readRoots.map((r) => join(at, r));
      const link = join(temp('alembic-lang-'), 'link');
      symlinkSync(root, link);
      expect(await adapter.analyze(input({ root: link, readRoots: readRootsAt(link) }))).toEqual(
        main
      );
      // 复制后重新生成的编译索引含新位置的绝对路径，是不同的 reads；reads 按路径加摘要的数组比较。
      const deeper = copyTo(join(temp('alembic-lang-'), 'a', 'b'));
      const copied = await adapter.analyze(input({ root: deeper, readRoots: readRootsAt(deeper) }));
      const { reads, identity, ...rest } = copied;
      const { reads: mainReads, identity: mainIdentity, ...mainRest } = main;
      expect(rest).toEqual(mainRest);
      const listed = (list: readonly FileDigest[]) =>
        JSON.stringify(list.map((r) => [r.path, r.digest]));
      expect(identity === mainIdentity).toBe(listed(reads) === listed(mainReads));
      for (const [result, at] of [
        [main, root],
        [copied, deeper],
      ] as const) {
        const text = JSON.stringify(result);
        const absolute = [at, ...readRootsAt(at)];
        for (const path of [...absolute, ...absolute.map((p) => realpathSync(p))]) {
          expect(text.includes(path), path).toBe(false);
        }
      }
    }, 60_000);

    test('LANG-6 身份随 files 与 reads 的摘要、变体和 scope 改变', async () => {
      const identities = new Set([main.identity]);
      const changed = files.map((f, i) => (i === 0 ? { ...f, digest: digestOf('other') } : f));
      identities.add((await adapter.analyze(input({ files: changed }))).identity);
      identities.add((await adapter.analyze(input({ variant: subject.otherVariant }))).identity);
      identities.add(
        (await adapter.analyze(input({ scope: [subject.sites.union.file] }))).identity
      );
      expect(identities.size).toBe(4);
      // 样例项目的 readRoots 在 root 之内，reads 的路径相对 root，不含 .. 段。
      expect(main.reads.length).toBeGreaterThan(0);
      for (const { path } of main.reads) {
        expect(path.startsWith('/') || path.split('/').includes('..'), path).toBe(false);
      }
      // 改动 readRoots 中被读到的文件：files 不变，身份随 reads 改变。
      const copy = copyProject();
      const read = main.reads[0] as FileDigest;
      writeFileSync(join(copy, read.path), `${readFileSync(join(copy, read.path), 'utf8')}\n`);
      const moved = await adapter.analyze(
        input({ root: copy, readRoots: subject.readRoots.map((r) => join(copy, r)) })
      );
      expect(moved.reads.find((r) => r.path === read.path)?.digest).toBe(
        digestOf(readFileSync(join(copy, read.path)))
      );
      expect(moved.identity).not.toBe(main.identity);
    }, 60_000);

    test('LANG-6 文件改动后，常驻子进程与新启动的子进程结果相同', async () => {
      const copy = copyProject();
      const at = () =>
        input({
          root: copy,
          files: digests(copy),
          readRoots: subject.readRoots.map((r) => join(copy, r)),
        });
      const before = await adapter.analyze(at());
      appendFileSync(join(copy, subject.change.file), subject.change.text);
      subject.prepare?.(copy);
      const warm = await adapter.analyze(at());
      expect(warm.identity).not.toBe(before.identity);
      expect(warm.declarations.some((d) => d.name === subject.change.name)).toBe(true);
      const fresh = subject.createAdapter();
      try {
        expect(await fresh.analyze(at())).toEqual(warm);
      } finally {
        await fresh.close();
      }
    }, 60_000);

    test('LANG-7 只由所选变体决定分析哪些文件、名字怎样解析', async () => {
      const other = await adapter.analyze(input({ variant: subject.otherVariant }));
      expect(other.coverage.find((c) => c.path === subject.excluded)?.gap).toBeUndefined();
      const { switched } = subject.sites;
      const fileOf = (result: AnalysisResult) =>
        at(result, switched).targets.map(
          (key) => result.declarations.find((d) => d.key === key)?.file
        );
      expect(fileOf(main)).toEqual([switched.main]);
      expect(fileOf(other)).toEqual([switched.other]);
    });

    // 共用的适配器有常驻子进程，只看测试中新出现的。
    const started = (before: string[]) =>
      toolProcesses(subject.tool).filter((pid) => !before.includes(pid));

    test('LANG-8 已取消的 signal 以其 reason 拒绝，不启动任何进程，适配器已关闭时也如此', async () => {
      const before = toolProcesses(subject.tool);
      const fresh = subject.createAdapter();
      const reason = new Error('stop');
      try {
        await expect(fresh.analyze(input({ signal: AbortSignal.abort(reason) }))).rejects.toBe(
          reason
        );
        expect(started(before)).toEqual([]);
      } finally {
        await fresh.close();
      }
      await expect(fresh.analyze(input({ signal: AbortSignal.abort(reason) }))).rejects.toBe(
        reason
      );
    });

    test('LANG-8 signal 的 abort 监听器里调用 close() 时仍以 reason 拒绝', async () => {
      const before = toolProcesses(subject.tool);
      const fresh = subject.createAdapter();
      const control = new AbortController();
      const reason = new Error('deadline');
      // 先于 analyze 注册：派发到这个监听器时，适配器自己的监听器还没有运行。
      control.signal.addEventListener('abort', () => void fresh.close());
      const pending = fresh.analyze(input({ signal: control.signal }));
      await until(() => started(before).length > 0);
      const pids = started(before);
      control.abort(reason);
      await expect(pending).rejects.toBe(reason);
      expect(present(pids)).toEqual([]);
      await fresh.close();
    }, 60_000);

    test('LANG-8 分析途中取消时，等工具进程退出后以 reason 拒绝', async () => {
      const before = toolProcesses(subject.tool);
      const fresh = subject.createAdapter();
      try {
        const control = new AbortController();
        const reason = new Error('deadline');
        const pending = fresh.analyze(input({ signal: control.signal }));
        await until(() => started(before).length > 0);
        const pids = started(before);
        control.abort(reason);
        await expect(pending).rejects.toBe(reason);
        expect(present(pids)).toEqual([]);
        // 下一次分析重新启动子进程，结果与未取消时相同。
        expect(await fresh.analyze(input())).toEqual(main);
      } finally {
        await fresh.close();
      }
    }, 60_000);

    test('LANG-9 close 可重复调用，兑现时本适配器启动的子进程都已退出，之后的 analyze 得到 CLOSED', async () => {
      const before = toolProcesses(subject.tool);
      // 取消之后立即关闭，不等取消的拒绝：close 也要等被取消的分析的子进程退出。
      const cancelled = subject.createAdapter();
      const control = new AbortController();
      const reason = new Error('stop');
      const aborted = cancelled.analyze(input({ signal: control.signal }));
      await until(() => started(before).length > 0);
      const pids = started(before);
      control.abort(reason);
      await cancelled.close();
      expect(present(pids)).toEqual([]);
      await expect(aborted).rejects.toBe(reason);
      // 空闲子进程交给在途的分析，随即关闭两次。
      const fresh = subject.createAdapter();
      await fresh.analyze(input());
      const idle = started(before);
      if (subject.resident ?? true) {
        expect(idle.length).toBeGreaterThan(0);
      }
      const pending = fresh.analyze(input());
      const first = fresh.close();
      const second = fresh.close();
      await first;
      expect(present(idle)).toEqual([]);
      await expect(pending).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
      await second;
      await expect(fresh.analyze(input())).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
      await fresh.close();
    }, 60_000);

    test('LANG-10 没有 read 授权时 probe 不接触项目，并在 missing 中要求 read', async () => {
      const locked = copyProject();
      chmodSync(locked, 0o000);
      try {
        const signal = AbortSignal.timeout(60_000);
        const result = await subject.probe({ root: locked, allow: [], env: {}, signal });
        expect(result.variants).toEqual([]);
        expect(result.missing.some((m) => m.needs === 'read')).toBe(true);
      } finally {
        chmodSync(locked, 0o700);
      }
      const signal = AbortSignal.timeout(60_000);
      const { allow, env } = subject.discovery ?? { allow: ['read'], env: {} };
      const found = await subject.probe({
        root,
        allow,
        env: Object.fromEntries(
          Object.entries(env).map(([n, v]) => [n, v.replaceAll('{root}', root)])
        ),
        signal,
      });
      expect(found.variants).toContainEqual(place(subject.variant, root));
      expect(found.variants).toContainEqual(place(subject.otherVariant, root));
    }, 60_000);

    test('LANG-11 返回的对象都是只含签名字段的普通对象，列表是普通数组', async () => {
      // 原型为 Object.prototype；自有键都是签名中的字段，必填的都在。
      const plain = (value: object, required: string[], optional: string[] = []) => {
        expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
        const keys = Reflect.ownKeys(value);
        const known = [...required, ...optional];
        expect(keys.filter((k) => typeof k !== 'string' || !known.includes(k))).toEqual([]);
        expect(required.filter((k) => !keys.includes(k))).toEqual([]);
      };
      const list = <T>(value: readonly T[]) => {
        expect(Object.getPrototypeOf(value)).toBe(Array.prototype);
        return value;
      };
      const span = ['startLine', 'startColumn', 'endLine', 'endColumn'];
      // 宿主传入的工具链多出签名之外的字段时，结果中的工具链仍只含签名字段。
      const extended = { ...toolchain, chosenBy: 'host' };
      const result = await adapter.analyze(input({ toolchain: extended }));
      expect(result.declarations.length).toBeGreaterThan(0);
      expect(result.occurrences.length).toBeGreaterThan(0);
      plain(result, [
        'identity',
        'adapter',
        'toolchain',
        'reads',
        'declarations',
        'occurrences',
        'coverage',
      ]);
      plain(result.adapter, ['id', 'version']);
      plain(result.toolchain, ['id', 'version'], ['executable', 'digest']);
      for (const r of list(result.reads)) {
        plain(r, ['path', 'digest']);
      }
      for (const d of list(result.declarations)) {
        plain(
          d,
          ['key', 'name', 'kind', 'file', 'span', 'body'],
          ['container', 'signature', 'exported']
        );
        plain(d.span, span);
      }
      for (const o of list(result.occurrences)) {
        plain(
          o,
          ['role', 'file', 'span', 'targets'],
          ['from', 'unresolved', 'dynamic', 'receiver']
        );
        plain(o.span, span);
        list(o.targets);
      }
      for (const c of list(result.coverage)) {
        plain(c, ['path', 'declarations', 'roles'], ['gap']);
        list(c.roles);
      }
      const signal = AbortSignal.timeout(60_000);
      const found = await subject.probe({ root, allow: ['read'], env: {}, signal });
      plain(found, ['toolchains', 'variants', 'missing']);
      for (const t of list(found.toolchains)) {
        plain(t, ['id', 'version'], ['executable', 'digest']);
      }
      // 变体的字段由适配器定义，这里只查原型；字段由各适配器的测试核对。
      for (const v of list(found.variants)) {
        expect(Object.getPrototypeOf(v)).toBe(Object.prototype);
      }
      const denied = await subject.probe({ root, allow: [], env: {}, signal });
      expect(denied.missing.length).toBeGreaterThan(0);
      for (const m of list(denied.missing)) {
        plain(m, ['reason'], ['needs']);
      }
    });

    test('LANG-11 每次返回调用方拥有的新对象，修改它们不影响以后的结果', async () => {
      // 改动结果中的每个对象与数组：对象加字段，数组追加元素。
      const scramble = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const item of value) {
            scramble(item);
          }
          value.push('scrambled');
        } else if (typeof value === 'object' && value !== null) {
          for (const item of Object.values(value)) {
            scramble(item);
          }
          Object.assign(value, { scrambled: true });
        }
      };
      const first = await adapter.analyze(input());
      const analyzed = structuredClone(first);
      scramble(first);
      expect(await adapter.analyze(input())).toEqual(analyzed);
      const signal = AbortSignal.timeout(60_000);
      const found = await subject.probe({ root, allow: ['read'], env: {}, signal });
      const probed = structuredClone(found);
      scramble(found);
      expect(await subject.probe({ root, allow: ['read'], env: {}, signal })).toEqual(probed);
    });
  });
}

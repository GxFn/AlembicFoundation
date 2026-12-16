import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitFailure, openRepository, type Repository } from '@alembic/foundation-node/git';
import { afterAll, describe, expect, test } from 'vitest';

// 全部在临时目录中运行：HOME 与 XDG 指向临时位置，搭建用的 git 也不读系统与用户配置。
const base = realpathSync(mkdtempSync(join(tmpdir(), 'alembic-git-')));
const home = join(base, 'home');
const xdg = join(base, 'xdg');
mkdirSync(join(xdg, 'git'), { recursive: true });
mkdirSync(home);
writeFileSync(join(home, '.gitconfig'), '');
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: xdg };
const setupEnv = {
  ...env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@localhost',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@localhost',
};
const call = { signal: new AbortController().signal };
const options = { git: 'git', env, maxOutputBytes: 1 << 20, ...call };
let dirs = 0;

function git(cwd: string, args: string[], input?: string | Buffer) {
  return execFileSync('git', args, { cwd, env: setupEnv, input, stdio: ['pipe', 'pipe', 'pipe'] });
}
const rev = (cwd: string, what: string) => git(cwd, ['rev-parse', what]).toString().trim();

function fresh(name: string) {
  const dir = join(base, `${name}-${++dirs}`);
  mkdirSync(dir);
  return dir;
}

function repo(files: Record<string, string> = { 'a.txt': 'one\n' }) {
  const dir = fresh('repo');
  git(dir, ['init', '-q', '-b', 'main']);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-qm', 'base']);
  return dir;
}

async function open(cwd: string, extra: Partial<typeof options> = {}) {
  const found = await openRepository(cwd, { ...options, ...extra });
  expect(found).not.toBeNull();
  return found as Repository;
}

// 外部程序被调用时写下标记文件。
const marks = join(base, 'marks');
mkdirSync(marks);
function tool(name: string) {
  const path = join(base, `${name}.sh`);
  writeFileSync(path, `#!/bin/sh\ntouch "${marks}/${name}"\ncat >/dev/null 2>&1\nexit 0\n`);
  chmodSync(path, 0o755);
  return path;
}
const fired = () => readdirSync(marks).sort();

// 非 UTF-8 路径：经由索引进入仓库，不依赖文件系统能否创建这样的名字。
const badName = Buffer.concat([
  Buffer.from('bad-'),
  Buffer.from([0xff, 0xfe]),
  Buffer.from('.txt'),
]);
function addBadPath(dir: string) {
  const blob = git(dir, ['hash-object', '-w', '--stdin'], 'x\n').toString().trim();
  git(
    dir,
    ['update-index', '--add', '--index-info'],
    Buffer.concat([Buffer.from(`100644 ${blob}\t`), badName, Buffer.from('\n')])
  );
}

// .git 下全部文件与目录的内容和纳秒修改时间。
function snapshot(gitDir: string) {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      const { mtimeNs } = lstatSync(path, { bigint: true });
      if (entry.isDirectory()) {
        out[path] = `dir:${mtimeNs}`;
        walk(path);
      } else {
        out[path] = `${mtimeNs}:${createHash('sha1').update(readFileSync(path)).digest('hex')}`;
      }
    }
  };
  walk(gitDir);
  return out;
}

const text = (bytes: Uint8Array | null) => Buffer.from(bytes!).toString('utf8');
// 在工作区放入未跟踪的文件；以 / 结尾的名字建成空目录。
function place(dir: string, names: readonly string[]) {
  for (const name of names) {
    mkdirSync(join(dir, name.endsWith('/') ? name : join(name, '..')), { recursive: true });
    if (!name.endsWith('/')) {
      writeFileSync(join(dir, name), 'x\n');
    }
  }
}
const ignored = async (dir: string) => (await open(dir)).listFiles('ignored', call);

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('git', () => {
  test('GIT-1 每个方法都不写入 .git，即使索引的文件时间已过期', async () => {
    const dir = repo({ 'a.txt': 'one\n', 'b.txt': 'b\n', 'd/c.txt': 'c\n' });
    const first = rev(dir, 'HEAD');
    // 子模块的 git 目录也在 .git 之下，status 会进入子模块检查。
    const sub = repo({ 'm.txt': 'm\n' });
    git(dir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mod']);
    writeFileSync(join(dir, 'b.txt'), 'b2\n');
    git(dir, ['commit', '-qam', 'second']);
    git(dir, ['config', 'core.untrackedCache', 'true']);
    writeFileSync(join(dir, 'new.txt'), 'n\n');
    writeFileSync(join(dir, 'mod', 'm.txt'), 'changed\n');
    git(dir, ['status']);
    const gitDir = join(dir, '.git');
    const pristine = readFileSync(join(gitDir, 'index'));
    const subIndex = join(gitDir, 'modules', 'mod', 'index');
    const subPristine = readFileSync(subIndex);
    const past = new Date(Date.now() - 3_600_000);
    const future = new Date(Date.now() + 3_600_000);
    const stale = () => {
      writeFileSync(join(gitDir, 'index'), pristine);
      writeFileSync(subIndex, subPristine);
      utimesSync(join(gitDir, 'index'), past, past);
      utimesSync(subIndex, past, past);
      for (const file of ['a.txt', 'd/c.txt', 'mod/m.txt']) {
        utimesSync(join(dir, file), future, future); // 内容不变，只让索引中的时间过期
      }
      return snapshot(gitDir);
    };
    const repository = await open(dir);
    const head = rev(dir, 'HEAD');
    const methods: [string, () => Promise<unknown>][] = [
      ['openRepository', () => openRepository(join(dir, 'd'), options)],
      ['head', () => repository.head(call)],
      ['worktreeChanges', () => repository.worktreeChanges(call)],
      ['changedBetween', () => repository.changedBetween(first, head, call)],
      ['listFiles tracked', () => repository.listFiles('tracked', call)],
      ['listFiles untracked', () => repository.listFiles('untracked', call)],
      ['listFiles ignored', () => repository.listFiles('ignored', call)],
      ['listTree', () => repository.listTree(head, call)],
      ['readBlob', () => repository.readBlob(head, 'a.txt', call)],
      ['fileDiff worktree', () => repository.fileDiff('a.txt', 'worktree', call)],
      ['fileDiff range', () => repository.fileDiff('b.txt', { from: first, to: head }, call)],
    ];
    for (const [name, run] of methods) {
      const before = stale();
      await run();
      expect(snapshot(gitDir), name).toEqual(before);
    }
    // 反例：同样的前提下普通的 git status 会改写 .git。
    const before = stale();
    git(dir, ['status', '--porcelain']);
    expect(snapshot(gitDir)).not.toEqual(before);
  });

  test('GIT-1 部分克隆中缺失的对象不会被下载，需要它们的调用抛错', async () => {
    const src = repo({ 'a.txt': Array.from({ length: 40 }, (_, i) => `line ${i}\n`).join('') });
    const first = rev(src, 'HEAD');
    git(src, ['mv', 'a.txt', 'b.txt']);
    appendFileSync(join(src, 'b.txt'), 'extra\n');
    git(src, ['commit', '-qam', 'rename']);
    git(src, ['config', 'uploadpack.allowFilter', 'true']);
    const clone = join(base, `partial-${++dirs}`);
    git(base, ['clone', '-q', '--filter=blob:none', `file://${src}`, clone]);
    // 按需下载会运行这个程序，并在 .git/objects/pack 下写入新的包。
    const uploadPack = join(base, 'upload-pack.sh');
    writeFileSync(
      uploadPack,
      `#!/bin/sh\ntouch "${marks}/upload-pack"\nexec git upload-pack "$@"\n`
    );
    chmodSync(uploadPack, 0o755);
    git(clone, ['config', 'remote.origin.uploadpack', uploadPack]);
    const repository = await open(clone);
    const head = rev(clone, 'HEAD');
    const before = snapshot(join(clone, '.git'));
    // a.txt 的内容只在第一个提交里，克隆时没有取回。
    for (const needsMissing of [
      () => repository.readBlob(first, 'a.txt', call),
      () => repository.changedBetween(first, head, call),
      () => repository.fileDiff('a.txt', { from: first, to: head }, call),
    ]) {
      const failed = await needsMissing().catch((e) => e);
      expect(gitFailure(failed)?.end).toEqual({ kind: 'exit', code: 128 });
    }
    expect((await repository.listTree(head, call)).entries.map((e) => e.path)).toEqual(['b.txt']);
    expect(snapshot(join(clone, '.git'))).toEqual(before);
    expect(fired()).toEqual([]);
  });

  test('GIT-2 env 中的 GIT_* 变量都不生效，用户的全局忽略规则仍然生效', async () => {
    const dir = repo({ 'a.txt': 'one\n', 'sub/s.txt': 's\n' });
    const other = repo({ 'other.txt': 'o\n' });
    writeFileSync(join(dir, 'a.txt'), 'two\n');
    writeFileSync(join(dir, 'x.secret'), 's\n');
    writeFileSync(join(xdg, 'git', 'ignore'), '*.secret\n');
    const evilGlobal = join(base, 'evil-global');
    writeFileSync(evilGlobal, `[core]\n\tfsmonitor = ${tool('global-fsmonitor')}\n`);
    const hostile = {
      ...env,
      GIT_DIR: join(other, '.git'),
      GIT_WORK_TREE: other,
      GIT_INDEX_FILE: join(base, 'evil-index'),
      GIT_CEILING_DIRECTORIES: dir,
      GIT_EXTERNAL_DIFF: tool('env-extdiff'),
      GIT_CONFIG_GLOBAL: evilGlobal,
      GIT_CONFIG_PARAMETERS: "'core.quotepath'='true' 'diff.noprefix'='true'",
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'color.diff',
      GIT_CONFIG_VALUE_0: 'always',
      GIT_OPTIONAL_LOCKS: '1',
    };
    const repository = await open(join(dir, 'sub'), { env: hostile });
    expect(repository.root).toBe(dir);
    expect(await repository.listFiles('tracked', call)).toEqual({
      entries: ['a.txt', 'sub/s.txt'],
      undecodable: [],
    });
    expect((await repository.worktreeChanges(call)).entries.map((e) => e.path)).toEqual(['a.txt']);
    const diff = await repository.fileDiff('a.txt', 'worktree', call);
    expect(diff).toContain('--- a/a.txt\n+++ b/a.txt\n');
    expect(diff).not.toContain('\x1b[');
    expect(await repository.listFiles('untracked', call)).toEqual({ entries: [], undecodable: [] });
    expect(await repository.listFiles('ignored', call)).toEqual({
      entries: ['x.secret'],
      undecodable: [],
    });
    expect(existsSync(join(base, 'evil-index'))).toBe(false);
    expect(fired()).toEqual([]);
  });

  test('GIT-3 仓库与全局配置不能启动外部程序，也不能改变结果形状', async () => {
    // a.txt 的两次改动都在空行附近插入同样的块：补丁含空白上下文行，插入位置又有两种划法。
    const dir = repo({
      'a.txt': '1\n2\na\n\nb\n3\n4\n',
      'e.txt': 'e\n',
      'old.txt': 'line\n'.repeat(20),
      'm.bin': 'm\n',
    });
    const first = rev(dir, 'HEAD');
    writeFileSync(join(dir, 'a.txt'), '1\n2\na\n\nb\na\n\nb\n3\n4\n');
    git(dir, ['mv', 'old.txt', 'new name.txt']);
    git(dir, ['commit', '-qam', 'second']);
    const head = rev(dir, 'HEAD');
    writeFileSync(join(dir, 'a.txt'), '1\n2\na\n\nb\na\n\nb\na\n\nb\n3\n4\n');
    mkdirSync(join(dir, 'u'));
    writeFileSync(join(dir, 'u', 'x.txt'), 'x\n');
    writeFileSync(join(dir, 'u', '中.txt'), 'y\n');
    git(dir, ['mv', 'm.bin', 'moved.bin']);
    // 有 stash 时，status.showStash 让 status 多出头部行。
    git(dir, ['stash', 'store', '-m', 'kept', git(dir, ['stash', 'create']).toString().trim()]);
    const repository = await open(dir);
    const everything = async () => ({
      head: await repository.head(call),
      changes: await repository.worktreeChanges(call),
      between: await repository.changedBetween(first, head, call),
      tracked: await repository.listFiles('tracked', call),
      untracked: await repository.listFiles('untracked', call),
      ignored: await repository.listFiles('ignored', call),
      tree: await repository.listTree(head, call),
      blob: await repository.readBlob(head, 'a.txt', call),
      worktreeDiff: await repository.fileDiff('a.txt', 'worktree', call),
      rangeDiff: await repository.fileDiff('a.txt', { from: first, to: head }, call),
    });
    const clean = await everything();

    const hooks = join(base, 'hooks');
    mkdirSync(hooks);
    for (const hook of [
      'post-index-change',
      'reference-transaction',
      'post-checkout',
      'pre-commit',
    ]) {
      copyFileSync(tool('hook'), join(hooks, hook));
    }
    const local: [string, string][] = [
      ['core.fsmonitor', tool('fsmonitor')],
      ['core.hooksPath', hooks],
      ['core.untrackedCache', 'true'],
      ['core.quotePath', 'true'],
      ['diff.external', tool('extdiff')],
      ['diff.evil.textconv', tool('textconv')],
      ['diff.evil.command', tool('diffcommand')],
      ['filter.evil.clean', tool('clean')],
      ['filter.evil.smudge', tool('smudge')],
      ['filter.evil.process', tool('process')],
      ['filter.evil.required', 'true'],
      ['log.showSignature', 'true'],
      ['gpg.program', tool('gpg')],
      ['color.ui', 'always'],
      ['color.diff', 'always'],
      ['color.status', 'always'],
      ['diff.noprefix', 'true'],
      ['diff.mnemonicPrefix', 'true'],
      ['diff.relative', 'true'],
      ['status.showUntrackedFiles', 'no'],
      ['status.renames', 'false'],
      ['diff.renames', 'false'],
      ['status.showStash', 'true'],
      ['diff.suppressBlankEmpty', 'true'],
      ['diff.indentHeuristic', 'false'],
      ['core.bigFileThreshold', '10'],
      // 驱动名含 =：用 -c 覆盖时会在第一个 = 处被切开。
      ['filter.x=y.clean', tool('eq-clean')],
    ];
    for (const [key, value] of local) {
      git(dir, ['config', key, value]);
    }
    writeFileSync(
      join(dir, '.git', 'info', 'attributes'),
      '* diff=evil filter=evil\ne.txt filter=x=y\n'
    );
    // 全局配置写进临时 HOME，模块按 HOME 读取它。
    writeFileSync(
      join(home, '.gitconfig'),
      `[core]\n\tfsmonitor = ${tool('global-fsmonitor')}\n[diff]\n\texternal = ${tool('global-extdiff')}\n[filter "g"]\n\tclean = ${tool('global-clean')}\n`
    );
    try {
      // 让索引过期，迫使 status 与 diff-index 读取工作区内容。
      const future = new Date(Date.now() + 3_600_000);
      utimesSync(join(dir, 'a.txt'), future, future);
      utimesSync(join(dir, 'e.txt'), future, future);
      expect(await everything()).toEqual(clean);
      expect(fired()).toEqual([]);
    } finally {
      writeFileSync(join(home, '.gitconfig'), '');
    }
  });

  test('GIT-3 子模块自己配置的过滤器不会运行', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const sub = repo({ 'm.txt': 'm\n' });
    git(dir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mod']);
    git(dir, ['commit', '-qm', 'sub']);
    // 例如在子模块里执行过 git lfs install --local：驱动只在子模块自己的配置里。
    git(join(dir, 'mod'), ['config', 'filter.subevil.clean', tool('sub-clean')]);
    git(join(dir, 'mod'), ['config', 'filter.subevil.required', 'true']);
    writeFileSync(join(dir, '.git', 'modules', 'mod', 'info', 'attributes'), '* filter=subevil\n');
    const future = new Date(Date.now() + 3_600_000);
    utimesSync(join(dir, 'mod', 'm.txt'), future, future);
    const repository = await open(dir);
    expect(await repository.worktreeChanges(call)).toEqual({ entries: [], undecodable: [] });
    expect(await repository.fileDiff('mod', 'worktree', call)).toBe('');
    expect(fired()).toEqual([]);
  });

  test('GIT-4 特殊字符路径原样返回，无法按 utf-8 解码的路径放进 undecodable', async () => {
    const names = [
      '中文.txt',
      'a b.txt',
      'q"uote.txt',
      'new\nline.txt',
      '-dash.txt',
      'tab\there.txt',
    ];
    const files = Object.fromEntries(names.map((n) => [n, `content of ${n}\n`]));
    const dir = repo({ ...files, 'star*.txt': 's\n', 'star-a.txt': 'a\n' });
    const first = rev(dir, 'HEAD');
    addBadPath(dir);
    git(dir, ['commit', '-qm', 'bad name']);
    const head = rev(dir, 'HEAD');
    for (const n of [...names, 'star*.txt', 'star-a.txt']) {
      appendFileSync(join(dir, n), 'changed\n');
    }
    const repository = await open(dir);
    const raw = new Uint8Array(badName);

    const tracked = await repository.listFiles('tracked', call);
    expect(tracked.entries.sort()).toEqual([...names, 'star*.txt', 'star-a.txt'].sort());
    expect(tracked.undecodable).toEqual([raw]);

    // 非 UTF-8 文件只在索引中，工作区里不存在，所以显示为删除。
    const changes = await repository.worktreeChanges(call);
    expect(changes.entries.map((e) => e.path).sort()).toEqual(
      [...names, 'star*.txt', 'star-a.txt'].sort()
    );
    expect(changes.undecodable).toEqual([raw]);

    const between = await repository.changedBetween(first, head, call);
    expect(between).toEqual({ entries: [], undecodable: [raw] });

    const tree = await repository.listTree(head, call);
    expect(tree.entries.map((e) => e.path).sort()).toEqual(
      [...names, 'star*.txt', 'star-a.txt'].sort()
    );
    expect(tree.undecodable).toEqual([raw]);

    for (const n of names) {
      expect(text(await repository.readBlob(head, n, call))).toBe(`content of ${n}\n`);
      // 补丁头里的路径按补丁格式加引号或制表符，这里只核对内容。
      expect(await repository.fileDiff(n, 'worktree', call)).toContain('+changed\n');
    }
    // 中文路径在补丁头里不转义（Git 默认 core.quotePath=true 会写成八进制）。
    expect(await repository.fileDiff('中文.txt', 'worktree', call)).toContain('+++ b/中文.txt\n');
    // 路径按字面匹配，* 不是通配符。
    const star = await repository.fileDiff('star*.txt', 'worktree', call);
    expect(star).toContain('+++ b/star*.txt');
    expect(star).not.toContain('star-a.txt');
    expect(text(await repository.readBlob(head, 'star*.txt', call))).toBe('s\n');
  });

  test('GIT-4 改名条目的任一路径无法解码时，整条不进 entries，两个原始路径都放进 undecodable', async () => {
    const dir = repo({ 'good.txt': Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join('') });
    const first = rev(dir, 'HEAD');
    // 经由索引改名：去掉 good.txt，以非 UTF-8 名字加入同一个 blob。
    const blob = rev(dir, 'HEAD:good.txt');
    git(dir, ['update-index', '--force-remove', 'good.txt']);
    git(
      dir,
      ['update-index', '--add', '--index-info'],
      Buffer.concat([Buffer.from(`100644 ${blob}\t`), badName, Buffer.from('\n')])
    );
    rmSync(join(dir, 'good.txt'));
    const repository = await open(dir);
    const both = [new Uint8Array(badName), new TextEncoder().encode('good.txt')];
    const changes = await repository.worktreeChanges(call);
    expect(changes).toEqual({ entries: [], undecodable: both });
    git(dir, ['commit', '-qm', 'rename to bad name']);
    const between = await repository.changedBetween(first, rev(dir, 'HEAD'), call);
    expect(between).toEqual({ entries: [], undecodable: both });
    // 每个原始路径独占缓冲区，不引用整段命令输出。
    for (const raw of [...changes.undecodable, ...between.undecodable]) {
      expect(raw.buffer.byteLength).toBe(raw.byteLength);
    }
  });

  test('GIT-5 改名检测始终开启，返回旧路径与相似度，不受用户配置影响', async () => {
    const body = (tag: string) =>
      Array.from({ length: 30 }, (_, i) => `${tag} line ${i}\n`).join('');
    const dir = repo({ 'old.txt': body('a'), 'second.txt': body('b') });
    const first = rev(dir, 'HEAD');
    // 上限为 1 时，两个以上的非精确改名会被拆成删除加新增。
    for (const [key, value] of [
      ['status.renames', 'false'],
      ['diff.renames', 'false'],
      ['status.renameLimit', '1'],
      ['diff.renameLimit', '1'],
    ] as const) {
      git(dir, ['config', key, value]);
    }
    git(dir, ['mv', 'old.txt', 'renamed 新.txt']);
    git(dir, ['mv', 'second.txt', 'moved.txt']);
    appendFileSync(join(dir, 'renamed 新.txt'), 'extra\n');
    appendFileSync(join(dir, 'moved.txt'), 'extra\n');
    git(dir, ['add', '-A']);
    const repository = await open(dir);
    expect((await repository.worktreeChanges(call)).entries).toEqual([
      { path: 'moved.txt', oldPath: 'second.txt', index: 'R', worktree: '.', submodule: false },
      { path: 'renamed 新.txt', oldPath: 'old.txt', index: 'R', worktree: '.', submodule: false },
    ]);
    git(dir, ['commit', '-qm', 'rename']);
    const between = await repository.changedBetween(first, rev(dir, 'HEAD'), call);
    expect(between.entries).toEqual([
      { status: 'R', path: 'moved.txt', oldPath: 'second.txt', similarity: expect.any(Number) },
      { status: 'R', path: 'renamed 新.txt', oldPath: 'old.txt', similarity: expect.any(Number) },
    ]);
    for (const entry of between.entries) {
      expect(entry.similarity).toBeGreaterThan(50);
      expect(entry.similarity).toBeLessThan(100);
    }
  });

  test('GIT-6 未跟踪文件逐个列出，嵌套仓库一个条目；子模块只报告所指提交的变化，ignore 配置隐藏不了', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const sub = repo({ 'm.txt': 'm\n' });
    git(dir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mod']);
    git(dir, ['commit', '-qm', 'sub']);
    git(dir, ['config', 'status.showUntrackedFiles', 'no']);
    git(dir, ['config', 'diff.ignoreSubmodules', 'all']);
    git(dir, ['config', 'submodule.mod.ignore', 'all']);
    git(dir, ['config', '-f', '.gitmodules', 'submodule.mod.ignore', 'all']);
    git(dir, ['commit', '-qam', 'ignore all']);
    const first = rev(dir, 'HEAD');
    mkdirSync(join(dir, 'new', 'deep'), { recursive: true });
    writeFileSync(join(dir, 'new', 'one.txt'), '1');
    writeFileSync(join(dir, 'new', 'deep', 'two.txt'), '2');
    const nested = join(dir, 'nested');
    mkdirSync(nested);
    git(nested, ['init', '-q', '-b', 'main']);
    writeFileSync(join(nested, 'n.txt'), 'n\n');
    // 子模块内部的修改与未跟踪文件不报告。
    writeFileSync(join(dir, 'mod', 'm.txt'), 'changed\n');
    writeFileSync(join(dir, 'mod', 'extra.txt'), 'x\n');
    const repository = await open(dir);
    const untracked = ['nested/', 'new/deep/two.txt', 'new/one.txt'];
    const asEntry = (path: string) => ({ path, index: '?', worktree: '?', submodule: false });
    expect(await repository.worktreeChanges(call)).toEqual({
      entries: untracked.map(asEntry),
      undecodable: [],
    });
    expect(await repository.listFiles('untracked', call)).toEqual({
      entries: untracked,
      undecodable: [],
    });
    expect(await repository.fileDiff('mod', 'worktree', call)).toBe('');

    // 子模块所指的提交变了：工作区、两个提交之间、两种补丁都报告。
    git(join(dir, 'mod'), ['commit', '-qam', 'moved']);
    expect((await repository.worktreeChanges(call)).entries).toEqual([
      { path: 'mod', index: '.', worktree: 'M', submodule: true },
      ...untracked.map(asEntry),
    ]);
    expect(await repository.fileDiff('mod', 'worktree', call)).toContain('+Subproject commit ');
    git(dir, ['update-index', '--cacheinfo', `160000,${rev(join(dir, 'mod'), 'HEAD')},mod`]);
    git(dir, ['commit', '-qm', 'bump']);
    const head = rev(dir, 'HEAD');
    expect(await repository.changedBetween(first, head, call)).toEqual({
      entries: [{ status: 'M', path: 'mod' }],
      undecodable: [],
    });
    expect(await repository.fileDiff('mod', { from: first, to: head }, call)).toContain(
      '+Subproject commit '
    );
  });

  test("GIT-6 listFiles('tracked') 每个路径只出现一次，冲突中的路径不重复", async () => {
    const dir = repo({ 'c.txt': 'base\n', 'mixed/keep.txt': 'k\n' });
    git(dir, ['checkout', '-q', '-b', 'side']);
    writeFileSync(join(dir, 'c.txt'), 'side\n');
    git(dir, ['commit', '-qam', 'side']);
    git(dir, ['checkout', '-q', 'main']);
    writeFileSync(join(dir, 'c.txt'), 'main\n');
    git(dir, ['commit', '-qam', 'main']);
    // 合并冲突：c.txt 在索引里有三个阶段。
    expect(() => git(dir, ['merge', '-q', 'side'])).toThrow();
    expect(await (await open(dir)).listFiles('tracked', call)).toEqual({
      entries: ['c.txt', 'mixed/keep.txt'],
      undecodable: [],
    });
  });

  test('GIT-6 被忽略规则整体匹配的目录列成一个以 / 结尾的条目，不展开', async () => {
    const dir = repo({ '.gitignore': 'build/\nnode_modules/\n', 'app/main.ts': 'm\n' });
    place(dir, ['build/x.o', 'build/sub/y.o', 'app/node_modules/y/i.js']);
    expect(await ignored(dir)).toEqual({
      entries: ['app/node_modules/', 'build/'],
      undecodable: [],
    });
  });

  test('GIT-6 被忽略的空目录也列成一个条目，不被忽略的空目录不列', async () => {
    const dir = repo({ '.gitignore': 'tmp/\ncache/\n' });
    place(dir, ['tmp/', 'cache/empty/', 'plain/']);
    expect(await ignored(dir)).toEqual({ entries: ['cache/', 'tmp/'], undecodable: [] });
  });

  test('GIT-6 已跟踪的目录、同时含有不被忽略内容的未跟踪目录，逐个列出其中被忽略的文件与目录', async () => {
    const dir = repo({ '.gitignore': 'node_modules/\n*.log\ntmp/\n', 'app/main.ts': 'm\n' });
    place(dir, [
      'app/app.log',
      'newpkg/src/a.ts',
      'newpkg/debug.log',
      'newpkg/node_modules/x/index.js',
      'newpkg/logs/a.log',
      'newpkg/tmp/',
    ]);
    // 子目录按同样的规则折叠：整体匹配的 node_modules/、内容全被忽略的 logs/、空的 tmp/。
    expect(await ignored(dir)).toEqual({
      entries: [
        'app/app.log',
        'newpkg/debug.log',
        'newpkg/logs/',
        'newpkg/node_modules/',
        'newpkg/tmp/',
      ],
      undecodable: [],
    });
  });

  test('GIT-6 未跟踪目录里的文件全部被文件级规则忽略时列成一个目录条目，前缀相同的相邻路径照常列出', async () => {
    const dir = repo({ '.gitignore': '*.log\n' });
    place(dir, [
      'onlylogs/a.log',
      'onlylogs/sub/b.log',
      'onlylogs/sub/deeper/c.log',
      'onlylogs-x/x.log',
      'onlylogs0/keep.txt',
      'onlylogs0/z.log',
    ]);
    // Git 列出 onlylogs/ 之后仍列出其中每个条目；按字节序 - 在 / 之前、0 在 / 之后。
    expect(await ignored(dir)).toEqual({
      entries: ['onlylogs-x/', 'onlylogs/', 'onlylogs0/z.log'],
      undecodable: [],
    });
  });

  test('GIT-6 不进入嵌套仓库：其中被忽略的文件不列出，只含被忽略文件的嵌套仓库也不列', async () => {
    const dir = repo({ '.gitignore': '*.log\n' });
    const nested = { nested: ['n.txt', 'x.log', 'deep/y.log'], 'logs-repo': ['z.log'] };
    for (const [name, files] of Object.entries(nested)) {
      mkdirSync(join(dir, name));
      git(join(dir, name), ['init', '-q', '-b', 'main']);
      place(join(dir, name), files);
    }
    const repository = await open(dir);
    expect(await repository.listFiles('ignored', call)).toEqual({ entries: [], undecodable: [] });
    expect(await repository.listFiles('untracked', call)).toEqual({
      entries: ['logs-repo/', 'nested/'],
      undecodable: [],
    });
  });

  test('GIT-7 不在工作树内得到 null，未出生与分离的 HEAD 用 null 表达，其他失败抛错', async () => {
    expect(await openRepository(fresh('plain'), options)).toBeNull();
    const dir = repo({ 'a.txt': 'a\n' });
    expect(await openRepository(join(dir, '.git'), options)).toBeNull();
    const bare = fresh('bare');
    git(bare, ['init', '-q', '--bare']);
    expect(await openRepository(bare, options)).toBeNull();

    const repository = await open(dir);
    expect([repository.root, repository.gitDir, repository.commonDir]).toEqual([
      dir,
      join(dir, '.git'),
      join(dir, '.git'),
    ]);
    const head = await repository.head(call);
    expect(head).toEqual({
      commit: rev(dir, 'HEAD'),
      tree: rev(dir, 'HEAD^{tree}'),
      ref: 'refs/heads/main',
    });
    git(dir, ['checkout', '-q', '--detach']);
    expect(await repository.head(call)).toEqual({ ...head, ref: null });

    const linked = join(base, `linked-${++dirs}`);
    git(dir, ['worktree', 'add', '-q', linked]);
    const worktree = await open(linked);
    expect(worktree.root).toBe(linked);
    expect(worktree.commonDir).toBe(join(dir, '.git'));
    expect(worktree.gitDir).not.toBe(worktree.commonDir);

    const unborn = fresh('unborn');
    git(unborn, ['init', '-q', '-b', 'main']);
    expect(await (await open(unborn)).head(call)).toEqual({
      commit: null,
      tree: null,
      ref: 'refs/heads/main',
    });

    const failed = await repository.changedBetween('no-such-rev', 'HEAD', call).catch((e) => e);
    expect(failed).toBeInstanceOf(Error);
    expect(gitFailure(failed)).toMatchObject({
      command: 'diff-tree',
      end: { kind: 'exit', code: 128 },
      stderr: expect.stringContaining('no-such-rev'),
    });
    // 以 - 开头的修订不会被当作选项。
    const option = await repository
      .changedBetween(`--output=${join(base, 'written')}`, 'HEAD', call)
      .catch((e) => e);
    expect(gitFailure(option)?.command).toBe('diff-tree');
    expect(existsSync(join(base, 'written'))).toBe(false);

    const big = repo({ 'big.txt': 'x'.repeat(10_000) });
    const tiny = await open(big, { maxOutputBytes: 2000 });
    const limited = await tiny.readBlob('HEAD', 'big.txt', call).catch((e) => e);
    expect(gitFailure(limited)?.end).toEqual({ kind: 'output-limit', stream: 'stdout' });
    expect(gitFailure(new Error('plain'))).toBeUndefined();
    expect(gitFailure('text')).toBeUndefined();

    await expect(openRepository(join(base, 'missing-dir'), options)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    const reason = new Error('stop');
    await expect(repository.head({ signal: AbortSignal.abort(reason) })).rejects.toBe(reason);
  });

  test('GIT-7 引用指向缺失或损坏的对象时抛错，“不是仓库”以外的退出码 128 同样抛错', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const repository = await open(dir);
    const commit = rev(dir, 'HEAD');
    const tree = rev(dir, 'HEAD^{tree}');
    const branch = join(dir, '.git', 'refs', 'heads', 'main');
    // update-ref 拒绝写入这样的引用，直接改引用文件。
    for (const target of ['1'.repeat(40), tree]) {
      writeFileSync(branch, `${target}\n`);
      const broken = await repository.head(call).catch((e) => e);
      expect(gitFailure(broken), target).toMatchObject({
        command: 'rev-parse',
        end: { kind: 'exit', code: 128 },
      });
    }
    writeFileSync(branch, `${commit}\n`);
    expect((await repository.head(call)).commit).toBe(commit);
    // 仓库格式版本过高时退出码也是 128，但这不是“不在工作树内”。
    git(dir, ['config', 'core.repositoryFormatVersion', '99']);
    const unsupported = await openRepository(dir, options).catch((e) => e);
    expect(gitFailure(unsupported)).toMatchObject({
      command: 'rev-parse',
      end: { kind: 'exit', code: 128 },
      stderr: expect.stringContaining('repo version'),
    });
  });

  test('GIT-7 三个目录是真实路径，仓库根含换行也能打开，区域设置不影响“不是仓库”的判断', async () => {
    // 从符号链接路径打开，得到真实路径。
    const parent = fresh('real-parent');
    const dir = join(parent, 'r');
    mkdirSync(dir);
    git(dir, ['init', '-q', '-b', 'main']);
    const link = join(base, `link-${++dirs}`);
    symlinkSync(parent, link);
    const viaLink = await open(join(link, 'r'));
    expect([viaLink.root, viaLink.gitDir, viaLink.commonDir]).toEqual([
      dir,
      join(dir, '.git'),
      join(dir, '.git'),
    ]);

    const odd = join(fresh('newline'), 'line\nbreak');
    mkdirSync(odd);
    git(odd, ['init', '-q', '-b', 'main']);
    const repository = await open(odd);
    expect([repository.root, repository.gitDir, repository.commonDir]).toEqual([
      odd,
      join(odd, '.git'),
      join(odd, '.git'),
    ]);

    // 带翻译的 Git（Linux 发行版的包）按这些变量输出德文；macOS 自带的 Git 没有翻译。
    const german = { ...env, LC_ALL: 'C.UTF-8', LANG: 'de_DE.UTF-8', LANGUAGE: 'de' };
    expect(await openRepository(fresh('plain'), { ...options, env: german })).toBeNull();
  });

  test('GIT-7 以 - 开头的修订按修订处理：listTree、readBlob、区间 fileDiff', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const first = rev(dir, 'HEAD');
    writeFileSync(join(dir, 'a.txt'), 'b\n');
    git(dir, ['commit', '-qam', 'second']);
    git(dir, ['update-ref', 'refs/heads/-x', first]);
    const repository = await open(dir);
    expect((await repository.listTree('-x', call)).entries.map((e) => e.path)).toEqual(['a.txt']);
    expect(text(await repository.readBlob('-x', 'a.txt', call))).toBe('a\n');
    const range = await repository.fileDiff('a.txt', { from: '-x', to: 'HEAD' }, call);
    expect(range).toContain('-a\n+b\n');
    // 被当作选项时，diff-tree 会把补丁写进任意文件。
    const written = join(base, `written-${++dirs}`);
    const option = await repository
      .fileDiff('a.txt', { from: `--output=${written}`, to: 'HEAD' }, call)
      .catch((e) => e);
    expect(gitFailure(option)?.command).toBe('diff-tree');
    expect(existsSync(written)).toBe(false);
  });

  test('GIT-8 readBlob 只读取路径逐字节相同的条目，没有时返回 null，提交不存在时抛错', async () => {
    const dir = repo({ 'a.txt': 'a\n', 'd/b.txt': 'b\n', 'd/c.txt': 'c\n' });
    const repository = await open(dir);
    const head = rev(dir, 'HEAD');
    expect(text(await repository.readBlob(head, 'd/b.txt', call))).toBe('b\n');
    expect(await repository.readBlob(head, 'missing.txt', call)).toBeNull();
    expect(await repository.readBlob(head, 'd', call)).toBeNull();
    // ls-tree 对 d/ 列出目录内容，对 . 列出根，第一条都是别的文件。
    for (const path of ['d/', 'd/.', '.']) {
      expect(await repository.readBlob(head, path, call), path).toBeNull();
    }
    // 返回的内容独占缓冲区。
    const blob = await repository.readBlob(head, 'a.txt', call);
    expect(blob!.buffer.byteLength).toBe(blob!.byteLength);
    const missing = await repository.readBlob('0'.repeat(40), 'a.txt', call).catch((e) => e);
    expect(gitFailure(missing)?.end).toEqual({ kind: 'exit', code: 128 });
    const tree = await repository.readBlob(rev(dir, 'HEAD^{tree}'), 'a.txt', call).catch((e) => e);
    expect(gitFailure(tree)).toBeDefined();
    // fileDiff 的路径是目录时，得到其下全部文件的补丁。
    appendFileSync(join(dir, 'd', 'b.txt'), 'more\n');
    appendFileSync(join(dir, 'd', 'c.txt'), 'more\n');
    const both = await repository.fileDiff('d', 'worktree', call);
    expect(both).toContain('+++ b/d/b.txt\n');
    expect(both).toContain('+++ b/d/c.txt\n');
  });
});

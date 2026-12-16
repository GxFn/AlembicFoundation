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
    const dir = repo({
      'a.txt': 'one\ntwo\n',
      'old.txt': 'line\n'.repeat(20),
      'm.bin': 'm\n',
    });
    const first = rev(dir, 'HEAD');
    writeFileSync(join(dir, 'a.txt'), 'one\nTWO\n');
    git(dir, ['mv', 'old.txt', 'new name.txt']);
    git(dir, ['commit', '-qm', 'second']);
    const head = rev(dir, 'HEAD');
    writeFileSync(join(dir, 'a.txt'), 'one\nthree\n');
    mkdirSync(join(dir, 'u'));
    writeFileSync(join(dir, 'u', 'x.txt'), 'x\n');
    writeFileSync(join(dir, 'u', '中.txt'), 'y\n');
    git(dir, ['mv', 'm.bin', 'moved.bin']);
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
    ];
    for (const [key, value] of local) {
      git(dir, ['config', key, value]);
    }
    writeFileSync(join(dir, '.git', 'info', 'attributes'), '* diff=evil filter=evil\n');
    // 全局配置写进临时 HOME，模块按 HOME 读取它。
    writeFileSync(
      join(home, '.gitconfig'),
      `[core]\n\tfsmonitor = ${tool('global-fsmonitor')}\n[diff]\n\texternal = ${tool('global-extdiff')}\n[filter "g"]\n\tclean = ${tool('global-clean')}\n`
    );
    try {
      // 让索引过期，迫使 status 与 diff-index 读取工作区内容。
      const future = new Date(Date.now() + 3_600_000);
      utimesSync(join(dir, 'a.txt'), future, future);
      expect(await everything()).toEqual(clean);
      expect(fired()).toEqual([]);
    } finally {
      writeFileSync(join(home, '.gitconfig'), '');
    }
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
    // 路径按字面匹配，* 不是通配符。
    const star = await repository.fileDiff('star*.txt', 'worktree', call);
    expect(star).toContain('+++ b/star*.txt');
    expect(star).not.toContain('star-a.txt');
    expect(text(await repository.readBlob(head, 'star*.txt', call))).toBe('s\n');
  });

  test('GIT-5 改名检测始终开启，返回旧路径与相似度，不受用户配置影响', async () => {
    const body = Array.from({ length: 30 }, (_, i) => `line ${i}\n`).join('');
    const dir = repo({ 'old.txt': body });
    const first = rev(dir, 'HEAD');
    git(dir, ['config', 'status.renames', 'false']);
    git(dir, ['config', 'diff.renames', 'false']);
    git(dir, ['mv', 'old.txt', 'renamed 新.txt']);
    appendFileSync(join(dir, 'renamed 新.txt'), 'extra\n');
    git(dir, ['add', '-A']);
    const repository = await open(dir);
    expect((await repository.worktreeChanges(call)).entries).toEqual([
      { path: 'renamed 新.txt', oldPath: 'old.txt', index: 'R', worktree: '.', submodule: false },
    ]);
    git(dir, ['commit', '-qm', 'rename']);
    const between = await repository.changedBetween(first, rev(dir, 'HEAD'), call);
    expect(between.entries).toEqual([
      { status: 'R', path: 'renamed 新.txt', oldPath: 'old.txt', similarity: expect.any(Number) },
    ]);
    expect(between.entries[0]!.similarity).toBeGreaterThan(50);
    expect(between.entries[0]!.similarity).toBeLessThan(100);
  });

  test('GIT-6 未跟踪文件逐个列出，子模块变化总是报告并标记 submodule', async () => {
    const dir = repo({ 'a.txt': 'a\n' });
    const sub = repo({ 'm.txt': 'm\n' });
    git(dir, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'mod']);
    git(dir, ['commit', '-qm', 'sub']);
    git(dir, ['config', 'status.showUntrackedFiles', 'no']);
    git(dir, ['config', 'diff.ignoreSubmodules', 'all']);
    git(dir, ['config', 'submodule.mod.ignore', 'all']);
    mkdirSync(join(dir, 'new', 'deep'), { recursive: true });
    writeFileSync(join(dir, 'new', 'one.txt'), '1');
    writeFileSync(join(dir, 'new', 'deep', 'two.txt'), '2');
    writeFileSync(join(dir, 'mod', 'm.txt'), 'changed\n');
    const repository = await open(dir);
    const changes = await repository.worktreeChanges(call);
    expect(changes.entries).toEqual([
      { path: 'mod', index: '.', worktree: 'M', submodule: true },
      { path: 'new/deep/two.txt', index: '?', worktree: '?', submodule: false },
      { path: 'new/one.txt', index: '?', worktree: '?', submodule: false },
    ]);
    expect((await repository.listFiles('untracked', call)).entries.sort()).toEqual([
      'new/deep/two.txt',
      'new/one.txt',
    ]);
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

  test('GIT-8 readBlob 在提交中没有此路径时返回 null，提交不存在时抛错', async () => {
    const dir = repo({ 'a.txt': 'a\n', 'd/b.txt': 'b\n' });
    const repository = await open(dir);
    const head = rev(dir, 'HEAD');
    expect(text(await repository.readBlob(head, 'd/b.txt', call))).toBe('b\n');
    expect(await repository.readBlob(head, 'missing.txt', call)).toBeNull();
    expect(await repository.readBlob(head, 'd', call)).toBeNull();
    const missing = await repository.readBlob('0'.repeat(40), 'a.txt', call).catch((e) => e);
    expect(gitFailure(missing)?.end).toEqual({ kind: 'exit', code: 128 });
    const tree = await repository.readBlob(rev(dir, 'HEAD^{tree}'), 'a.txt', call).catch((e) => e);
    expect(gitFailure(tree)).toBeDefined();
  });
});

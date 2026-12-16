// Git 特殊路径与只读事实探测。用法：node 02-git-paths.mjs
// 全部在新建临时目录中进行；HOME 与 GIT_CONFIG_GLOBAL 指向临时位置，不读用户配置。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-git-'));
const home = path.join(base, 'home'); fs.mkdirSync(home);
fs.writeFileSync(path.join(home, 'gitconfig'), '');
const ENV = {
  PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: path.join(home, 'gitconfig'),
  GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C', GIT_AUTHOR_NAME: 'probe', GIT_AUTHOR_EMAIL: 'probe@localhost',
  GIT_COMMITTER_NAME: 'probe', GIT_COMMITTER_EMAIL: 'probe@localhost',
};
const git = (cwd, args, extra = {}) => execFileSync('git', args, { cwd, env: { ...ENV, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
const gitTry = (cwd, args, extra) => { try { return { ok: true, out: git(cwd, args, extra) }; } catch (e) { return { ok: false, status: e.status, stderr: String(e.stderr).trim().slice(0, 160) }; } };
const z = (buf) => buf.toString('utf8').split('\0').filter(Boolean);
const lines = (buf) => buf.toString('utf8').split('\n').filter(Boolean);
const out = {};

const repo = path.join(base, 'repo'); fs.mkdirSync(repo);
git(repo, ['init', '-q', '-b', 'main']);
out.unbornHead = { verify: gitTry(repo, ['rev-parse', '--verify', '-q', 'HEAD']).ok, symbolic: git(repo, ['symbolic-ref', '-q', 'HEAD']).toString().trim() };

const names = ['中文.txt', 'a b.txt', 'q"uote.txt', 'new\nline.txt', '-dash.txt', 'tab\there.txt', 'Case.txt', 'old.txt'];
for (const n of names) fs.writeFileSync(path.join(repo, n), `content of ${JSON.stringify(n)}\n`.repeat(20));
let nonUtf8 = Buffer.concat([Buffer.from('bad-'), Buffer.from([0xff, 0xfe]), Buffer.from('.txt')]);
try { fs.writeFileSync(Buffer.concat([Buffer.from(repo + '/'), nonUtf8]), 'x\n'); out.nonUtf8Create = 'ok'; }
catch (e) { out.nonUtf8Create = e.code; }
fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored/\n*.log\n');
git(repo, ['add', '-A']); git(repo, ['commit', '-qm', 'base']);
const baseCommit = git(repo, ['rev-parse', 'HEAD']).toString().trim();

// 工作区变化：改名、大小写改名、修改、暂存、未跟踪、忽略
git(repo, ['mv', 'old.txt', 'renamed 新.txt']);
git(repo, ['mv', 'Case.txt', 'case.txt']);
for (const n of ['中文.txt', 'q"uote.txt', 'new\nline.txt', 'tab\there.txt']) fs.appendFileSync(path.join(repo, n), 'changed\n');
fs.appendFileSync(path.join(repo, '-dash.txt'), 'staged\n'); git(repo, ['add', '--', '-dash.txt']);
fs.writeFileSync(path.join(repo, 'untracked 空格.txt'), 'u\n');
fs.mkdirSync(path.join(repo, 'ignored')); fs.writeFileSync(path.join(repo, 'ignored', 'x'), 'i');
fs.writeFileSync(path.join(repo, 'a.log'), 'l');

out.statusLineDefault = lines(git(repo, ['status', '--porcelain=v1']));
out.statusV2z = z(git(repo, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all', '--find-renames']));
out.diffNameStatusDefault = lines(git(repo, ['diff', '--cached', '--name-status']));
out.diffNameStatusZ = z(git(repo, ['diff', '--cached', '--name-status', '-z', '-M']));
out.lsFilesOthersZ = z(git(repo, ['ls-files', '-z', '-o', '--exclude-standard']));
out.ignoredZ = z(git(repo, ['ls-files', '-z', '-o', '-i', '--exclude-standard', '--directory']));
out.checkIgnore = z(execFileSync('git', ['check-ignore', '-z', '--stdin'], { cwd: repo, env: ENV, input: 'a.log\0keep.txt\0ignored/x\0' }));
out.renamesOff = z(git(repo, ['-c', 'status.renames=false', 'status', '--porcelain=v2', '-z']));
out.renamesOffDiff = z(git(repo, ['-c', 'diff.renames=false', 'diff', '--cached', '--name-status', '-z']));
out.renamesOffDiffForced = z(git(repo, ['-c', 'diff.renames=false', 'diff', '--cached', '--name-status', '-z', '-M']));
out.coreIgnoreCase = git(repo, ['config', '--get', 'core.ignorecase']).toString().trim();
// 大小写不敏感：只改大小写的不经 git mv 改名
fs.renameSync(path.join(repo, 'a b.txt'), path.join(repo, 'A B.txt'));
out.caseOnlyFsRename = z(git(repo, ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '--untracked-files=all']));
fs.renameSync(path.join(repo, 'A B.txt'), path.join(repo, 'a b.txt'));

// 提交范围差异与 HEAD
git(repo, ['commit', '-qm', 'second']);
const head = git(repo, ['rev-parse', 'HEAD']).toString().trim();
out.rangeDiffZ = z(git(repo, ['diff', '--name-status', '-z', '-M', `${baseCommit}..${head}`]));
out.headFacts = lines(git(repo, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir', '--is-inside-work-tree', '--is-bare-repository', 'HEAD', 'HEAD^{tree}']))
  .map((s) => s.startsWith(base) ? '<tmp>' + s.slice(base.length) : s);
git(repo, ['checkout', '-q', '--detach']);
out.detached = { symbolic: gitTry(repo, ['symbolic-ref', '-q', 'HEAD']).ok, verify: gitTry(repo, ['rev-parse', '--verify', '-q', 'HEAD^{commit}']).ok };
git(repo, ['checkout', '-q', 'main']);

// 非 UTF-8 路径：APFS 不能创建，但可经由别处的提交进入索引与树；以 utf8 解码会被替换
{
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo, env: ENV, input: 'x\n' }).toString().trim();
  execFileSync('git', ['update-index', '--add', '--index-info'], { cwd: repo, env: ENV, input: Buffer.concat([Buffer.from(`100644 ${blob}\t`), nonUtf8, Buffer.from('\n')]) });
  const raw = git(repo, ['ls-files', '-z']);
  out.nonUtf8InIndex = { rawHasFF: raw.includes(0xff), utf8DecodeHasReplacement: raw.toString('utf8').includes('\uFFFD'),
    quotedDefault: lines(git(repo, ['ls-files'])).find((l) => l.startsWith('"bad')) };
  // 带非 UTF-8 路径的提交无法在 APFS 上检出
  git(repo, ['commit', '-qm', 'bad-name']);
  const w = gitTry(repo, ['worktree', 'add', '-q', path.join(base, 'wt-bad')]);
  out.nonUtf8Checkout = { ok: w.ok, stderr: w.stderr?.split('\n')[0].replace(/bad-.*\.txt/, 'bad-<FF FE>.txt') };
  gitTry(repo, ['worktree', 'remove', '--force', path.join(base, 'wt-bad')]); gitTry(repo, ['worktree', 'prune']);
  execFileSync('git', ['update-index', '--force-remove', '-z', '--stdin'], { cwd: repo, env: ENV, input: Buffer.concat([nonUtf8, Buffer.from([0])]) });
  git(repo, ['commit', '-qm', 'drop bad-name']);
}

// 子目录、链接工作树、子模块
fs.mkdirSync(path.join(repo, 'sub')); fs.writeFileSync(path.join(repo, 'sub', 's.txt'), 's');
out.fromSubdir = {
  prefix: git(path.join(repo, 'sub'), ['rev-parse', '--show-prefix']).toString().trim(),
  lsOthersRelativeToCwd: z(git(path.join(repo, 'sub'), ['ls-files', '-z', '-o'])),
  statusPathsRelativeToRoot: z(git(path.join(repo, 'sub'), ['--no-optional-locks', 'status', '--porcelain=v2', '-z', '-uall'])).filter((s) => s.includes('s.txt')),
  lsOthersFullName: z(git(path.join(repo, 'sub'), ['ls-files', '-z', '-o', '--full-name'])),
};
const wt = path.join(base, 'wt'); git(repo, ['worktree', 'add', '-q', wt]);
out.linkedWorktree = lines(git(wt, ['rev-parse', '--show-toplevel', '--git-dir', '--git-common-dir']))
  .map((s) => s.startsWith(base) ? '<tmp>' + s.slice(base.length) : (s.startsWith(repo) ? '<repo>' + s.slice(repo.length) : s));
const subSrc = path.join(base, 'subsrc'); fs.mkdirSync(subSrc); git(subSrc, ['init', '-q', '-b', 'main']);
fs.writeFileSync(path.join(subSrc, 'm.txt'), 'm'); git(subSrc, ['add', '.']); git(subSrc, ['commit', '-qm', 'm']);
git(repo, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'mod']); git(repo, ['commit', '-qm', 'sub']);
fs.writeFileSync(path.join(repo, 'mod', 'm.txt'), 'changed');
out.submoduleStatus = z(git(repo, ['--no-optional-locks', 'status', '--porcelain=v2', '-z'])).filter((s) => s.includes('mod'));
out.submoduleIgnoreAll = z(git(repo, ['--no-optional-locks', '-c', 'diff.ignoreSubmodules=all', 'status', '--porcelain=v2', '-z', '--ignore-submodules=none'])).filter((s) => s.includes('mod'));
out.submoduleRevParseInside = lines(git(path.join(repo, 'mod'), ['rev-parse', '--show-toplevel', '--show-superproject-working-tree']))
  .map((s) => s.startsWith(base) ? '<tmp>' + s.slice(base.length) : s);
out.lsFilesRecurse = z(git(repo, ['ls-files', '-z', '--recurse-submodules'])).filter((s) => s.startsWith('mod'));

fs.rmSync(base, { recursive: true, force: true });
console.log(JSON.stringify(out, null, 1));

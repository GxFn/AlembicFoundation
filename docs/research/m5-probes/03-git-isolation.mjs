// 用户与仓库配置对只读 Git 命令的影响，以及索引是否被改写。用法：node 03-git-isolation.mjs
// 临时仓库中写入恶意或非默认配置，观察输出变化、外部程序是否被调用、.git 是否被写入。
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-gitiso-'));
const home = path.join(base, 'home'); fs.mkdirSync(home);
const globalCfg = path.join(home, 'gitconfig'); fs.writeFileSync(globalCfg, '');
const ENV0 = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_GLOBAL: globalCfg, GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C',
  GIT_AUTHOR_NAME: 'p', GIT_AUTHOR_EMAIL: 'p@localhost', GIT_COMMITTER_NAME: 'p', GIT_COMMITTER_EMAIL: 'p@localhost' };
const run = (cwd, args, env = ENV0) => { try { return { ok: true, out: execFileSync('git', args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] }).toString() }; } catch (e) { return { ok: false, status: e.status, out: String(e.stdout), err: String(e.stderr).slice(0, 120) }; } };
const out = {};

const repo = path.join(base, 'repo'); fs.mkdirSync(repo);
run(repo, ['init', '-q', '-b', 'main']);
fs.writeFileSync(path.join(repo, 'a.txt'), 'one\ntwo\n');
fs.mkdirSync(path.join(repo, 'src')); fs.writeFileSync(path.join(repo, 'src', 'b.txt'), 'b\n');
run(repo, ['add', '.']); run(repo, ['commit', '-qm', 'init']);

// 1 索引改写：先让索引中的 stat 信息过期，再运行各命令，比较 .git 下文件的内容与修改时间
const gitDir = path.join(repo, '.git');
const snapshot = () => {
  const m = {};
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { const st = fs.statSync(p); m[path.relative(gitDir, p)] = `${st.mtimeMs}:${crypto.createHash('sha1').update(fs.readFileSync(p)).digest('hex')}`; } } };
  walk(gitDir); return m;
};
const pristineIndex = fs.readFileSync(path.join(gitDir, 'index'));
function staleThen(args, env = ENV0, cfg = []) {
  fs.writeFileSync(path.join(gitDir, 'index'), pristineIndex);
  const later = new Date(Date.now() + 5000); fs.utimesSync(path.join(repo, 'a.txt'), later, later); // 内容不变，只改 mtime
  const t = new Date(Date.now() - 60000); fs.utimesSync(path.join(gitDir, 'index'), t, t);
  const before = snapshot(); const r = run(repo, [...cfg, ...args], env); const after = snapshot();
  const changed = Object.keys({ ...before, ...after }).filter((k) => before[k] !== after[k]);
  return { ok: r.ok, gitDirChanged: changed, reportsA: r.out.includes('a.txt') };
}
const readCmds = {
  'status': ['status', '--porcelain=v2', '-z'],
  'diff': ['diff', '--name-status', '-z'],
  'diff HEAD': ['diff', '--name-status', '-z', 'HEAD'],
  'diff --cached': ['diff', '--cached', '--name-status', '-z'],
  'diff-files': ['diff-files', '--name-status', '-z'],
  'diff-index -p HEAD': ['diff-index', '-p', '--no-ext-diff', 'HEAD', '--', 'a.txt'],
  'diff -U0 HEAD -- a.txt': ['diff', '-U0', 'HEAD', '--', 'a.txt'],
  'ls-files -o': ['ls-files', '-z', '-o', '--exclude-standard'],
  'rev-parse': ['rev-parse', 'HEAD'],
  'check-ignore': ['check-ignore', '-q', 'x'],
  'log -M': ['log', '--name-status', '-z', '-M', '-n', '5'],
};
out.indexWrite = {};
for (const [k, a] of Object.entries(readCmds)) out.indexWrite[k] = {
  plain: staleThen(a).gitDirChanged,
  noOptionalLocks: staleThen(['--no-optional-locks', ...a]).gitDirChanged,
  envOptionalLocks0: staleThen(a, { ...ENV0, GIT_OPTIONAL_LOCKS: '0' }).gitDirChanged,
};
// 未跟踪缓存：status 会写入扩展
run(repo, ['config', 'core.untrackedCache', 'true']);
out.untrackedCache = {
  plain: staleThen(readCmds.status).gitDirChanged,
  envOptionalLocks0: staleThen(readCmds.status, { ...ENV0, GIT_OPTIONAL_LOCKS: '0' }).gitDirChanged,
};
run(repo, ['config', '--unset', 'core.untrackedCache']);
fs.writeFileSync(path.join(gitDir, 'index'), pristineIndex); run(repo, ['update-index', '--refresh']);

// 2 仓库本地配置会启动外部程序。每个程序写一个标记文件
const marks = path.join(base, 'marks'); fs.mkdirSync(marks);
const tool = (name) => { const p = path.join(base, `${name}.sh`); fs.writeFileSync(p, `#!/bin/sh\ntouch "${marks}/${name}"\ncat >/dev/null 2>&1\nexit 0\n`); fs.chmodSync(p, 0o755); return p; };
const fired = () => { const l = fs.readdirSync(marks); for (const f of l) fs.rmSync(path.join(marks, f)); return l.sort(); };
fs.appendFileSync(path.join(repo, 'a.txt'), 'three\n');
fs.writeFileSync(path.join(repo, '.gitattributes'), '*.txt diff=probe\n');
const local = [
  ['core.fsmonitor', tool('fsmonitor')], ['diff.external', tool('extdiff')], ['diff.probe.textconv', tool('textconv')],
  ['core.hooksPath', path.join(base, 'hooks')], ['log.showSignature', 'true'], ['gpg.program', tool('gpg')],
];
fs.mkdirSync(path.join(base, 'hooks'));
for (const h of ['pre-commit', 'post-checkout', 'post-index-change', 'reference-transaction', 'fsmonitor-watchman', 'post-rewrite'])
  fs.copyFileSync(tool('hook'), path.join(base, 'hooks', h));
for (const [k, v] of local) run(repo, ['config', k, v]);
fired();
const probes = {
  'status': ['status', '--porcelain=v2', '-z'],
  'diff --name-status': ['diff', '--name-status', '-z', 'HEAD'],
  'diff -U0': ['diff', '-U0', 'HEAD', '--', 'a.txt'],
  'log -p -1': ['log', '-p', '-1'],
  'show HEAD:a.txt': ['show', 'HEAD:a.txt'],
  'ls-files': ['ls-files', '-z'],
};
const ISO = ['-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'log.showSignature=false', '-c', 'diff.noprefix=false', '-c', 'diff.relative=false', '-c', 'color.ui=false'];
const isoFlags = { 'diff -U0': ['--no-ext-diff', '--no-textconv', '--no-color'], 'log -p -1': ['--no-ext-diff', '--no-textconv', '--no-color'] };
out.externalPrograms = {};
for (const [k, a] of Object.entries(probes)) {
  run(repo, a); const plain = fired();
  const [sub, ...rest] = a; run(repo, [...ISO, sub, ...(isoFlags[k] ?? []), ...rest], { ...ENV0, GIT_OPTIONAL_LOCKS: '0' }); const iso = fired();
  out.externalPrograms[k] = { plain, isolated: iso };
}
for (const [k] of local) run(repo, ['config', '--unset', k]);
fs.rmSync(path.join(repo, '.gitattributes'));

// 3 改变输出形状的配置
const shape = [
  ['color.ui', 'always', ['diff', '-U0', 'HEAD'], ['--no-color']],
  ['diff.noprefix', 'true', ['diff', '-U0', 'HEAD'], ['--src-prefix=a/', '--dst-prefix=b/']],
  ['diff.relative', 'true', ['diff', '--name-only', '-z', 'HEAD'], ['--no-relative']],
  ['status.showUntrackedFiles', 'no', ['status', '--porcelain=v2', '-z'], ['--untracked-files=all']],
];
fs.writeFileSync(path.join(repo, 'src', 'new.txt'), 'n\n');
out.outputShape = {};
for (const [k, v, args, fix] of shape) {
  const cwd = k === 'diff.relative' ? path.join(repo, 'src') : repo;
  const before = run(cwd, args).out;
  run(repo, ['config', k, v]);
  const after = run(cwd, args).out;
  const [sub, ...rest] = args; const fixed = run(cwd, [sub, ...fix, ...rest]).out;
  run(repo, ['config', '--unset', k]);
  out.outputShape[`${k}=${v}`] = { changed: before !== after, fixedByFlag: fixed === before, sample: JSON.stringify(after.slice(0, 60)) };
}

// 4 调用方环境变量劫持
const other = path.join(base, 'other'); fs.mkdirSync(other); run(other, ['init', '-q', '-b', 'main']);
const extdiff = tool('envextdiff');
out.envHijack = {
  GIT_DIR: run(repo, ['rev-parse', '--git-dir'], { ...ENV0, GIT_DIR: path.join(other, '.git') }).out.trim().startsWith(other),
  GIT_EXTERNAL_DIFF: (run(repo, ['diff', 'HEAD'], { ...ENV0, GIT_EXTERNAL_DIFF: extdiff }), fired().length > 0),
  GIT_EXTERNAL_DIFF_with_no_ext_diff: (run(repo, ['diff', '--no-ext-diff', 'HEAD'], { ...ENV0, GIT_EXTERNAL_DIFF: extdiff }), fired().length > 0),
  GIT_CONFIG_PARAMETERS: run(repo, ['config', '--get', 'x.y'], { ...ENV0, GIT_CONFIG_PARAMETERS: "'x.y'='injected'" }).out.trim(),
};

fs.rmSync(base, { recursive: true, force: true });
console.log(JSON.stringify(out, null, 1));

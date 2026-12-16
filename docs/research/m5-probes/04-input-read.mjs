// 读取项目文件的边界情况探测（macOS APFS）。用法：node 04-input-read.mjs
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'm5-input-')));
const root = path.join(base, 'root'); fs.mkdirSync(root);
const outside = path.join(base, 'outside'); fs.mkdirSync(outside);
fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
const out = {};
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex').slice(0, 12);
const within = (r, p) => { const rel = path.relative(r, p); return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel)); };
const err = (f) => { try { return f(); } catch (e) { return { error: e.code }; } };

// 1 符号链接逃逸：末级链接、中间目录链接、悬空链接
fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'leaf-link.txt'));
fs.symlinkSync(outside, path.join(root, 'dir-link'));
fs.symlinkSync(path.join(base, 'nope'), path.join(root, 'dangling'));
out.symlink = {
  readFileFollowsLeaf: err(() => fs.readFileSync(path.join(root, 'leaf-link.txt'), 'utf8')),
  readFileFollowsDir: err(() => fs.readFileSync(path.join(root, 'dir-link', 'secret.txt'), 'utf8')),
  lexicalWithinPassesDir: within(root, path.join(root, 'dir-link', 'secret.txt')),
  realpathWithinDir: within(root, fs.realpathSync(path.join(root, 'dir-link', 'secret.txt'))),
  oNofollowLeaf: err(() => { fs.closeSync(fs.openSync(path.join(root, 'leaf-link.txt'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)); return 'opened'; }),
  oNofollowIntermediate: err(() => { fs.closeSync(fs.openSync(path.join(root, 'dir-link', 'secret.txt'), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)); return 'opened'; }),
  dangling: { stat: err(() => fs.statSync(path.join(root, 'dangling')) && 'ok'), lstatIsLink: fs.lstatSync(path.join(root, 'dangling')).isSymbolicLink() },
  readdirKind: fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isSymbolicLink()).map((d) => d.name).sort(),
};
// 检查后替换（TOCTOU）：realpath 检查通过后把文件换成指向外部的链接；按 fd 读取后用 lstat 的 dev/ino 对比可发现
{
  const p = path.join(root, 'swap.txt'); fs.writeFileSync(p, 'inside');
  const checked = within(root, fs.realpathSync(p));
  fs.rmSync(p); fs.symlinkSync(path.join(outside, 'secret.txt'), p);
  const naive = fs.readFileSync(p, 'utf8');
  const guarded = err(() => { const fd = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); fs.closeSync(fd); return 'opened'; });
  out.toctouSwap = { checkPassed: checked, naiveReadGot: naive, oNofollowOpen: guarded };
}

// 2 读取途中被改写：边追加边读，读前读后 fstat 比较
{
  const p = path.join(root, 'growing.bin'); fs.writeFileSync(p, Buffer.alloc(8 << 20, 1));
  const fd = fs.openSync(p, 'r'); const s1 = fs.fstatSync(fd, { bigint: true });
  const half = Buffer.alloc(4 << 20); fs.readSync(fd, half, 0, half.length, 0);
  fs.appendFileSync(p, Buffer.alloc(1 << 20, 2)); // 读到一半时被追加
  fs.writeFileSync(p + '.tmp', 'x'); fs.renameSync(p + '.tmp', p); // 再被原子替换
  const rest = Buffer.alloc(8 << 20); const n = fs.readSync(fd, rest, 0, rest.length, 4 << 20);
  const s2 = fs.fstatSync(fd, { bigint: true }); fs.closeSync(fd);
  const s3 = fs.statSync(p, { bigint: true });
  out.mutationDuringRead = {
    fdSeesAppend: n === (5 << 20), fstatSizeChanged: s1.size !== s2.size, fstatMtimeChanged: s1.mtimeNs !== s2.mtimeNs,
    pathInoChangedAfterRename: s1.ino !== s3.ino,
  };
}

// 3 等长改写并恢复 mtime：size 与 mtime 都相同，只有 ctime 与内容摘要变化
{
  const p = path.join(root, 'same.txt'); fs.writeFileSync(p, 'AAAA');
  const ref = path.join(base, 'ref'); fs.writeFileSync(ref, ''); execFileSync('touch', ['-r', p, ref]);
  const a = fs.statSync(p, { bigint: true }); const h1 = sha(fs.readFileSync(p));
  await new Promise((r) => setTimeout(r, 20));
  fs.writeFileSync(p, 'BBBB'); execFileSync('touch', ['-r', ref, p]); // 用参照文件恢复纳秒 mtime
  const b = fs.statSync(p, { bigint: true }); const h2 = sha(fs.readFileSync(p));
  out.equalLengthRewrite = { sizeSame: a.size === b.size, mtimeMsSame: a.mtimeMs === b.mtimeMs, mtimeNsSame: a.mtimeNs === b.mtimeNs, ctimeChanged: a.ctimeNs !== b.ctimeNs, inoSame: a.ino === b.ino, hashChanged: h1 !== h2 };
}

// 4 大小写不敏感与 Unicode 规范化
{
  fs.writeFileSync(path.join(root, 'Foo.ts'), 'f');
  const nfc = 'café.ts', nfd = 'café.ts'; fs.writeFileSync(path.join(root, nfd), 'e');
  out.caseAndUnicode = {
    lowerOpens: err(() => fs.readFileSync(path.join(root, 'foo.ts'), 'utf8')),
    realpathJs: path.basename(fs.realpathSync(path.join(root, 'foo.ts'))),
    realpathNative: path.basename(fs.realpathSync.native(path.join(root, 'foo.ts'))),
    sameIno: fs.statSync(path.join(root, 'Foo.ts')).ino === fs.statSync(path.join(root, 'foo.ts')).ino,
    nfcOpensNfdFile: err(() => fs.readFileSync(path.join(root, nfc), 'utf8')),
    readdirReturnsStoredForm: fs.readdirSync(root).includes(nfd),
    realpathNativeNormalizes: fs.realpathSync.native(path.join(root, nfc)).endsWith(nfd),
    createBothCase: err(() => { fs.writeFileSync(path.join(root, 'foo.ts'), 'g'); return fs.readdirSync(root).filter((n) => n.toLowerCase() === 'foo.ts'); }),
  };
}

// 5 超大文件与特殊文件
{
  const big = path.join(base, 'big.bin'); fs.closeSync(fs.openSync(big, 'w')); fs.truncateSync(big, 2 ** 31 + 10); // 稀疏
  const t0 = Date.now();
  const r = await fsp.readFile(big).then(() => 'read', (e) => e.code);
  out.largeFile = { readFileResult: r, ms: Date.now() - t0 };
  fs.rmSync(big);
  const fifo = path.join(root, 'pipe'); execFileSync('mkfifo', [fifo]);
  const st = fs.lstatSync(fifo);
  const ac = new AbortController();
  const pending = fsp.readFile(fifo, { signal: ac.signal }).then(() => 'read', (e) => e.code ?? e.name);
  const timed = await Promise.race([pending, new Promise((res) => setTimeout(() => res('still-blocked-500ms'), 500))]);
  ac.abort(); // readFile 在 open 阶段阻塞时 abort 无效，需打开写端解除
  const w = fs.openSync(fifo, 'w'); fs.closeSync(w);
  const t1 = Date.now();
  const fd = fs.openSync(fifo, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  const nb = { openMs: Date.now() - t1, fstatIsFIFO: fs.fstatSync(fd).isFIFO() }; fs.closeSync(fd);
  out.fifo = { isFile: st.isFile(), isFIFO: st.isFIFO(), readFile: timed, afterUnblock: await pending, nonblockOpen: nb };
}

fs.rmSync(base, { recursive: true, force: true });
console.log(JSON.stringify(out, null, 1));

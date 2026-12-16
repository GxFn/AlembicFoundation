import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openInputRoot } from '@alembic/foundation-node/input';
import { afterAll, afterEach, describe, expect, test } from 'vitest';

const base = realpathSync(mkdtempSync(join(tmpdir(), 'alembic-input-')));
const outside = join(base, 'outside');
mkdirSync(outside);
writeFileSync(join(outside, 'secret.txt'), 'secret');
let roots = 0;

function fresh(files: Record<string, string> = {}) {
  const dir = join(base, `root-${++roots}`);
  mkdirSync(dir);
  for (const [name, content] of Object.entries(files)) {
    mkdirSync(join(dir, name, '..'), { recursive: true });
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

function fifo(path: string) {
  expect(spawnSync('mkfifo', [path]).status).toBe(0);
}

// 竞争只在模块的两步 IO 之间出现。测试在 node:fs/promises 上挂钩子（改默认导出对象，再同步到
// ESM 导出），让改动确定地发生在指定的一步之前，不靠并发碰运气。钩子只拦截本测试临时目录下的路径。
type Step = 'realpath' | 'lstat' | 'open' | 'readdir';
type AnyCall = (...args: unknown[]) => Promise<unknown>;
const fsp = createRequire(import.meta.url)('node:fs/promises') as Record<Step, AnyCall>;
const pristine = { realpath: fsp.realpath, lstat: fsp.lstat, open: fsp.open, readdir: fsp.readdir };
const steps = Object.keys(pristine) as Step[];
const calls: Step[] = [];

function hook(step: Step, wrapped: AnyCall) {
  fsp[step] = (...args) =>
    String(args[0]).startsWith(base) ? wrapped(...args) : pristine[step](...args);
  syncBuiltinESMExports();
}

function unhook() {
  for (const step of steps) {
    fsp[step] = pristine[step];
  }
  syncBuiltinESMExports();
}

// 模块下一次调用 step 之前执行 change。
function ahead(step: Step, change: () => void) {
  hook(step, (...args) => {
    fsp[step] = pristine[step];
    syncBuiltinESMExports();
    change();
    return pristine[step](...args);
  });
}

// 模块打开文件、取得 fstat 之后，读取内容之前执行 change。
function whileReading(change: () => void) {
  hook('open', async (...args) => {
    fsp.open = pristine.open;
    syncBuiltinESMExports();
    const handle = (await pristine.open(...args)) as FileHandle;
    const stat = handle.stat.bind(handle);
    handle.stat = (async (...options: Parameters<FileHandle['stat']>) => {
      const stats = await stat(...options);
      handle.stat = stat;
      change();
      return stats;
    }) as FileHandle['stat'];
    return handle;
  });
}

// 模块打开文件之后，该句柄的每次 fstat 都经 disguise 改写。模拟 inode 号被复用：ext4 会立刻
// 复用刚释放的号，同一路径上新建的文件拿到同一个 dev、ino。APFS 不复用，只能这样确定地复现。
function reused(disguise: (stats: BigIntStats) => Partial<BigIntStats>) {
  hook('open', async (...args) => {
    fsp.open = pristine.open;
    syncBuiltinESMExports();
    const handle = (await pristine.open(...args)) as FileHandle;
    const stat = handle.stat.bind(handle);
    handle.stat = (async (...options: Parameters<FileHandle['stat']>) => {
      const stats = (await stat(...options)) as BigIntStats;
      return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, disguise(stats));
    }) as FileHandle['stat'];
    return handle;
  });
}

// 记录模块访问了哪些函数。
function record() {
  for (const step of steps) {
    hook(step, (...args) => {
      calls.push(step);
      return pristine[step](...args);
    });
  }
}

const sha256 = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
const directory = (names: [string, string][]) => ({
  kind: 'directory',
  entries: names.map(([name, kind]) => ({ name, kind })),
  undecodable: [],
});

afterEach(() => {
  unhook();
  calls.length = 0;
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('input', () => {
  test('INPUT-1 路径只能是 POSIX 相对路径，空串表示根，否则抛 TypeError', async () => {
    const root = await openInputRoot(fresh({ 'a/b.txt': 'b' }));
    const bad = [
      '.',
      '..',
      'a/./b.txt',
      'a/../a/b.txt',
      '../x',
      'a//b.txt',
      '/abs',
      'a/',
      'a\\b',
      'C:x',
      'c:/x',
    ];
    for (const path of bad) {
      await expect(root.readFile(path, { maxBytes: 10 }), path).rejects.toThrow(TypeError);
      await expect(root.listDirectory(path), path).rejects.toThrow(TypeError);
      await expect(root.stat(path), path).rejects.toThrow(TypeError);
    }
    expect(await root.listDirectory('')).toEqual(directory([['a', 'directory']]));
    expect(await root.readFile('a/b.txt', { maxBytes: 10 })).toMatchObject({
      kind: 'file',
      size: 1,
    });
  });

  test('INPUT-2 真实路径在根外得到 outside-root 且不读取内容，根内的符号链接照常跟随', async () => {
    const dir = fresh({ 'real.txt': 'inside', 'sub/x.txt': 'x' });
    symlinkSync(join(outside, 'secret.txt'), join(dir, 'leaf-link.txt'));
    symlinkSync(outside, join(dir, 'dir-link'));
    symlinkSync('real.txt', join(dir, 'alias.txt'));
    symlinkSync('sub', join(dir, 'sub-link'));
    symlinkSync(join(base, 'nothing'), join(dir, 'dangling'));
    // 名字以根的路径开头的兄弟目录同样在根外。
    mkdirSync(`${dir}c`);
    writeFileSync(join(`${dir}c`, 'secret.txt'), 'sibling');
    symlinkSync(join(`${dir}c`, 'secret.txt'), join(dir, 'sibling-link'));
    // 根外的 FIFO：一旦被打开读取，调用就会阻塞。
    fifo(join(outside, 'pipe'));
    symlinkSync(join(outside, 'pipe'), join(dir, 'pipe-link'));
    const root = await openInputRoot(dir);
    const refused = { kind: 'refused', reason: 'outside-root' };
    expect(await root.readFile('leaf-link.txt', { maxBytes: 100 })).toEqual(refused);
    expect(await root.readFile('dir-link/secret.txt', { maxBytes: 100 })).toEqual(refused);
    expect(await root.readFile('sibling-link', { maxBytes: 100 })).toEqual(refused);
    expect(await root.readFile('pipe-link', { maxBytes: 100 })).toEqual(refused);
    expect(await root.listDirectory('dir-link')).toEqual(refused);
    expect(await root.stat('leaf-link.txt')).toEqual(refused);
    expect(await root.stat('sibling-link')).toEqual(refused);
    expect(await root.readFile('alias.txt', { maxBytes: 100 })).toMatchObject({
      kind: 'file',
      bytes: new TextEncoder().encode('inside'),
    });
    expect(await root.readFile('sub-link/x.txt', { maxBytes: 100 })).toMatchObject({
      kind: 'file',
    });
    expect(await root.listDirectory('sub-link')).toEqual(directory([['x.txt', 'file']]));
    expect(await root.readFile('dangling', { maxBytes: 100 })).toEqual({ kind: 'missing' });
    expect(await root.readFile('nope.txt', { maxBytes: 100 })).toEqual({ kind: 'missing' });
    expect(await root.readFile('real.txt/below', { maxBytes: 100 })).toEqual({ kind: 'missing' });
    expect(await root.stat('nope.txt')).toEqual({ kind: 'missing' });
    expect(root.path).toBe(dir);
    // 经符号链接打开的根按真实路径判断。
    symlinkSync(dir, `${dir}-link`);
    const linked = await openInputRoot(`${dir}-link`);
    expect(linked.path).toBe(dir);
    expect(await linked.readFile('real.txt', { maxBytes: 100 })).toMatchObject({ kind: 'file' });

    // 根是 / 时，其下的路径都在根内。
    const top = await openInputRoot('/');
    expect(top.path).toBe('/');
    const inTop = (path: string) => join(dir, path).slice(1);
    expect(await top.readFile(inTop('real.txt'), { maxBytes: 100 })).toMatchObject({
      kind: 'file',
    });
    expect(await top.stat(inTop('real.txt'))).toMatchObject({ kind: 'file', size: 6 });
    expect(await top.listDirectory(inTop('sub'))).toEqual(directory([['x.txt', 'file']]));
  });

  test('INPUT-3 名字在 NFC 规范化后与磁盘上逐码元相同才读取，大小写不同得到 name-mismatch', async () => {
    const nfd = 'cafe\u0301.ts';
    const nfc = 'caf\u00e9.ts';
    const dir = fresh({ 'Foo.ts': 'f', [nfd]: 'e', 'sub/Inner.ts': 'i' });
    symlinkSync('sub', join(dir, 'link'));
    const root = await openInputRoot(dir);
    // 区分大小写的文件系统上别名根本不存在，得到 missing。
    const mismatch = (alias: string) =>
      existsSync(join(dir, alias))
        ? { kind: 'refused', reason: 'name-mismatch' }
        : { kind: 'missing' };
    for (const alias of ['foo.ts', 'FOO.ts', 'SUB/Inner.ts', 'sub/inner.ts', 'link/inner.ts']) {
      expect(await root.readFile(alias, { maxBytes: 10 }), alias).toEqual(mismatch(alias));
      expect(await root.stat(alias), alias).toEqual(mismatch(alias));
    }
    expect(await root.listDirectory('SUB')).toEqual(mismatch('SUB'));
    for (const exact of ['Foo.ts', nfd, 'sub/Inner.ts', 'link/Inner.ts']) {
      expect(await root.readFile(exact, { maxBytes: 10 }), exact).toMatchObject({ kind: 'file' });
    }
    // 规范化不同视为同名（macOS 上 Git 以 NFC 报告磁盘上为 NFD 的名字）。
    // 规范化敏感的文件系统上 NFC 的名字根本不存在，得到 missing。
    const composed = existsSync(join(dir, nfc));
    expect(await root.readFile(nfc, { maxBytes: 10 })).toEqual(
      composed ? expect.objectContaining({ kind: 'file', size: 1 }) : { kind: 'missing' }
    );
    expect(await root.stat(nfc)).toEqual(
      composed ? { kind: 'file', size: 1, mode: expect.any(Number) } : { kind: 'missing' }
    );
    // 列出的是磁盘上的原名。
    const listed = await root.listDirectory('');
    expect(listed.kind === 'directory' && listed.entries.map((e) => e.name)).toContain(nfd);
  });

  test('INPUT-4 目录、FIFO 得到 not-file，调用不阻塞', async () => {
    const dir = fresh({ 'sub/x': 'x' });
    fifo(join(dir, 'pipe'));
    const root = await openInputRoot(dir);
    const notFile = { kind: 'refused', reason: 'not-file' };
    expect(await root.readFile('sub', { maxBytes: 10 })).toEqual(notFile);
    expect(await root.readFile('', { maxBytes: 10 })).toEqual(notFile);
    expect(await root.readFile('pipe', { maxBytes: 10 })).toEqual(notFile);
    expect(await root.stat('pipe')).toMatchObject({ kind: 'other' });
  });

  test('INPUT-5 文件大于 maxBytes 时得到 too-large，不读取内容；maxBytes 不合法以 RangeError 拒绝', async () => {
    const dir = fresh({ 'ten.txt': '0123456789', 'empty.txt': '' });
    // 2 GiB 以上的稀疏文件：读取内容会很慢甚至失败，too-large 必须在读取前得出。
    const fd = openSync(join(dir, 'huge.bin'), 'w');
    ftruncateSync(fd, 2 ** 31 + 10);
    closeSync(fd);
    const root = await openInputRoot(dir);
    expect(await root.readFile('ten.txt', { maxBytes: 9 })).toEqual({
      kind: 'refused',
      reason: 'too-large',
    });
    expect(await root.readFile('ten.txt', { maxBytes: 10 })).toMatchObject({
      kind: 'file',
      size: 10,
    });
    expect(await root.readFile('huge.bin', { maxBytes: 1 << 20 })).toEqual({
      kind: 'refused',
      reason: 'too-large',
    });
    expect(await root.readFile('empty.txt', { maxBytes: 0 })).toMatchObject({
      kind: 'file',
      size: 0,
    });
    // 不合法的上限在访问文件系统之前拒绝，文件存不存在都一样。
    record();
    for (const maxBytes of [Number.POSITIVE_INFINITY, 1.5, -1, Number.NaN, 2 ** 53]) {
      for (const path of ['ten.txt', 'empty.txt', 'missing.txt']) {
        await expect(root.readFile(path, { maxBytes }), `${path} ${maxBytes}`).rejects.toThrow(
          RangeError
        );
      }
    }
    expect(calls).toEqual([]);
  });

  test('INPUT-6 读取途中文件被修改、替换、删除或截断时得到 changed，不自动重读', async () => {
    const dir = fresh({ 'f.txt': 'AAAA' });
    const root = await openInputRoot(dir);
    const file = join(dir, 'f.txt');
    const changed = { kind: 'changed' };
    const read = () => root.readFile('f.txt', { maxBytes: 100 });
    const reset = () => {
      rmSync(file, { force: true });
      writeFileSync(file, 'AAAA');
    };

    whileReading(() => appendFileSync(file, 'more'));
    expect(await read(), 'grow').toEqual(changed);

    // 等长改写后恢复纳秒修改时间，只有 ctime 和内容变化。
    reset();
    const reference = join(base, `ref-${roots}`);
    writeFileSync(reference, '');
    expect(spawnSync('touch', ['-r', file, reference]).status).toBe(0);
    whileReading(() => {
      writeFileSync(file, 'BBBB');
      spawnSync('touch', ['-r', reference, file]);
    });
    expect(await read(), 'same length').toEqual(changed);

    reset();
    whileReading(() => {
      writeFileSync(join(dir, 'swap.tmp'), 'BBBB');
      renameSync(join(dir, 'swap.tmp'), file);
    });
    expect(await read(), 'swap').toEqual(changed);

    reset();
    whileReading(() => rmSync(file));
    expect(await read(), 'gone').toEqual(changed);

    // 读到一半被截断：再也读不到数据，调用不能空转。
    reset();
    whileReading(() => truncateSync(file, 0));
    expect(await read(), 'truncated').toEqual(changed);

    // 不自动重读：下一次读取得到新内容。
    reset();
    whileReading(() => writeFileSync(file, 'CCCCCC'));
    expect(await read()).toEqual(changed);
    expect(await read()).toMatchObject({ kind: 'file', bytes: new TextEncoder().encode('CCCCCC') });
  });

  test('INPUT-6 定位之后、打开之前路径消失或被换掉，readFile 得到 changed，stat 与 listDirectory 得到 missing；最后一段被换成文件时 listDirectory 得到 not-directory', async () => {
    const dir = fresh({ 'f.txt': 'AAAA', 'other.txt': 'BBBB', 'd/x.txt': 'x' });
    const root = await openInputRoot(dir);
    const file = join(dir, 'f.txt');
    const changed = { kind: 'changed' };
    const read = () => root.readFile('f.txt', { maxBytes: 100 });
    const reset = () => {
      rmSync(file, { force: true });
      writeFileSync(file, 'AAAA');
    };
    const toLink = (target: string) => () => {
      symlinkSync(target, join(dir, 'tmp-link'));
      renameSync(join(dir, 'tmp-link'), file);
    };
    const remakeD = () => {
      rmSync(join(dir, 'd'), { recursive: true, force: true });
      mkdirSync(join(dir, 'd', 'sub'), { recursive: true });
      writeFileSync(join(dir, 'd', 'x.txt'), 'x');
    };
    const dToFile = () => {
      rmSync(join(dir, 'd'), { recursive: true });
      writeFileSync(join(dir, 'd'), 'now a file');
    };

    ahead('lstat', () => rmSync(file));
    expect(await read(), 'deleted before lstat').toEqual(changed);
    reset();
    ahead('open', () => rmSync(file));
    expect(await read(), 'deleted before open').toEqual(changed);
    reset();
    ahead('lstat', toLink('other.txt'));
    expect(await read(), 'link before lstat').toEqual(changed);
    // 末级被换成指向同一 inode 的符号链接：只有 O_NOFOLLOW 能发现。
    reset();
    ahead('open', () => {
      linkSync(file, join(dir, 'same.txt'));
      toLink('same.txt')();
    });
    expect(await read(), 'link to same inode before open').toEqual(changed);
    rmSync(join(dir, 'same.txt'));
    // 被换成 FIFO：打开不能阻塞。
    reset();
    ahead('open', () => {
      rmSync(file);
      fifo(file);
    });
    expect(await read(), 'fifo before open').toEqual(changed);
    // 被换成另一个普通文件：靠 dev、ino 发现。
    reset();
    ahead('open', () => {
      writeFileSync(join(dir, 'swap.tmp'), 'BBBB');
      renameSync(join(dir, 'swap.tmp'), file);
    });
    expect(await read(), 'other file before open').toEqual(changed);
    // 中间目录被换成普通文件。
    ahead('lstat', () => {
      rmSync(join(dir, 'd'), { recursive: true });
      writeFileSync(join(dir, 'd'), 'now a file');
    });
    expect(await root.readFile('d/x.txt', { maxBytes: 100 }), 'parent replaced').toEqual(changed);

    reset();
    ahead('lstat', () => rmSync(file));
    expect(await root.stat('f.txt')).toEqual({ kind: 'missing' });
    remakeD();
    ahead('readdir', () => rmSync(join(dir, 'd'), { recursive: true }));
    expect(await root.listDirectory('d')).toEqual({ kind: 'missing' });
    remakeD();
    ahead('readdir', dToFile);
    expect(await root.listDirectory('d')).toEqual({ kind: 'refused', reason: 'not-directory' });
    // 中间某段被换成文件：路径已不存在，不是“最后一段不是目录”。
    remakeD();
    ahead('readdir', dToFile);
    expect(await root.listDirectory('d/sub')).toEqual({ kind: 'missing' });
    remakeD();
    ahead('lstat', dToFile);
    expect(await root.stat('d/x.txt')).toEqual({ kind: 'missing' });
  });

  test('INPUT-6 定位途中路径消失得到 missing；途经的符号链接被换成普通文件时 readFile 得到 changed', async () => {
    const dir = fresh({ 'sub/x.txt': 'x', 'f.txt': 'f' });
    symlinkSync('sub', join(dir, 'link'));
    symlinkSync('f.txt', join(dir, 'alias.txt'));
    const root = await openInputRoot(dir);
    // 经过链接时要逐段核对名字；核对途中目录被删除。
    ahead('readdir', () => rmSync(join(dir, 'sub'), { recursive: true }));
    expect(await root.readFile('link/x.txt', { maxBytes: 10 })).toEqual({ kind: 'missing' });

    // macOS 的 realpath 先 lstat 再 readlink，两步之间符号链接被换成普通文件时报 EINVAL
    // （design/runtime.md 第 4 节）。这一步在 realpath 内部，钩子做同样的替换并给出同样的错误。
    hook('realpath', async (...args) => {
      unhook();
      rmSync(join(dir, 'alias.txt'));
      writeFileSync(join(dir, 'alias.txt'), 'now a file');
      throw Object.assign(new Error(`EINVAL: invalid argument, realpath '${args[0]}'`), {
        code: 'EINVAL',
        syscall: 'realpath',
      });
    });
    expect(await root.readFile('alias.txt', { maxBytes: 100 })).toEqual({ kind: 'changed' });
  });

  test('INPUT-6 打开后与打开前的 dev、ino 相同，但不是普通文件或 ctime 不同，得到 changed', async () => {
    const root = await openInputRoot(fresh({ 'f.txt': 'content' }));
    // Linux CI 上实测：f.txt 被删后，同一路径上新建的 FIFO 拿到同一个 inode 号，大小为 0。
    reused((stats) => ({ mode: (stats.mode & ~0o170000n) | 0o010000n, size: 0n }));
    expect(await root.readFile('f.txt', { maxBytes: 100 })).toEqual({ kind: 'changed' });
    // 同一个号被另一个普通文件复用：类型相同，ctime 不同。
    reused((stats) => ({ ctimeNs: stats.ctimeNs + 1_000_000_000n }));
    expect(await root.readFile('f.txt', { maxBytes: 100 })).toEqual({ kind: 'changed' });
    expect(await root.readFile('f.txt', { maxBytes: 100 })).toMatchObject({
      kind: 'file',
      size: 7,
    });
  });

  test('INPUT-7 digest 是原始字节的 sha256，bytes 独占缓冲区', async () => {
    const dir = fresh();
    const bytes = new Uint8Array([0, 0xff, 0xfe, 10, 0x80, 65]);
    writeFileSync(join(dir, 'bin'), bytes);
    chmodSync(join(dir, 'bin'), 0o640);
    const root = await openInputRoot(dir);
    const read = await root.readFile('bin', { maxBytes: 100 });
    expect(read).toEqual({
      kind: 'file',
      bytes,
      digest: sha256(bytes),
      size: 6,
      mode: 0o640,
    });
    // 不来自 Buffer 池：结构化克隆不会带出进程里的其他数据。
    expect(read.kind === 'file' && read.bytes.buffer.byteLength).toBe(6);
    expect(await root.stat('bin')).toEqual({ kind: 'file', size: 6, mode: 0o640 });
  });

  test('INPUT-8 目录条目按 UTF-16 码元排序；不存在得到 missing，不是目录得到 not-directory', async () => {
    const names = ['b', 'B2', 'a', 'é', 'Z', '_x', '10', '9', 'ä', '😀', 'ｚ', 'ﬀ'];
    const dir = fresh(Object.fromEntries(names.map((n) => [n, n])));
    mkdirSync(join(dir, 'dir'));
    symlinkSync('a', join(dir, 'link'));
    fifo(join(dir, 'pipe'));
    const root = await openInputRoot(dir);
    const listed = await root.listDirectory('');
    if (listed.kind !== 'directory') {
      throw new Error(`not a directory: ${listed.kind}`);
    }
    const all = [...names, 'dir', 'link', 'pipe'];
    const units = [...all].sort();
    expect(listed.entries.map((e) => e.name)).toEqual(units);
    expect(units).not.toEqual([...all].sort((x, y) => x.localeCompare(y)));
    expect(listed.entries.filter((e) => e.kind !== 'file')).toEqual([
      { name: 'dir', kind: 'directory' },
      { name: 'link', kind: 'symlink' },
      { name: 'pipe', kind: 'other' },
    ]);
    expect(listed.undecodable).toEqual([]);
    expect(await root.listDirectory('missing')).toEqual({ kind: 'missing' });
    expect(await root.listDirectory('a')).toEqual({ kind: 'refused', reason: 'not-directory' });
    expect(await root.stat('missing')).toEqual({ kind: 'missing' });
  });

  test('INPUT-8 路径中间某一段存在但不是目录时三个方法都得到 missing，not-directory 只用于最后一段', async () => {
    const dir = fresh({ 'f.txt': 'f', 'd/x.txt': 'x' });
    symlinkSync('f.txt', join(dir, 'link'));
    const root = await openInputRoot(dir);
    const missing = { kind: 'missing' };
    for (const path of ['f.txt/x', 'f.txt/x/y', 'link/x', 'd/x.txt/y']) {
      expect(await root.readFile(path, { maxBytes: 10 }), path).toEqual(missing);
      expect(await root.stat(path), path).toEqual(missing);
      expect(await root.listDirectory(path), path).toEqual(missing);
    }
    const notDirectory = { kind: 'refused', reason: 'not-directory' };
    expect(await root.listDirectory('f.txt')).toEqual(notDirectory);
    expect(await root.listDirectory('link')).toEqual(notDirectory);
    expect(await root.listDirectory('d/x.txt')).toEqual(notDirectory);
    expect(await root.stat('f.txt')).toMatchObject({ kind: 'file' });
    expect(await root.readFile('d', { maxBytes: 10 })).toEqual({
      kind: 'refused',
      reason: 'not-file',
    });
  });

  // macOS 的 APFS 不允许创建名字不是 UTF-8 的文件，这条只在 Linux 上运行。
  test.runIf(process.platform === 'linux')(
    'INPUT-8 名字不是合法 UTF-8 的条目原样放进 undecodable，各自独占缓冲区',
    async () => {
      const dir = fresh({ 'ok.txt': 'ok' });
      const bad = Buffer.from([0x62, 0x61, 0x64, 0xff, 0xfe, 0x2e, 0x74]);
      const worse = Buffer.from([0x61, 0xc0, 0xaf]);
      for (const name of [bad, worse]) {
        writeFileSync(Buffer.concat([Buffer.from(`${dir}/`), name]), 'x');
      }
      const root = await openInputRoot(dir);
      const listed = await root.listDirectory('');
      expect(listed).toEqual({
        kind: 'directory',
        entries: [{ name: 'ok.txt', kind: 'file' }],
        undecodable: [new Uint8Array(worse), new Uint8Array(bad)],
      });
      const raw = listed.kind === 'directory' ? listed.undecodable : [];
      expect(raw.map((r) => r.buffer.byteLength)).toEqual([worse.length, bad.length]);
    }
  );

  test('INPUT-9 上述结果之外的 IO 错误原样抛出，根不存在或不是目录时打开失败', async () => {
    const dir = fresh();
    symlinkSync('loop2', join(dir, 'loop1'));
    symlinkSync('loop1', join(dir, 'loop2'));
    const root = await openInputRoot(dir);
    await expect(root.readFile('loop1', { maxBytes: 10 })).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(root.stat('loop1')).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(root.listDirectory('loop1')).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(openInputRoot(join(base, 'no-root'))).rejects.toMatchObject({ code: 'ENOENT' });
    writeFileSync(join(dir, 'plain'), 'p');
    await expect(openInputRoot(join(dir, 'plain'))).rejects.toMatchObject({ code: 'ENOTDIR' });
    if (process.getuid?.() !== 0) {
      mkdirSync(join(dir, 'locked'));
      writeFileSync(join(dir, 'locked', 'x'), 'x');
      chmodSync(join(dir, 'locked'), 0);
      try {
        await expect(root.readFile('locked/x', { maxBytes: 10 })).rejects.toMatchObject({
          code: 'EACCES',
        });
      } finally {
        chmodSync(join(dir, 'locked'), 0o755);
      }
    }
  });

  test('INPUT-9 已取消时以 signal.reason 拒绝：开始时和每次 IO 之前检查，不再访问文件系统', async () => {
    const dir = fresh({ f: 'f', 'empty.txt': '', 'd/x': 'x' });
    const root = await openInputRoot(dir);
    const reason = new Error('stop');
    const aborted = AbortSignal.abort(reason);
    record();
    for (const path of ['f', 'empty.txt', 'missing.txt']) {
      await expect(root.readFile(path, { maxBytes: 10, signal: aborted }), path).rejects.toBe(
        reason
      );
    }
    await expect(root.listDirectory('', { signal: aborted })).rejects.toBe(reason);
    await expect(root.listDirectory('missing', { signal: aborted })).rejects.toBe(reason);
    expect(calls).toEqual([]);

    // 途中取消：取消之后的那一步不再执行。
    unhook();
    const late = new AbortController();
    let opened = false;
    hook('open', (...args) => {
      opened = true;
      return pristine.open(...args);
    });
    hook('lstat', (...args) => {
      late.abort(reason);
      return pristine.lstat(...args);
    });
    await expect(root.readFile('f', { maxBytes: 10, signal: late.signal })).rejects.toBe(reason);
    expect(opened).toBe(false);

    unhook();
    const reading = new AbortController();
    whileReading(() => reading.abort(reason));
    await expect(root.readFile('f', { maxBytes: 10, signal: reading.signal })).rejects.toBe(reason);

    unhook();
    const listing = new AbortController();
    let listed = false;
    hook('readdir', (...args) => {
      listed = true;
      return pristine.readdir(...args);
    });
    hook('realpath', (...args) => {
      listing.abort(reason);
      return pristine.realpath(...args);
    });
    await expect(root.listDirectory('d', { signal: listing.signal })).rejects.toBe(reason);
    expect(listed).toBe(false);
  });
});

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openInputRoot } from '@alembic/foundation-node/input';
import { afterAll, describe, expect, test } from 'vitest';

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

// 在模块打开文件之后、读取内容之前改动文件：模块在每次读取前检查 signal。
function during(change: () => void) {
  const signal = new AbortController().signal;
  let done = false;
  signal.throwIfAborted = () => {
    if (!done) {
      done = true;
      change();
    }
  };
  return signal;
}

const sha256 = (bytes: Uint8Array) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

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
    expect(await root.listDirectory('')).toEqual([{ name: 'a', kind: 'directory' }]);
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
    // 根外的 FIFO：一旦被打开读取，调用就会阻塞。
    fifo(join(outside, 'pipe'));
    symlinkSync(join(outside, 'pipe'), join(dir, 'pipe-link'));
    const root = await openInputRoot(dir);
    const refused = { kind: 'refused', reason: 'outside-root' };
    expect(await root.readFile('leaf-link.txt', { maxBytes: 100 })).toEqual(refused);
    expect(await root.readFile('dir-link/secret.txt', { maxBytes: 100 })).toEqual(refused);
    expect(await root.readFile('pipe-link', { maxBytes: 100 })).toEqual(refused);
    expect(await root.listDirectory('dir-link')).toBeNull();
    expect(await root.stat('leaf-link.txt')).toBeNull();
    expect(await root.readFile('alias.txt', { maxBytes: 100 })).toMatchObject({
      kind: 'file',
      bytes: new TextEncoder().encode('inside'),
    });
    expect(await root.readFile('sub-link/x.txt', { maxBytes: 100 })).toMatchObject({
      kind: 'file',
    });
    expect(await root.listDirectory('sub-link')).toEqual([{ name: 'x.txt', kind: 'file' }]);
    expect(await root.readFile('dangling', { maxBytes: 100 })).toEqual({ kind: 'missing' });
    expect(await root.readFile('nope.txt', { maxBytes: 100 })).toEqual({ kind: 'missing' });
    expect(await root.readFile('real.txt/below', { maxBytes: 100 })).toEqual({ kind: 'missing' });
    expect(root.path).toBe(dir);
  });

  test('INPUT-3 名字与磁盘上逐码元相同才读取，大小写或规范化不同得到 name-mismatch', async () => {
    const nfd = 'cafe\u0301.ts';
    const nfc = 'caf\u00e9.ts';
    const dir = fresh({ 'Foo.ts': 'f', [nfd]: 'e', 'sub/Inner.ts': 'i' });
    symlinkSync('sub', join(dir, 'link'));
    const root = await openInputRoot(dir);
    // 区分大小写或规范化的文件系统上别名根本不存在，得到 missing。
    const expected = (alias: string) =>
      existsSync(join(dir, alias))
        ? { kind: 'refused', reason: 'name-mismatch' }
        : { kind: 'missing' };
    for (const alias of [
      'foo.ts',
      'FOO.ts',
      nfc,
      'SUB/Inner.ts',
      'sub/inner.ts',
      'link/inner.ts',
    ]) {
      expect(await root.readFile(alias, { maxBytes: 10 }), alias).toEqual(expected(alias));
      expect(await root.stat(alias), alias).toBeNull();
    }
    expect(await root.listDirectory('SUB')).toBeNull();
    for (const exact of ['Foo.ts', nfd, 'sub/Inner.ts', 'link/Inner.ts']) {
      expect(await root.readFile(exact, { maxBytes: 10 }), exact).toMatchObject({ kind: 'file' });
    }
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

  test('INPUT-5 文件大于 maxBytes 时得到 too-large，不读取内容', async () => {
    const dir = fresh({ 'ten.txt': '0123456789' });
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
  });

  test('INPUT-6 读取途中文件被修改或替换时得到 changed', async () => {
    const dir = fresh({ 'grow.txt': 'AAAA', 'same.txt': 'AAAA', 'swap.txt': 'AAAA' });
    const root = await openInputRoot(dir);
    const changed = { kind: 'changed' };

    const grow = during(() => appendFileSync(join(dir, 'grow.txt'), 'more'));
    expect(await root.readFile('grow.txt', { maxBytes: 100, signal: grow })).toEqual(changed);

    // 等长改写后恢复纳秒修改时间，只有 ctime 和内容变化。
    const reference = join(base, `ref-${roots}`);
    writeFileSync(reference, '');
    expect(spawnSync('touch', ['-r', join(dir, 'same.txt'), reference]).status).toBe(0);
    const same = during(() => {
      writeFileSync(join(dir, 'same.txt'), 'BBBB');
      spawnSync('touch', ['-r', reference, join(dir, 'same.txt')]);
    });
    expect(await root.readFile('same.txt', { maxBytes: 100, signal: same })).toEqual(changed);

    const swap = during(() => {
      writeFileSync(join(dir, 'swap.tmp'), 'BBBB');
      renameSync(join(dir, 'swap.tmp'), join(dir, 'swap.txt'));
    });
    expect(await root.readFile('swap.txt', { maxBytes: 100, signal: swap })).toEqual(changed);

    const gone = during(() => rmSync(join(dir, 'grow.txt')));
    expect(await root.readFile('grow.txt', { maxBytes: 100, signal: gone })).toEqual(changed);

    // 不自动重读：下一次读取得到新内容。
    expect(await root.readFile('swap.txt', { maxBytes: 100 })).toMatchObject({ kind: 'file' });
  });

  test('INPUT-7 digest 是原始字节的 sha256', async () => {
    const dir = fresh();
    const bytes = new Uint8Array([0, 0xff, 0xfe, 10, 0x80, 65]);
    writeFileSync(join(dir, 'bin'), bytes);
    chmodSync(join(dir, 'bin'), 0o640);
    const root = await openInputRoot(dir);
    expect(await root.readFile('bin', { maxBytes: 100 })).toEqual({
      kind: 'file',
      bytes,
      digest: sha256(bytes),
      size: 6,
      mode: 0o640,
    });
    expect(await root.stat('bin')).toEqual({ kind: 'file', size: 6, mode: 0o640 });
  });

  test('INPUT-8 目录条目按 utf-16 码元排序，目录不存在时返回 null', async () => {
    const names = ['b', 'B2', 'a', 'é', 'Z', '_x', '10', '9', 'ä', '😀', 'ｚ', 'ﬀ'];
    const dir = fresh(Object.fromEntries(names.map((n) => [n, n])));
    mkdirSync(join(dir, 'dir'));
    symlinkSync('a', join(dir, 'link'));
    fifo(join(dir, 'pipe'));
    const root = await openInputRoot(dir);
    const listed = await root.listDirectory('');
    const all = [...names, 'dir', 'link', 'pipe'];
    const units = [...all].sort();
    expect(listed!.map((e) => e.name)).toEqual(units);
    expect(units).not.toEqual([...all].sort((x, y) => x.localeCompare(y)));
    expect(listed!.filter((e) => e.kind !== 'file')).toEqual([
      { name: 'dir', kind: 'directory' },
      { name: 'link', kind: 'symlink' },
      { name: 'pipe', kind: 'other' },
    ]);
    expect(await root.listDirectory('missing')).toBeNull();
    expect(await root.listDirectory('a')).toBeNull();
    expect(await root.stat('missing')).toBeNull();
  });

  test('INPUT-9 上述结果之外的 IO 错误原样抛出', async () => {
    const dir = fresh();
    symlinkSync('loop2', join(dir, 'loop1'));
    symlinkSync('loop1', join(dir, 'loop2'));
    const root = await openInputRoot(dir);
    await expect(root.readFile('loop1', { maxBytes: 10 })).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(root.stat('loop1')).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(root.listDirectory('loop1')).rejects.toMatchObject({ code: 'ELOOP' });
    await expect(openInputRoot(join(base, 'no-root'))).rejects.toMatchObject({ code: 'ENOENT' });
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
    // 取消原样抛出 signal.reason。
    writeFileSync(join(dir, 'f'), 'f');
    const reason = new Error('stop');
    const signal = AbortSignal.abort(reason);
    await expect(root.readFile('f', { maxBytes: 10, signal })).rejects.toBe(reason);
    await expect(root.listDirectory('', { signal })).rejects.toBe(reason);
  });
});

import { createHash } from 'node:crypto';
import { constants, lstat, open, opendir, readdir, realpath } from 'node:fs/promises';

export type ReadOutcome =
  | { kind: 'file'; bytes: Uint8Array; digest: `sha256:${string}`; size: number; mode: number }
  | { kind: 'missing' }
  | { kind: 'refused'; reason: 'outside-root' | 'not-file' | 'too-large' | 'name-mismatch' }
  | { kind: 'changed' };
export type EntryKind = 'file' | 'directory' | 'symlink' | 'other';
export type ListOutcome =
  | { kind: 'directory'; entries: { name: string; kind: EntryKind }[]; undecodable: Uint8Array[] }
  | { kind: 'missing' }
  | { kind: 'refused'; reason: 'outside-root' | 'name-mismatch' | 'not-directory' };
export type StatOutcome =
  | { kind: EntryKind; size: number; mode: number }
  | { kind: 'missing' }
  | { kind: 'refused'; reason: 'outside-root' | 'name-mismatch' };
export interface InputRoot {
  readonly path: string;
  readFile(
    relativePath: string,
    options: { maxBytes: number; signal?: AbortSignal }
  ): Promise<ReadOutcome>;
  listDirectory(relativePath: string, options?: { signal?: AbortSignal }): Promise<ListOutcome>;
  stat(relativePath: string): Promise<StatOutcome>;
}

type Refusal = { kind: 'missing' } | { kind: 'refused'; reason: 'outside-root' | 'name-mismatch' };
type Io = <T, R = never>(start: () => Promise<T>, outcomes?: Record<string, R>) => Promise<T | R>;

type Typed = Record<'isFile' | 'isDirectory' | 'isSymbolicLink', () => boolean>;
const kindOf = (e: Typed): EntryKind =>
  e.isFile() ? 'file' : e.isDirectory() ? 'directory' : e.isSymbolicLink() ? 'symlink' : 'other';

const absent = () => ({ ENOENT: { kind: 'missing' }, ENOTDIR: { kind: 'missing' } }) as const;

// 每步 IO 都经由这里执行。INPUT-9：先检查取消，已取消就不再访问文件系统。
const stepper =
  (signal?: AbortSignal): Io =>
  async (start, outcomes = {}) => {
    signal?.throwIfAborted();
    try {
      return await start();
    } catch (error) {
      // INPUT-6、INPUT-9：列出的错误码得到对应的结果，其余 IO 错误原样抛出。
      const outcome = outcomes[String((error as NodeJS.ErrnoException).code)];
      if (outcome === undefined) {
        throw error;
      }
      return outcome;
    }
  };

// INPUT-1：路径是程序给出的，不合法属于编程错误。
function check(relativePath: string) {
  const parts = relativePath.split('/');
  if (
    relativePath !== '' &&
    (/^[A-Za-z]:/.test(relativePath) ||
      parts.some((p) => p === '' || p === '.' || p === '..' || p.includes('\\')))
  ) {
    throw new TypeError(`invalid relative path: ${JSON.stringify(relativePath)}`);
  }
}

async function readAt(real: string, maxBytes: number, io: Io): Promise<ReadOutcome> {
  // INPUT-6：定位之后路径消失、末级被换成链接或中间目录被换掉，都属于读取途中被改动。
  const vanished = { ENOENT: 'changed', ENOTDIR: 'changed', ELOOP: 'changed' } as const;
  const before = await io(() => lstat(real, { bigint: true }), vanished);
  // 定位给出的是真实路径，末级此时是符号链接说明已被换掉。
  if (before === 'changed' || before.isSymbolicLink()) {
    return { kind: 'changed' };
  }
  // INPUT-4：先按类型拒绝，不打开 FIFO 和设备。
  if (!before.isFile()) {
    return { kind: 'refused', reason: 'not-file' };
  }
  // O_NOFOLLOW 挡住检查后被换成链接的末级，O_NONBLOCK 挡住被换成 FIFO 时的阻塞。
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const handle = await io(() => open(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK), vanished);
  if (handle === 'changed') {
    return { kind: 'changed' };
  }
  try {
    const opened = await io(() => handle.stat({ bigint: true }));
    // INPUT-6：只比 dev、ino 不够。ext4 会立刻复用刚释放的 inode 号，同一路径上新建的 FIFO 或
    // 普通文件可能拿到同一个号；前者不再是普通文件，后者的 ctime 不同。
    const swapped = opened.dev !== before.dev || opened.ino !== before.ino;
    if (swapped || !opened.isFile() || opened.ctimeNs !== before.ctimeNs) {
      return { kind: 'changed' };
    }
    if (opened.size > BigInt(maxBytes)) {
      return { kind: 'refused', reason: 'too-large' };
    }
    const size = Number(opened.size);
    // INPUT-7：恰好大小的独立缓冲区，不来自 Buffer 池。
    const bytes = new Uint8Array(size);
    for (let total = 0; total < size; ) {
      const { bytesRead } = await io(() => handle.read(bytes, total, size - total, total));
      // 不到 fstat 给出的大小就读到了末尾：读取途中被截断。
      if (bytesRead === 0) {
        return { kind: 'changed' };
      }
      total += bytesRead;
    }
    const after = await io(() => handle.stat({ bigint: true }));
    // INPUT-6：等长改写、删除或被替换（链接数变化）都会改变 ctime。Linux 的时间粒度较粗，
    // 同一时间刻内的写入不改变 ctime，长度变化仍由 size 发现。
    if (after.size !== opened.size || after.ctimeNs !== opened.ctimeNs) {
      return { kind: 'changed' };
    }
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const;
    return { kind: 'file', bytes, digest, size, mode: Number(opened.mode) & 0o7777 };
  } finally {
    await handle.close();
  }
}

export async function openInputRoot(path: string): Promise<InputRoot> {
  const root = await realpath(path);
  // 根不存在或不是目录时以系统错误拒绝。
  await (await opendir(root)).close();
  // 根内路径的前缀。根是 / 时就是它本身。
  const base = root.endsWith('/') ? root : `${root}/`;

  async function locate<R = never>(
    relativePath: string,
    io: Io,
    replaced: Record<string, R> = {}
  ): Promise<{ real: string } | Refusal | R> {
    check(relativePath);
    const lexical = relativePath === '' ? root : base + relativePath;
    // INPUT-9：定位途中路径不存在得到 missing。
    const real = await io(() => realpath(lexical), { ...absent(), ...replaced });
    if (typeof real !== 'string') {
      return real;
    }
    // INPUT-2：按真实路径判断，根内的符号链接照常跟随。
    if (real !== root && !real.startsWith(base)) {
      return { kind: 'refused', reason: 'outside-root' };
    }
    // INPUT-3：真实路径与请求不同（根内的符号链接，或大小写、规范化别名）时，按字面路径逐段核对
    // 目录里存储的名字。readdir 跟随符号链接；规范化不同视为同名，大小写不同不算。
    let dir = base;
    for (const name of real === lexical ? [] : relativePath.split('/')) {
      const names = await io(() => readdir(dir), absent());
      if (!Array.isArray(names)) {
        return names;
      }
      if (!names.some((stored) => stored.normalize('NFC') === name.normalize('NFC'))) {
        return { kind: 'refused', reason: 'name-mismatch' };
      }
      dir = `${dir}${name}/`;
    }
    return { real };
  }

  return {
    path: root,

    async readFile(relativePath, { maxBytes, signal }) {
      // INPUT-5：上限不合法属于编程错误，在访问文件系统之前拒绝。
      if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
        throw new RangeError(`maxBytes must be a non-negative safe integer: ${maxBytes}`);
      }
      const io = stepper(signal);
      // INPUT-6：macOS 的 realpath 在途经的符号链接被并发换成普通文件时报 EINVAL，
      // 同属读取途中被替换（design/runtime.md 第 4 节）。
      const found = await locate(relativePath, io, { EINVAL: { kind: 'changed' } as const });
      return 'real' in found ? readAt(found.real, maxBytes, io) : found;
    },

    async listDirectory(relativePath, options = {}) {
      const io = stepper(options.signal);
      const found = await locate(relativePath, io);
      if (!('real' in found)) {
        return found;
      }
      // INPUT-6：定位之后目录消失得到 missing。
      const dirents = await io(
        () => readdir(found.real, { withFileTypes: true, encoding: 'buffer' }),
        { ENOENT: 'missing', ENOTDIR: 'not-directory' } as const
      );
      if (dirents === 'missing') {
        return { kind: 'missing' };
      }
      // INPUT-8：只有最后一段存在且不是目录才得到 not-directory；ENOTDIR 也可能来自定位之后
      // 被换成文件的中间某段，这时路径已不存在，得到 missing。
      if (dirents === 'not-directory') {
        const last = await io(() => lstat(found.real), absent());
        return 'kind' in last ? last : { kind: 'refused', reason: 'not-directory' };
      }
      const entries: { name: string; kind: EntryKind }[] = [];
      const undecodable: Uint8Array[] = [];
      for (const dirent of dirents) {
        // INPUT-8：名字按 UTF-8 严格解码，不能无损往返的原始名字复制进 undecodable。
        const name = dirent.name.toString('utf8');
        if (Buffer.from(name).equals(dirent.name)) {
          entries.push({ name, kind: kindOf(dirent) });
        } else {
          undecodable.push(new Uint8Array(dirent.name));
        }
      }
      // 默认的字符串比较就是按 UTF-16 码元，与区域设置无关；无法解码的名字按字节序排列（INPUT-8）。
      entries.sort((a, b) => (a.name < b.name ? -1 : 1));
      undecodable.sort(Buffer.compare);
      return { kind: 'directory', entries, undecodable };
    },

    async stat(relativePath) {
      const found = await locate(relativePath, stepper());
      if (!('real' in found)) {
        return found;
      }
      // INPUT-6：定位之后路径消失得到 missing。
      const stats = await stepper()(() => lstat(found.real), absent());
      return 'kind' in stats
        ? stats
        : { kind: kindOf(stats), size: stats.size, mode: stats.mode & 0o7777 };
    },
  };
}

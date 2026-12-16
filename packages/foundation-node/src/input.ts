import { createHash } from 'node:crypto';
import { constants, lstat, open, readdir, realpath } from 'node:fs/promises';

export type ReadOutcome =
  | { kind: 'file'; bytes: Uint8Array; digest: `sha256:${string}`; size: number; mode: number }
  | { kind: 'missing' }
  | { kind: 'refused'; reason: 'outside-root' | 'not-file' | 'too-large' | 'name-mismatch' }
  | { kind: 'changed' };
export type EntryKind = 'file' | 'directory' | 'symlink' | 'other';
export interface InputRoot {
  readonly path: string;
  readFile(
    relativePath: string,
    options: { maxBytes: number; signal?: AbortSignal }
  ): Promise<ReadOutcome>;
  listDirectory(
    relativePath: string,
    options?: { signal?: AbortSignal }
  ): Promise<{ name: string; kind: EntryKind }[] | null>;
  stat(relativePath: string): Promise<{ kind: EntryKind; size: number; mode: number } | null>;
}

type Located = { real: string } | { refused: 'missing' | 'outside-root' | 'name-mismatch' };

const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;

const kindOf = (entry: {
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}): EntryKind =>
  entry.isFile()
    ? 'file'
    : entry.isDirectory()
      ? 'directory'
      : entry.isSymbolicLink()
        ? 'symlink'
        : 'other';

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

// INPUT-3：真实路径与请求不同可能来自根内的符号链接，逐段核对目录里存储的名字。
async function sameNames(root: string, relativePath: string) {
  let dir = root;
  for (const name of relativePath.split('/')) {
    if (!(await readdir(dir)).includes(name)) {
      return false;
    }
    dir = await realpath(`${dir}/${name}`);
  }
  return true;
}

async function locate(root: string, relativePath: string): Promise<Located> {
  const lexical = relativePath === '' ? root : `${root}/${relativePath}`;
  let real: string;
  try {
    real = await realpath(lexical);
  } catch (error) {
    // INPUT-9：只有不存在才是 missing，其余 IO 错误原样抛出。
    if (errno(error) === 'ENOENT' || errno(error) === 'ENOTDIR') {
      return { refused: 'missing' };
    }
    throw error;
  }
  // INPUT-2：按真实路径判断，根内的符号链接照常跟随。
  if (real !== root && !real.startsWith(`${root}/`)) {
    return { refused: 'outside-root' };
  }
  if (real !== lexical && !(await sameNames(root, relativePath))) {
    return { refused: 'name-mismatch' };
  }
  return { real };
}

async function readAt(real: string, maxBytes: number, signal?: AbortSignal): Promise<ReadOutcome> {
  const before = await lstat(real, { bigint: true });
  // INPUT-4：先按类型拒绝，不打开 FIFO 和设备。
  if (!before.isFile()) {
    return { kind: 'refused', reason: 'not-file' };
  }
  // O_NOFOLLOW 挡住检查后被换成链接的末级，O_NONBLOCK 挡住被换成 FIFO 时的阻塞。
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = constants;
  const handle = await open(real, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const opened = await handle.stat({ bigint: true });
    if (opened.dev !== before.dev || opened.ino !== before.ino) {
      return { kind: 'changed' };
    }
    if (opened.size > BigInt(maxBytes)) {
      return { kind: 'refused', reason: 'too-large' };
    }
    const size = Number(opened.size);
    const buffer = Buffer.alloc(size);
    let total = 0;
    while (total < size) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, total, size - total, total);
      if (bytesRead === 0) {
        break;
      }
      total += bytesRead;
    }
    const after = await handle.stat({ bigint: true });
    // INPUT-6：变长变短改变 size；等长改写、删除或被替换（链接数变化）都会改变 ctime。
    if (
      after.size !== opened.size ||
      after.mtimeNs !== opened.mtimeNs ||
      after.ctimeNs !== opened.ctimeNs
    ) {
      return { kind: 'changed' };
    }
    const bytes = new Uint8Array(buffer.buffer, buffer.byteOffset, size);
    const digest = `sha256:${createHash('sha256').update(bytes).digest('hex')}` as const;
    return { kind: 'file', bytes, digest, size, mode: Number(opened.mode) & 0o7777 };
  } finally {
    await handle.close();
  }
}

export async function openInputRoot(path: string): Promise<InputRoot> {
  const root = await realpath(path);
  return {
    path: root,

    async readFile(relativePath, { maxBytes, signal }) {
      check(relativePath);
      const found = await locate(root, relativePath);
      if ('real' in found) {
        return readAt(found.real, maxBytes, signal);
      }
      return found.refused === 'missing'
        ? { kind: 'missing' }
        : { kind: 'refused', reason: found.refused };
    },

    async listDirectory(relativePath, options = {}) {
      check(relativePath);
      options.signal?.throwIfAborted();
      const found = await locate(root, relativePath);
      if (!('real' in found)) {
        return null;
      }
      let entries: { name: string; kind: EntryKind }[];
      try {
        const dirents = await readdir(found.real, { withFileTypes: true });
        entries = dirents.map((d) => ({ name: d.name, kind: kindOf(d) }));
      } catch (error) {
        // INPUT-8：不是目录与目录不存在相同，返回 null；其余错误原样抛出。
        if (errno(error) === 'ENOTDIR') {
          return null;
        }
        throw error;
      }
      // 默认的字符串比较就是按 UTF-16 码元，与区域设置无关。
      return entries.sort((a, b) => (a.name < b.name ? -1 : 1));
    },

    async stat(relativePath) {
      check(relativePath);
      const found = await locate(root, relativePath);
      if (!('real' in found)) {
        return null;
      }
      const stats = await lstat(found.real);
      return { kind: kindOf(stats), size: stats.size, mode: stats.mode & 0o7777 };
    },
  };
}

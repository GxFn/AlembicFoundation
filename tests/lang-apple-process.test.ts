// lang-apple 的读取程序（架构 5.17“lang-apple 的约定”中的“进程”，含 LANG-8、LANG-9）：取消、关闭与崩溃时
// 都先结束读取程序、等它退出再兑现或拒绝；宿主退出后读取程序自行退出。标题中的 LANG-8 只留给契约套件，
// tests/scripts.test.ts 用它确认套件中的标题被计入。
// 测试用 diagnostics_channel 截住读取程序的 ChildProcess，并可用 SIGSTOP 让它停住：不被结束就永远不会退出；
// 也可以在它输出到某处时替换索引文件（LANG-7 读取途中被替换）。
import { type ChildProcess, spawn } from 'node:child_process';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { once } from 'node:events';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isFault } from '@alembic/foundation/fault';
import type { AnalysisInput, AnalysisResult, Toolchain } from '@alembic/foundation/language';
import { type AppleVariant, createAppleAdapter, probe } from '@alembic/lang-apple';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { buildIndex, DEVICE, onMacOS, pad, STORE } from './lang-apple-index.ts';
import { digestsOf } from './language-contract.ts';

// 截住下一个创建的子进程。通知在创建时同步发出，此时还没有进程号；onCreate 在通知中同步执行。
function nextChild(onCreate = () => {}) {
  return new Promise<ChildProcess>((resolve) => {
    const listener = (message: unknown) => {
      unsubscribe('child_process', listener);
      onCreate();
      const child = (message as { process: ChildProcess }).process;
      queueMicrotask(() => resolve(child));
    };
    subscribe('child_process', listener);
  });
}

// 下一个读取程序的输出中出现 marker 时，把 path 换成内容相同的新文件。宿主从这个输出块返回之前不再读
// 管道，读取程序最多再写满管道与自己的缓冲就停住；marker 之后的输出远多于此时，换文件必然发生在读取
// 程序核对该文件之前。宿主先开始读输出，这里的 data 监听才挂上，不会抢走输出。
async function replaceAt(marker: string, path: () => string) {
  const child = await nextChild();
  await once(child, 'spawn');
  const stdout = child.stdout as NonNullable<ChildProcess['stdout']>;
  const check = (chunk: string) => {
    if (chunk.includes(marker)) {
      stdout.off('data', check);
      const target = path();
      copyFileSync(target, `${target}.copy`);
      renameSync(`${target}.copy`, target);
    }
  };
  stdout.on('data', check);
}

// 超过时限时拒绝，避免读取程序没被结束时测试一直等下去。
function within<T>(work: Promise<T>, ms = 10_000) {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`not settled within ${ms} ms`)), ms);
  });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

const ended = (child: ChildProcess) => child.exitCode !== null || child.signalCode !== null;
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

if (onMacOS()) {
  describe('lang-apple 的读取程序', () => {
    const work = mkdtempSync(join(tmpdir(), 'alembic-apple-process-'));
    const root = join(work, 'project');
    let toolchain: Toolchain;
    const stopped: ChildProcess[] = [];
    const input = (patch: Partial<AnalysisInput<AppleVariant>> = {}) => ({
      root,
      files: digestsOf(root, ['home']),
      readRoots: [join(root, 'home')],
      variant: { indexStore: join(root, STORE), ...DEVICE },
      toolchain,
      privateDir: work,
      signal: AbortSignal.timeout(60_000),
      ...patch,
    });
    // 让下一个读取程序一出现就停住。
    const stopNext = async () => {
      const child = await nextChild();
      process.kill(child.pid as number, 'SIGSTOP');
      stopped.push(child);
      return child;
    };

    beforeAll(async () => {
      mkdirSync(join(root, 'A'), { recursive: true });
      writeFileSync(join(root, 'A/A.swift'), 'func a() -> Int { 1 }\nfunc b() -> Int { a() }\n');
      writeFileSync(join(root, 'A/B.m'), 'int b(void) { return 1; }\n');
      buildIndex(root, work, [
        { module: 'A', variants: ['device'], swift: ['A/A.swift'], clang: [{ file: 'A/B.m' }] },
      ]);
      const found = await probe({
        root,
        allow: ['read'],
        env: {},
        signal: AbortSignal.timeout(60_000),
      });
      toolchain = found.toolchains[0] as Toolchain;
    }, 60_000);
    afterAll(() => {
      // 实现有误时停住的读取程序不会被结束，这里替它收尾。
      for (const child of stopped) {
        child.kill('SIGKILL');
      }
      rmSync(work, { recursive: true, force: true });
    });

    test('5.17 进程：读取程序运行时取消，以 SIGKILL 结束它，等它退出后以 signal.reason 拒绝', async () => {
      const adapter = createAppleAdapter();
      const control = new AbortController();
      const reason = new Error('stop');
      const reader = stopNext();
      const pending = adapter.analyze(input({ signal: control.signal }));
      const child = await reader;
      control.abort(reason);
      await expect(within(pending)).rejects.toBe(reason);
      expect(child.signalCode).toBe('SIGKILL');
      await adapter.close();
    });

    test('LANG-9 读取程序运行时 close()：结束它，兑现时它已经退出，在途的分析得到 CLOSED', async () => {
      const adapter = createAppleAdapter();
      const reader = stopNext();
      const pending = adapter.analyze(input());
      const child = await reader;
      await within(adapter.close());
      expect(child.signalCode).toBe('SIGKILL');
      await expect(pending).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
    });

    test('LANG-9 同时取消与关闭时以 signal.reason 拒绝；已关闭又已取消时也是 signal.reason', async () => {
      const adapter = createAppleAdapter();
      const control = new AbortController();
      const reason = new Error('both');
      const reader = stopNext();
      const pending = adapter.analyze(input({ signal: control.signal }));
      const child = await reader;
      control.abort(reason);
      const closing = adapter.close();
      await expect(within(pending)).rejects.toBe(reason);
      await within(closing);
      expect(ended(child)).toBe(true);
      await expect(adapter.analyze(input({ signal: AbortSignal.abort(reason) }))).rejects.toBe(
        reason
      );
    });

    test('LANG-9 在创建读取程序的同时取消或关闭：立即结束它', async () => {
      const control = new AbortController();
      const reason = new Error('at spawn');
      const adapter = createAppleAdapter();
      const reader = nextChild(() => control.abort(reason));
      const pending = adapter.analyze(input({ signal: control.signal }));
      const child = await reader;
      await expect(within(pending)).rejects.toBe(reason);
      expect(child.signalCode).toBe('SIGKILL');
      const other = createAppleAdapter();
      const closing: Promise<void>[] = [];
      const next = nextChild(() => closing.push(other.close()));
      const closed = other.analyze(input());
      const second = await next;
      await within(closing[0] as Promise<void>);
      expect(second.signalCode).toBe('SIGKILL');
      await expect(closed).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
      await adapter.close();
    });

    test('5.17 进程：解析读取程序的输出出错时，也先结束读取程序、等它退出再拒绝', async () => {
      const adapter = createAppleAdapter();
      const broken = new SyntaxError('broken line');
      const parse = JSON.parse;
      // 读取程序输出的第一行解析出错（模拟输出损坏）；此时读取程序还在等宿主写入记录名。
      const spy = vi.spyOn(JSON, 'parse').mockImplementation((text: string, reviver) => {
        if (text.startsWith('["')) {
          throw broken;
        }
        return parse(text, reviver);
      });
      try {
        const reader = nextChild();
        const pending = adapter.analyze(input());
        const child = await reader;
        await expect(within(pending)).rejects.toBe(broken);
        expect(child.signalCode).toBe('SIGKILL');
      } finally {
        spy.mockRestore();
        await adapter.close();
      }
    });

    test('LANG-7 读取途中被替换的单元与记录不可用：输出它们的依赖与出现时被替换，文件记 index-stale', async () => {
      // 单元有约 1 MB 的依赖（root 之外的头文件，路径很长），记录有约 2 MB 的出现。
      const big = join(work, 'big');
      const headers = join(work, 'headers', 'h'.repeat(200), 'e'.repeat(200), 'a'.repeat(200));
      mkdirSync(headers, { recursive: true });
      mkdirSync(join(big, 'B'), { recursive: true });
      const name = `f${'n'.repeat(200)}`;
      const includes = Array.from({ length: 1500 }, (_, i) => {
        writeFileSync(join(headers, `h${i}.h`), '');
        return `#include "${join(headers, `h${i}.h`)}"\n`;
      });
      const calls = Array.from({ length: 2500 }, () => `  ${name}();\n`);
      writeFileSync(
        join(big, 'B/Big.m'),
        `${includes.join('')}void ${name}(void) {}\nvoid c${name}(void) {\n${calls.join('')}}\n`
      );
      buildIndex(big, work, [{ module: 'B', variants: ['device'], clang: [{ file: 'B/Big.m' }] }]);
      const store = join(big, STORE);
      const only = (dir: string) => readdirSync(dir).filter((n) => !n.startsWith('.'));
      const unit = () => join(store, 'v5/units', only(join(store, 'v5/units'))[0] as string);
      const record = () => {
        const records = join(store, 'v5/records');
        const bucket = join(records, only(records)[0] as string);
        return join(bucket, only(bucket)[0] as string);
      };
      const adapter = createAppleAdapter();
      const analyze = () =>
        adapter.analyze(
          input({
            root: big,
            files: digestsOf(big, ['home']),
            readRoots: [join(big, 'home')],
            variant: { indexStore: store, ...DEVICE },
          })
        );
      const gapOf = (r: AnalysisResult) => r.coverage.find((c) => c.path === 'B/Big.m')?.gap;
      expect(gapOf(await analyze())).toBeUndefined();
      for (const [marker, path] of [
        ['["D"', unit],
        ['["O"', record],
      ] as const) {
        const replaced = replaceAt(marker, path);
        const result = await within(analyze(), 60_000);
        await replaced;
        expect(gapOf(result), marker).toBe('index-stale');
      }
      expect(gapOf(await analyze())).toBeUndefined();
      await adapter.close();
    }, 120_000);

    test('LANG-9 不启动读取程序的路径也检查 signal 与关闭：工具链不符、root 不存在、probe', async () => {
      const reason = new Error('early');
      const other = { ...toolchain, version: `${toolchain.version}-other` };
      const adapter = createAppleAdapter();
      const control = new AbortController();
      const mismatch = adapter.analyze(input({ toolchain: other, signal: control.signal }));
      control.abort(reason);
      await expect(mismatch).rejects.toBe(reason);
      const closing = createAppleAdapter();
      const pending = closing.analyze(input({ toolchain: other }));
      const done = closing.close();
      await expect(pending).rejects.toSatisfy((e) => isFault(e, 'CLOSED'));
      await done;
      const missing = join(work, 'missing');
      const gone = new AbortController();
      const noRoot = adapter.analyze(
        input({
          root: missing,
          files: [],
          readRoots: [join(missing, 'home')],
          variant: { indexStore: join(missing, STORE), ...DEVICE },
          signal: gone.signal,
        })
      );
      gone.abort(reason);
      await expect(noRoot).rejects.toBe(reason);
      const probing = new AbortController();
      const probed = probe({ root, allow: ['read'], env: {}, signal: probing.signal });
      probing.abort(reason);
      await expect(probed).rejects.toBe(reason);
      await adapter.close();
    });

    test('LANG-10 probe 的读取程序异常退出时丢弃它的输出，missing 为 tool-failed', async () => {
      const reader = stopNext();
      const pending = probe({
        root,
        allow: ['read', 'tool'],
        env: { HOME: join(root, 'home') },
        signal: AbortSignal.timeout(60_000),
      });
      process.kill((await reader).pid as number, 'SIGKILL');
      expect(await within(pending)).toEqual({
        toolchains: [toolchain],
        variants: [],
        missing: [{ reason: 'tool-failed' }],
      });
    });

    test('5.17 进程：读取程序异常退出时全部支持的文件记 tool-failed', async () => {
      const adapter = createAppleAdapter();
      const reader = nextChild();
      const pending = adapter.analyze(input());
      process.kill((await reader).pid as number, 'SIGKILL');
      const result: AnalysisResult = await pending;
      expect(result.coverage.map((c) => [c.path, c.gap])).toEqual([
        ['A/A.swift', 'tool-failed'],
        ['A/B.m', 'tool-failed'],
      ]);
      await adapter.close();
    });

    test('5.17 进程：宿主被 SIGKILL 后读取程序在 1 秒内退出', async () => {
      // 另一个索引库，只有两万个系统单元：读取程序列出它们要几秒，期间没有输出，
      // 只能靠检查父进程号发现宿主已退出。
      const home = join(work, 'orphan');
      mkdirSync(join(home, STORE, 'v5/units'), { recursive: true });
      mkdirSync(join(home, STORE, 'v5/records'), { recursive: true });
      pad(home, work, 20_000, true);
      const lang = pathToFileURL(
        join(import.meta.dirname, '../packages/lang-apple/dist/lang-apple.js')
      );
      const given = {
        ...input(),
        readRoots: [home],
        variant: { indexStore: join(home, STORE), ...DEVICE },
      };
      const script = `
        import { subscribe } from 'node:diagnostics_channel';
        const { createAppleAdapter } = await import(${JSON.stringify(lang.href)});
        subscribe('child_process', ({ process: child }) =>
          queueMicrotask(() => process.stdout.write(child.pid + '\\n'))
        );
        const input = ${JSON.stringify({ ...given, signal: undefined })};
        await createAppleAdapter().analyze({ ...input, signal: AbortSignal.timeout(60000) });
      `;
      const host = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      const [line] = (await once(host.stdout, 'data')) as [Buffer];
      const reader = Number.parseInt(line.toString(), 10);
      host.kill('SIGKILL');
      await once(host, 'close');
      const died = performance.now();
      while (alive(reader) && performance.now() - died < 30_000) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const lived = performance.now() - died;
      if (alive(reader)) {
        process.kill(reader, 'SIGKILL');
      }
      expect(lived).toBeLessThan(1_000);
    }, 60_000);
  });
}

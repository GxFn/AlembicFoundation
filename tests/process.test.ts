import { spawnSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isFault } from '@alembic/foundation/fault';
import type { Fact } from '@alembic/foundation/observe';
import { runProcess } from '@alembic/foundation-node/process';
import { afterAll, describe, expect, test } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'alembic-process-'));
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
const started: number[] = [];
let fifos = 0;

// 命名管道是测试与子孙进程之间的同步点：写端关闭时读取才返回，不靠固定等待。
function fifo() {
  const path = join(dir, `sync-${++fifos}`);
  expect(spawnSync('mkfifo', [path]).status).toBe(0);
  return path;
}

async function pids(path: string) {
  const list = (await readFile(path, 'utf8')).trim().split(/\s+/).map(Number);
  started.push(...list);
  return list;
}

// 系统进程表：按进程组或 pid 查找仍存在的进程（包括僵尸）。
function table() {
  const out = spawnSync('ps', ['-A', '-o', 'pid=,pgid='], { encoding: 'utf8' }).stdout;
  return out
    .trim()
    .split('\n')
    .map((line) => line.trim().split(/\s+/).map(Number) as [number, number]);
}
const inGroup = (pgid: number) => table().filter(([, group]) => group === pgid);
const living = (list: number[]) => table().filter(([pid]) => list.includes(pid));

function sh(script: string, extra: Partial<Parameters<typeof runProcess>[0]> = {}) {
  return runProcess({
    file: '/bin/sh',
    args: ['-c', script],
    cwd: dir,
    env,
    maxOutputBytes: 1 << 20,
    signal: new AbortController().signal,
    ...extra,
  });
}

const text = (bytes: Uint8Array) => Buffer.from(bytes).toString('utf8');

afterAll(() => {
  // 只在断言失败时才会有残留，结束测试自己启动的进程。
  for (const pid of started) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {}
  }
  rmSync(dir, { recursive: true, force: true });
});

describe('process', () => {
  test('PROC-1 不经过 shell，只使用传入的 env，没有 input 时 stdin 为空设备', async () => {
    const only = await runProcess({
      file: '/usr/bin/env',
      args: [],
      cwd: dir,
      env: { ONLY: '1' },
      maxOutputBytes: 1024,
      signal: new AbortController().signal,
    });
    expect(only.end).toEqual({ kind: 'exit', code: 0 });
    expect(text(only.stdout)).toBe('ONLY=1\n');

    const literal = await runProcess({
      file: '/bin/echo',
      args: ['$HOME', ';', 'ls', '|', '`id`'],
      cwd: dir,
      env,
      maxOutputBytes: 1024,
      signal: new AbortController().signal,
    });
    expect(text(literal.stdout)).toBe('$HOME ; ls | `id`\n');

    // 读 stdin 的命令立即得到 EOF；stdin 是字符设备而不是悬空的管道。
    const stdin = await sh('cat; test -c /dev/stdin && echo null-device');
    expect(text(stdin.stdout)).toBe('null-device\n');
    const piped = await sh('cat', { input: new TextEncoder().encode('abc') });
    expect(text(piped.stdout)).toBe('abc');
  });

  test('PROC-2 signal 已取消时不创建进程，直接以 signal.reason 拒绝', async () => {
    const reason = new Error('already');
    const facts: Fact[] = [];
    // 可执行文件不存在：若尝试创建进程，得到的会是 ENOENT 而不是 reason。
    await expect(
      runProcess({
        file: join(dir, 'missing-binary'),
        args: [],
        cwd: dir,
        env,
        maxOutputBytes: 1,
        signal: AbortSignal.abort(reason),
        onFact: (f) => facts.push(f),
      })
    ).rejects.toBe(reason);
    expect(facts).toMatchObject([{ op: 'process.run', outcome: 'CANCELLED', dispatched: false }]);
  });

  test('PROC-3 取消后进程组内全部进程被清理，包括忽略 SIGTERM 的孙进程', async () => {
    const sync = fifo();
    const c = new AbortController();
    const t0 = performance.now();
    const run = sh(
      `trap '' TERM
       sleep 300 &
       a=$!
       sleep 300 >/dev/null 2>&1 &
       b=$!
       echo "$$ $a $b" > ${sync}
       wait`,
      { signal: c.signal }
    );
    const [leader, holder, quiet] = (await pids(sync)) as [number, number, number];
    expect(inGroup(leader).map(([pid]) => pid)).toEqual(
      expect.arrayContaining([leader, holder, quiet])
    );
    const reason = new Error('stop');
    c.abort(reason);
    await expect(run).rejects.toBe(reason);
    // 全部忽略 SIGTERM，只能靠 2 秒后的 SIGKILL 结束。
    expect(performance.now() - t0).toBeGreaterThanOrEqual(1900);
    expect(inGroup(leader)).toEqual([]);
    expect(living([leader, holder, quiet])).toEqual([]);
  });

  test('PROC-4 运行中取消以 reason 拒绝；取消到达时首进程已退出则返回真实结果', async () => {
    const facts: Fact[] = [];
    const c = new AbortController();
    const sync = fifo();
    const running = sh(`echo $$ > ${sync}; sleep 300`, {
      signal: c.signal,
      onFact: (f) => facts.push(f),
    });
    const [leader] = (await pids(sync)) as [number];
    c.abort('cancelled');
    await expect(running).rejects.toBe('cancelled');
    expect(inGroup(leader)).toEqual([]);
    expect(facts).toMatchObject([{ op: 'process.run', outcome: 'CANCELLED', dispatched: true }]);

    // 孙进程占住 stdout，首进程退出后调用还没结束。观察者等首进程被回收（不再是僵尸）
    // 才通知测试，此时本模块已经看到首进程退出。
    const late = new AbortController();
    const exited = fifo();
    const result = sh(
      `sleep 300 &
       g=$!
       leader=$$
       ( while kill -0 $leader 2>/dev/null; do sleep 0.01; done; echo "$leader $g" > ${exited} ) >/dev/null 2>&1 &
       echo out
       exit 3`,
      { signal: late.signal }
    );
    const [first, holder] = (await pids(exited)) as [number, number];
    late.abort(new Error('too late'));
    const value = await result;
    expect(value.end).toEqual({ kind: 'exit', code: 3 });
    expect(text(value.stdout)).toBe('out\n');
    expect(inGroup(first)).toEqual([]);
    expect(living([holder])).toEqual([]);
  });

  test('PROC-5 end 只反映观察到的事实', async () => {
    expect((await sh('kill -KILL $$')).end).toEqual({ kind: 'signal', signal: 'SIGKILL' });
    expect((await sh('kill -TERM $$')).end).toEqual({ kind: 'signal', signal: 'SIGTERM' });
    expect((await sh('exit 137')).end).toEqual({ kind: 'exit', code: 137 });
    // shell 找不到命令只是退出码 127，不是创建失败。
    expect((await sh('no-such-command-for-test')).end).toEqual({ kind: 'exit', code: 127 });
    // 忽略 SIGTERM 的进程在取消后不会被报告为成功。
    const c = new AbortController();
    const sync = fifo();
    const run = sh(`trap '' TERM; echo $$ > ${sync}; sleep 300; exit 0`, { signal: c.signal });
    const [leader] = (await pids(sync)) as [number];
    c.abort('stop');
    await expect(run).rejects.toBe('stop');
    expect(inGroup(leader)).toEqual([]);
  });

  test('PROC-6 输出超限时保留前 maxOutputBytes 字节并终止进程组', async () => {
    const out = await sh('head -c 100000 /dev/zero; sleep 300', { maxOutputBytes: 1000 });
    expect(out.end).toEqual({ kind: 'output-limit', stream: 'stdout' });
    expect(out.stdout.length).toBe(1000);
    const err = await sh('echo ok; head -c 5000 /dev/zero >&2; sleep 300', { maxOutputBytes: 10 });
    expect(err.end).toEqual({ kind: 'output-limit', stream: 'stderr' });
    expect([text(err.stdout), err.stderr.length]).toEqual(['ok\n', 10]);

    // 首进程忽略 SIGTERM 时，结果仍是 output-limit，不会因 SIGKILL 前的退出被报成普通退出。
    const sync = fifo();
    const stubborn = sh(
      `trap '' TERM; echo $$ > ${sync}; head -c 5000 /dev/zero; sleep 300 >/dev/null; exit 0`,
      { maxOutputBytes: 100 }
    );
    const [leader] = (await pids(sync)) as [number];
    const result = await stubborn;
    expect(result.end).toEqual({ kind: 'output-limit', stream: 'stdout' });
    expect(result.stdout).toEqual(new Uint8Array(100));
    expect(inGroup(leader)).toEqual([]);
  });

  test('PROC-7 进程无法创建时原样抛出 Node 的错误', async () => {
    const facts: Fact[] = [];
    const base = { args: [], env, maxOutputBytes: 1, signal: new AbortController().signal };
    const missing = await runProcess({
      ...base,
      file: join(dir, 'no-such-binary'),
      cwd: dir,
      onFact: (f) => facts.push(f),
    }).catch((e) => e);
    expect(missing).toBeInstanceOf(Error);
    expect([missing.code, isFault(missing)]).toEqual(['ENOENT', false]);
    expect(facts).toMatchObject([{ op: 'process.run', outcome: 'FAILED', dispatched: false }]);

    // 创建失败后、错误事件到达前同步取消：取消本身不抛错，调用仍得到 Node 的错误。
    const c = new AbortController();
    const early = runProcess({
      ...base,
      file: join(dir, 'no-such-binary'),
      cwd: dir,
      signal: c.signal,
    });
    c.abort('late');
    await expect(early).rejects.toMatchObject({ code: 'ENOENT' });

    const noCwd = await runProcess({ ...base, file: '/bin/sh', cwd: join(dir, 'nope') }).catch(
      (e) => e
    );
    expect(noCwd.code).toBe('ENOENT');

    if (process.getuid?.() !== 0) {
      const script = join(dir, 'not-executable.sh');
      writeFileSync(script, '#!/bin/sh\n');
      chmodSync(script, 0o644);
      const denied = await runProcess({ ...base, file: script, cwd: dir }).catch((e) => e);
      expect(denied.code).toBe('EACCES');
    }
  });

  test('PROC-8 子进程没有读取 stdin 不会让调用失败', async () => {
    const big = new Uint8Array(4 << 20);
    expect((await sh('exit 0', { input: big })).end).toEqual({ kind: 'exit', code: 0 });
    expect((await sh('echo hi', { input: big })).stdout).toEqual(new TextEncoder().encode('hi\n'));
  });

  test('PROC-9 首进程退出而组员占用输出流时，2 秒后终止它们并返回首进程结果，不留监听器和定时器', async () => {
    const signal = new AbortController().signal;
    // Vitest 自己也有定时器，只能断言本模块没有让定时器变多。
    const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
    const before = timers();
    const sync = fifo();
    const t0 = performance.now();
    const run = sh(`sleep 300 & echo "$$ $!" > ${sync}; echo done; exit 5`, { signal });
    const [leader, holder] = (await pids(sync)) as [number, number];
    const result = await run;
    expect(performance.now() - t0).toBeGreaterThanOrEqual(1900);
    expect(result.end).toEqual({ kind: 'exit', code: 5 });
    expect(text(result.stdout)).toBe('done\n');
    expect(inGroup(leader)).toEqual([]);
    expect(living([holder])).toEqual([]);
    expect(getEventListeners(signal, 'abort')).toEqual([]);
    expect(timers()).toBeLessThanOrEqual(before);

    // 普通结束同样不留监听器。
    const quick = new AbortController().signal;
    await sh('exit 0', { signal: quick });
    expect(getEventListeners(quick, 'abort')).toEqual([]);
    expect(timers()).toBeLessThanOrEqual(before);
  });
});

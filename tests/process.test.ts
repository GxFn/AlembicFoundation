import { spawn, spawnSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import {
  chmodSync,
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isFault } from '@alembic/foundation/fault';
import type { Fact } from '@alembic/foundation/observe';
import { type ProcessOptions, runProcess } from '@alembic/foundation-node/process';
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

// PROC-3 只保证返回时组员已退出或已收到 SIGKILL；收到 SIGKILL 的进程由系统随后回收，
// 没有事件可等，只能查询进程表。等到组为空或 2 秒，返回仍在的组员。
async function vanished(pgid: number) {
  const deadline = performance.now() + 2000;
  let rest = inGroup(pgid);
  while (rest.length > 0 && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    rest = inGroup(pgid);
  }
  return rest;
}

// 脱离进程组的后代：setsid 后继承 stdout、stderr，写出 "父进程 自己" 两个 pid 后睡眠。
// waitParent 为真时，先等父进程（首进程）被回收再写出。
const escapee = (sync: string, waitParent = false) =>
  `perl -MPOSIX -e 'POSIX::setsid(); my $p = getppid(); ${
    waitParent ? 'select(undef, undef, undef, 0.01) while kill 0, $p; ' : ''
  }open(my $f, ">", $ARGV[0]) or die; print $f "$p $$\\n"; close $f; sleep 300' ${sync} &`;

function sh(script: string, extra: Partial<ProcessOptions> = {}) {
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

// 在独立的 Node 进程里运行 fixtures/process-child.mjs 的一个场景，返回它输出的 JSON 与退出状态。
const fixture = fileURLToPath(new URL('./fixtures/process-child.mjs', import.meta.url));
async function child(mode: string, options: { nodeFlags?: string[]; fdLimit?: number } = {}) {
  const node = [...(options.nodeFlags ?? []), fixture, mode, dir];
  // stderr 写进文件而不是管道：stderr 是管道时，Node 销毁任何 socket 都会顺带创建 process.stderr
  // 的句柄，干扰资源检查。环境只传 PATH，不带测试进程自己的设置。
  const errors = join(dir, `${mode}.stderr`);
  const fd = openSync(errors, 'w');
  const stdio: ['ignore', 'pipe', number] = ['ignore', 'pipe', fd];
  const proc = options.fdLimit
    ? spawn(
        '/bin/sh',
        ['-c', `ulimit -n ${options.fdLimit}; exec "$0" "$@"`, process.execPath, ...node],
        { env, stdio }
      )
    : spawn(process.execPath, node, { env, stdio });
  started.push(proc.pid!);
  closeSync(fd);
  let stdout = '';
  proc.stdout!.on('data', (chunk) => {
    stdout += chunk;
  });
  const code = await new Promise<number | null>((resolve) => proc.on('close', resolve));
  return { code, stderr: readFileSync(errors, 'utf8'), value: stdout ? JSON.parse(stdout) : null };
}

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
    expect(await vanished(leader)).toEqual([]);
  });

  test('PROC-3 先向整组发 SIGTERM；首进程响应后，忽略 SIGTERM、不占输出流的组员仍被终止', async () => {
    const sync = fifo();
    const ready = fifo();
    const marker = join(dir, 'term-marker');
    const c = new AbortController();
    // 组员确认已忽略 SIGTERM 后才通知首进程；首进程停在 wait 内建命令里，收到 SIGTERM 立即运行 trap。
    const run = sh(
      `trap 'echo term > ${marker}; exit 0' TERM
       (trap '' TERM; exec sh -c 'echo $$ > "$0"; exec sleep 300' ${ready}) >/dev/null 2>&1 &
       read quiet < ${ready}
       echo "$$ $quiet" > ${sync}
       wait`,
      { signal: c.signal }
    );
    const [leader, quiet] = (await pids(sync)) as [number, number];
    const t0 = performance.now();
    c.abort(new Error('stop'));
    await expect(run).rejects.toThrow('stop');
    // trap 运行过：首进程先收到的是 SIGTERM，不是 2 秒后的 SIGKILL。
    expect(readFileSync(marker, 'utf8')).toBe('term\n');
    // 首进程立刻结束、输出流立刻关闭；这个组员忽略 SIGTERM，要等到 2 秒后的 SIGKILL，调用才能返回。
    expect(performance.now() - t0).toBeGreaterThanOrEqual(1900);
    expect(await vanished(leader)).toEqual([]);
    expect(living([quiet])).toEqual([]);
  });

  test('PROC-3 脱离进程组的后代占用输出流时，取消仍立即生效，调用不挂住', async () => {
    const sync = fifo();
    const c = new AbortController();
    const run = sh(`${escapee(sync)} sleep 300`, { signal: c.signal });
    const [leader, escaped] = (await pids(sync)) as [number, number];
    const reason = new Error('stop');
    c.abort(reason);
    await expect(run).rejects.toBe(reason);
    expect(await vanished(leader)).toEqual([]);
    // 已知限制：脱离进程组的后代不被清理，测试自己结束它。
    expect(living([escaped])).toHaveLength(1);
    process.kill(escaped, 'SIGKILL');
  });

  test('PROC-3 首进程已退出、尚未被回收时取消（macOS 上组信号得到 EPERM），调用照常结束', async () => {
    const { code, stderr, value } = await child('zombie');
    expect(stderr).toBe('');
    expect(code).toBe(0);
    // 事件循环阻塞期间首进程停在僵尸状态；取消时本模块还没看到它退出，按运行中取消处理。
    expect(value).toEqual({
      stat: expect.stringMatching(/^Z/),
      rejected: true,
      facts: ['CANCELLED:true'],
    });
  });

  // Linux 上组内有未被回收的僵尸时 kill(-pid, 0) 一直成功，继续查询会让调用挂住；macOS 上组内
  // 只剩僵尸时得到 EPERM，查询也会结束。所以这条只在 Linux 上能区分实现。
  test('PROC-3 发出 SIGKILL 之后不再等组员消失：父进程不回收的僵尸组员不会让调用挂住', async () => {
    const sync = fifo();
    const c = new AbortController();
    // P 在同一会话里自立一组后派生 D，D 加入首进程的组并忽略 SIGTERM；P 只睡眠，不回收 D。
    const run = sh(
      `perl -e '
         my $g = getpgrp(); setpgrp(0, 0);
         if (fork) { sleep 300; exit }
         setpgrp(0, $g); $SIG{TERM} = "IGNORE";
         open(my $f, ">", $ARGV[0]) or die; print $f "$g " . getppid() . " $$\\n"; close $f;
         sleep 300' ${sync} >/dev/null 2>&1 &
       wait`,
      { signal: c.signal }
    );
    const [leader, parent, member] = (await pids(sync)) as [number, number, number];
    const t0 = performance.now();
    c.abort(new Error('stop'));
    await expect(run).rejects.toThrow('stop');
    expect(performance.now() - t0).toBeLessThan(4000);
    // 2 秒后的 SIGKILL 让 D 成为僵尸：父进程还活着、不回收它，它仍在首进程的组里。
    const state = spawnSync('ps', ['-o', 'stat=,pgid=', '-p', String(member)], {
      encoding: 'utf8',
    }).stdout.trim();
    expect(state).toMatch(new RegExp(`^Z\\S*\\s+${leader}$`));
    process.kill(parent, 'SIGKILL');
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
    expect(await vanished(leader)).toEqual([]);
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
    expect(await vanished(first)).toEqual([]);
    expect(living([holder])).toEqual([]);

    // 占住 stdout 的是脱离进程组的后代：取消照样立即返回首进程的真实结果。
    const escapedLate = new AbortController();
    const reaped = fifo();
    const escapedResult = sh(`${escapee(reaped, true)} echo out; exit 4`, {
      signal: escapedLate.signal,
    });
    const [, escaped] = (await pids(reaped)) as [number, number];
    escapedLate.abort(new Error('too late'));
    const escapedValue = await escapedResult;
    expect(escapedValue.end).toEqual({ kind: 'exit', code: 4 });
    expect(text(escapedValue.stdout)).toBe('out\n');
    process.kill(escaped, 'SIGKILL');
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
    expect(await vanished(leader)).toEqual([]);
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
    expect(await vanished(leader)).toEqual([]);
  });

  test('PROC-6 输出恰好等于上限不算超限，多一个字节才算', async () => {
    const exact = await sh('head -c 1000 /dev/zero', { maxOutputBytes: 1000 });
    expect([exact.end, exact.stdout.length]).toEqual([{ kind: 'exit', code: 0 }, 1000]);
    const over = await sh('head -c 1001 /dev/zero', { maxOutputBytes: 1000 });
    expect([over.end, over.stdout.length]).toEqual([
      { kind: 'output-limit', stream: 'stdout' },
      1000,
    ]);
    const none = await sh('printf x >&2', { maxOutputBytes: 0 });
    expect([none.end, none.stderr.length]).toEqual([{ kind: 'output-limit', stream: 'stderr' }, 0]);
  });

  test('PROC-6 stdout、stderr 各自独占缓冲区', async () => {
    const small = await sh('printf abc; printf de >&2');
    expect([text(small.stdout), text(small.stderr)]).toEqual(['abc', 'de']);
    expect([small.stdout.buffer.byteLength, small.stderr.buffer.byteLength]).toEqual([3, 2]);
    const limited = await sh('head -c 100000 /dev/zero', { maxOutputBytes: 1000 });
    expect(limited.stdout.buffer.byteLength).toBe(1000);
  });

  test('PROC-6 超限时立即关闭该输出流的本端：之后不再读入数据，写出方忽略 SIGTERM 也写不进去，不占内存', async () => {
    const { code, stderr, value } = await child('retain', { nodeFlags: ['--expose-gc'] });
    expect([code, stderr]).toEqual([0, '']);
    expect(value).toMatchObject({ end: { kind: 'output-limit', stream: 'stdout' }, size: 1000 });
    // 写出方要写 64 MB；本端关闭后它只写进了超限前读走的数据和管道缓冲区里的数据。
    expect(value.transferred).toBeLessThan(1 << 20);
    expect(value.retained).toBeLessThan(16 << 20);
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

  test('PROC-7 spawn 同步抛出的错误同样以拒绝报告并记 FAILED', async () => {
    const plain = join(dir, 'plain-file');
    writeFileSync(plain, 'x');
    const base = {
      file: '/bin/echo',
      env,
      maxOutputBytes: 1,
      signal: new AbortController().signal,
    };
    const cases = [
      { options: { ...base, args: [], cwd: plain }, code: 'ENOTDIR' },
      { options: { ...base, args: ['a\0b'], cwd: dir }, code: 'ERR_INVALID_ARG_VALUE' },
      { options: { ...base, args: ['x'.repeat(4 << 20)], cwd: dir }, code: 'E2BIG' },
    ];
    for (const { options, code } of cases) {
      const facts: Fact[] = [];
      let pending: Promise<unknown> | undefined;
      expect(() => {
        pending = runProcess({ ...options, onFact: (f) => facts.push(f) });
      }).not.toThrow();
      await expect(pending).rejects.toMatchObject({ code });
      expect(facts).toMatchObject([{ op: 'process.run', outcome: 'FAILED', dispatched: false }]);
    }
  });

  test('PROC-7 文件描述符耗尽时以 EMFILE 拒绝并记 FAILED，宿主进程不受影响', async () => {
    const { code, stderr, value } = await child('emfile', { fdLimit: 64 });
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(value).toEqual({ code: 'EMFILE', facts: ['FAILED:false'] });
  });

  test('PROC-8 子进程没有读取 stdin 不会让调用失败', async () => {
    const big = new Uint8Array(4 << 20);
    expect((await sh('exit 0', { input: big })).end).toEqual({ kind: 'exit', code: 0 });
    expect((await sh('echo hi', { input: big })).stdout).toEqual(new TextEncoder().encode('hi\n'));
  });

  test('PROC-9 首进程退出而组员占用输出流时，2 秒后终止它们并返回首进程结果，不留监听器和定时器', async () => {
    // 在独立进程里运行，结束后进程里不应再有任何资源；Vitest 自己的定时器不再干扰判断。
    const { code, stderr, value } = await child('idle');
    expect([code, stderr]).toEqual([0, '']);
    for (const entry of value) {
      expect(entry).toMatchObject({ listeners: 0, resources: [] });
    }
    const outcome = Object.fromEntries(
      value.map((e: { label: string; end: unknown; error: unknown }) => [e.label, e.end ?? e.error])
    );
    expect(outcome).toEqual({
      exit: { kind: 'exit', code: 0 },
      holder: { kind: 'exit', code: 5 },
      escaped: { kind: 'exit', code: 6 },
      cancel: 'stop',
      limit: { kind: 'output-limit', stream: 'stdout' },
      missing: 'ENOENT',
      'not-dir': 'ENOTDIR',
    });
    const holder = value.find((e: { label: string }) => e.label === 'holder');
    expect(holder.ms).toBeGreaterThanOrEqual(1900);
    expect(await vanished(Number(holder.stdout))).toEqual([]);
  });

  test('PROC-9 占用输出流的是脱离进程组的后代时，同样最多约 4 秒返回首进程结果', async () => {
    const signal = new AbortController().signal;
    const sync = fifo();
    const t0 = performance.now();
    const run = sh(`${escapee(sync)} echo done; exit 5`, { signal });
    const [, escaped] = (await pids(sync)) as [number, number];
    const result = await run;
    const ms = performance.now() - t0;
    expect([ms >= 1900, ms < 4000]).toEqual([true, true]);
    expect(result.end).toEqual({ kind: 'exit', code: 5 });
    expect(text(result.stdout)).toBe('done\n');
    expect(getEventListeners(signal, 'abort')).toEqual([]);
    // 已知限制：脱离进程组的后代不被清理，测试自己结束它。
    expect(living([escaped])).toHaveLength(1);
    process.kill(escaped, 'SIGKILL');
  });
});

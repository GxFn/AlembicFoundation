// 在独立进程中运行 runProcess 的场景：描述符耗尽、超限后的内存、结束后残留的资源、首进程成为僵尸。
// 这些场景会耗尽描述符、阻塞事件循环或要求进程里没有别的资源，不能在 Vitest 的工作进程里做。
// 结果以一行 JSON 写到 stdout，由 tests/process.test.ts 判断。
import { spawnSync } from 'node:child_process';
import { getEventListeners } from 'node:events';
import { closeSync, openSync, readFileSync, writeFileSync, writeSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '@alembic/foundation-node/process';

const [mode, dir] = process.argv.slice(2);
const env = { PATH: process.env.PATH ?? '/usr/bin:/bin' };
const say = (value) => writeSync(1, `${JSON.stringify(value)}\n`);
const settle = (promise) =>
  promise.then(
    (value) => ({ value }),
    (error) => ({ error })
  );
const run = (script, extra = {}) =>
  runProcess({
    file: '/bin/sh',
    args: ['-c', script],
    cwd: dir,
    env,
    maxOutputBytes: 1 << 20,
    signal: new AbortController().signal,
    ...extra,
  });
const fifo = (name) => {
  const path = join(dir, name);
  spawnSync('mkfifo', [path]);
  return path;
};

if (mode === 'emfile') {
  // 填满描述符后留两个：不够创建 stdout、stderr 两对管道，spawn 得到 EMFILE。
  const held = [];
  try {
    for (;;) {
      held.push(openSync('/dev/null', 'r'));
    }
  } catch (error) {
    if (error.code !== 'EMFILE') {
      throw error;
    }
  }
  closeSync(held.pop());
  closeSync(held.pop());
  const facts = [];
  const outcome = await settle(
    run('echo hi', { onFact: (fact) => facts.push(`${fact.outcome}:${fact.dispatched}`) })
  );
  for (const fd of held) {
    closeSync(fd);
  }
  say({ code: outcome.error?.code ?? null, facts });
} else if (mode === 'retain') {
  // 写出方忽略 SIGTERM，要写 64 MB（pipe-writer.mjs）。本端不再读取时它的写入得到 EPIPE，记下实际
  // 写出的字节数后结束；本端继续读取时它写完全部 64 MB。写出方结束后通知本进程，再整理垃圾、量
  // ArrayBuffer 占用。
  // 不用 dd 报告字节数：Linux CI 上 dd 提前结束、没有打印统计行（推断是被 SIGPIPE 结束，这本是
  // PROC-6 允许的结果），测试解析不到字节数。
  const written = fifo('written');
  const count = join(dir, 'written-bytes');
  const writer = fileURLToPath(new URL('./pipe-writer.mjs', import.meta.url));
  const running = run(
    `trap '' TERM; "${process.execPath}" "${writer}" "${count}"; echo > ${written}; sleep 300`,
    { maxOutputBytes: 1000 }
  );
  await readFile(written);
  globalThis.gc();
  globalThis.gc();
  const retained = process.memoryUsage().arrayBuffers;
  const { end, stdout } = await running;
  const transferred = Number(readFileSync(count, 'utf8'));
  say({ retained, transferred, end, size: stdout.length });
} else if (mode === 'zombie') {
  // 首进程写出 pid 后退出。事件循环被同步阻塞，Node 无法回收它，它停在僵尸状态，此时取消。
  const sync = fifo('zombie');
  const c = new AbortController();
  const facts = [];
  const running = settle(
    run(`echo $$ > ${sync}`, {
      signal: c.signal,
      onFact: (fact) => facts.push(`${fact.outcome}:${fact.dispatched}`),
    })
  );
  const pid = readFileSync(sync, 'utf8').trim();
  let stat = '';
  for (let i = 0; i < 2000 && !stat.startsWith('Z'); i++) {
    stat = spawnSync('ps', ['-o', 'stat=', '-p', pid], { encoding: 'utf8' }).stdout.trim();
  }
  const reason = new Error('stop');
  c.abort(reason);
  const outcome = await running;
  say({ stat, rejected: outcome.error === reason, facts });
} else if (mode === 'idle') {
  // 每种结束方式之后，进程里不应再有本模块留下的监听器、定时器、句柄。
  const plain = join(dir, 'plain-file');
  writeFileSync(plain, 'x');
  // spawn 失败时，Node 自己关闭为 stdout、stderr 建的管道：读到 EOF、关闭写端、再关闭句柄，
  // 要过几轮事件循环，负载下实测可达数百轮。所以等到资源清空，最多 1 秒。本模块真正遗留的
  // 定时器（2 秒的宽限期、每 10 ms 一次的查询）与被占住的管道过了 1 秒仍在。
  const quiet = async () => {
    const until = performance.now() + 1000;
    while (process.getActiveResourcesInfo().length > 0 && performance.now() < until) {
      await new Promise((resolve) => setImmediate(resolve));
    }
  };
  const report = [];
  const check = async (label, start, abort) => {
    const c = new AbortController();
    const t0 = performance.now();
    const promise = start(c.signal);
    if (abort) {
      c.abort(new Error('stop'));
    }
    const outcome = await settle(promise);
    const ms = Math.round(performance.now() - t0);
    await quiet();
    report.push({
      label,
      ms,
      end: outcome.value?.end ?? null,
      stdout: outcome.value ? Buffer.from(outcome.value.stdout).toString() : null,
      error: outcome.error?.code ?? outcome.error?.message ?? null,
      listeners: getEventListeners(c.signal, 'abort').length,
      resources: process.getActiveResourcesInfo(),
    });
  };
  await check('exit', (signal) => run('exit 0', { signal }));
  await check('holder', (signal) => run('sleep 300 & echo $$; exit 5', { signal }));
  // 占用输出流的是脱离进程组的后代：本端的管道必须由本模块关闭。
  await check('escaped', (signal) =>
    run(`perl -MPOSIX -e 'POSIX::setsid(); sleep 300' & echo $!; exit 6`, { signal })
  );
  process.kill(Number(report.at(-1).stdout), 'SIGKILL');
  await check('cancel', (signal) => run('sleep 300', { signal }), true);
  await check('limit', (signal) =>
    run('head -c 5000 /dev/zero; sleep 300', { signal, maxOutputBytes: 10 })
  );
  await check('missing', (signal) =>
    runProcess({ file: join(dir, 'missing'), args: [], cwd: dir, env, maxOutputBytes: 1, signal })
  );
  await check('not-dir', (signal) =>
    runProcess({ file: '/bin/echo', args: [], cwd: plain, env, maxOutputBytes: 1, signal })
  );
  say(report);
} else {
  throw new Error(`unknown mode ${mode}`);
}

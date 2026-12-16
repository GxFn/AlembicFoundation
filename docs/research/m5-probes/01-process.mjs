// 子进程行为探测（Node 26，macOS）。用法：node 01-process.mjs
// 只启动 /bin/sh、sleep、cat 等系统命令；孙进程用 PID 文件跟踪并在结束时清理。
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'm5-proc-'));
const out = {};
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pick = (e) => e && { code: e.code, signal: e.signal, killed: e.killed, errno: e.errno, name: e.name, msg: String(e.message).slice(0, 80) };
const readPid = (f) => Number(fs.readFileSync(f, 'utf8').trim());
const cleanup = [];

function run(file, args, opts = {}) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = execFile(file, args, opts, (error, stdout, stderr) =>
      resolve({ ms: Date.now() - t0, error: pick(error), stdoutLen: stdout?.length, stderrLen: stderr?.length, pid: child.pid }));
  });
}

// 1 超时：孙进程继承 stdout 时，回调等到孙进程退出；孙进程不随子进程终止
{
  const pf = path.join(dir, 'g1.pid');
  const r = await run('/bin/sh', ['-c', `sleep 3 & echo $! > ${pf}; wait`], { timeout: 200 });
  const g = readPid(pf); cleanup.push(g);
  out.timeoutInheritStdout = { ...r, grandchildAliveAfter: alive(g) };
}
{
  const pf = path.join(dir, 'g2.pid');
  const r = await run('/bin/sh', ['-c', `sleep 30 >/dev/null 2>&1 & echo $! > ${pf}; wait`], { timeout: 200 });
  await sleep(100);
  const g = readPid(pf); cleanup.push(g);
  out.timeoutDetachedStdio = { ...r, grandchildAliveAfter: alive(g) };
}

// 2 进程组终止：detached 后 kill(-pid) 能带走孙进程；孙进程 setsid 后逃逸（macOS 无 setsid 命令，用 perl 模拟）
async function groupKill(escape) {
  const pf = path.join(dir, `grp${escape}.pid`);
  const inner = escape ? `perl -e 'use POSIX; setsid(); sleep 30' & echo $! > ${pf}; wait` : `sleep 30 & echo $! > ${pf}; wait`;
  const child = spawn('/bin/sh', ['-c', inner], { detached: true, stdio: 'ignore' });
  const closed = new Promise((r) => child.on('close', (code, signal) => r({ code, signal })));
  await sleep(150);
  const g = readPid(pf); cleanup.push(g);
  process.kill(-child.pid, 'SIGTERM');
  const res = await closed; await sleep(100);
  return { ...res, grandchildAliveAfter: alive(g) };
}
out.groupKill = await groupKill(false);
out.groupKillSetsidEscape = await groupKill(true);

// 3 输出超限：子进程被 SIGTERM，错误码区分，stdout 被截断到上限附近
out.maxBuffer = await run('/bin/sh', ['-c', 'head -c 5000000 /dev/zero'], { maxBuffer: 1024 * 1024, encoding: 'buffer' });
out.maxBufferIgnoresTerm = await run('/bin/sh', ['-c', "trap '' TERM; head -c 3000000 /dev/zero; sleep 1"], { maxBuffer: 1024, timeout: 3000 });

// 4 命令不存在 / 非零退出 / 被信号终止 / 无执行权限
out.enoent = await run('definitely-not-a-command-m5', []);
const noexec = path.join(dir, 'noexec.sh'); fs.writeFileSync(noexec, '#!/bin/sh\n'); fs.chmodSync(noexec, 0o644);
out.eacces = await run(noexec, []);
out.exit3 = await run('/bin/sh', ['-c', 'exit 3']);
out.exit127FromShell = await run('/bin/sh', ['-c', 'definitely-not-a-command-m5']);
out.selfKill = await run('/bin/sh', ['-c', 'kill -9 $$']);
out.exit137 = await run('/bin/sh', ['-c', 'exit 137']);

// 5 取消：执行中取消、已取消信号、退出后才取消
{
  const ac = new AbortController();
  const p = run('/bin/sh', ['-c', 'sleep 5'], { signal: ac.signal });
  setTimeout(() => ac.abort(new Error('caller-cancel')), 100);
  out.abortRunning = await p;
}
{
  const ac = new AbortController(); ac.abort(new Error('pre'));
  out.abortAlready = await run('/bin/sh', ['-c', 'echo ran > ' + path.join(dir, 'pre.txt')], { signal: ac.signal });
  await sleep(100);
  out.abortAlreadyRanCommand = fs.existsSync(path.join(dir, 'pre.txt'));
}
{
  // 退出与取消竞争：在 'exit' 事件里取消，'close' 之前
  const ac = new AbortController();
  const r = await new Promise((resolve) => {
    const c = execFile('/bin/sh', ['-c', 'echo done; exit 0'], { signal: ac.signal }, (e, so) => resolve({ error: pick(e), stdout: so }));
    c.on('exit', () => ac.abort(new Error('late')));
  });
  out.abortAfterExitBeforeClose = r;
}
{
  // 超时后子进程忽略 SIGTERM：Node 不升级为 SIGKILL
  const t0 = Date.now();
  const r = await run('/bin/sh', ['-c', "trap '' TERM; sleep 1.5"], { timeout: 100 });
  out.timeoutTermIgnored = { ...r, elapsedMs: Date.now() - t0 };
}

// 6 stdin 未消费：写入大块输入给不读 stdin 的命令
{
  const r = await new Promise((resolve) => {
    const c = spawn('/bin/sh', ['-c', 'exit 0'], { stdio: ['pipe', 'ignore', 'ignore'] });
    let stdinError = null;
    c.stdin.on('error', (e) => { stdinError = pick(e); });
    c.stdin.end(Buffer.alloc(4 * 1024 * 1024));
    c.on('close', (code) => setTimeout(() => resolve({ code, stdinError }), 50));
  });
  out.stdinUnconsumed = r;
}
{
  // 子进程不读 stdin 也不退出：stdin 写满管道后 write() 返回 false，不报错也不完成
  const c = spawn('/bin/sh', ['-c', 'sleep 0.5'], { stdio: ['pipe', 'ignore', 'ignore'] });
  const ok = c.stdin.write(Buffer.alloc(1024 * 1024));
  c.stdin.on('error', () => {});
  await new Promise((r) => c.on('close', r));
  out.stdinBackpressure = { writeReturned: ok, writableLength: c.stdin.writableLength };
}
// 7 子进程已退出但孙进程持有 stdout：'exit' 立即到达，'close' 与回调等孙进程结束
{
  const t0 = Date.now();
  const r = await new Promise((resolve) => {
    const c = spawn('/bin/sh', ['-c', 'sleep 1.5 & echo hi; exit 0']);
    let exitMs; c.on('exit', () => { exitMs = Date.now() - t0; });
    c.on('close', () => resolve({ exitMs, closeMs: Date.now() - t0 }));
  });
  out.grandchildHoldsPipe = r;
}
// 8 信号已取消时 spawn 仍创建进程再以 SIGTERM 终止
{
  const ac = new AbortController(); ac.abort();
  out.spawnPreAborted = await new Promise((resolve) => {
    const c = spawn('/bin/sh', ['-c', 'exit 0'], { signal: ac.signal });
    let spawned = false; c.on('spawn', () => { spawned = true; }); c.on('error', () => {});
    c.on('close', (code, signal) => resolve({ spawned, pidAssigned: c.pid !== undefined, code, signal }));
  });
}
// execFile 默认 stdin 是管道且不关闭：读 stdin 的命令会挂住直到超时
out.execFileStdinOpen = await run('cat', [], { timeout: 300 });

for (const pid of cleanup) { try { process.kill(pid, 'SIGKILL'); } catch {} }
fs.rmSync(dir, { recursive: true, force: true });
console.log(JSON.stringify({ node: process.version, platform: process.platform, ...out }, null, 1));

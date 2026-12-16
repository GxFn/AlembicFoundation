import { type ChildProcess, spawn } from 'node:child_process';
import type { FactSink, Outcome } from '@alembic/foundation/observe';

export type ProcessEnd =
  | { kind: 'exit'; code: number }
  | { kind: 'signal'; signal: string }
  | { kind: 'output-limit'; stream: 'stdout' | 'stderr' };

export interface ProcessResult {
  end: ProcessEnd;
  stdout: Uint8Array;
  stderr: Uint8Array;
}

export interface ProcessOptions {
  file: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  input?: Uint8Array;
  maxOutputBytes: number;
  signal: AbortSignal;
  onFact?: FactSink;
}

const graceMs = 2000;

// 直接用 spawn 管理进程组：execFile 超时只杀直接子进程，子进程忽略 SIGTERM 时还会报告成功。
export function runProcess(options: ProcessOptions): Promise<ProcessResult> {
  const { file, args, cwd, env, input, maxOutputBytes, signal, onFact } = options;
  const began = performance.now();
  const report = (outcome: Outcome, dispatched: boolean) => {
    try {
      onFact?.({
        op: 'process.run',
        outcome,
        dispatched,
        waitMs: 0,
        runMs: performance.now() - began,
      });
    } catch {
      // OBS-3：观测失败不能影响操作结果。
    }
  };
  // 返回 Promise 的函数不同步抛错：参数不合法以拒绝报告，与无法创建进程一样记 FAILED。
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    report('FAILED', false);
    return Promise.reject(new RangeError('invalid maxOutputBytes'));
  }
  if (signal.aborted) {
    report('CANCELLED', false);
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      // detached 让子进程自成进程组，终止时能连同子孙一起结束。
      child = spawn(file, args, {
        cwd,
        env,
        detached: true,
        stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      // PROC-7：cwd 不是目录、参数含 NUL 或过长时 spawn 同步抛错。
      report('FAILED', false);
      throw error;
    }
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const sizes = { stdout: 0, stderr: 0 };
    let exit: ProcessEnd | undefined;
    let limit: ProcessEnd | undefined;
    let cancelled = false;
    let stopping = false;
    let ended = false;
    let closed = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;

    const signalGroup = (name: NodeJS.Signals | 0) => {
      try {
        process.kill(-child.pid!, name);
        return true;
      } catch (error) {
        // PROC-3：ESRCH 表示组内已没有进程；macOS 上组内只剩僵尸时得到 EPERM，同样没有存活的进程。
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ESRCH' || code === 'EPERM') {
          return false;
        }
        throw error;
      }
    };

    // PROC-3：先 SIGTERM，组在宽限期内清空就结束，否则 SIGKILL。SIGKILL 之后不再查询：
    // Linux 上无人回收的僵尸组员会让 kill(-pid, 0) 一直成功。
    function terminate() {
      if (stopping) {
        return;
      }
      stopping = true;
      const deadline = performance.now() + graceMs;
      signalGroup('SIGTERM');
      const poll = () => {
        const alive = signalGroup(0);
        if (alive && performance.now() < deadline) {
          setTimeout(poll, 10);
          return;
        }
        if (alive) {
          signalGroup('SIGKILL');
        }
        ended = true;
        finish();
      };
      poll();
    }

    // 正常结束等输出流全部关闭；终止过进程组时只等组结束与首进程被回收，然后关闭本端的管道：
    // 脱离进程组的后代可能一直占着输出流（PROC-3）。
    function finish() {
      if (settled || !(stopping ? ended && exit : closed)) {
        return;
      }
      settled = true;
      clearTimeout(grace);
      signal.removeEventListener('abort', onAbort);
      for (const stream of child.stdio) {
        stream?.destroy();
      }
      if (cancelled) {
        report('CANCELLED', true);
        reject(signal.reason);
        return;
      }
      report('OK', true);
      // PROC-6：复制一份，Buffer.concat 的结果可能来自共享池。
      resolve({
        end: limit ?? exit!,
        stdout: new Uint8Array(Buffer.concat(output.stdout)),
        stderr: new Uint8Array(Buffer.concat(output.stderr)),
      });
    }

    // PROC-4：取消到达时首进程已退出的，终止剩余组员后返回真实结果。
    const onAbort = () => {
      cancelled = exit === undefined;
      terminate();
    };
    // PROC-7：创建失败时没有 pid，error 在下一拍到达；描述符耗尽时连 stdio 也没有。
    // 所以先注册 error，创建失败就不再挂任何监听。
    child.on('error', (error) => {
      report('FAILED', false);
      reject(error);
    });
    if (child.pid === undefined) {
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    for (const name of ['stdout', 'stderr'] as const) {
      child[name]!.on('data', (chunk: Buffer) => {
        // PROC-6：超限之后不再保留任何输出块。
        if (limit) {
          return;
        }
        const room = maxOutputBytes - sizes[name];
        if (chunk.length > room) {
          limit = { kind: 'output-limit', stream: name };
          chunk = chunk.subarray(0, room);
          // PROC-6：立即关闭该输出流的本端，不再读取；写出方再写得到 EPIPE。然后按 PROC-3 终止整组。
          child[name]!.destroy();
          terminate();
        }
        output[name].push(chunk);
        sizes[name] += chunk.length;
      });
    }
    if (input) {
      // PROC-8：子进程不读 stdin 时写入得到 EPIPE，结果以进程结束状态为准。
      child.stdin!.on('error', () => {});
      child.stdin!.end(input);
    }
    child.on('exit', (code, name) => {
      exit = code === null ? { kind: 'signal', signal: name! } : { kind: 'exit', code };
      // PROC-9：组内其他进程仍占用输出流时，最多再等宽限期，然后按 PROC-3 终止整组。
      // 终止已在进行时 terminate 直接返回；定时器在结算时清除。
      grace = setTimeout(terminate, graceMs);
      finish();
    });
    child.on('close', () => {
      closed = true;
      finish();
    });
  });
}

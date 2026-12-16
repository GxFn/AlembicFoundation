import { spawn } from 'node:child_process';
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
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes < 0) {
    throw new RangeError('invalid maxOutputBytes');
  }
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
  if (signal.aborted) {
    report('CANCELLED', false);
    return Promise.reject(signal.reason);
  }
  return new Promise((resolve, reject) => {
    // detached 让子进程自成进程组，终止时能连同子孙一起结束。
    const child = spawn(file, args, {
      cwd,
      env,
      detached: true,
      stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const output = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const sizes = { stdout: 0, stderr: 0 };
    let exit: ProcessEnd | undefined;
    let limit: ProcessEnd | undefined;
    let cancelled = false;
    let stopping = false;
    let closed = false;
    let groupGone = false;
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    // 返回普通 Uint8Array，不把 Buffer 的方法变成公开行为。
    const bytes = (chunks: Buffer[]) => {
      const all = Buffer.concat(chunks);
      return new Uint8Array(all.buffer, all.byteOffset, all.length);
    };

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

    // 先 SIGTERM，宽限期后 SIGKILL；没有事件能告知组内进程全部结束，只能查询进程组。
    function terminate() {
      if (stopping || child.pid === undefined) {
        return;
      }
      stopping = true;
      clearTimeout(timer);
      const deadline = performance.now() + graceMs;
      let killed = false;
      signalGroup('SIGTERM');
      const poll = () => {
        if (!signalGroup(0)) {
          groupGone = true;
          finish();
          return;
        }
        if (!killed && performance.now() >= deadline) {
          killed = true;
          signalGroup('SIGKILL');
        }
        timer = setTimeout(poll, 10);
      };
      poll();
    }

    function finish() {
      if (settled || !closed || (stopping && !groupGone)) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      if (cancelled) {
        report('CANCELLED', true);
        reject(signal.reason);
        return;
      }
      report('OK', true);
      resolve({
        end: limit ?? exit!,
        stdout: bytes(output.stdout),
        stderr: bytes(output.stderr),
      });
    }

    // PROC-4：取消到达时首进程已退出的，返回真实结果，只清理剩余组员。
    const onAbort = () => {
      cancelled = exit === undefined;
      terminate();
    };
    signal.addEventListener('abort', onAbort, { once: true });

    for (const name of ['stdout', 'stderr'] as const) {
      child[name]!.on('data', (chunk: Buffer) => {
        const room = maxOutputBytes - sizes[name];
        if (chunk.length <= room) {
          output[name].push(chunk);
          sizes[name] += chunk.length;
          return;
        }
        output[name].push(chunk.subarray(0, room));
        sizes[name] = maxOutputBytes;
        limit ??= { kind: 'output-limit', stream: name };
        terminate();
      });
    }
    if (input) {
      // PROC-8：子进程不读 stdin 时写入得到 EPIPE，结果以进程结束状态为准。
      child.stdin!.on('error', () => {});
      child.stdin!.end(input);
    }
    // PROC-7：只有无法创建进程时才有 error 事件，之后仍会有 close，不能再次结算。
    child.on('error', (error) => {
      settled = true;
      signal.removeEventListener('abort', onAbort);
      report('FAILED', false);
      reject(error);
    });
    child.on('exit', (code, name) => {
      exit = code === null ? { kind: 'signal', signal: name! } : { kind: 'exit', code };
      // PROC-9：组内其他进程仍占用输出流时，最多再等宽限期。
      if (!stopping) {
        timer = setTimeout(terminate, graceMs);
      }
    });
    child.on('close', () => {
      closed = true;
      finish();
    });
  });
}

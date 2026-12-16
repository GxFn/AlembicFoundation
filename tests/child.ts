// 真实子进程：父进程等子进程输出约定的行再动作，时序完全由信号决定。
import { type ChildProcessByStdio, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';

const entry = new URL('./fixtures/sqlite-child.mjs', import.meta.url);
const journalEntry = new URL('./fixtures/journal-child.mjs', import.meta.url);
// 仍在运行的子进程与它们的退出：reap() 等的是这里保存的 Promise，退出事件已经发生也不会错过。
const running = new Map<ChildProcessByStdio<Writable, Readable, null>, Promise<unknown>>();

export function child(...args: string[]) {
  return connect(
    spawn(process.execPath, [fileURLToPath(entry), ...args], { stdio: ['pipe', 'pipe', 'inherit'] })
  );
}

// 带文件大小上限（ulimit -f，单位为块）启动：写入超出上限时得到真实的 I/O 错误。
export function limitedChild(fileBlocks: number, ...args: string[]) {
  const command = `ulimit -f ${fileBlocks} && exec "$0" "$@"`;
  return connect(
    spawn('/bin/sh', ['-c', command, process.execPath, fileURLToPath(entry), ...args], {
      stdio: ['pipe', 'pipe', 'inherit'],
    })
  );
}

// 打开 journal 的子进程：命令与回复都是一行 JSON，见 fixtures/journal-child.mjs。
export function journalChild(...args: string[]) {
  const proc = connect(
    spawn(process.execPath, [fileURLToPath(journalEntry), ...args], {
      stdio: ['pipe', 'pipe', 'inherit'],
    })
  );
  return {
    ...proc,
    async reply(): Promise<any> {
      return JSON.parse(await proc.next());
    },
    call(...command: unknown[]) {
      proc.send(JSON.stringify(command));
    },
  };
}

// 结束仍在运行的子进程并等它们退出：被暂停的先 SIGCONT 再 SIGKILL。测试失败时同样要调用。
export async function reap() {
  await Promise.all(
    [...running].map(([proc, exited]) => {
      proc.kill('SIGCONT');
      proc.kill('SIGKILL');
      return exited;
    })
  );
}

function connect(proc: ChildProcessByStdio<Writable, Readable, null>) {
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const exited = once(proc, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  running.set(proc, exited);
  void exited.then(() => running.delete(proc));
  return {
    pid: proc.pid!,
    async next(): Promise<string> {
      const { value, done } = await lines.next();
      if (done) {
        throw new Error(`child ended without output: ${(await exited).join(' ')}`);
      }
      return value;
    },
    send(line: string) {
      proc.stdin.write(`${line}\n`);
    },
    signal(name: NodeJS.Signals) {
      proc.kill(name);
    },
    async kill() {
      proc.kill('SIGKILL');
      return (await exited)[1];
    },
    async exit() {
      return (await exited)[0];
    },
  };
}

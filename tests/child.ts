// 真实子进程：父进程等子进程输出约定的行再动作，时序完全由信号决定。
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const entry = new URL('./fixtures/sqlite-child.mjs', import.meta.url);

export function child(...args: string[]) {
  const proc = spawn(process.execPath, [fileURLToPath(entry), ...args], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const lines = createInterface({ input: proc.stdout })[Symbol.asyncIterator]();
  const exited = once(proc, 'exit') as Promise<[number | null, NodeJS.Signals | null]>;
  return {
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
    async kill() {
      proc.kill('SIGKILL');
      return (await exited)[1];
    },
    async exit() {
      return (await exited)[0];
    },
  };
}

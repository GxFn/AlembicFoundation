// PROC-6 测试的写出方：忽略 SIGTERM，用 writeSync 向 fd 1 循环写满 64 MB，累加每次实际写出的
// 字节数；遇到 EPIPE 停下，把已写出的字节数写进 argv[2]。
// 不碰 process.stdout 与 console：它们会把 fd 1 设成非阻塞，writeSync 就会得到 EAGAIN。
// Node 启动时把继承来的信号处置恢复为默认，shell 的 trap 管不到这里，所以自己忽略 SIGTERM。
import { writeFileSync, writeSync } from 'node:fs';

process.on('SIGTERM', () => {});
const total = 64 << 20;
const chunk = new Uint8Array(1 << 16);
let written = 0;
try {
  while (written < total) {
    written += writeSync(1, chunk, 0, Math.min(chunk.length, total - written));
  }
} catch (error) {
  if (error.code !== 'EPIPE') {
    throw error;
  }
}
writeFileSync(process.argv[2], String(written));

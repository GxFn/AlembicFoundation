// 构建 lang-apple 的读取程序：只在 macOS 上用 xcrun clang 编译本机架构的程序，不链接 Xcode 中的库
// （运行时 dlopen）。其他平台没有 Xcode，跳过；适配器在那里只会报告 toolchain-missing。
import { execFileSync } from 'node:child_process';

const source = 'packages/lang-apple/native/apple-index-reader.c';
const output = 'packages/lang-apple/dist/apple-index-reader';
if (process.platform === 'darwin') {
  execFileSync('xcrun', ['clang', '-O2', '-Wall', '-Wextra', '-Werror', '-o', output, source], {
    stdio: 'inherit',
  });
} else {
  process.stdout.write(`native: skipped ${output} (needs macOS with Xcode)\n`);
}

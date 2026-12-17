// 签入内容检查：会被签入的文件（已跟踪加未忽略的未跟踪文件）不得包含本机绝对路径、
// 当前用户名、家目录或邮箱地址。匹配规则在运行时取本机信息，脚本自身不含任何个人信息。
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';
import { finish, read, root } from './lib.mjs';

const literal = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const rules = [
  ['absolute user path', /\/(Users|home)\/[A-Za-z0-9._-]+/],
  ['temporary directory path', /\/private\/(tmp|var)\/|\/var\/folders\//],
  ['email address', /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
  ['home directory', new RegExp(literal(homedir()))],
];
const user = userInfo().username;
// CI 机器的用户名是通用词（runner），会误伤同名依赖，也不是任何人的信息。
if (user.length >= 3 && !process.env.CI) {
  rules.push(['user name', new RegExp(`\\b${literal(user)}\\b`, 'i')]);
}

const files = execFileSync(
  'git',
  ['ls-files', '--cached', '--others', '--exclude-standard', '-z'],
  {
    cwd: root,
    encoding: 'utf8',
  }
)
  .split('\0')
  .filter((f) => f && existsSync(join(root, f)));

const problems = [];
for (const file of files) {
  const text = read(file);
  if (text.includes('\0')) {
    continue; // 跳过二进制文件
  }
  for (const [label, pattern] of rules) {
    // LICENSE 的版权人是作者指定的姓名，恰与本机用户名相同（plan.md 第 6 节 2026-12-16）。
    if (file === 'LICENSE' && label === 'user name') {
      continue;
    }
    const lines = text.split('\n');
    const at = lines.findIndex((line) => pattern.test(line));
    if (at >= 0) {
      problems.push(`${file}:${at + 1}: ${label}`);
    }
  }
}

finish('privacy', problems, `${files.length} files free of local paths and personal data`);

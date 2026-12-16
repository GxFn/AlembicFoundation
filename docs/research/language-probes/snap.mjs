// 目录快照：路径、类型、大小、mtime、内容摘要。用于证明探测不改变项目目录。
import fs from 'node:fs'; import path from 'node:path'; import crypto from 'node:crypto';
const root = path.resolve(process.argv[2]); const skip = new Set((process.argv[3] ?? '').split(',').filter(Boolean));
const out = [];
(function walk(d) {
  for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const p = path.join(d, e.name); const rel = path.relative(root, p);
    if (skip.has(e.name)) { out.push(`${rel}\tSKIPPED`); continue; }
    const st = fs.lstatSync(p);
    if (e.isDirectory()) { out.push(`${rel}/\t${st.mtimeMs}`); walk(p); }
    else if (e.isSymbolicLink()) out.push(`${rel}@\t${fs.readlinkSync(p)}`);
    else out.push(`${rel}\t${st.size}\t${st.mtimeMs}\t${crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 16)}`);
  }
})(root);
const all = out.join('\n'); console.log(`${out.length} entries ${crypto.createHash('sha256').update(all).digest('hex').slice(0, 16)}`);
if (process.argv[4]) fs.writeFileSync(process.argv[4], all);

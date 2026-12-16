// 最小 LSP 客户端：initialize → didOpen → 若干请求 → shutdown。参数：工作区目录 JSON 脚本文件，命令行余下为服务器命令。
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import { pathToFileURL } from 'node:url';
const [script, ...cmd] = process.argv.slice(2); const plan = JSON.parse(fs.readFileSync(script, 'utf8'));
const child = spawn(cmd[0], cmd.slice(1), { cwd: plan.cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env });
let buf = Buffer.alloc(0), seq = 0; const waits = new Map(); let stderr = '';
child.stderr.on('data', (d) => { stderr += d; });
child.stdout.on('data', (d) => { buf = Buffer.concat([buf, d]);
  for (;;) { const h = buf.indexOf('\r\n\r\n'); if (h < 0) break; const len = Number(/Content-Length: (\d+)/i.exec(buf.subarray(0, h).toString())[1]);
    if (buf.length < h + 4 + len) break; const msg = JSON.parse(buf.subarray(h + 4, h + 4 + len).toString()); buf = buf.subarray(h + 4 + len);
    if (msg.id != null && waits.has(msg.id)) { waits.get(msg.id)(msg); waits.delete(msg.id); }
    else if (msg.id != null && msg.method) send({ id: msg.id, result: msg.method === 'workspace/configuration' ? (msg.params.items ?? []).map(() => plan.settings ?? {}) : null }); } });
const send = (m) => { const s = JSON.stringify({ jsonrpc: '2.0', ...m }); child.stdin.write(`Content-Length: ${Buffer.byteLength(s)}\r\n\r\n${s}`); };
const rpc = (method, params) => new Promise((r) => { const id = ++seq; waits.set(id, r); send({ id, method, params }); });
const uri = (f) => pathToFileURL(`${plan.cwd}/${f}`).href; const t0 = performance.now();
await rpc('initialize', { processId: process.pid, rootUri: pathToFileURL(plan.cwd).href, workspaceFolders: [{ uri: pathToFileURL(plan.cwd).href, name: 'w' }], capabilities: {}, initializationOptions: plan.init ?? {} });
send({ method: 'initialized', params: {} });
for (const f of plan.open) send({ method: 'textDocument/didOpen', params: { textDocument: { uri: uri(f), languageId: plan.lang, version: 1, text: fs.readFileSync(`${plan.cwd}/${f}`, 'utf8') } } });
for (const q of plan.queries) { const r = await rpc(q.method, { textDocument: { uri: uri(q.file) }, position: { line: q.line, character: q.character }, context: { includeDeclaration: false } });
  const locs = (Array.isArray(r.result) ? r.result : r.result ? [r.result] : []).map((l) => `${(l.uri ?? l.targetUri).split('/').pop()}:${(l.range ?? l.targetSelectionRange).start.line + 1}`);
  console.log(q.method, `${q.file}:${q.line + 1}`, JSON.stringify(locs), r.error ? JSON.stringify(r.error) : ''); }
if (plan.waitMs) await new Promise((r) => setTimeout(r, plan.waitMs));
await rpc('shutdown', null); send({ method: 'exit' }); await new Promise((r) => child.on('exit', r));
console.log('ms', Math.round(performance.now() - t0)); if (process.env.LSP_STDERR) console.log(stderr.slice(-800));

// 2026-09-05 通用 MCP stdio 探针：列工具面，可选调用一个工具。
// 用法：node mcp-probe.mjs <cmd> [args...] -- [toolName] [jsonArgs]
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const cmdParts = sep === -1 ? argv : argv.slice(0, sep);
const callParts = sep === -1 ? [] : argv.slice(sep + 1);
const [toolName, toolArgs] = callParts;

const p = spawn(cmdParts[0], cmdParts.slice(1), { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '';
const pending = new Map();
let id = 0;
p.stdout.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    let m; try { m = JSON.parse(line); } catch { continue; }
    if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
  }
});
p.stderr.on('data', (d) => process.stderr.write('[srv] ' + d));
const rpc = (method, params) => new Promise((res) => {
  const myId = ++id; pending.set(myId, res);
  p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: myId, method, params }) + '\n');
});

const t0 = Date.now();
console.log(JSON.stringify(await rpc('initialize', {
  protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'aom-probe', version: '1' },
}), null, 1).slice(0, 1200));
p.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

const tools = await rpc('tools/list', {});
const list = tools.result?.tools ?? [];
console.log(`\n=== ${list.length} tools`);
for (const t of list) console.log(`- ${t.name}: ${(t.description || '').split('\n')[0].slice(0, 160)}`);

if (toolName) {
  console.log(`\n=== call ${toolName} ${toolArgs}`);
  const r = await rpc('tools/call', { name: toolName, arguments: JSON.parse(toolArgs || '{}') });
  console.log(`(${Date.now() - t0}ms)`, JSON.stringify(r).slice(0, 4000));
}
p.kill('SIGTERM');
process.exit(0);

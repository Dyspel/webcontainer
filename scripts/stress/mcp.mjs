// node mcp.mjs <requests> [out.json] — drive `webcontainer-mcp` over stdio
import { spawn, execSync } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
const N = Number(process.argv[2] || 2000), OUT = process.argv[3] || 'mcp.json';
const dir = (await import('node:path')).join((await import('node:os')).tmpdir(), 'wc-stress-mcp-project'); rmSync(dir, { recursive: true, force: true }); mkdirSync(dir + '/src', { recursive: true });
for (let i = 0; i < 20; i++) writeFileSync(`${dir}/src/f${i}.js`, `export const x${i} = 'SEED-${i}';\n`);
const child = spawn(process.execPath, ['node_modules/.bin/webcontainer-mcp', '--dir', dir], { stdio: ['pipe', 'pipe', 'pipe'] });
let buf = '', stderr = '';
const pending = new Map(), got = new Map(), extra = [], fails = [], rss = [];
child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
child.stdout.on('data', (d) => {
  buf += d; let k;
  while ((k = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, k); buf = buf.slice(k + 1); if (!line.trim()) continue;
    let m; try { m = JSON.parse(line); } catch { fails.push('unparseable line: ' + line.slice(0, 200)); continue; }
    const arr = Array.isArray(m) ? m : [m];
    for (const r of arr) {
      if (r.id === undefined || r.id === null) { extra.push(r); continue; }
      got.set(r.id, (got.get(r.id) || 0) + 1);
      const p = pending.get(r.id); if (p) { pending.delete(r.id); p(r); } else if (got.get(r.id) > 1) fails.push('duplicate response ' + r.id);
    }
  }
});
const send = (o) => child.stdin.write((typeof o === 'string' ? o : JSON.stringify(o)) + '\n');
let id = 0;
const req = (method, params, timeoutMs = 120000) => new Promise((res) => {
  const my = ++id; const t = setTimeout(() => { if (pending.delete(my)) res({ timeout: true, id: my, method }); }, timeoutMs);
  pending.set(my, (r) => { clearTimeout(t); res(r); });
  send({ jsonrpc: '2.0', id: my, method, params });
  return my;
});
const callTool = (name, args) => req('tools/call', { name, arguments: args });
const childRss = () => { try { return Math.round(Number(execSync(`ps -o rss= -p ${child.pid}`).toString().trim()) / 1024); } catch { return null; } };

const t0 = Date.now();
const init = await req('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'stress', version: '1' } }, 120000);
if (!init.result) { console.log('init failed', JSON.stringify(init).slice(0, 500), stderr.slice(-1500)); process.exit(1); }
send({ jsonrpc: '2.0', method: 'notifications/initialized' });
const list = await req('tools/list', {});
const toolNames = (list.result?.tools ?? []).map((x) => x.name);

const lat = [];
let done = 0, cancelledSent = 0;
async function one(i) {
  const s = performance.now();
  const kind = i % 10;
  let r;
  if (kind === 0) r = await callTool('write_file', { path: `src/w${i % 50}.js`, content: `export const w = ${i};\n` });
  else if (kind === 1) r = await callTool('read_file', { path: `src/f${i % 20}.js` });
  else if (kind === 2) r = await callTool('search', { query: 'SEED-', path: 'src' });
  else if (kind === 3) r = await callTool('exec', { command: `node -e "console.log(${i})"` });
  else if (kind === 4) r = await callTool('list_files', { path: 'src' });
  else if (kind === 5) r = await req('ping', {});
  else if (kind === 6) r = await callTool('no_such_tool', {});
  else if (kind === 7) r = await callTool('read_file', { nope: 1 });
  else if (kind === 8) { r = await req('no/such/method', {}); }
  else if (process.env.NOCANCEL) { r = await req('ping', {}); }
  else {
    // a long exec that we cancel: expect no response for it
    const my = ++id; cancelledSent++;
    pending.set(my, (x) => fails.push('response for a cancelled call: ' + JSON.stringify(x).slice(0, 200)));
    send({ jsonrpc: '2.0', id: my, method: 'tools/call', params: { name: 'exec', arguments: { command: 'node -e "setInterval(() => {}, 1000)"' } } });
    await new Promise((x) => setTimeout(x, 50));
    send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: my, reason: 'stress' } });
    setTimeout(() => pending.delete(my), 5000);
    r = { cancelled: true };
  }
  lat.push(performance.now() - s);
  if (r.timeout) fails.push(`timeout ${r.method} #${r.id}`);
  else if (kind <= 4 && (r.error || r.result?.isError)) fails.push(`tool error kind ${kind}: ` + JSON.stringify(r).slice(0, 300));
  else if (kind === 3 && !JSON.stringify(r.result).includes(String(i))) fails.push('exec output missing ' + i);
  else if (kind === 6 && !(r.error?.code === -32602 || r.result?.isError)) fails.push('unknown tool: ' + JSON.stringify(r).slice(0, 200));
  else if (kind === 7 && !(r.result?.isError || r.error?.code === -32602)) fails.push('bad args accepted: ' + JSON.stringify(r).slice(0, 200));
  else if (kind === 8 && r.error?.code !== -32601) fails.push('unknown method: ' + JSON.stringify(r).slice(0, 200));
  done++;
}
// malformed input should get -32700 with id null, not kill the server
send('{this is not json');
let next = 0;
const workers = Array.from({ length: 20 }, async () => { while (next < N) { const i = next++; await one(i); if (i % 200 === 0) rss.push({ i, s: Math.round((Date.now() - t0) / 1000), mb: childRss() }); } });
await Promise.all(workers);
await new Promise((x) => setTimeout(x, 6000));
const parseErr = extra.filter((e) => e.error?.code === -32700).length + [...got.keys()].length * 0;
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]); };
const res = { requests: N, seconds: Math.round((Date.now() - t0) / 1000), tools: toolNames.length, done, cancelledSent, failCount: fails.length, fails: fails.slice(0, 40), p50: pct(lat, 0.5), p95: pct(lat, 0.95), max: pct(lat, 1), rss, parseErrorReplies: parseErr, stillPending: pending.size, alive: child.exitCode === null, stderrTail: stderr.slice(-600) };
writeFileSync(OUT, JSON.stringify(res, null, 1));
console.log(JSON.stringify({ ...res, fails: res.fails.slice(0, 8), stderrTail: undefined, rss: [res.rss[0], res.rss.at(-1)] }));
child.stdin.end(); setTimeout(() => process.exit(0), 3000);

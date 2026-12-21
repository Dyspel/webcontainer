// node --expose-gc manyc.mjs <containers> <cycles> [boot|node]
import { writeFileSync } from 'node:fs';
const [N = '10', CYCLES = '4', MODE = 'node'] = process.argv.slice(2);
const { bootNode } = await import('@dyspel/webcontainer/node');
const { WebContainer } = await import('@dyspel/webcontainer');
const fails = [], mem = [];
const F = (what, d) => { if (fails.length < 100) fails.push(what + ': ' + String(d).slice(0, 300)); };
const gcMB = () => { for (let k = 0; k < 4; k++) globalThis.gc?.(); return Math.round(process.memoryUsage().heapUsed / 1048576); };
const runOut = async (c, cmd, args) => { const r = await c.exec(cmd, args); return (r.stdout ?? '').trim(); };
for (let cycle = 0; cycle < Number(CYCLES); cycle++) {
  const t0 = Date.now();
  let cs;
  try {
    cs = MODE === 'boot'
      ? await Promise.all(Array.from({ length: Number(N) }, () => WebContainer.boot()))
      : await Promise.all(Array.from({ length: Number(N) }, () => bootNode()));
  } catch (e) { F('boot ' + MODE, e?.message || e); break; }
  const bootMs = Date.now() - t0;
  // 1. files are per container
  await Promise.all(cs.map((c, k) => c.fs.writeFile('id.txt', 'C' + k)));
  const ids = await Promise.all(cs.map((c) => runOut(c, 'node', ['-e', "process.stdout.write(require('fs').readFileSync('id.txt','utf8'))"])));
  ids.forEach((v, k) => { if (v !== 'C' + k) F('file crossed', `container ${k} read ${v}`); });
  // 2. a server on the same port in every container, each answering with its own id
  await Promise.all(cs.map((c, k) => c.fs.writeFile('s.cjs', `require('http').createServer((q,s)=>s.end('S${k}')).listen(4500, () => console.log('up'))`)));
  const servers = await Promise.all(cs.map((c) => c.exec('node s.cjs', { waitForPort: 4500, timeoutMs: 30000 }).catch((e) => ({ err: e.message }))));
  servers.forEach((s, k) => { if (s.err || !s.process) F('server start', `container ${k}: ${s.err || JSON.stringify(s).slice(0, 200)}`); });
  const got = await Promise.all(cs.map((c) => runOut(c, 'node', ['-e', "require('http').get('http://localhost:4500/', r => { let b=''; r.on('data', d => b += d); r.on('end', () => console.log(b)); }).on('error', e => console.log('ERR ' + e.code))"])));
  got.forEach((v, k) => { if (v !== 'S' + k) F('server crossed', `container ${k} got ${v}`); });
  // 3. a watcher in container 0 must not see writes in the others
  await cs[0].fs.writeFile('w.cjs', "const fs=require('fs'); fs.watch('.', (e,n) => { if (n === 'other.txt') console.log('SAW ' + n); }); setTimeout(() => process.exit(0), 2500); console.log('watching');");
  const w = await cs[0].spawn('node', ['w.cjs']); let wout = ''; w.output.pipeTo(new WritableStream({ write: (t) => { wout += t; } }));
  for (let i = 0; i < 100 && !wout.includes('watching'); i++) await new Promise((r) => setTimeout(r, 20));
  await Promise.all(cs.slice(1).map((c) => c.fs.writeFile('other.txt', 'x')));
  await Promise.all(cs.slice(1).map((c) => c.exec('node', ['-e', "require('fs').writeFileSync('other.txt','y')"])));
  await w.exit;
  if (wout.includes('SAW other.txt')) F('watch crossed', 'container 0 saw other.txt written only in other containers: ' + wout.trim().split('\n').length + ' lines');
  // stop servers, tear down
  for (const s of servers) try { s.process?.kill?.(); } catch {}
  const td = Date.now();
  await Promise.all(cs.map((c) => (c.teardown ? c.teardown() : null)));
  cs = null;
  await new Promise((r) => setTimeout(r, 200));
  mem.push({ cycle, bootMs, teardownMs: Date.now() - td, heapMB: gcMB(), rssMB: Math.round(process.memoryUsage().rss / 1048576) });
  console.log(JSON.stringify(mem.at(-1)), 'fails so far', fails.length);
}
writeFileSync(`many-containers-${MODE}.json`, JSON.stringify({ N, CYCLES, MODE, fails, mem }, null, 1));
console.log('fails', fails.length); for (const f of [...new Set(fails)].slice(0, 12)) console.log('  ' + f);
process.exit(0);

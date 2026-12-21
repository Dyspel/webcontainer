// node tools.mjs <ops> [out.json]   (or: scripts/stress/run.sh node tools <ops>)
// Thousands of mixed tool calls on one bootNode() container, each checked
// against a model of what the files should be.
import { bootNode } from '@dyspel/webcontainer/node';
import { createContainerTools } from '@dyspel/webcontainer';
import { writeFileSync } from 'node:fs';

const N = Number(process.argv[2] || 2000);
const OUT = process.argv[3] || 'toolstress.json';
let seed = 12345;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const lat = {}, fails = [], mem = [], firsts = {};
const model = new Map();          // path -> content, for container "main"
const snaps = [];                 // { id, files: Map }
let calls = 0;

const c = await bootNode();
const t = createContainerTools(c);
async function call(name, args, opts) {
  const s = performance.now();
  const r = await t.call(name, args, opts);
  (lat[name] ??= []).push(performance.now() - s);
  calls++;
  if (!firsts[name]) firsts[name] = { isError: r.isError, structured: JSON.stringify(r.structuredContent ?? null).slice(0, 400), text: (r.content?.[0]?.text ?? '').slice(0, 300) };
  return r;
}
const sc = (r) => r.structuredContent ?? {};
const text = (r) => r.content.filter((x) => x.type === 'text').map((x) => x.text).join('\n');
function fail(what, detail) { if (fails.length < 200) fails.push({ call: calls, what, detail: String(detail).slice(0, 600) }); }

async function readBack(path, want, tag) {
  const r = await call('read_file', { path, lineCount: 100000 });
  const got = sc(r).content ?? sc(r).text;
  if (r.isError) return fail(tag + ' read error', text(r));
  if (typeof got === 'string') { if (got !== want.replace(/\n$/, '')) fail(tag + ' content mismatch', JSON.stringify({ path, want: want.slice(0, 80), got: got.slice(0, 80) })); }
  else {
    const body = text(r).split('\n').slice(1).join('\n');
    if (!body.includes(want.split('\n')[0])) fail(tag + ' content mismatch (text)', JSON.stringify({ path, want: want.slice(0, 80), got: body.slice(0, 120) }));
  }
}

const files = Array.from({ length: 40 }, (_, i) => `src/m${i % 8}/f${i}.js`);
const lineset = (i, v) => Array.from({ length: 12 }, (_, k) => `const v${k} = ${k === 5 ? `'MARK-${i}-${v}'` : k};`).join('\n') + '\n';
const t0 = Date.now();
for (let i = 0; i < N; i++) {
  const op = pick(['write', 'write', 'patch', 'patch', 'read', 'search', 'list', 'exec', 'exec', 'execfail', 'snap']);
  try {
    if (op === 'write' || (op !== 'write' && model.size < 5)) {
      const p = pick(files), v = Math.floor(rnd() * 1e6), body = lineset(i, v);
      const r = await call('write_file', { path: p, content: body });
      if (r.isError) fail('write error', text(r)); else model.set(p, body);
      if (rnd() < 0.3) await readBack(p, body, 'write');
    } else if (op === 'patch') {
      const p = pick([...model.keys()]), old = model.get(p), lines = old.split('\n');
      const k = 5, nv = `const v5 = 'PATCH-${i}';`;
      const patch = `--- a/${p}\n+++ b/${p}\n@@ -${k - 1},5 +${k - 1},5 @@\n ${lines[k - 2]}\n ${lines[k - 1]}\n-${lines[k]}\n+${nv}\n ${lines[k + 1]}\n ${lines[k + 2]}\n`;
      const r = await call('apply_patch', { patch });
      if (r.isError) fail('patch error', text(r));
      else { lines[k] = nv; model.set(p, lines.join('\n')); if (rnd() < 0.5) await readBack(p, model.get(p), 'patch'); }
    } else if (op === 'read') {
      const p = pick([...model.keys()]); await readBack(p, model.get(p), 'read');
    } else if (op === 'search') {
      const want = [...model.values()].filter((b) => b.includes("'MARK-")).length;
      const r = await call('search', { query: "'MARK-", path: 'src', maxResults: 1000 });
      const hits = text(r).split('\n').filter((l) => /^src\/.*:\d+:\d+:/.test(l)).length;
      if (r.isError || hits !== want) fail('search count', JSON.stringify({ want, hits, head: text(r).slice(0, 200) }));
    } else if (op === 'list') {
      const r = await call('list_files', { path: 'src' });
      const listed = text(r).split('\n').filter((l) => /\.js$/.test(l.trim())).length;
      if (r.isError || listed !== model.size) fail('list count', JSON.stringify({ want: model.size, listed, head: text(r).slice(0, 200) }));
    } else if (op === 'exec') {
      const r = await call('exec', { command: `node -e "console.log(${i} * 2); console.error('e${i}')"` });
      const s = sc(r);
      if (r.isError || s.exitCode !== 0 || String(s.stdout).trim() !== String(i * 2) || String(s.stderr).trim() !== `e${i}`) fail('exec', JSON.stringify(s).slice(0, 300));
    } else if (op === 'execfail') {
      const r = await call('exec', { command: `node -e "throw new TypeError('boom${i}')"` });
      const s = sc(r);
      if (s.exitCode === 0 || !JSON.stringify(s.errors ?? []).includes(`boom${i}`)) fail('execfail', JSON.stringify(s).slice(0, 300));
    } else if (op === 'snap') {
      const r = await call('snapshot', { label: 's' + i });
      const id = sc(r).id;
      if (!id) fail('snapshot id', JSON.stringify(sc(r)));
      else snaps.push({ id, files: new Map(model) });
    }
    // periodic heavier checks
    if (i % 97 === 50 && snaps.length) {
      const s = pick(snaps);
      const r = await call('restore', { id: s.id });
      if (r.isError) fail('restore', text(r));
      else { model.clear(); for (const [k, v] of s.files) model.set(k, v); for (const p of [...model.keys()].slice(0, 5)) await readBack(p, model.get(p), 'after restore'); }
    }
    if (i % 151 === 75) {
      const f = await call('fork', {});
      const id = sc(f).container ?? sc(f).id;
      if (!id) fail('fork id', JSON.stringify(sc(f)));
      else {
        const p = pick([...model.keys()]);
        await call('write_file', { path: p, content: 'FORK-ONLY\n', container: id });
        const fr = await call('read_file', { path: p, container: id });
        if (!text(fr).includes('FORK-ONLY')) fail('fork write not visible in fork', text(fr).slice(0, 200));
        await readBack(p, model.get(p), 'main after fork write');
        const e = await call('exec', { command: 'node -e "console.log(42)"', container: id });
        if (String(sc(e).stdout).trim() !== '42') fail('fork exec', JSON.stringify(sc(e)).slice(0, 200));
        const d = await call('discard_fork', { container: id });
        if (d.isError) fail('discard_fork', text(d));
      }
    }
    if (i % 211 === 100) {
      const port = 6000 + (i % 50);
      await c.fs.writeFile('srv.cjs', `require('http').createServer((q, s) => s.end('SRV-${i}')).listen(${port})`);
      const r = await call('exec', { command: 'node srv.cjs', waitForPort: port, timeoutMs: 30000 });
      const proc = sc(r).process;
      if (!proc) fail('server did not start', JSON.stringify(sc(r)).slice(0, 300));
      else {
        const f = await call('fetch_preview', { port, path: '/' });
        if (!text(f).includes(`SRV-${i}`)) fail('fetch_preview', text(f).slice(0, 200));
        const st = await call('stop_process', { process: proc });
        if (st.isError) fail('stop_process', text(st));
        const after = await call('fetch_preview', { port, path: '/', timeoutMs: 3000 });
        if (!after.isError) fail('port still serving after stop', text(after).slice(0, 200));
      }
    }
    if (i % 173 === 90) {
      const r = await call('exec', { command: 'node -e "setInterval(() => {}, 1000)"', timeoutMs: 400 });
      if (!sc(r).timedOut) fail('timeout not reported', JSON.stringify(sc(r)).slice(0, 200));
      const ac = new AbortController(); setTimeout(() => ac.abort(), 200);
      const a = await call('exec', { command: 'node -e "setInterval(() => {}, 1000)"' }, { signal: ac.signal });
      if (sc(a).exitCode === 0 && !a.isError) fail('abort ignored', JSON.stringify(sc(a)).slice(0, 200));
    }
  } catch (e) { fail('threw ' + op, e?.stack || e); }
  if (i % 100 === 0) {
    const m = process.memoryUsage();
    mem.push({ i, s: Math.round((Date.now() - t0) / 1000), rssMB: Math.round(m.rss / 1048576), heapMB: Math.round(m.heapUsed / 1048576), snaps: snaps.length });
    writeFileSync(OUT, JSON.stringify({ progress: i, calls, fails: fails.length, mem: mem.slice(-3) }));
  }
  if (snaps.length > 40) { const old = snaps.shift(); await call('delete_snapshot', { id: old.id }); }
}
const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]); };
const latency = Object.fromEntries(Object.entries(lat).map(([k, v]) => [k, { n: v.length, p50: pct(v, 0.5), p95: pct(v, 0.95), max: pct(v, 1) }]));
const leftover = await call('list_snapshots', {});
t.dispose();
const res = { calls, seconds: Math.round((Date.now() - t0) / 1000), failCount: fails.length, fails: fails.slice(0, 60), latency, mem, firsts, snapshotsLeft: (sc(leftover).snapshots ?? []).length };
writeFileSync(OUT, JSON.stringify(res, null, 1));
console.log(JSON.stringify({ calls: res.calls, seconds: res.seconds, failCount: res.failCount, memFirst: mem[0], memLast: mem.at(-1) }));
for (const f of fails.slice(0, 12)) console.log('FAIL', f.call, f.what, f.detail.slice(0, 300));
await c.teardown?.();
process.exit(0);

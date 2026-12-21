// Stress a dev server inside one container: parallel request bursts, then a
// long edit loop measuring hot-reload time, with periodic bursts mixed in.
// ?fw=vite|next&minutes=N&conc=50,100,200
import { WebContainer } from '@dyspel/webcontainer';

globalThis.__WC_SW_SCRIPT_URL__ = '/service-worker.js';
const q = new URLSearchParams(location.search);
const FW = q.get('fw') || 'vite';
const MINUTES = Number(q.get('minutes') || 10);
const CONC = (q.get('conc') || '50,100,200').split(',').map(Number);
const SNAP = q.get('snap') === '1';
const R = (window.__r = { fw: FW, minutes: MINUTES, phase: 'start', steps: {}, bursts: [], edits: [], heap: [], devErrors: [], snaps: { taken: 0, restores: 0, restoreMs: [], hmrAfterRestoreMs: [], fails: [] }, done: false });
const el = document.getElementById('log');
const say = (s) => { el.textContent += s + '\n'; };
const now = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let container, devOut = '', devExit = null;
async function run(cmd, args, opts) {
  const p = await container.spawn(cmd, args, opts);
  let out = '';
  p.output.pipeTo(new WritableStream({ write: (t) => { out += t; } }));
  return { code: await p.exit, out };
}
async function step(name, fn) {
  const s = now();
  try { const detail = await fn(); R.steps[name] = { ok: true, ms: Math.round(now() - s), detail }; }
  catch (e) { R.steps[name] = { ok: false, ms: Math.round(now() - s), error: String(e?.stack || e).slice(0, 8000) }; }
  say(`${R.steps[name].ok ? 'ok  ' : 'FAIL'} ${name} ${R.steps[name].ms}ms`);
  return R.steps[name].ok;
}
const pct = (a, p) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return Math.round(s[Math.min(s.length - 1, Math.floor(p * s.length))]); };

async function burst(url, paths, n, tag) {
  const t0 = now();
  const res = await Promise.all(Array.from({ length: n }, async (_, i) => {
    const path = paths[i % paths.length];
    const s = now();
    try {
      const r = await fetch(new URL(path, url), { signal: AbortSignal.timeout(90000), cache: 'no-store' });
      const body = await r.text();
      return { path, status: r.status, ms: now() - s, len: body.length };
    } catch (e) { return { path, status: 'ERR ' + (e?.name || e), ms: now() - s }; }
  }));
  const statuses = {};
  for (const r of res) statuses[r.status] = (statuses[r.status] || 0) + 1;
  const bad = res.filter((r) => r.status !== 200 && !(r.path.includes('missing') && r.status === 404));
  const rec = { tag, n, wallMs: Math.round(now() - t0), p50: pct(res.map((r) => r.ms), 0.5), p95: pct(res.map((r) => r.ms), 0.95), max: pct(res.map((r) => r.ms), 1), statuses, bad: bad.slice(0, 5).map((r) => `${r.path} ${r.status}`) };
  R.bursts.push(rec);
  return rec;
}
async function healthy(url) {
  const s = now();
  try { const r = await fetch(url, { signal: AbortSignal.timeout(20000), cache: 'no-store' }); await r.text(); return { status: r.status, ms: Math.round(now() - s) }; }
  catch (e) { return { status: 'ERR ' + e?.name, ms: Math.round(now() - s) }; }
}
const frameText = () => { try { return document.getElementById('preview').contentDocument?.body?.innerText || ''; } catch { return ''; } };
async function waitFrame(needle, ms) {
  const end = Date.now() + ms;
  const re = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?!\\d)');   // STRESS-20 must not match STRESS-200
  while (Date.now() < end) { if (re.test(frameText())) return true; await sleep(50); }
  return false;
}
function heap() {
  const m = performance.memory;
  if (m) R.heap.push({ t: Math.round(now() / 1000), usedMB: Math.round(m.usedJSHeapSize / 1048576) });
}

const APPS = {
  vite: {
    port: 5175, file: 'src/App.tsx', paths: ['/', '/src/main.tsx', '/src/App.tsx', '/@vite/client', '/src/index.css', '/src/App.css', '/@react-refresh', '/missing-file.js'],
    async create() {
      const r = await run('npm', ['create', 'vite@latest', 'app', '--', '--template', 'react-ts', '--no-interactive']);
      if (r.code !== 0) throw new Error(r.out.slice(-800));
      const src = await container.fs.readFile('app/src/App.tsx', 'utf-8');
      await container.fs.writeFile('app/src/App.tsx', src.replace(/<h1>[^<]*<\/h1>/, '<h1>STRESS-0</h1>'));
      const i = await run('npm', ['install'], { cwd: 'app' });
      if (i.code !== 0) throw new Error(i.out.slice(-800));
    },
    args: ['run', 'dev', '--', '--port', '5175'],
  },
  next: {
    port: 3005, file: 'app/page.js', paths: ['/', '/', '/_next/static/chunks/webpack.js', '/missing-page'],
    async create() {
      await container.fs.mkdir('app/app', { recursive: true });
      await container.mount({
        'package.json': { file: { contents: JSON.stringify({ name: 'nx', private: true, scripts: { dev: 'next dev -p 3005' }, dependencies: { next: '^15.5.0', react: '^19.1.0', 'react-dom': '^19.1.0' } }) } },
        'app/layout.js': { file: { contents: 'export default function L({children}){return <html><body>{children}</body></html>}' } },
        'app/page.js': { file: { contents: 'export default function P(){return <main>STRESS-0</main>}' } },
      }, { mountPoint: 'app' });
      const i = await run('npm', ['install'], { cwd: 'app' });
      if (i.code !== 0) throw new Error(i.out.slice(-800));
    },
    args: ['run', 'dev'],
  },
};
const A = APPS[FW];

try {
  await step('boot', async () => { container = await WebContainer.boot(); return container.workdir; });
  await step('install', () => A.create());
  let url;
  await step('dev-ready', async () => {
    const ready = new Promise((res) => container.on('server-ready', (port, u) => { if (port === A.port) res(u); }));
    const dev = await container.spawn('npm', A.args, { cwd: 'app' });
    dev.output.pipeTo(new WritableStream({ write: (t) => {
      devOut = (devOut + t).slice(-20000);
      for (const line of t.split('\n')) if (/error|exception|unhandled/i.test(line) && R.devErrors.length < 200) R.devErrors.push(line.slice(0, 300));
    } }));
    dev.exit.then((c) => { devExit = c; });
    url = await Promise.race([ready, sleep(300000).then(() => { throw new Error('no server-ready: ' + devOut.slice(-2000)); })]);
    document.getElementById('preview').src = url;
    if (!(await waitFrame('STRESS-0', 240000))) throw new Error('preview never showed STRESS-0: ' + frameText().slice(0, 300));
    return url;
  });
  if (!url || !R.steps['dev-ready'].ok) throw new Error('no dev server');

  if (FW === 'vite') await step('ws-probe', async () => {
    const w = document.getElementById('preview').contentWindow;
    const info = { shim: w.WebSocket?.name, controlled: !!w.navigator.serviceWorker?.controller, href: w.location.href, events: [] };
    const wsUrl = 'ws://' + w.location.host + '/';   // where Vite's own client connects (its base path)
    const client = FW === 'vite' ? await (await fetch(new URL('@vite/client', w.location.href))).text() : '';
    const tok = (client.match(/wsToken = "([^"]+)"/) || [])[1];
    info.token = !!tok;
    info.clientLines = (client.match(/^.*(?:socketHost|__HMR_PORT__|hmrPort|serverHost|directSocketHost|importMetaUrl).*$/gm) || []).slice(0, 10).map((l) => l.trim().slice(0, 160));
    const ws = new w.WebSocket(wsUrl + '?token=' + (tok || 'probe'), 'vite-hmr');
    const t = now();
    ws.addEventListener('open', () => info.events.push('open ' + Math.round(now() - t)));
    ws.addEventListener('message', (e) => info.events.push('msg ' + String(e.data).slice(0, 80)));
    ws.addEventListener('close', (e) => info.events.push('close ' + e.code + ' ' + e.reason));
    ws.addEventListener('error', () => info.events.push('error'));
    const code = 'const M = require("ws"); console.log("ws-module", typeof M, Object.keys(M).slice(0, 8).join(",")); const W = typeof M === "function" ? M : (M.WebSocket || M.default); const ws = new W("ws://localhost:' + A.port + '/?token=' + tok + '", "vite-hmr"); const t = Date.now();'
      + 'ws.on("open", () => console.log("open", Date.now() - t)); ws.on("message", (m) => { console.log("msg", String(m).slice(0, 80)); process.exit(0); });'
      + 'ws.on("error", (e) => console.log("error", e.message)); ws.on("close", (c) => console.log("close", c)); setTimeout(() => { console.log("timeout"); process.exit(0); }, 4000);';
    await container.fs.writeFile('app/wsprobe.cjs', code);
    const g = await container.exec('node', ['wsprobe.cjs'], { cwd: 'app', timeoutMs: 15000 });
    info.guest = (g.stdout + g.stderr).trim().slice(0, 600);
    await sleep(1000);
    info.readyState = ws.readyState; info.url = wsUrl;
    try { ws.close(); } catch {}
    if (!info.events.some((e) => e.startsWith('msg'))) throw new Error(JSON.stringify(info));
    return info;
  });
  R.phase = 'bursts';
  for (const n of CONC) {
    await step(`burst-${n}`, async () => {
      const b = await burst(url, A.paths, n, 'cold');
      const h = await healthy(url);
      if (b.bad.length || h.status !== 200) throw new Error(JSON.stringify({ b, h }));
      return { ...b, health: h };
    });
    heap();
  }

  R.phase = 'soak';
  const end = Date.now() + MINUTES * 60000;
  const src0 = await container.fs.readFile(`app/${A.file}`, 'utf-8');
  let i = 0, hmrFail = 0;
  const snapList = [];
  while (Date.now() < end && devExit === null) {
    i++;
    const s = now();
    await container.fs.writeFile(`app/${A.file}`, src0.replace('STRESS-0', `STRESS-${i}`));
    const ok = await waitFrame(`STRESS-${i}`, 30000);
    const ms = Math.round(now() - s);
    R.edits.push(ok ? ms : -ms);
    if (!ok) {
      hmrFail++;
      R.devErrors.push(`edit ${i}: preview did not update in 30s; frame shows ${frameText().slice(0, 120)}`);
      document.getElementById('preview').src = url;       // recover with a reload
      await waitFrame(`STRESS-${i}`, 60000);
    }
    if (i % 10 === 0) { await burst(url, A.paths, 20, 'soak'); heap(); }
    if (SNAP && i % 20 === 0) {
      const sn = await container.snapshot({ label: 'edit-' + i });
      snapList.push({ id: sn.id, i }); R.snaps.taken++;
      if (snapList.length > 10) { const old = snapList.shift(); await container.deleteSnapshot(old.id); }
    }
    if (SNAP && i % 60 === 0 && snapList.length >= 3) {
      const target = snapList[snapList.length - 3];
      const rs = now();
      await container.restore(target.id);
      R.snaps.restoreMs.push(Math.round(now() - rs));
      const onDisk = await container.fs.readFile('app/' + A.file, 'utf-8');
      if (!new RegExp('STRESS-' + target.i + '(?!\\d)').test(onDisk)) R.snaps.fails.push('edit ' + i + ': file after restore lacks STRESS-' + target.i);
      const hs = now();
      const shown = await waitFrame('STRESS-' + target.i, 30000);
      if (shown) R.snaps.hmrAfterRestoreMs.push(Math.round(now() - hs));
      else { R.snaps.fails.push('edit ' + i + ': preview never showed restored STRESS-' + target.i + '; shows ' + frameText().slice(0, 60)); document.getElementById('preview').src = url; await waitFrame('STRESS-' + target.i, 60000); }
      R.snaps.restores++;
    }
    if (i % 25 === 0) say(`edit ${i} hmr p50 ${pct(R.edits.filter((x) => x > 0), 0.5)}ms fails ${hmrFail}`);
    await sleep(500);
  }
  R.devExit = devExit;
  const pos = R.edits.filter((x) => x > 0);
  R.summary = {
    edits: i, hmrFail, hmrP50: pct(pos, 0.5), hmrP95: pct(pos, 0.95), hmrMax: pct(pos, 1),
    hmrFirst50P50: pct(pos.slice(0, 50), 0.5), hmrLast50P50: pct(pos.slice(-50), 0.5),
    soakBursts: R.bursts.filter((b) => b.tag === 'soak').length,
    soakBurstBad: R.bursts.filter((b) => b.tag === 'soak' && b.bad.length).length,
    heapFirst: R.heap[0]?.usedMB, heapLast: R.heap.at(-1)?.usedMB, devExit,
    health: await healthy(url),
  };
  R.summary.snaps = { taken: R.snaps.taken, restores: R.snaps.restores, fails: R.snaps.fails.length, restoreP50: pct(R.snaps.restoreMs, 0.5), restoreMax: pct(R.snaps.restoreMs, 1), hmrAfterRestoreP50: pct(R.snaps.hmrAfterRestoreMs, 0.5) };
  await step('soak', async () => { if (hmrFail || R.summary.soakBurstBad || devExit !== null || R.snaps.fails.length) throw new Error(JSON.stringify({ ...R.summary, snapFails: R.snaps.fails.slice(0, 5) })); return R.summary; });
} catch (e) {
  R.fatal = String(e?.stack || e).slice(0, 4000);
} finally {
  R.devTail = devOut.slice(-3000);
  R.phase = 'done';
  R.done = true;
}

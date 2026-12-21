// node stress-drive.mjs <url> <outfile> <minutes>
// Drives the stress page; every 30s writes the page's progress and the RSS of
// this browser's process tree (every descendant of this node process).
import { chromium } from 'playwright';
import { writeFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
const [url, out, minutes = '10'] = process.argv.slice(2);
const b = await chromium.launch();
const page = await b.newPage();
const logs = [], rss = [];
let pageErrors = 0;
page.on('console', (m) => { if ((/error|warn/i.test(m.type()) || /vite|hmr|websocket|ws:|refresh|connect/i.test(m.text())) && logs.length < 300) logs.push(`[${m.type()}] ${m.text()}`.slice(0, 300)); });
const pageErrorMessages = [];
page.on('pageerror', (e) => { pageErrors++; if (pageErrorMessages.length < 20) pageErrorMessages.push(String(e.stack || e.message).slice(0, 600)); });
page.on('websocket', (w) => { logs.push('[ws open] ' + w.url()); w.on('close', () => logs.push('[ws close] ' + w.url())); w.on('socketerror', (e) => logs.push('[ws error] ' + e)); });
page.on('crash', () => logs.push('[CRASH] page crashed'));
function treeRssMB() {
  const rows = execSync('ps -eo pid=,ppid=,rss=').toString().trim().split('\n').map((l) => l.trim().split(/\s+/).map(Number));
  const kids = new Map(); for (const [p, pp] of rows) { if (!kids.has(pp)) kids.set(pp, []); kids.get(pp).push(p); }
  const by = new Map(rows.map(([p, , r]) => [p, r]));
  let sum = 0, n = 0; const st = [...(kids.get(process.pid) || [])];
  while (st.length) { const p = st.pop(); sum += by.get(p) || 0; n++; st.push(...(kids.get(p) || [])); }
  return { mb: Math.round(sum / 1024), procs: n };
}
const t0 = Date.now();
await page.goto(url);
const end = Date.now() + (Number(minutes) + 25) * 60000;
let r;
const dump = () => writeFileSync(out, JSON.stringify({ url, elapsedS: Math.round((Date.now() - t0) / 1000), pageErrors, pageErrorMessages, rss, r, logs: logs.slice(-60) }, null, 1));
while (Date.now() < end) {
  r = await page.evaluate(() => { const x = window.__r; return x && JSON.parse(JSON.stringify({ ...x, edits: x.edits.slice(-2000) })); }).catch((e) => ({ evalError: String(e).slice(0, 300) }));
  rss.push({ s: Math.round((Date.now() - t0) / 1000), phase: r?.phase, ...treeRssMB() });
  dump();
  if (r?.done) break;
  await new Promise((s) => setTimeout(s, 30000));
}
dump();
for (const [k, v] of Object.entries(r?.steps || {})) console.log(v.ok ? 'ok  ' : 'FAIL', k, v.ms + 'ms', String(JSON.stringify(v.ok ? v.detail : v.error)).slice(0, 1500));
console.log(r?.done ? 'done' : 'TIMEOUT', 'fatal', r?.fatal?.slice(0, 1500), 'pageErrors', pageErrors);
console.log('rss MB first/max/last', rss[0]?.mb, Math.max(...rss.map((x) => x.mb)), rss.at(-1)?.mb);
await b.close();

import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join, dirname, resolve as presolve } from 'node:path';
import { fileURLToPath } from 'node:url';
// HYD_MANIFEST defaults to the top-100k manifest in this repository.
// HYD_DEST has no default: it is where tens of gigabytes of packages land.
const MANIFEST = process.env.HYD_MANIFEST || join(
  dirname(fileURLToPath(import.meta.url)),
  '../packages/webcontainer/tests/fixtures/npm-manifest-1m-top100k.json',
);
const DEST = process.env.HYD_DEST;
if (!DEST) {
  console.error('parallel-npm-hydrate: set HYD_DEST to the directory packages are installed into.');
  process.exit(2);
}
const WORKERS = Number(process.env.WORKERS || 96);
const ENTRIES = JSON.parse(readFileSync(MANIFEST, 'utf8'));
const hyd = new Set(readdirSync(DEST));

// BACKFILL=1 re-scans ALREADY-hydrated slugs for undeclared runtime deps the
// target package require()s but that were never installed (peers the author
// expected the consumer to provide — react/lodash/@angular/* etc.). LIMIT=N
// caps the work to a fixed slice for verification.
const BACKFILL = process.env.BACKFILL === '1';
const LIMIT = Number(process.env.LIMIT || 0);

// --- entry-graph static scanner: from a package's resolved entry, follow
// relative requires transitively (budget-capped) and collect EXTERNAL
// specifiers (non-builtin, non-self) that are NOT already present in the
// slug's node_modules. Entry-scoped so it does not over-capture devDeps. ---
const _BUILTINS = new Set([...builtinModules, ...builtinModules.map(m => 'node:' + m), '_http_incoming', '_http_server']);
function _topName(s) { if (s.startsWith('.') || s.startsWith('/') || s.startsWith('node:')) return null; const p = s.split('/'); return s.startsWith('@') ? p.slice(0, 2).join('/') : p[0]; }
function _present(nm, n) { if (n.startsWith('@')) { const [a, b] = n.split('/'); return existsSync(join(nm, a, b)); } return existsSync(join(nm, n)); }
function _resolveRel(from, spec) { const base = presolve(dirname(from), spec); for (const c of [base, base + '.js', base + '.cjs', base + '.mjs', base + '.json', join(base, 'index.js'), join(base, 'index.cjs'), join(base, 'index.mjs')]) { try { if (statSync(c).isFile()) return c; } catch {} } return null; }
function findMissingRuntimeDeps(dir, pkg) {
  const nm = join(dir, 'node_modules');
  const pkgRoot = join(nm, ...(pkg.startsWith('@') ? pkg.split('/') : [pkg]));
  let entry = 'index.js'; try { const p = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8')); entry = p.main || p.module || 'index.js'; } catch {}
  const start = _resolveRel(join(pkgRoot, 'package.json'), entry) || join(pkgRoot, entry);
  const RE = /(?:require\(\s*|import\s+[^'"]*from\s+|import\s*\(\s*|export\s+[^'"]*from\s+)['"]([^'"]+)['"]/g;
  const seen = new Set(); const ext = new Set(); const stack = [start]; let budget = 300;
  while (stack.length && budget > 0) { const f = stack.pop(); if (seen.has(f)) continue; seen.add(f); budget--; let src; try { src = readFileSync(f, 'utf8'); } catch { continue; } let m; RE.lastIndex = 0; while ((m = RE.exec(src))) { const spec = m[1]; if (spec.startsWith('.')) { const r = _resolveRel(f, spec); if (r) stack.push(r); continue; } const t = _topName(spec); if (!t || t === pkg || _BUILTINS.has(t) || _BUILTINS.has(spec)) continue; ext.add(t); } }
  return [...ext].filter(t => !_present(nm, t)).sort();
}

let todo = BACKFILL ? ENTRIES.filter(e => hyd.has(e.slug)) : ENTRIES.filter(e => !hyd.has(e.slug));
if (LIMIT > 0) todo = todo.slice(0, LIMIT);
console.log(`[npm-hyd] mode=${BACKFILL ? 'backfill' : 'hydrate'} ${todo.length} packages, ${WORKERS} workers`);
let cursor = 0, ok = 0, fail = 0, done = 0;
const start = Date.now();
function progress() {
  const elapsed = (Date.now() - start) / 1000;
  const rate = done / elapsed;
  const eta = (todo.length - done) / rate / 60;
  process.stdout.write(`\r[npm-hyd] ${done}/${todo.length} (${(done/todo.length*100).toFixed(1)}%) - ${ok} ok - ${fail} fail - ${rate.toFixed(1)}/s - ETA ${eta.toFixed(0)}m   `);
}
function backfillOne(e, dir) {
  const extra = findMissingRuntimeDeps(dir, e.pkg);
  if (!extra.length) { ok++; done++; if (done % 50 === 0) progress(); return Promise.resolve(); }
  return new Promise(res => {
    const c = spawn('npm', ['install', '--no-audit', '--no-fund', '--no-save', '--silent', ...extra], { cwd: dir, stdio: ['ignore', 'ignore', 'ignore'] });
    const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} }, 60000);
    c.on('exit', () => { clearTimeout(t); ok++; done++; if (done % 50 === 0) progress(); res(); });
    c.on('error', () => { clearTimeout(t); fail++; done++; res(); });
  });
}
function spawnOne() {
  if (cursor >= todo.length) return null;
  const e = todo[cursor++];
  const dir = `${DEST}/${e.slug}`;
  if (BACKFILL) return backfillOne(e, dir);
  try { mkdirSync(dir, { recursive: true }); } catch {}
  try {
    writeFileSync(`${dir}/package.json`, JSON.stringify({ name: e.slug, version: '1.0.0', private: true, dependencies: { [e.pkg]: '*' } }));
  } catch { fail++; done++; return Promise.resolve(); }
  return new Promise(res => {
    const child = spawn('npm', ['install', '--no-audit', '--no-fund', '--silent'], { cwd: dir, stdio: ['ignore', 'ignore', 'ignore'] });
    const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 25000);
    child.on('exit', () => {
      clearTimeout(t);
      const probe = `${dir}/node_modules/${e.pkg}/package.json`;
      if (existsSync(probe)) ok++;
      else fail++;
      done++;
      if (done % 50 === 0) progress();
      res();
    });
    child.on('error', () => {
      clearTimeout(t);
      fail++;
      done++;
      res();
    });
  });
}
async function worker() {
  while (true) {
    const p = spawnOne();
    if (!p) break;
    await p;
  }
}
Promise.all(Array.from({ length: WORKERS }, worker)).then(() => {
  progress();
  console.log(`\n[npm-hyd] DONE: ${ok} ok / ${fail} fail in ${((Date.now()-start)/60000).toFixed(1)}m`);
});

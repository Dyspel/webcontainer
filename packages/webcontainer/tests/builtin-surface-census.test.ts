/**
 * Built-in surface census — every export of every Node built-in module,
 * real Node (the host running vitest) vs this runtime.
 *
 * WHY: the long-tail failures that are OURS are dominated by "X is not a
 * function" / "Cannot read properties of undefined" on a built-in member that
 * simply is not there (os.constants.errno, util._extend, …). Finding those one
 * failing package at a time does not scale; enumerating the surface does.
 *
 * This is a RATCHET, not a claim of completeness: the members known to be
 * missing are listed in tests/fixtures/builtin-surface-missing.json. The test
 * fails if a member missing here is NOT in that list (a regression, or a new
 * Node member worth a decision), and it fails if a listed member now exists
 * (delete it from the list — the ratchet only tightens). `typeof`-level only:
 * presence and kind, never behaviour.
 *
 * Regenerate the list after closing gaps:  WC_CENSUS_WRITE=1 npx vitest run tests/builtin-surface-census.test.ts
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { builtinModules, createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const hostRequire = createRequire(import.meta.url);
const LIST = join(__dirname, 'fixtures', 'builtin-surface-missing.json');
// Captured BEFORE the guest runs: the cooperative runtime shares this realm, so
// after a spawn `process` / `console` here can be the guest's (the first draft
// of this file read the guest's env and logged into the guest's stdout).
const HOST_NODE = process.version;
const WRITE = process.env.WC_CENSUS_WRITE === '1';
const hostLog = console.log.bind(console);

// Public, non-internal built-ins. `_`-prefixed modules are Node internals;
// the rest are excluded because loading them has side effects or they are
// host-only (repl/inspector/test runner/wasi/sea/sqlite).
const SKIP = /^_|^(repl|inspector|inspector\/promises|test|test\/reporters|wasi|sea|sqlite|trace_events|v8|domain|punycode|sys)$/;
const MODULES = builtinModules.filter((m) => !m.startsWith('node:') && !SKIP.test(m)).sort();

type Surface = Record<string, Record<string, string> | { __missing: true }>;

// Host side: own enumerable keys of the module object (for a function-valued
// module — events, stream, assert — that is its static members).
const HOST_PROBE = `(function(mods, req){
  const out = {};
  for (const m of mods) {
    try {
      const x = req(m); const s = {};
      if (x && (typeof x === 'object' || typeof x === 'function')) {
        for (const k of Object.keys(x)) { let t; try { t = typeof x[k]; } catch { t = 'throws'; } s[k] = t; }
      }
      s['(module)'] = typeof x;
      out[m] = s;
    } catch (e) { out[m] = { __missing: true }; }
  }
  return out;
})`;

// Guest side: for every key the HOST exports, `typeof module[key]` — member
// access, exactly how user code reaches it. (Comparing own-key lists instead
// would call a member "missing" when it is inherited or a getter.)
const GUEST_PROBE = `(function(want, req){
  const out = {};
  for (const m of Object.keys(want)) {
    try {
      const x = req(m); const s = {};
      for (const k of want[m]) {
        if (k === '(module)') { s[k] = typeof x; continue; }
        let t; try { t = (x == null) ? 'undefined' : typeof x[k]; } catch { t = 'throws'; }
        if (t !== 'undefined' || (x != null && k in Object(x))) s[k] = t;
      }
      out[m] = s;
    } catch (e) { out[m] = { __missing: true }; }
  }
  return out;
})`;

let guest: Surface;
let host: Surface;

beforeAll(async () => {
  // Host surface FIRST, before any guest code can touch shared globals.
  // eslint-disable-next-line no-eval
  host = (0, eval)(HOST_PROBE)(MODULES, hostRequire) as Surface;
  const want: Record<string, string[]> = {};
  for (const m of MODULES) if (host[m] && !('__missing' in host[m])) want[m] = Object.keys(host[m]);
  const compiled = await WebAssembly.compile(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  const kernel = new wasmModule.Kernel('builtin-surface-census');
  const manager = new WorkerManager(kernel);
  const code = `const r = ${GUEST_PROBE}(${JSON.stringify(want)}, require);
process.stdout.write('@@WCRES@@' + JSON.stringify(r) + '@@WCEND@@'); process.exit(0);`;
  const proc = manager.spawn('node', ['-e', code], kernel.workdir);
  const reader = (proc.output as ReadableStream<string>).getReader();
  let raw = '';
  for (;;) { const { done, value } = await reader.read(); if (done) break; if (value) raw += value; }
  const m = /@@WCRES@@([\s\S]*?)@@WCEND@@/.exec(raw);
  if (!m) throw new Error('census probe produced no result; raw=' + raw.slice(0, 400));
  guest = JSON.parse(m[1]) as Surface;
}, 60_000);

function missingNow(): string[] {
  const out: string[] = [];
  for (const mod of MODULES) {
    const h = host[mod]; const g = guest[mod];
    if (!h || '__missing' in h) continue;            // host Node lacks it: nothing to compare
    if (!g || '__missing' in g) { out.push(`${mod} (whole module)`); continue; }
    for (const [k, t] of Object.entries(h as Record<string, string>)) {
      if (k === '(module)') { if ((g as Record<string, string>)[k] !== t) out.push(`${mod} (module is ${t}, ours ${(g as Record<string, string>)[k]})`); continue; }
      const gt = (g as Record<string, string>)[k];
      if (gt === undefined) out.push(`${mod}.${k} (${t})`);
      else if (gt !== t && t === 'function') out.push(`${mod}.${k} (function, ours ${gt})`);
    }
  }
  return out.sort();
}

describe('built-in surface census (typeof-level ratchet vs the host Node)', () => {
  it('reports the gap', () => {
    const missing = missingNow();
    const total = MODULES.reduce((n, m) => n + (host[m] && !('__missing' in host[m]) ? Object.keys(host[m]).length - 1 : 0), 0);
    hostLog(`[census] node ${HOST_NODE}: ${MODULES.length} modules, ${total} members; missing here: ${missing.length} (${(100 * (1 - missing.length / total)).toFixed(1)}% present)`);
    if (WRITE) {
      writeFileSync(LIST, JSON.stringify({ node: HOST_NODE, generated: new Date().toISOString().slice(0, 10), missing }, null, 1) + '\n');
    }
    expect(missing.length).toBeLessThan(total);
  });

  it('nothing is missing that the list does not name (no regression)', (ctx) => {
    if (!existsSync(LIST)) return ctx.skip('no builtin-surface-missing.json yet — run with WC_CENSUS_WRITE=1');
    const list = JSON.parse(readFileSync(LIST, 'utf8')) as { node: string; missing: string[] };
    // The list is exact only for the Node major it was generated on.
    if (list.node.split('.')[0] !== HOST_NODE.split('.')[0]) {
      return ctx.skip(`list generated on ${list.node}, host is ${HOST_NODE} — census is per Node major`);
    }
    const known = new Set(list.missing);
    expect(missingNow().filter((m) => !known.has(m))).toEqual([]);
  });

  it('nothing on the list has since been implemented (tighten the ratchet)', (ctx) => {
    if (!existsSync(LIST)) return ctx.skip('no builtin-surface-missing.json yet — run with WC_CENSUS_WRITE=1');
    const list = JSON.parse(readFileSync(LIST, 'utf8')) as { node: string; missing: string[] };
    if (list.node.split('.')[0] !== HOST_NODE.split('.')[0]) {
      return ctx.skip(`list generated on ${list.node}, host is ${HOST_NODE} — census is per Node major`);
    }
    const now = new Set(missingNow());
    expect(list.missing.filter((m) => !now.has(m))).toEqual([]);
  });
});

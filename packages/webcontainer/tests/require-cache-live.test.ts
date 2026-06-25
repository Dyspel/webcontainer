/**
 * `require.cache` is a LIVE registry, not a snapshot.
 *
 * Next.js's NextJsRequireCacheHotReloader (webpack plugin) evicts
 * recompiled server bundles on every incremental emit:
 *
 *   compiler.hooks.assetEmitted → deleteCache(targetPath)
 *     → const mod = require.cache[filePath]
 *     → parent.children.indexOf(mod) …
 *     → delete require.cache[filePath]
 *
 * Pre-fix, our runtime built `require.cache` as a per-wrap
 * Object.fromEntries snapshot of moduleCache, so (a) the delete
 * silently no-op'd — every post-boot webpack compile kept serving the
 * boot-time module graph ("__webpack_modules__[moduleId] is not a
 * function" on first-hit API-route compile, persistent 500 after HMR
 * rebuild) — and (b) cache values were raw exports, so Next's
 * `mod.children` access threw inside webpack's emit hooks.
 *
 * Same boot/mount/probe harness as regression-npm-require-fixes.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernel: KernelWasm;
let manager: WorkerManager;
let cwd: string;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('require-cache-live');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 30_000);

async function readAllOutput(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch { /* closed */ }
  reader.releaseLock();
  return chunks.join('');
}

async function probe(body: string): Promise<Record<string, unknown>> {
  const code = `
    const out = {};
    (async () => {
      try { ${body} } catch (e) { out.__err = String((e && e.stack) || e); }
      process.stdout.write('@@WCRES@@' + JSON.stringify(out) + '@@WCEND@@');
    })();
  `;
  const proc = manager.spawn('node', ['-e', code], cwd);
  const raw = await readAllOutput(proc);
  const matches = [...raw.matchAll(/@@WCRES@@([\s\S]*?)@@WCEND@@/g)];
  if (matches.length === 0) {
    throw new Error('probe produced no framed result; tail: ' + raw.slice(-400));
  }
  return JSON.parse(matches[matches.length - 1][1]) as Record<string, unknown>;
}

describe('require.cache is live (Next.js hot-reload eviction contract)', () => {
  it('delete require.cache[path] forces re-read + re-eval of changed file', async () => {
    const r = await probe(`
      const fs = require('fs');
      const p = '${'' /* absolute path built below */}' || (process.cwd() + '/rcache-mod.js');
      fs.writeFileSync(p, 'module.exports = "v1";');
      out.first = require(p);
      fs.writeFileSync(p, 'module.exports = "v2";');
      out.stale = require(p);            // still cached → v1 (Node semantics)
      delete require.cache[p];
      out.fresh = require(p);            // evicted → re-read → v2
    `);
    expect(r.__err).toBeUndefined();
    expect(r.first).toBe('v1');
    expect(r.stale).toBe('v1');
    expect(r.fresh).toBe('v2');
  });

  it('cache entries are Module-shaped: .exports + .children array (Next dereferences both)', async () => {
    const r = await probe(`
      const fs = require('fs');
      const p = process.cwd() + '/rcache-shape.js';
      fs.writeFileSync(p, 'module.exports = { tag: 7 };');
      const val = require(p);
      const mod = require.cache[p];
      out.hasEntry = !!mod;
      out.exportsMatch = !!mod && mod.exports === val;
      out.childrenIsArray = !!mod && Array.isArray(mod.children);
      // The exact ops NextJsRequireCacheHotReloader performs:
      out.spliceSafe = true;
      try {
        const idx = mod.children.indexOf(mod);
        if (idx >= 0) mod.children.splice(idx, 1);
        for (const child of mod.children) { child.parent = null; }
      } catch (e) { out.spliceSafe = false; out.spliceErr = String(e); }
    `);
    expect(r.__err).toBeUndefined();
    expect(r.hasEntry).toBe(true);
    expect(r.exportsMatch).toBe(true);
    expect(r.childrenIsArray).toBe(true);
    expect(r.spliceSafe).toBe(true);
  });

  it('deleting an absent key is safe; keys are enumerable', async () => {
    const r = await probe(`
      const fs = require('fs');
      const p = process.cwd() + '/rcache-keys.js';
      fs.writeFileSync(p, 'module.exports = 1;');
      require(p);
      out.deleteAbsentOk = delete require.cache['/no/such/module.js'];
      out.keyListed = Object.keys(require.cache).includes(p);
      out.inOp = p in require.cache;
    `);
    expect(r.__err).toBeUndefined();
    expect(r.deleteAbsentOk).toBe(true);
    expect(r.keyListed).toBe(true);
    expect(r.inOp).toBe(true);
  });

  it('createRequire()-derived require shares the same live cache', async () => {
    const r = await probe(`
      const fs = require('fs');
      const { createRequire } = require('module');
      const p = process.cwd() + '/rcache-cr.js';
      fs.writeFileSync(p, 'module.exports = "a";');
      const req2 = createRequire(process.cwd() + '/x.js');
      out.first = req2(p);
      fs.writeFileSync(p, 'module.exports = "b";');
      delete req2.cache[p];
      out.fresh = req2(p);
    `);
    expect(r.__err).toBeUndefined();
    expect(r.first).toBe('a');
    expect(r.fresh).toBe('b');
  });
});

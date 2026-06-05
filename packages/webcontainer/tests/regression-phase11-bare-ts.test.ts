/**
 * Regression for fix #4 (phase11 prewalk) — commit f08e0e8.
 *
 * Inline `node -e "require('pkg')"` probes used to never trigger the
 * phase11 import-prewalk: the trigger was gated on the probe TEXT
 * containing a literal `.ts` token, so a bare `require('pkg')` whose
 * package main resolves to a .ts entry reached the synchronous require
 * with a COLD esbuild transform cache and threw
 *   `[wc:phase11] No esbuild transform cached for …/index.ts`.
 * The fix broadens the trigger (any require/import specifier) AND makes
 * the prewalk follow BARE specifiers through rpc.nodeResolve into their
 * resolved .ts/.tsx/.jsx entry, pre-warming the transform cache.
 *
 * This lives in its OWN test file on purpose. The esbuild transform
 * cache (`globalThis.__wc_esbuild_sync`) is process-global and is
 * (re)installed lazily by the FIRST kernel that needs it. When several
 * `node -e` probes run in one file, an earlier probe can install the
 * shared cache bridge and leave the prewalk → require hand-off for a
 * later .ts probe non-deterministic. A dedicated file gives this probe
 * a pristine global so the assertion is stable. (The fix itself is not
 * flaky — it is proven on the real mega-matrix; this is purely a
 * test-harness isolation concern.)
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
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
  kernel = new wasmModule.Kernel('regression-phase11-bare-ts');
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
      try { ${body} } catch (e) { out.__err = String((e && e.message) || e); }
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

describe('Fix 4 — inline require("pkg") triggers phase11 prewalk that follows a bare specifier into a .ts entry', () => {
  it('require()ing a package whose main is index.ts succeeds (transform cache pre-warmed)', async () => {
    kernel.fs_mkdir(`${cwd}/node_modules/wc-ts-entry`, true);
    kernel.fs_write_file_str(
      `${cwd}/node_modules/wc-ts-entry/package.json`,
      JSON.stringify({ name: 'wc-ts-entry', version: '1.0.0', main: 'index.ts' }),
    );
    kernel.fs_write_file_str(
      `${cwd}/node_modules/wc-ts-entry/index.ts`,
      `export const answer: number = 42;\nexport default { answer };`,
    );
    const r = await probe(`
      const m = require('wc-ts-entry');
      out.answer = m.answer;
      out.defaultAnswer = m.default && m.default.answer;
    `);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    expect(r.answer).toBe(42);
  }, 30_000);
});

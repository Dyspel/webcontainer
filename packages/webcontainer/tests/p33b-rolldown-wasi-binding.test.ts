/**
 * P33b — the WASI binding must reach the guest, and `require.resolve` must
 * report MODULE_NOT_FOUND.
 *
 * Vite 8 bundles with rolldown, a napi-rs addon. Its loader probes candidate
 * bindings and swallows each failure into a `loadErrors` array, so anything
 * that goes wrong there is invisible; what the guest finally sees is
 * `class extends value undefined is not a constructor or null`, thrown from
 * rolldown's own `resolve-tsconfig` chunk.
 *
 * Two defects fed that, both ours:
 *
 *   1. `@rolldown/binding-wasm32-wasi` matched the native-parser intercept
 *      (`/^@rolldown\/binding-[\w-]+$/`), so `require()` of it returned
 *      @rollup/wasm-node — rollup's parser, with none of rolldown's exports.
 *      The intercept exists for `.node` binaries that can never load in a
 *      browser; the `-wasm32-wasi` flavor is a wasm build and is precisely
 *      the one that CAN. No error was raised anywhere: the loader got an
 *      object, believed it, and moved on.
 *
 *   2. `require.resolve()` threw a bare Error. napi-rs candidate probes read
 *      `err.code === 'MODULE_NOT_FOUND'` to tell "optional binding absent,
 *      try the next candidate" from "resolution blew up, rethrow" — a
 *      codeless error takes the rethrow path out of every probe.
 *
 * The wasi carve-out is asserted through a stand-in package rather than the
 * real 11MB binding: what is under test is which package `require()` hands
 * back, and a stand-in makes the substitution visible without dragging a
 * wasm compile into a unit test. The real binding is exercised end-to-end by
 * demo/reference/vite8-dev-server-browser.html.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import { shouldSubstituteNativeParser } from '../worker/node-runtime.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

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

function lastJson(raw: string): Record<string, unknown> {
  const line = raw.split('\n').map((l) => l.trim()).filter(Boolean).reverse()
    .find((l) => l.startsWith('{') && l.endsWith('}'));
  try { return line ? JSON.parse(line) as Record<string, unknown> : {}; } catch { return {}; }
}

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const compiled = await WebAssembly.compile(readFileSync(wasmBinPath));
  const mod = await import(/* @vite-ignore */ wasmJsPath) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await mod.default(compiled);
  kernel = new mod.Kernel('p33b-wasi') as KernelWasm;
  manager = new WorkerManager(kernel);
}, 60_000);

describe('P33b: rolldown WASI binding reaches the guest', () => {
  it('shouldSubstituteNativeParser: native flavors yes, wasm32-wasi no', () => {
    // Native binaries — substitution is the only way these load at all.
    expect(shouldSubstituteNativeParser('@rollup/rollup-linux-x64-gnu')).toBe(true);
    expect(shouldSubstituteNativeParser('@rolldown/binding-darwin-arm64')).toBe(true);
    expect(shouldSubstituteNativeParser('@rolldown/binding-win32-x64-msvc')).toBe(true);
    // The wasm flavors run here; they must reach their real package.
    expect(shouldSubstituteNativeParser('@rolldown/binding-wasm32-wasi')).toBe(false);
    expect(shouldSubstituteNativeParser('@rollup/rollup-wasm32-wasi')).toBe(false);
    // Unrelated specifiers are untouched.
    expect(shouldSubstituteNativeParser('@rollup/wasm-node')).toBe(false);
    expect(shouldSubstituteNativeParser('rolldown')).toBe(false);
  });

  it('require("@rolldown/binding-wasm32-wasi") loads the installed package', async () => {
    const cwd = `${kernel.workdir}/wasi-binding`;
    const pkgDir = `${cwd}/node_modules/@rolldown/binding-wasm32-wasi`;
    kernel.fs_mkdir(pkgDir, true);
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({ name: 'wasi-probe', version: '0.0.0' }));
    kernel.fs_write_file_str(
      `${pkgDir}/package.json`,
      JSON.stringify({ name: '@rolldown/binding-wasm32-wasi', version: '1.2.5', main: 'binding.cjs' })
    );
    // Stand-in for the real binding: carries the export rolldown's
    // resolve-tsconfig chunk extends, which the rollup parser lacks.
    kernel.fs_write_file_str(
      `${pkgDir}/binding.cjs`,
      'module.exports = { WC_MARK: "real-wasi-binding", TsconfigCache: class TsconfigCache {} };\n'
    );

    const script = `
      let mark = null, hasTsconfigCache = false, err = '';
      try {
        const b = require('@rolldown/binding-wasm32-wasi');
        mark = b && b.WC_MARK || null;
        hasTsconfigCache = typeof (b && b.TsconfigCache) === 'function';
      } catch (e) { err = String(e && e.message || e); }
      process.stdout.write(JSON.stringify({ mark, hasTsconfigCache, err }));
    `;
    const proc = manager.spawn('node', ['-e', script], cwd);
    const raw = await readAllOutput(proc);
    await proc.exit;
    const parsed = lastJson(raw);

    expect(
      parsed.mark,
      `the intercept substituted rollup's parser for the wasi binding — raw=${raw.slice(0, 400)}`
    ).toBe('real-wasi-binding');
    expect(parsed.hasTsconfigCache).toBe(true);
  }, 30_000);

  it('require.resolve of a missing module sets code MODULE_NOT_FOUND', async () => {
    const cwd = `${kernel.workdir}/resolve-code`;
    kernel.fs_mkdir(cwd, true);
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({ name: 'resolve-probe', version: '0.0.0' }));

    const script = `
      let code = null, message = '';
      try { require.resolve('./definitely-missing.cjs'); }
      catch (e) { code = e && e.code || null; message = String(e && e.message || e); }
      process.stdout.write(JSON.stringify({ code, message }));
    `;
    const proc = manager.spawn('node', ['-e', script], cwd);
    const raw = await readAllOutput(proc);
    await proc.exit;
    const parsed = lastJson(raw);

    expect(parsed.code, `raw=${raw.slice(0, 300)}`).toBe('MODULE_NOT_FOUND');
    expect(String(parsed.message)).toMatch(/Cannot find module/);
  }, 30_000);
});

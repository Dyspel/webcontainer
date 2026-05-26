/**
 * Repro for util.promisify TypeError when host APIs are missing.
 *
 * Several popular packages (atomically, conf, libp2p family,
 * @netlify/edge-functions-dev, @netlify/redirects, dax-sh,
 * @vitejs/devtools-rolldown, ...) chain
 *
 *   promisify(fs.chown)
 *   promisify(crypto.generateKeyPair)
 *   promisify(zlib.gunzip)
 *
 * at module top-level. If any of those host references resolves to
 * `undefined` in our builtins, real-Node parity would throw
 * `TypeError: util.promisify: argument must be a function` and gate
 * the entire require() of the consuming package.
 *
 * The fix in worker/builtins/util.ts defers the failure to call-time
 * (returns a function that rejects with the same TypeError when
 * invoked) so the module still loads and unrelated APIs remain
 * usable. This test pins that behavior against a real fixture
 * (atomically/stubborn-fs from /mnt/data/top100-fixtures/atomically).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const FIXTURES_ROOT = process.env.WC_FIXTURES_ROOT || '/mnt/data/top100-fixtures';
const ATOMICALLY_FIXTURE = join(FIXTURES_ROOT, 'atomically', 'node_modules');

type TreeNode =
  | { file: { contents: string; encoding?: string } }
  | { directory: Record<string, TreeNode> };

function buildTree(hostDir: string): Record<string, TreeNode> {
  const out: Record<string, TreeNode> = {};
  for (const name of readdirSync(hostDir)) {
    const hostPath = join(hostDir, name);
    let s: ReturnType<typeof statSync>;
    try { s = statSync(hostPath); } catch { continue; }
    if (s.isDirectory()) {
      out[name] = { directory: buildTree(hostPath) };
    } else if (s.isFile()) {
      const bytes = readFileSync(hostPath);
      let text: string | null = null;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { text = null; }
      out[name] = text !== null
        ? { file: { contents: text } }
        : { file: { contents: bytes.toString('base64'), encoding: 'base64' } };
    }
  }
  return out;
}

function mountHostDir(kernel: KernelWasm, hostDir: string, vfsDir: string): void {
  try { kernel.fs_mkdir(vfsDir, true); } catch { /* exists */ }
  const tree = buildTree(hostDir);
  kernel.mount(JSON.stringify(tree), vfsDir);
}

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

type KernelModule = {
  default: (m: WebAssembly.Module) => Promise<void>;
  Kernel: new (workdir: string) => KernelWasm;
};
let kernelModule: KernelModule;
let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as KernelModule;
  await kernelModule.default(compiled);
}, 30_000);

beforeEach(() => {
  kernel = new kernelModule.Kernel('util-promisify-repro');
  manager = new WorkerManager(kernel);
});

afterEach(() => {
  try { manager?.terminateAll(); } catch { /* already torn down */ }
  try { kernel?.free?.(); } catch { /* already freed */ }
  (manager as unknown) = null;
  (kernel as unknown) = null;
});

describe('util.promisify — lenient on non-function (regression repro for 15 mega-matrix packages)', () => {
  it('returns a deferred-rejection wrapper when given undefined (does not throw at call time)', async () => {
    // Inline unit-level check that exercises the promisify shim
    // directly through node: builtin resolution — independent of any
    // fixture so the test still catches a regression even if
    // /mnt/data fixtures are missing.
    const cwd = `${kernel.workdir}/probe`;
    kernel.fs_mkdir(cwd, true);
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({ name: 'p', version: '0.0.0' }));
    const proc = manager.spawn('node', ['-e', `
      try {
        const util = require('util');
        const wrapped = util.promisify(undefined);
        if (typeof wrapped !== 'function') {
          process.stdout.write(JSON.stringify({ ok: false, err: 'not a function: ' + typeof wrapped }));
        } else {
          // Calling it should reject with TypeError, not crash sync.
          wrapped().then(
            () => process.stdout.write(JSON.stringify({ ok: false, err: 'resolved unexpectedly' })),
            (e) => process.stdout.write(JSON.stringify({ ok: true, code: e && e.code, msg: e && e.message }))
          );
        }
      } catch (e) {
        process.stdout.write(JSON.stringify({ ok: false, err: 'threw: ' + ((e && e.message) || String(e)) }));
      }
    `], cwd);
    const raw = await readAllOutput(proc);
    const line = raw.split('\n').map((l) => l.trim()).filter(Boolean).reverse().find((l) => {
      try { const p = JSON.parse(l); return p && typeof p === 'object' && 'ok' in p; }
      catch { return false; }
    });
    expect(line, `no JSON in output: ${raw.slice(0, 400)}`).toBeTruthy();
    const parsed = JSON.parse(line!) as { ok: boolean; err?: string; code?: string; msg?: string };
    expect(parsed.ok, `util.promisify(undefined) should not throw: ${parsed.err}`).toBe(true);
    expect(parsed.code).toBe('ERR_INVALID_ARG_TYPE');
  }, 30_000);

  it('require("atomically") succeeds (stubborn-fs chains promisify(fs.chown) at top-level)', async () => {
    // Skip if the fixture isn't on this host so the test stays
    // green on machines without the mega-matrix fixture tree.
    if (!existsSync(ATOMICALLY_FIXTURE)) {
      console.warn(`[util-promisify-repro] skipping atomically fixture probe — ${ATOMICALLY_FIXTURE} not present`);
      return;
    }
    const cwd = `${kernel.workdir}/atomically`;
    kernel.fs_mkdir(cwd, true);
    mountHostDir(kernel, ATOMICALLY_FIXTURE, `${cwd}/node_modules`);
    kernel.fs_write_file_str(
      `${cwd}/package.json`,
      JSON.stringify({ name: 'atomically-probe', version: '0.0.0' }),
    );
    const proc = manager.spawn('node', ['-e', `
      try {
        const mod = require('atomically');
        process.stdout.write(JSON.stringify({ ok: true, keys: Object.keys(mod).slice(0, 8) }));
      } catch (e) {
        process.stdout.write(JSON.stringify({ ok: false, err: ((e && e.message) || String(e)).slice(0, 300) }));
      }
    `], cwd);
    const raw = await readAllOutput(proc);
    const line = raw.split('\n').map((l) => l.trim()).filter(Boolean).reverse().find((l) => {
      try { const p = JSON.parse(l); return p && typeof p === 'object' && 'ok' in p; }
      catch { return false; }
    });
    expect(line, `no JSON in output: ${raw.slice(0, 400)}`).toBeTruthy();
    const parsed = JSON.parse(line!) as { ok: boolean; err?: string; keys?: string[] };
    expect(parsed.ok, `require("atomically") failed: ${parsed.err}`).toBe(true);
  }, 60_000);
});

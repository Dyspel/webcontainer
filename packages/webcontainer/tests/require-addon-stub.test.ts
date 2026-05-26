/**
 * Mega-matrix regression coverage for the `require.addon` /
 * `process.umask` / `globalThis.Bare` shims.
 *
 * Three failure clusters previously blocked these mega-matrix probes:
 *
 *   1. `require.addon is not a function` — the bare-* family
 *      (bare-os, bare-abort, bare-dns, bare-env, bare-http1, bare-https,
 *      bare-inspect, bare-pipe, bare-stylize, bare-subprocess, bare-tcp,
 *      bare-ws) ships a one-line `binding.js`:
 *        module.exports = require.addon()
 *      Their `index.js` then reads `binding.<prop>` at module top
 *      level — there's no try/catch — so an undefined `require.addon`
 *      aborts `require()` outright. Fixed by exposing a permissive
 *      Proxy stub on `require.addon` (see node-runtime.ts).
 *
 *   2. `process.umask is not a function` — bin-build, decompress,
 *      fstream (and a few transitive tar deps) call `process.umask()`
 *      either at module load (fstream/lib/writer.js) or inside file
 *      extraction (decompress/index.js). Fixed by adding
 *      `umask: () => 0` to the kernel's process polyfill (see
 *      process-object.ts).
 *
 *   3. `Bare is not defined` — bare-path's `index.js` reads
 *      `Bare.platform === 'win32'` at the top of the file. We add a
 *      minimal `globalThis.Bare` ambient (see runtime-globals.ts).
 *
 * This test mounts the real fixture trees from /mnt/data/top100-fixtures
 * and asserts that `require('<pkg>')` completes without throwing — it's
 * fine for the resulting export to be a fallback shape, the goal is
 * only that require() returns *something*. The mega-matrix entries
 * for these packages are now expected to pass instead of crash.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

function resolveFixturesRoot(): string {
  const env = process.env.TOP100_FIXTURES_DIR;
  if (env && existsSync(env)) return env;
  if (existsSync('/tmp/top100-fixtures')) return '/tmp/top100-fixtures';
  return '/mnt/data/top100-fixtures';
}
const FIXTURES_ROOT = resolveFixturesRoot();

function mountHostDir(kernel: KernelWasm, hostDir: string, vfsDir: string): void {
  kernel.fs_mkdir(vfsDir, true);
  const entries = readdirSync(hostDir);
  for (const name of entries) {
    const hostPath = join(hostDir, name);
    const vfsPath = `${vfsDir}/${name}`;
    const s = statSync(hostPath);
    if (s.isDirectory()) {
      mountHostDir(kernel, hostPath, vfsPath);
    } else if (s.isFile()) {
      const bytes = readFileSync(hostPath);
      kernel.fs_write_file(vfsPath, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    }
  }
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

let kernel: KernelWasm;
let manager: WorkerManager;
let wasmCompiled: WebAssembly.Module | null = null;
let kernelMod: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm } | null = null;

beforeAll(async () => {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  wasmCompiled = await WebAssembly.compile(bytes);
  kernelMod = await import(/* @vite-ignore */ wasmJsPath) as typeof kernelMod;
  await kernelMod!.default(wasmCompiled);
  kernel = new kernelMod!.Kernel('require-addon') as KernelWasm;
  manager = new WorkerManager(kernel);
}, 60_000);

beforeEach(() => {
  const g = globalThis as Record<string, unknown>;
  const nb = g['__webcontainerNetworkBridge'] as { reset?: () => void } | undefined;
  nb?.reset?.();
  for (const key of Object.keys(g)) {
    if (key.startsWith('__wc_') || key.startsWith('__webcontainer')) {
      delete g[key];
    }
  }
  if (kernelMod) {
    kernel = new kernelMod.Kernel('require-addon') as KernelWasm;
    manager = new WorkerManager(kernel);
  }
});

interface AddonProbe {
  pkg: string;
  /** Optional path under the fixtures root (defaults to `<pkg>/node_modules`). */
  nodeModulesPath?: string;
  /** The require specifier to load. */
  requireSpec: string;
  /** Optional follow-up expression checked alongside typeof export. */
  smoke?: string;
}

const probes: AddonProbe[] = [
  // Group A — require.addon shim verification
  { pkg: 'bare-os', requireSpec: 'bare-os' },
  { pkg: 'bare-abort', requireSpec: 'bare-abort' },
  { pkg: 'bare-pipe', requireSpec: 'bare-pipe' },
  { pkg: 'bare-tcp', requireSpec: 'bare-tcp' },
  // Group B — process.umask shim verification. fstream calls
  // `process.umask()` at module load time (lib/writer.js:8), so a
  // successful require('fstream') is direct proof the umask shim
  // is wired. (bin-build also needs umask via a transitive
  // decompress dep, but bin-build's full transitive closure trips
  // an unrelated figgy-pudding/npm-conf inheritance bug — out of
  // scope for the require.addon shim. The standalone umask test
  // below + fstream cover the shim.)
  { pkg: 'fstream', requireSpec: 'fstream', smoke: 'typeof m.Writer === "function" || typeof m.Reader === "function"' },
  // bare-path — exercises the globalThis.Bare ambient + require.addon
  // (bare-path requires bare-os transitively).
  { pkg: 'bare-path', requireSpec: 'bare-path' },
];

describe('require.addon + process.umask + globalThis.Bare shims', () => {
  for (const probe of probes) {
    const fixturePath = `${FIXTURES_ROOT}/${probe.pkg}`;
    const itFn = existsSync(fixturePath) ? it : it.skip;
    itFn(`${probe.pkg}: require() completes without throwing`, async () => {
      const fixtureNodeModules = `${fixturePath}/node_modules`;
      const cwd = `${kernel.workdir}/pkg-${probe.pkg}`;
      kernel.fs_mkdir(cwd, true);
      mountHostDir(kernel, fixtureNodeModules, `${cwd}/node_modules`);
      kernel.fs_write_file_str(
        `${cwd}/package.json`,
        JSON.stringify({ name: `addon-probe-${probe.pkg}`, version: '0.0.0' })
      );

      const smoke = probe.smoke ? `&& (${probe.smoke})` : '';
      const script = `
        let ok = false, kind = 'unknown', err = '';
        try {
          const m = require(${JSON.stringify(probe.requireSpec)});
          kind = m === null ? 'null' : typeof m;
          ok = (m !== undefined && m !== null) ${smoke};
        } catch (e) {
          err = String(e && e.message || e);
        }
        process.stdout.write(JSON.stringify({ ok, kind, err }));
      `;
      const proc = manager.spawn('node', ['-e', script], cwd);
      const raw = await readAllOutput(proc);
      const exit = await proc.exit;

      const lastLine = raw.split('\n').map(l => l.trim()).filter(Boolean).reverse()
        .find(l => l.startsWith('{') && l.endsWith('}'));
      let parsed: { ok?: boolean; kind?: string; err?: string } = {};
      try { parsed = lastLine ? JSON.parse(lastLine) : {}; } catch { /* ignore */ }

      expect(
        parsed.ok,
        `${probe.pkg}: require() should succeed — exit=${exit}, parsed=${JSON.stringify(parsed)}, raw=${raw.slice(0, 400)}`
      ).toBe(true);
      expect(exit, `${probe.pkg}: exit code`).toBe(0);
    }, 30_000);
  }

  it('process.umask returns a number (does not throw)', async () => {
    const cwd = `${kernel.workdir}/umask-check`;
    kernel.fs_mkdir(cwd, true);
    const script = `
      const u = process.umask();
      const u2 = process.umask(0o022);
      process.stdout.write(JSON.stringify({ ok: typeof u === 'number' && typeof u2 === 'number', u, u2 }));
    `;
    const proc = manager.spawn('node', ['-e', script], cwd);
    const raw = await readAllOutput(proc);
    const exit = await proc.exit;
    const last = raw.split('\n').map(l => l.trim()).filter(Boolean).reverse()
      .find(l => l.startsWith('{'));
    const parsed = last ? JSON.parse(last) : {};
    expect(parsed.ok, `umask probe — raw=${raw.slice(0, 200)}`).toBe(true);
    expect(exit).toBe(0);
  }, 15_000);

  it('globalThis.Bare exposes platform + Addon ambient', async () => {
    const cwd = `${kernel.workdir}/bare-global-check`;
    kernel.fs_mkdir(cwd, true);
    const script = `
      const ok = typeof Bare === 'object'
        && typeof Bare.platform === 'string'
        && typeof Bare.Addon === 'object'
        && typeof Bare.Addon.host === 'string';
      process.stdout.write(JSON.stringify({ ok, platform: Bare.platform, host: Bare.Addon.host }));
    `;
    const proc = manager.spawn('node', ['-e', script], cwd);
    const raw = await readAllOutput(proc);
    const exit = await proc.exit;
    const last = raw.split('\n').map(l => l.trim()).filter(Boolean).reverse()
      .find(l => l.startsWith('{'));
    const parsed = last ? JSON.parse(last) : {};
    expect(parsed.ok, `Bare global probe — raw=${raw.slice(0, 200)}`).toBe(true);
    expect(exit).toBe(0);
  }, 15_000);
});

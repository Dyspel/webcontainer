/**
 * Production `npm run build` through the kernel — the untested frontier.
 *
 * Mounts a real Vite+React app SOURCE (demo/reference/test-dispel-master.zip, which
 * ships NO node_modules), runs `npm install` then `npm run build`
 * (`vite build`) through the kernel exactly as a developer would, and
 * asserts a production bundle lands in dist/. Installing in-kernel means
 * the kernel writes correct node_modules/.bin shims (avoiding the
 * flattened-symlink artifact B3 of pre-installed zips) and exercises the
 * real rollup production build.
 *
 * Scope: this Node/vitest harness has no `Worker` global, so esbuild-wasm
 * cannot run and a full production build cannot COMPLETE here. What it does
 * validly prove is that the B2 compound-script fix works in a real build:
 * `npm run build` resolves, starts `vite build`, and rollup transforms the
 * JS entry. Build COMPLETION must be proven in the browser harness (where
 * Worker exists).
 *
 * Heavy (install + rollup); opt-in via WC_RUN_BUILD=1. Requires network.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, mkdtempSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const ZIP = join(__dirname, '../../../demo/reference/test-dispel-master.zip');
const RUN = process.env.WC_RUN_BUILD === '1';
const enabled = RUN && existsSync(ZIP);

type TreeNode =
  | { file: { contents: string; encoding?: string } }
  | { directory: Record<string, TreeNode> };

function buildTree(hostDir: string): Record<string, TreeNode> {
  const out: Record<string, TreeNode> = {};
  for (const name of readdirSync(hostDir)) {
    const hostPath = join(hostDir, name);
    let s: ReturnType<typeof statSync>;
    try { s = statSync(hostPath); } catch { continue; }
    if (s.isDirectory()) out[name] = { directory: buildTree(hostPath) };
    else if (s.isFile()) {
      const bytes = readFileSync(hostPath);
      let text: string | null = null;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = null; }
      out[name] = text !== null
        ? { file: { contents: text } }
        : { file: { contents: bytes.toString('base64'), encoding: 'base64' } };
    }
  }
  return out;
}

function mountHostDir(kernel: KernelWasm, hostDir: string, vfsDir: string): void {
  try { kernel.fs_mkdir(vfsDir, true); } catch { /* exists */ }
  (kernel as unknown as { mount: (j: string, m: string) => void }).mount(JSON.stringify(buildTree(hostDir)), vfsDir);
}

async function collect(proc: { output: ReadableStream<string> }, cap = 400_000): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  let n = 0;
  try {
    while (n < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) { chunks.push(value); n += value.length; }
    }
  } catch { /* closed */ }
  try { reader.releaseLock(); } catch { /* released */ }
  return chunks.join('');
}

let kernel: KernelWasm;
let manager: WorkerManager;
let appDir = '';

beforeAll(async () => {
  if (!enabled) return;
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('project');
  manager = new WorkerManager(kernel);
  const dir = mkdtempSync(join(tmpdir(), 'wc-build-'));
  execSync(`unzip -q "${ZIP}" -d "${dir}"`, { stdio: 'inherit' });
  appDir = join(dir, 'test-dispel-master');
}, 120_000);

describe.skipIf(!enabled)('production `npm run build` reaches rollup through the kernel (in-kernel install)', () => {
  it('installs, starts `vite build`, and transforms the JS entry (verifies B2 fix in a real build)', async () => {
    mountHostDir(kernel, appDir, kernel.workdir);
    expect(kernel.fs_exists(kernel.workdir + '/package.json')).toBe(true);

    // Developer flow: install then build. In-kernel install writes correct
    // node_modules/.bin shims (no flattened-symlink artifact of pre-zipped
    // node_modules).
    const install = manager.spawn('npm', ['install'], kernel.workdir);
    const installOut = await collect(install);
    await install.exit;
    expect(kernel.fs_exists(kernel.workdir + '/node_modules/vite'),
      `npm install did not produce node_modules/vite; tail:\n${installOut.slice(-1500)}`).toBe(true);

    const build = manager.spawn('npm', ['run', 'build'], kernel.workdir);
    const out = await collect(build);
    await build.exit;
    const clean = out.replace(/\r/g, '');

    // B2 (fixed) verified end-to-end in a real production build: the build
    // command RESOLVES and STARTS — not "vite: command not found" — and
    // rollup actually parses+transforms the JS entry module. Before the B2
    // fix, `npm run build` never reached vite at all.
    expect(clean, `build did not start vite; output:\n${clean.slice(-1800)}`).toContain('vite v');
    expect(clean, `rollup did not transform the entry:\n${clean.slice(-1800)}`)
      .toMatch(/modules transformed|transforming \(/);

    // NOTE (build COMPLETION is NOT asserted here): this Node/vitest harness
    // has no `Worker` global, so esbuild-wasm fails ("Worker is not
    // defined"), which confounds the rest of the production build. Whether a
    // full `vite build` completes must be proven in the BROWSER harness
    // (Playwright, where Worker exists) — tracked as the next step in
    // docs/DEV-SIMULATION.md. We deliberately do NOT claim a platform build
    // break from this confounded venue.
  }, 600_000);
});

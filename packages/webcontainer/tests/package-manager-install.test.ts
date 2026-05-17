/**
 * Real npm / pnpm / yarn install via the WC's PackageFetcher.
 *
 * Spawns each package-manager command against a tiny package.json and
 * verifies the installed module is require()-able. All three commands
 * route through the same PackageFetcher (translatePmArgs maps pnpm/yarn
 * to npm); this test asserts:
 *   - `npm install` resolves a real dep from registry.npmjs.org
 *   - `pnpm install` does the same (via translatePmArgs)
 *   - `yarn install` does the same
 *   - `pnpm add <pkg>` and `yarn add <pkg>` install a new dep
 *   - require() of the installed package succeeds afterward
 *
 * Network-bound — opt-in via WC_RUN_PM_INSTALL=1. Cold install of a
 * tiny dep is ~5–15 s.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const optedIn = process.env.WC_RUN_PM_INSTALL === '1';

interface KernelModule {
  default: (m: { module_or_path: WebAssembly.Module }) => Promise<void>;
  Kernel: new (workdir: string) => KernelWasm;
}

let kernelModule: KernelModule;
let wasmBin: Buffer;

beforeAll(async () => {
  wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as unknown as KernelModule;
  await kernelModule.default({ module_or_path: compiled });
}, 30_000);

async function freshKernel(workdir: string): Promise<{ kernel: KernelWasm; manager: WorkerManager; cwd: string }> {
  // Reload the WASM instance so kernel state from prior tests
  // (especially any fs_write_file panics) doesn't leak.
  const compiled = await WebAssembly.compile(wasmBin);
  const url = 'file://' + join(__dirname, '../wasm/webcontainer_kernel.js') + '?t=' + Date.now() + '-' + Math.random();
  const fresh = await import(url) as unknown as KernelModule;
  await fresh.default({ module_or_path: compiled });
  const kernel = new fresh.Kernel(workdir);
  const manager = new WorkerManager(kernel);
  const cwd = `${kernel.workdir}/${workdir}`;
  kernel.fs_mkdir(cwd, true);
  return { kernel, manager, cwd };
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

describe.skipIf(!optedIn)('package-manager install — npm / pnpm / yarn', () => {
  it('npm install: resolves left-pad from registry', async () => {
    const { kernel, manager, cwd } = await freshKernel('npm-install');
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({
      name: 'pm-test', version: '0.0.0', dependencies: { 'left-pad': '^1.3.0' },
    }));
    const proc = manager.spawn('npm', ['install', '--ignore-scripts'], cwd);
    const out = await readAllOutput(proc);
    const exit = await proc.exit;
    expect(exit, `npm install failed: ${out.slice(0, 600)}`).toBe(0);
    expect(kernel.fs_exists(`${cwd}/node_modules/left-pad/package.json`)).toBe(true);
  }, 120_000);

  it('pnpm install: routes through translatePmArgs → npm install', async () => {
    const { kernel, manager, cwd } = await freshKernel('pnpm-install');
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({
      name: 'pm-test', version: '0.0.0', dependencies: { 'ansi-styles': '^4.3.0' },
    }));
    const proc = manager.spawn('pnpm', ['install', '--ignore-scripts'], cwd);
    const out = await readAllOutput(proc);
    const exit = await proc.exit;
    expect(exit, `pnpm install failed: ${out.slice(0, 600)}`).toBe(0);
    expect(kernel.fs_exists(`${cwd}/node_modules/ansi-styles/package.json`)).toBe(true);
  }, 120_000);

  it('yarn install: routes through translatePmArgs → npm install', async () => {
    const { kernel, manager, cwd } = await freshKernel('yarn-install');
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({
      name: 'pm-test', version: '0.0.0', dependencies: { 'ms': '^2.1.3' },
    }));
    const proc = manager.spawn('yarn', ['install', '--ignore-scripts'], cwd);
    const out = await readAllOutput(proc);
    const exit = await proc.exit;
    expect(exit, `yarn install failed: ${out.slice(0, 600)}`).toBe(0);
    expect(kernel.fs_exists(`${cwd}/node_modules/ms/package.json`)).toBe(true);
  }, 120_000);

  it('pnpm add: adds a new dep, lands in node_modules', async () => {
    const { kernel, manager, cwd } = await freshKernel('pnpm-add');
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({
      name: 'pm-test', version: '0.0.0',
    }));
    const proc = manager.spawn('pnpm', ['add', 'is-odd', '--ignore-scripts'], cwd);
    const out = await readAllOutput(proc);
    const exit = await proc.exit;
    expect(exit, `pnpm add failed: ${out.slice(0, 600)}`).toBe(0);
    expect(kernel.fs_exists(`${cwd}/node_modules/is-odd/package.json`)).toBe(true);
  }, 120_000);

  it('yarn add: adds a new dep, lands in node_modules', async () => {
    const { kernel, manager, cwd } = await freshKernel('yarn-add');
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({
      name: 'pm-test', version: '0.0.0',
    }));
    const proc = manager.spawn('yarn', ['add', 'is-even', '--ignore-scripts'], cwd);
    const out = await readAllOutput(proc);
    const exit = await proc.exit;
    expect(exit, `yarn add failed: ${out.slice(0, 600)}`).toBe(0);
    expect(kernel.fs_exists(`${cwd}/node_modules/is-even/package.json`)).toBe(true);
  }, 120_000);

  it('npm install of installed package is require()-able from a spawned node', async () => {
    const { kernel, manager, cwd } = await freshKernel('npm-require');
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({
      name: 'pm-test', version: '0.0.0', dependencies: { 'left-pad': '^1.3.0' },
    }));
    const install = manager.spawn('npm', ['install', '--ignore-scripts'], cwd);
    await readAllOutput(install);
    expect(await install.exit).toBe(0);
    const node = manager.spawn('node', ['-e', `process.stdout.write(require('left-pad')('x', 5, '0'))`], cwd);
    const out = await readAllOutput(node);
    expect(await node.exit).toBe(0);
    expect(out.trim()).toBe('0000x');
  }, 120_000);
});

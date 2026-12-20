/**
 * B7 provisioning lock: installing a package that pulls in rollup must also
 * install @rollup/wasm-node (the wasm parser the runtime routes rollup's
 * native binding to), so `vite build` / rollup production builds can parse.
 * Network-gated (registry); ctx.skip() when offline.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PackageFetcher } from '../src/package-fetcher.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernel: KernelWasm;
let fetcher: PackageFetcher;
let online = false;

async function isRegistryReachable(): Promise<boolean> {
  try {
    const c = new AbortController();
    setTimeout(() => c.abort(), 5000);
    const r = await fetch('https://registry.npmjs.org/rollup', { headers: { Accept: 'application/json' }, signal: c.signal });
    return r.ok;
  } catch { return false; }
}

beforeAll(async () => {
  const bytes = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(bytes);
  const mod = await import(join(__dirname, '../wasm/webcontainer_kernel.js'));
  await mod.default(compiled);
  kernel = new mod.Kernel('rollup-prov') as KernelWasm;
  fetcher = new PackageFetcher(kernel);
  online = await isRegistryReachable();
}, 30_000);

describe('installing rollup co-provisions @rollup/wasm-node (B7)', () => {
  it('an install that resolves rollup also lands @rollup/wasm-node in node_modules', async (ctx) => {
    if (!online) return ctx.skip('npm registry unreachable (offline)');
    const wd = kernel.workdir;
    const pkgJson = JSON.stringify({ name: 'rollup-prov-fixture', dependencies: { rollup: '4.40.2' } });
    kernel.fs_write_file_str(`${wd}/package.json`, pkgJson);
    await fetcher.install(pkgJson, undefined, { ignoreScripts: true, projectRoot: wd });

    expect(kernel.fs_exists(`${wd}/node_modules/rollup/dist/native.js`), 'rollup not installed').toBe(true);
    // The provisioning: @rollup/wasm-node + its wasm parser must be present.
    expect(
      kernel.fs_exists(`${wd}/node_modules/@rollup/wasm-node/dist/native.js`),
      '@rollup/wasm-node was not co-provisioned',
    ).toBe(true);
    expect(
      kernel.fs_exists(`${wd}/node_modules/@rollup/wasm-node/dist/wasm-node/bindings_wasm_bg.wasm`),
      'wasm-node wasm binary missing',
    ).toBe(true);
  }, 300_000);
});

describe('installing next co-provisions @next/swc-wasm-nodejs', () => {
  // Without it, the first `next dev` downloaded the wasm compiler and then
  // both native Linux builds (652 MB written in a fresh app, 2026-12-20), and
  // the downloaded copy was too big to compile on a browser's main thread.
  it('lands the wasm compiler of the same version, and keeps it out of the lockfile', async (ctx) => {
    if (!online) return ctx.skip('npm registry unreachable (offline)');
    const k = new (await import(join(__dirname, '../wasm/webcontainer_kernel.js'))).Kernel('next-prov') as KernelWasm;
    const f = new PackageFetcher(k);
    const wd = k.workdir;
    const root = { name: 'next-prov-fixture', version: '1.0.0', dependencies: { next: '15.5.31', react: '19.1.0', 'react-dom': '19.1.0' } };
    const pkgJson = JSON.stringify(root);
    k.fs_write_file_str(`${wd}/package.json`, pkgJson);
    const report = await f.install(pkgJson, undefined, { ignoreScripts: true, projectRoot: wd });
    const version = (file: string) => JSON.parse(k.fs_read_file_utf8(`${wd}/node_modules/${file}/package.json`)).version;
    expect(version('next')).toBe('15.5.31');
    expect(version('@next/swc-wasm-nodejs'), '@next/swc-wasm-nodejs was not co-provisioned').toBe('15.5.31');
    expect(k.fs_exists(`${wd}/node_modules/@next/swc-wasm-nodejs/wasm_bg.wasm`)).toBe(true);
    const lock = await f.lockfile(root as never, report.packages ?? [], undefined, 'next-prov-fixture');
    expect(lock).not.toBeNull();
    expect(Object.keys(JSON.parse(lock!).packages)).not.toContain('node_modules/@next/swc-wasm-nodejs');
    expect(Object.keys(JSON.parse(lock!).packages)).toContain('node_modules/next');
  }, 300_000);
});

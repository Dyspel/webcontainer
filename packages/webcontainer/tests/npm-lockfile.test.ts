/**
 * `npm install` must install the versions package-lock.json records.
 *
 * Real npm treats the lockfile as the source of truth whenever it still
 * satisfies package.json: `ms: ^2.0.0` locked at 2.0.0 installs 2.0.0, even
 * though 2.1.3 is the newest match. Ours resolved every range against the
 * registry and never read the lock, so a project with a lockfile got
 * different versions here than on any developer's machine. The vite 8
 * fixture is the case that surfaced it: its lock pins rolldown and the
 * rolldown WASI binding to 1.2.5, and `npm install --no-save <pkg>` swapped
 * in 1.5.1, so rolldown's JavaScript and binding no longer matched.
 *
 * A lock that no longer satisfies package.json is stale; npm then resolves
 * from package.json, and so must we.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let kernelModule: {
  default: (m: WebAssembly.Module) => Promise<void>;
  Kernel: new (workdir: string) => KernelWasm;
};

beforeAll(async () => {
  const bytes = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(bytes);
  kernelModule = (await import(/* @vite-ignore */ join(__dirname, '../wasm/webcontainer_kernel.js'))) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function newContainer(workdir: string): WebContainer {
  try { (WebContainer as unknown as { instance: null }).instance = null; } catch { /* private */ }
  const kernel = new kernelModule.Kernel(workdir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (WebContainer as any)(kernel);
}


async function isRegistryReachable(): Promise<boolean> {
  try {
    const c = new AbortController(); setTimeout(() => c.abort(), 5000);
    return (await fetch('https://registry.npmjs.org/ms', { signal: c.signal })).ok;
  } catch { return false; }
}

async function drain(proc: { output: ReadableStream<string>; exit: Promise<number> }): Promise<{ out: string; code: number }> {
  let out = '';
  const r = proc.output.getReader();
  (async () => { for (;;) { const { done, value } = await r.read(); if (done) break; out += value ?? ''; } })();
  const code = await proc.exit;
  return { out, code };
}

const lockFor = (msRange: string, msLocked: string) => JSON.stringify({
  name: 'lock-test', version: '1.0.0', lockfileVersion: 3, requires: true,
  packages: {
    '': { name: 'lock-test', version: '1.0.0', dependencies: { ms: msRange } },
    'node_modules/ms': {
      version: msLocked,
      resolved: `https://registry.npmjs.org/ms/-/ms-${msLocked}.tgz`,
    },
  },
});

async function installedMs(container: WebContainer): Promise<string> {
  return JSON.parse(await container.fs.readFile('node_modules/ms/package.json', 'utf-8')).version;
}

describe('npm install honours package-lock.json', () => {
  let online = false;
  beforeAll(async () => { online = await isRegistryReachable(); });

  it('installs the locked version, not the newest match', async (ctx) => {
    if (!online) return ctx.skip('npm registry unreachable');
    const c = newContainer('lock-plain');
    await c.mount({
      'package.json': { file: { contents: JSON.stringify({ name: 'lock-test', version: '1.0.0', dependencies: { ms: '^2.0.0' } }) } },
      'package-lock.json': { file: { contents: lockFor('^2.0.0', '2.0.0') } },
    });
    const r = await drain(await c.spawn('npm', ['install']));
    expect(r.code, r.out.slice(-600)).toBe(0);
    expect(await installedMs(c)).toBe('2.0.0');
  }, 120_000);

  it('keeps the locked versions when a package is added with --no-save', async (ctx) => {
    if (!online) return ctx.skip('npm registry unreachable');
    const c = newContainer('lock-add');
    await c.mount({
      'package.json': { file: { contents: JSON.stringify({ name: 'lock-test', version: '1.0.0', dependencies: { ms: '^2.0.0' } }) } },
      'package-lock.json': { file: { contents: lockFor('^2.0.0', '2.0.0') } },
    });
    const r = await drain(await c.spawn('npm', ['install', '--no-save', 'is-number@7.0.0']));
    expect(r.code, r.out.slice(-600)).toBe(0);
    expect(await installedMs(c)).toBe('2.0.0');
    expect(JSON.parse(await c.fs.readFile('node_modules/is-number/package.json', 'utf-8')).version).toBe('7.0.0');
  }, 120_000);

  it('resolves from package.json when the lock no longer satisfies it', async (ctx) => {
    if (!online) return ctx.skip('npm registry unreachable');
    const c = newContainer('lock-stale');
    await c.mount({
      'package.json': { file: { contents: JSON.stringify({ name: 'lock-test', version: '1.0.0', dependencies: { ms: '^2.1.0' } }) } },
      'package-lock.json': { file: { contents: lockFor('^2.0.0', '2.0.0') } },
    });
    const r = await drain(await c.spawn('npm', ['install']));
    expect(r.code, r.out.slice(-600)).toBe(0);
    expect(await installedMs(c)).toMatch(/^2\.1\./);
  }, 120_000);
});

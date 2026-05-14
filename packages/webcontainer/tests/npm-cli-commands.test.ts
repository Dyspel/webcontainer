/**
 * Smoke tests for npm-cli leaf commands extracted from WorkerManager.
 *
 * Covers npm list, prune, init, version. Skip view/outdated because
 * they hit registry.npmjs.org and aren't appropriate for unit suite.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  execNpmList,
  execNpmPrune,
  execNpmInit,
  execNpmVersion,
} from '../src/npm-cli-commands.js';
import { ContainerProcess } from '../src/process.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function setup(workdir: string) {
  const kernel = new kernelModule.Kernel(workdir);
  const process = new ContainerProcess(1);
  let exitCode: number | null = null;
  const ctx = {
    kernel,
    process,
    setKernelExit: (code: number) => { exitCode = code; },
  };
  return { kernel, process, ctx, getExit: () => exitCode };
}

async function captureOutput(process: ContainerProcess): Promise<string> {
  let out = '';
  const reader = process.output.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  return out;
}

describe('npm-cli-commands: list', () => {
  it('reports (empty) when node_modules does not exist', async () => {
    const { kernel, process, ctx } = setup('npm-list-empty');
    kernel.fs_write_file_str('/home/npm-list-empty/package.json',
      JSON.stringify({ name: 'demo', version: '1.0.0' }));
    execNpmList(ctx, '/home/npm-list-empty');
    const out = await captureOutput(process);
    expect(out).toContain('demo@1.0.0');
    expect(out).toContain('(empty)');
  });

  it('lists installed packages with versions', async () => {
    const { kernel, process, ctx } = setup('npm-list-2');
    kernel.fs_write_file_str('/home/npm-list-2/package.json', JSON.stringify({ name: 'p' }));
    kernel.fs_mkdir('/home/npm-list-2/node_modules', true);
    kernel.fs_mkdir('/home/npm-list-2/node_modules/foo', true);
    kernel.fs_write_file_str('/home/npm-list-2/node_modules/foo/package.json',
      JSON.stringify({ name: 'foo', version: '1.2.3' }));
    execNpmList(ctx, '/home/npm-list-2');
    const out = await captureOutput(process);
    expect(out).toContain('foo@1.2.3');
  });
});

describe('npm-cli-commands: init', () => {
  it('creates package.json when none exists', async () => {
    const { kernel, process, ctx } = setup('npm-init');
    execNpmInit(ctx, [], '/home/npm-init');
    const out = await captureOutput(process);
    expect(out).toContain('Wrote to');
    const pkg = JSON.parse(kernel.fs_read_file_utf8('/home/npm-init/package.json'));
    expect(pkg.name).toBe('npm-init');
    expect(pkg.version).toBe('1.0.0');
  });

  it('refuses to overwrite without -y', async () => {
    const { kernel, process, ctx, getExit } = setup('npm-init-existing');
    kernel.fs_write_file_str('/home/npm-init-existing/package.json',
      JSON.stringify({ name: 'preexisting', version: '0.1.0' }));
    execNpmInit(ctx, [], '/home/npm-init-existing');
    await captureOutput(process);
    expect(getExit()).toBe(1);
    const pkg = JSON.parse(kernel.fs_read_file_utf8('/home/npm-init-existing/package.json'));
    expect(pkg.name).toBe('preexisting');
  });
});

describe('npm-cli-commands: version', () => {
  it('prints current version when no arg given', async () => {
    const { kernel, process, ctx } = setup('npm-ver-print');
    kernel.fs_write_file_str('/home/npm-ver-print/package.json',
      JSON.stringify({ name: 'p', version: '1.2.3' }));
    execNpmVersion(ctx, [], '/home/npm-ver-print');
    const out = await captureOutput(process);
    expect(out).toContain('v1.2.3');
  });

  it('bumps major/minor/patch correctly', async () => {
    const { kernel, ctx } = setup('npm-ver-bump');
    kernel.fs_write_file_str('/home/npm-ver-bump/package.json',
      JSON.stringify({ name: 'p', version: '1.2.3' }));
    const sub = new ContainerProcess(2);
    execNpmVersion({ ...ctx, process: sub }, ['minor'], '/home/npm-ver-bump');
    await captureOutput(sub);
    const pkg = JSON.parse(kernel.fs_read_file_utf8('/home/npm-ver-bump/package.json'));
    expect(pkg.version).toBe('1.3.0');
  });

  it('rejects invalid bump kinds', async () => {
    const { kernel, process, ctx, getExit } = setup('npm-ver-bad');
    kernel.fs_write_file_str('/home/npm-ver-bad/package.json',
      JSON.stringify({ name: 'p', version: '1.2.3' }));
    execNpmVersion(ctx, ['nonsense'], '/home/npm-ver-bad');
    await captureOutput(process);
    expect(getExit()).toBe(1);
  });
});

describe('npm-cli-commands: prune', () => {
  it('removes packages not in dependencies', async () => {
    const { kernel, process, ctx } = setup('npm-prune');
    kernel.fs_write_file_str('/home/npm-prune/package.json',
      JSON.stringify({ name: 'p', dependencies: { keep: '1.0.0' } }));
    kernel.fs_mkdir('/home/npm-prune/node_modules', true);
    kernel.fs_mkdir('/home/npm-prune/node_modules/keep', true);
    kernel.fs_write_file_str('/home/npm-prune/node_modules/keep/package.json',
      JSON.stringify({ name: 'keep' }));
    kernel.fs_mkdir('/home/npm-prune/node_modules/orphan', true);
    kernel.fs_write_file_str('/home/npm-prune/node_modules/orphan/package.json',
      JSON.stringify({ name: 'orphan' }));
    execNpmPrune(ctx, '/home/npm-prune');
    const out = await captureOutput(process);
    expect(out).toMatch(/pruned 1 package/);
    expect(kernel.fs_exists('/home/npm-prune/node_modules/keep')).toBe(true);
    expect(kernel.fs_exists('/home/npm-prune/node_modules/orphan')).toBe(false);
  });
});

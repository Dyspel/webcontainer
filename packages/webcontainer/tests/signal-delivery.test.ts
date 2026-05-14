/**
 * Real signal delivery via child.kill(SIGNAME).
 *
 * Closes ROADMAP R2: prior to this, parent could call child.kill(...)
 * but the child's process.on('SIGTERM', fn) never fired. Real Node
 * delivers via libuv → process signal handler; we deliver via the
 * RuntimeControls bridge (emitSignal → emitProcessEvent on the child's
 * event emitter), which is set up at execNode time.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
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

async function readAll(proc: { exit: Promise<number>; output: ReadableStream<string> }): Promise<string> {
  let out = '';
  const reader = proc.output.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  await proc.exit;
  return out;
}

function setup(workdir: string) {
  const kernel = new kernelModule.Kernel(workdir);
  const manager = new WorkerManager(kernel);
  return { kernel, manager };
}

describe('signal delivery', () => {
  it('SIGTERM: child handler fires, child exits cleanly', async () => {
    const { kernel, manager } = setup('sig-1');
    kernel.fs_write_file_str('/home/sig-1/child.js', `
      process.on('SIGTERM', () => {
        process.stdout.write('got SIGTERM\\n');
        process.exit(0);
      });
      // Keep alive until signal arrives
      setTimeout(() => { process.stdout.write('TIMEOUT\\n'); process.exit(2); }, 5000);
    `);
    kernel.fs_write_file_str('/home/sig-1/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/sig-1/child.js');
      child.on('exit', (code) => {
        process.stdout.write('child exit ' + code + '\\n');
        process.exit(0);
      });
      setTimeout(() => child.kill('SIGTERM'), 100);
    `);
    const proc = manager.spawn('node', ['/home/sig-1/parent.js'], '/home/sig-1');
    const out = await readAll(proc);
    expect(out).toContain('got SIGTERM');
    expect(out).toContain('child exit 0');
    expect(out).not.toContain('TIMEOUT');
  }, 15_000);

  it('SIGUSR1: handler fires but process does NOT terminate', async () => {
    const { kernel, manager } = setup('sig-2');
    kernel.fs_write_file_str('/home/sig-2/child.js', `
      let count = 0;
      process.on('SIGUSR1', () => {
        count++;
        process.stdout.write('SIGUSR1 #' + count + '\\n');
        if (count >= 3) process.exit(0);
      });
      setTimeout(() => { process.stdout.write('TIMEOUT\\n'); process.exit(2); }, 5000);
    `);
    kernel.fs_write_file_str('/home/sig-2/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/sig-2/child.js');
      child.on('exit', (code) => {
        process.stdout.write('child exit ' + code + '\\n');
        process.exit(0);
      });
      // Fire 3 SIGUSR1 events. After the third, the child exits 0.
      setTimeout(() => child.kill('SIGUSR1'), 100);
      setTimeout(() => child.kill('SIGUSR1'), 200);
      setTimeout(() => child.kill('SIGUSR1'), 300);
    `);
    const proc = manager.spawn('node', ['/home/sig-2/parent.js'], '/home/sig-2');
    const out = await readAll(proc);
    expect(out).toContain('SIGUSR1 #1');
    expect(out).toContain('SIGUSR1 #2');
    expect(out).toContain('SIGUSR1 #3');
    expect(out).toContain('child exit 0');
    expect(out).not.toContain('TIMEOUT');
  }, 15_000);

  it('SIGTERM with no handler: default action terminates the child', async () => {
    const { kernel, manager } = setup('sig-3');
    kernel.fs_write_file_str('/home/sig-3/child.js', `
      // No SIGTERM handler — default action is to terminate.
      setTimeout(() => { process.stdout.write('TIMEOUT\\n'); process.exit(2); }, 5000);
    `);
    kernel.fs_write_file_str('/home/sig-3/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/sig-3/child.js');
      child.on('exit', (code, signal) => {
        process.stdout.write('exit code=' + code + ' signal=' + signal + '\\n');
        process.exit(0);
      });
      setTimeout(() => child.kill('SIGTERM'), 100);
    `);
    const proc = manager.spawn('node', ['/home/sig-3/parent.js'], '/home/sig-3');
    const out = await readAll(proc);
    expect(out).toMatch(/exit code=/);
    expect(out).not.toContain('TIMEOUT');
  }, 15_000);

  it('SIGKILL: immediate termination, handler does NOT fire', async () => {
    const { kernel, manager } = setup('sig-4');
    kernel.fs_write_file_str('/home/sig-4/child.js', `
      process.on('SIGKILL', () => {
        // Note: real Node never delivers SIGKILL; this listener should
        // never fire because SIGKILL terminates without dispatching.
        process.stdout.write('UNEXPECTED SIGKILL HANDLER\\n');
        process.exit(99);
      });
      setTimeout(() => { process.stdout.write('TIMEOUT\\n'); process.exit(2); }, 5000);
    `);
    kernel.fs_write_file_str('/home/sig-4/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/sig-4/child.js');
      child.on('exit', () => {
        process.stdout.write('parent saw exit\\n');
        process.exit(0);
      });
      setTimeout(() => child.kill('SIGKILL'), 100);
    `);
    const proc = manager.spawn('node', ['/home/sig-4/parent.js'], '/home/sig-4');
    const out = await readAll(proc);
    expect(out).toContain('parent saw exit');
    expect(out).not.toContain('UNEXPECTED');
    expect(out).not.toContain('TIMEOUT');
  }, 15_000);
});

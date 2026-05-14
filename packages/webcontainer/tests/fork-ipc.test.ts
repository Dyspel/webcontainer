/**
 * fork() + IPC end-to-end tests.
 *
 * Closes the architectural-limit documentation in PARITY.md §Next.js:
 * cooperative fork now provides a working bidirectional message channel
 * between parent and child. Required for Next.js dev (parent waits on
 * `child.on('message', {nextServerReady:true})`), Express cluster,
 * Puma, multi-process workers — anything that depends on Node's IPC.
 *
 * Real Node uses libuv pipes between OS processes. We don't have OS
 * processes; we have a pair of EventEmitters sharing the same JS heap.
 * The user-observable contract (`send` → 'message', `.connected`,
 * `disconnect()`) is identical.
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

async function readAllOutput(proc: { exit: Promise<number>; output: ReadableStream<string> }): Promise<string> {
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

function setupRuntime(workdir: string) {
  const kernel = new kernelModule.Kernel(workdir);
  const manager = new WorkerManager(kernel);
  return { kernel, manager };
}

describe('fork + IPC', () => {
  it('parent → child: send and receive a single message', async () => {
    const { kernel, manager } = setupRuntime('ipc-1');
    kernel.fs_write_file_str('/home/ipc-1/child.js', `
      process.send({ greeting: 'hello' });
      process.on('message', (m) => {
        process.stdout.write('child got: ' + JSON.stringify(m) + '\\n');
        process.exit(0);
      });
    `);
    kernel.fs_write_file_str('/home/ipc-1/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/ipc-1/child.js');
      child.on('message', (m) => {
        process.stdout.write('parent got: ' + JSON.stringify(m) + '\\n');
        child.send({ reply: 'world' });
      });
    `);
    const proc = manager.spawn('node', ['/home/ipc-1/parent.js'], '/home/ipc-1');
    const out = await readAllOutput(proc);
    expect(out).toContain('parent got: {"greeting":"hello"}');
    expect(out).toContain('child got: {"reply":"world"}');
  }, 10_000);

  it('child sees process.connected = true and NODE_CHANNEL_FD env', async () => {
    const { kernel, manager } = setupRuntime('ipc-2');
    kernel.fs_write_file_str('/home/ipc-2/child.js', `
      process.stdout.write('connected:' + process.connected + '\\n');
      process.stdout.write('fd:' + (typeof process.env.NODE_CHANNEL_FD) + '\\n');
      process.exit(0);
    `);
    kernel.fs_write_file_str('/home/ipc-2/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/ipc-2/child.js');
      child.on('exit', () => process.exit(0));
    `);
    const proc = manager.spawn('node', ['/home/ipc-2/parent.js'], '/home/ipc-2');
    const out = await readAllOutput(proc);
    expect(out).toContain('connected:true');
    expect(out).toContain('fd:string');
  }, 10_000);

  it('1000 messages: all received in order', async () => {
    const { kernel, manager } = setupRuntime('ipc-3');
    kernel.fs_write_file_str('/home/ipc-3/child.js', `
      let count = 0;
      process.on('message', (m) => {
        if (m.i !== count) {
          process.stdout.write('OUT_OF_ORDER:' + count + ':' + m.i + '\\n');
          process.exit(1);
        }
        count++;
        if (count === 1000) {
          process.send({ done: true });
        }
      });
    `);
    kernel.fs_write_file_str('/home/ipc-3/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/ipc-3/child.js');
      child.on('message', (m) => {
        if (m && m.done) {
          process.stdout.write('ALL_RECEIVED\\n');
          process.exit(0);
        }
      });
      for (let i = 0; i < 1000; i++) child.send({ i });
    `);
    const proc = manager.spawn('node', ['/home/ipc-3/parent.js'], '/home/ipc-3');
    const out = await readAllOutput(proc);
    expect(out).toContain('ALL_RECEIVED');
    expect(out).not.toContain('OUT_OF_ORDER');
  }, 30_000);

  it('child.disconnect() makes the child process.on(disconnect) fire', async () => {
    const { kernel, manager } = setupRuntime('ipc-4');
    kernel.fs_write_file_str('/home/ipc-4/child.js', `
      process.on('disconnect', () => {
        process.stdout.write('child saw disconnect\\n');
        process.exit(0);
      });
      // Stay alive until disconnect
      setTimeout(() => process.exit(2), 5000);
    `);
    kernel.fs_write_file_str('/home/ipc-4/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/ipc-4/child.js');
      setTimeout(() => child.disconnect(), 100);
      child.on('exit', (code) => {
        process.stdout.write('parent saw child exit ' + code + '\\n');
        process.exit(0);
      });
    `);
    const proc = manager.spawn('node', ['/home/ipc-4/parent.js'], '/home/ipc-4');
    const out = await readAllOutput(proc);
    expect(out).toContain('child saw disconnect');
    expect(out).toContain('parent saw child exit 0');
  }, 15_000);

  it('child object: complex structuredClone payload survives the channel', async () => {
    const { kernel, manager } = setupRuntime('ipc-5');
    kernel.fs_write_file_str('/home/ipc-5/child.js', `
      process.on('message', (m) => {
        // Mirror back so we can compare
        process.send({ echo: m });
      });
    `);
    kernel.fs_write_file_str('/home/ipc-5/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/ipc-5/child.js');
      const payload = { nested: { arr: [1,2,{x:'y'}], bool: true }, n: 42 };
      child.on('message', (m) => {
        process.stdout.write('echo:' + JSON.stringify(m.echo) + '\\n');
        process.exit(0);
      });
      child.send(payload);
    `);
    const proc = manager.spawn('node', ['/home/ipc-5/parent.js'], '/home/ipc-5');
    const out = await readAllOutput(proc);
    expect(out).toContain('echo:{"nested":{"arr":[1,2,{"x":"y"}],"bool":true},"n":42}');
  }, 10_000);

  it('parent without child.on(message): send still succeeds (no listeners means drop)', async () => {
    const { kernel, manager } = setupRuntime('ipc-6');
    kernel.fs_write_file_str('/home/ipc-6/child.js', `
      const sent = process.send({ unheard: true });
      process.stdout.write('send returned: ' + sent + '\\n');
      process.exit(0);
    `);
    kernel.fs_write_file_str('/home/ipc-6/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/ipc-6/child.js');
      child.on('exit', () => process.exit(0));
    `);
    const proc = manager.spawn('node', ['/home/ipc-6/parent.js'], '/home/ipc-6');
    const out = await readAllOutput(proc);
    expect(out).toContain('send returned: true');
  }, 10_000);
});

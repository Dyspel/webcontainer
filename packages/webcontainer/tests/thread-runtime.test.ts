/**
 * A NodeRuntime running on a REAL thread over the bridged kernel.
 *
 * Milestone 2 of real file-mode workers (worker/real-file-workers.md). The
 * thread gets its own realm and event loop and reaches the container only
 * through the KernelRpc proxy; the parent owns a real kernel and serves it.
 * The worker file exercises what a pool worker needs: ESM, require() of a
 * package from the VFS, fs both ways, the worker_threads identity, env, and a
 * parentPort that keeps the thread alive until it is closed.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Worker, MessageChannel } from 'node:worker_threads';
import { buildSync } from 'esbuild';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KernelWasm } from '../src/kernel-bridge.js';
import { createKernelRpc } from '../worker/kernel-rpc-adapter.js';
import { createSyncBridgeBuffers } from '../worker/sync-bridge.js';
import { serveKernelRpc, kernelRpcMethodsOf } from '../worker/kernel-rpc-bridge.js';

const HERE = dirname(fileURLToPath(import.meta.url));

const THREAD_ENTRY = `
import { parentPort, workerData } from 'node:worker_threads';
import { runThreadRuntime } from '../worker/thread-runtime.ts';
const send = (m) => parentPort.postMessage(m);
runThreadRuntime(workerData.init, {
  port: workerData.port,
  wakeKernel: () => send({ kind: 'rpc' }),
  stdout: (t) => send({ kind: 'stdout', t }),
  stderr: (t) => send({ kind: 'stderr', t }),
}).then((code) => send({ kind: 'exit', code }), (e) => send({ kind: 'crash', message: String(e && e.stack || e) }));
`;

const WORKER_FILE = `
import { parentPort, workerData, isMainThread, threadId } from 'node:worker_threads';
import fs from 'node:fs';
import dep from 'dep';
const seen = fs.readFileSync('/home/project/input.txt', 'utf8');
fs.writeFileSync('/home/project/from-thread.txt', 'thread wrote ' + workerData.n);
parentPort.postMessage({
  kind: 'hello', isMainThread, threadId, workerData, dep: dep.name, seen,
  env: process.env.FROM_PARENT, argv: process.argv.slice(2),
});
parentPort.on('message', (m) => {
  if (m === 'quit') { process.exitCode = 7; parentPort.close(); return; }
  parentPort.postMessage({ kind: 'echo', m });
});
`;

let kernel: KernelWasm;
let tmp: string;
let bundlePath: string;

beforeAll(async () => {
  const compiled = await WebAssembly.compile(readFileSync(join(HERE, '../wasm/webcontainer_kernel_bg.wasm')));
  const mod = await import(/* @vite-ignore */ join(HERE, '../wasm/webcontainer_kernel.js')) as {
    default: (init: { module_or_path: WebAssembly.Module }) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await mod.default({ module_or_path: compiled });
  kernel = new mod.Kernel('project');

  tmp = mkdtempSync(join(tmpdir(), 'wc-thread-runtime-'));
  bundlePath = join(tmp, 'thread.mjs');
  const r = buildSync({
    stdin: { contents: THREAD_ENTRY, resolveDir: HERE, sourcefile: 'thread-entry.mjs', loader: 'js' },
    bundle: true, platform: 'node', format: 'esm', write: false, logLevel: 'silent',
    // CJS deps in the graph call require() for node builtins.
    banner: { js: "import { createRequire as __wcCR } from 'node:module'; const require = __wcCR(import.meta.url);" },
  });
  writeFileSync(bundlePath, r.outputFiles[0].text);
}, 120_000);

afterAll(() => { if (tmp) rmSync(tmp, { recursive: true, force: true }); });

describe('NodeRuntime on a real thread', () => {
  it('runs a worker file over the bridged kernel and exits when its port closes', async () => {
    const wd = kernel.workdir;
    kernel.fs_mkdir(`${wd}/node_modules/dep`, true);
    kernel.fs_write_file_str(`${wd}/node_modules/dep/package.json`, JSON.stringify({ name: 'dep', main: 'index.js' }));
    kernel.fs_write_file_str(`${wd}/node_modules/dep/index.js`, "module.exports = { name: 'dep-from-vfs' };\n");
    kernel.fs_write_file_str(`${wd}/input.txt`, 'parent wrote this');
    kernel.fs_write_file_str(`${wd}/worker.mjs`, WORKER_FILE);

    const rpc = createKernelRpc(kernel);
    const buffers = createSyncBridgeBuffers()!;
    const { port1, port2 } = new MessageChannel();
    const worker = new Worker(bundlePath, {
      workerData: {
        port: port2,
        init: {
          filename: `${wd}/worker.mjs`, argv: ['--flag'], execArgv: [], cwd: wd,
          env: { FROM_PARENT: 'yes', PATH: '/usr/bin' },
          workerData: { n: 42 }, threadId: 5,
          kernel: { control: buffers.control, data: buffers.data, methods: kernelRpcMethodsOf(rpc) },
        },
      },
      transferList: [port2],
    });

    const guestMessages: unknown[] = [];
    let stderr = '';
    const exit = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`thread timed out; stderr=${stderr.slice(-800)}`)), 60_000);
      worker.on('message', (m: { kind: string; code?: number; t?: string; message?: string }) => {
        if (m.kind === 'rpc') serveKernelRpc(buffers, rpc);
        else if (m.kind === 'stderr') stderr += m.t;
        else if (m.kind === 'exit') { clearTimeout(timer); resolve(m.code!); }
        else if (m.kind === 'crash') { clearTimeout(timer); reject(new Error(m.message)); }
      });
      worker.on('error', (e) => { clearTimeout(timer); reject(e); });
    });
    port1.on('message', (m: { kind: string }) => {
      guestMessages.push(m);
      if (m.kind === 'hello') { port1.postMessage('ping'); }
      if (m.kind === 'echo') { port1.postMessage('quit'); }
    });

    const code = await exit;
    port1.close();
    await worker.terminate();

    expect(stderr, 'guest stderr').toBe('');
    expect(guestMessages[0]).toEqual({
      kind: 'hello', isMainThread: false, threadId: 5, workerData: { n: 42 },
      dep: 'dep-from-vfs', seen: 'parent wrote this', env: 'yes', argv: ['--flag'],
    });
    expect(guestMessages[1]).toEqual({ kind: 'echo', m: 'ping' });
    // The thread stayed alive for the round trip, then exited once the
    // port closed, with the exit code the guest set.
    expect(code).toBe(7);
    expect(kernel.fs_read_file_utf8(`${wd}/from-thread.txt`)).toBe('thread wrote 42');
  }, 120_000);
});

describe('makeGlobalSelfWritable', () => {
  // Loading the whole runtime can outlast a test's 5 s on a busy machine.
  let makeGlobalSelfWritable: typeof import('../worker/thread-runtime.js').makeGlobalSelfWritable;
  beforeAll(async () => { ({ makeGlobalSelfWritable } = await import('../worker/thread-runtime.js')); }, 60_000);

  it('turns a getter-only self (as in a Web Worker) into a writable one with the same value', async () => {
    class FakeWorkerScope {}
    Object.defineProperty(FakeWorkerScope.prototype, 'self', {
      get(this: object) { return this; }, configurable: true, enumerable: true,
    });
    const g = new FakeWorkerScope() as { self: unknown };
    expect(() => { 'use strict'; g.self = 1; }).toThrow(TypeError);
    makeGlobalSelfWritable(g);
    expect(g.self).toBe(g);
    // What wasi-worker.mjs does.
    Object.assign(g, { self: g });
    g.self = 'replaced';
    expect(g.self).toBe('replaced');
  });

  it('leaves a realm without self, or with a writable one, alone', async () => {
    const plain: Record<string, unknown> = {};
    makeGlobalSelfWritable(plain);
    expect('self' in plain).toBe(false);
    const own = { self: 'x' };
    makeGlobalSelfWritable(own);
    expect(own.self).toBe('x');
  });
});

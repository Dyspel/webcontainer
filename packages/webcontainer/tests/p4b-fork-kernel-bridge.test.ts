/**
 * P4b EXIT — a real-thread fork child with working require() + VFS + IPC.
 *
 * Before this, a real-fork child had no filesystem and no modules at all:
 * `require()` threw "[wc:phase12] ... not available in a real-fork child",
 * because the child runs on its own thread while the kernel lives in the
 * parent realm, and Node's require/fs are synchronous. The sync bridge
 * (worker/sync-bridge.ts) closes that gap, so this proves the three things
 * the goal names, against a REAL worker thread:
 *
 *   1. require() of a module that exists only in the VFS
 *   2. fs read AND write against the VFS, observed from the parent
 *   3. IPC in both directions (process.send / child.on('message'))
 *
 * Uses spawnRealFork directly with a fake in-memory kernel accessor, so the
 * test pins the BRIDGE contract without depending on a booted WASM kernel.
 */
import { describe, it, expect } from 'vitest';
import { Worker } from 'node:worker_threads';
import { spawnRealFork, type ForkKernelAccess } from '../worker/builtins/child_process-real.js';
import type { RealWorkerHandle } from '../worker/real-worker-spawner.js';

/**
 * Minimal real-thread spawner backed by node:worker_threads.
 *
 * The child bootstrap expects `parentPort` and `workerData` to already be in
 * scope — the Phase-6 backend (worker/real-worker-node.ts) injects them. We
 * mirror that here so the test exercises the same contract the production
 * spawner provides, rather than a different one.
 */
function nodeSpawner(args: { source: string; workerData: unknown; threadId: number }): RealWorkerHandle {
  const wrapped = `const { parentPort, workerData } = require('node:worker_threads');\n${args.source}`;
  const worker = new Worker(wrapped, { eval: true, workerData: args.workerData });
  const listeners: Record<string, Array<(v: unknown) => void>> = {};
  worker.on('message', (v) => (listeners['message'] ?? []).forEach((f) => f(v)));
  worker.on('error', (e) => (listeners['error'] ?? []).forEach((f) => f(e)));
  worker.on('exit', (c) => (listeners['exit'] ?? []).forEach((f) => f(c)));
  return {
    on(event: string, fn: (v: unknown) => void) { (listeners[event] ??= []).push(fn); },
    postMessage(v: unknown) { worker.postMessage(v); },
    terminate() { void worker.terminate(); },
    unref() { worker.unref(); },
  } as unknown as RealWorkerHandle;
}

/** In-memory stand-in for the kernel's VFS surface. */
function makeKernel(files: Record<string, string>): ForkKernelAccess & { files: Record<string, string> } {
  return {
    files,
    fsReadFileUtf8(path: string) {
      if (!(path in files)) throw new Error(`ENOENT: ${path}`);
      return files[path];
    },
    fsWriteFileStr(path: string, data: string) { files[path] = data; },
    fsExists(path: string) { return path in files; },
    fsMkdir() { /* flat map — nothing to do */ },
    fsReaddir(path: string) {
      const prefix = path.endsWith('/') ? path : `${path}/`;
      return JSON.stringify(
        Object.keys(files)
          .filter((f) => f.startsWith(prefix))
          .map((f) => f.slice(prefix.length).split('/')[0])
      );
    },
  };
}

describe('P4b: real-fork child gets require() + VFS + IPC', () => {
  it('child requires a VFS module, reads and writes the VFS, and talks IPC', async () => {
    const kernel = makeKernel({
      '/app/greeter.js': "module.exports = function greet(who) { return 'HELLO_' + who; };",
      '/app/input.txt': 'INPUT_FROM_VFS',
    });

    const child = spawnRealFork(nodeSpawner, {
      kernel,
      moduleSource: `
        const greet = require('/app/greeter.js');
        const fs = require('fs');
        const seen = fs.readFileSync('/app/input.txt');
        fs.writeFileSync('/app/output.txt', 'WROTE:' + greet('WORLD') + ':' + seen);
        process.on('message', (msg) => {
          process.send({ echo: msg, greeting: greet('IPC'), read: seen });
        });
        process.send({ ready: true });
      `,
    });

    const messages: Array<Record<string, unknown>> = [];
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`child never replied; got ${JSON.stringify(messages)}`)), 20_000);
      child.on('message', (m: unknown) => {
        const msg = m as Record<string, unknown>;
        messages.push(msg);
        if (msg.ready) { child.send({ ping: 'from-parent' }); return; }
        if (msg.echo) { clearTimeout(timer); resolve(); }
      });
      child.on('error', (e: unknown) => { clearTimeout(timer); reject(e); });
    });

    await done;
    child.kill();

    // 1) require() of a VFS-only module worked inside the child.
    const reply = messages.find((m) => m.echo) as { greeting?: string; read?: string; echo?: unknown };
    expect(reply?.greeting, `child require() failed: ${JSON.stringify(messages)}`).toBe('HELLO_IPC');
    // 2) fs read came from the parent's VFS...
    expect(reply?.read).toBe('INPUT_FROM_VFS');
    // ...and the write is visible to the PARENT, proving it hit the real store.
    expect(kernel.files['/app/output.txt']).toBe('WROTE:HELLO_WORLD:INPUT_FROM_VFS');
    // 3) IPC round-tripped both ways.
    expect(reply?.echo).toEqual({ ping: 'from-parent' });
  }, 40_000);

  it('without a kernel accessor the child still fails loudly (no silent no-op)', async () => {
    const child = spawnRealFork(nodeSpawner, {
      // no `kernel` -> no sync bridge
      moduleSource: `
        try {
          require('fs').readFileSync('/nope');
          process.send({ unexpected: true });
        } catch (e) {
          process.send({ threw: String(e && e.message) });
        }
      `,
    });

    const msg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('child never replied')), 20_000);
      child.on('message', (m: unknown) => { clearTimeout(timer); resolve(m as Record<string, unknown>); });
      child.on('error', (e: unknown) => { clearTimeout(timer); reject(e); });
    });
    child.kill();

    expect(msg.unexpected).toBeUndefined();
    expect(String(msg.threw)).toMatch(/sync bridge|wc:phase12/i);
  }, 40_000);
});

/**
 * P4c / B15 — `new Worker(file, { env })` must reach the child.
 *
 * Why this is the SvelteKit build stall: kit's `forked()`
 * (@sveltejs/kit/src/utils/fork.js) spawns a filename Worker with
 * `{ env: { ...process.env, SVELTEKIT_FORK: 'true' } }`. The child re-runs
 * the same module and only registers its message handler + posts `ready`
 * when `process.env.SVELTEKIT_FORK && parentPort` are both truthy. The
 * parent's promise resolves only after that `ready` → `args` → `result`
 * handshake.
 *
 * If `env` never arrives, the child is silent, the parent awaits forever,
 * and the build stalls with NO error and NO exit — precisely the B15
 * signature (docs/repros/B15-sveltekit-build-stall.md).
 *
 * These tests pin the option's contract, plus the kit handshake itself.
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

/**
 * Read until the RESULT marker appears (or a deadline passes) rather than
 * until the stream ends: a live Worker handle can keep the guest process
 * alive after it has already printed, so draining to EOF would hang even on
 * success.
 */
async function readUntilResult(
  proc: { output: ReadableStream<string>; kill: () => void },
  timeoutMs = 25_000,
): Promise<string> {
  let out = '';
  const reader = proc.output.getReader();
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      const timer = new Promise<{ timedOut: true }>((r) =>
        setTimeout(() => r({ timedOut: true }), Math.max(0, deadline - Date.now())));
      const next = await Promise.race([reader.read(), timer]);
      if ('timedOut' in next) break;
      if (next.done) break;
      if (next.value) out += next.value;
      if (out.includes('RESULT ')) break;
    }
  } finally {
    try { reader.releaseLock(); } catch { /* already */ }
    try { proc.kill(); } catch { /* already gone */ }
  }
  return out;
}

function resultOf(out: string): Record<string, unknown> | null {
  const line = out.split('\n').find((l) => l.includes('RESULT '));
  if (!line) return null;
  try { return JSON.parse(line.slice(line.indexOf('{'))); } catch { return null; }
}

describe('P4c/B15: Worker { env } reaches the child', () => {
  it('a filename worker sees process.env from the env option', async () => {
    const container = newContainer('p4c-worker-env');
    await container.mount({
      'w.js': {
        file: {
          contents: [
            "const { parentPort } = require('worker_threads');",
            "parentPort.postMessage({",
            "  flag: process.env.B15_FLAG || null,",
            "  inherited: process.env.B15_INHERITED || null,",
            "  hasParentPort: !!parentPort,",
            "});",
          ].join('\n'),
        },
      },
    });

    const proc = await container.spawn('node', ['-e', `
      process.env.B15_INHERITED = 'from-parent';
      const { Worker } = require('worker_threads');
      const w = new Worker('w.js', { env: { ...process.env, B15_FLAG: 'set-by-option' } });
      const done = (o) => console.log('RESULT ' + JSON.stringify(o));
      const t = setTimeout(() => done({ err: 'worker never messaged (B15 signature)' }), 8000);
      w.on('message', (m) => { clearTimeout(t); done(m); });
      w.on('error', (e) => { clearTimeout(t); done({ err: String(e && e.message) }); });
    `]);
    const out = await readUntilResult(proc);

    const r = resultOf(out);
    expect(r, `no RESULT; output:\n${out.slice(0, 700)}`).toBeTruthy();
    expect(r!.hasParentPort, 'child had no parentPort').toBe(true);
    // THE B15 BUG: the env option was accepted and dropped.
    expect(r!.flag, `env option never reached the child: ${JSON.stringify(r)}`).toBe('set-by-option');
    // Inherited vars must survive too (kit spreads ...process.env).
    expect(r!.inherited).toBe('from-parent');
  }, 60_000);

  it("reproduces kit's forked() handshake end to end", async () => {
    const container = newContainer('p4c-kit-forked');
    // Faithful reduction of @sveltejs/kit/src/utils/fork.js: the SAME file
    // runs as parent and child; the child half only activates when the env
    // flag is visible.
    await container.mount({
      'task.js': {
        file: {
          contents: [
            "const { Worker, parentPort, workerData } = require('worker_threads');",
            "// SAFETY: a worker must never spawn another worker. Without env",
            "// propagation the child re-runs this file, misses the flag, and",
            "// recursively forks — a fork bomb that kills the runner. The guard",
            "// keeps the RED signal (parent times out) without the bomb.",
            "const isWorker = !!parentPort;",
            "if (process.env.KIT_FORK && parentPort) {",
            "  parentPort.on('message', (data) => {",
            "    if (data && data.type === 'args') {",
            "      parentPort.postMessage({ type: 'result', payload: data.payload * 2 });",
            "    }",
            "  });",
            "  parentPort.postMessage({ type: 'ready' });",
            "} else if (isWorker) {",
            "  // Child that never saw the flag: stay silent (the parent will",
            "  // time out) instead of forking again.",
            "} else {",
            "  const w = new Worker('task.js', { env: { ...process.env, KIT_FORK: 'true' } });",
            "  const done = (o) => console.log('RESULT ' + JSON.stringify(o));",
            "  const t = setTimeout(() => done({ err: 'never settled (B15)' }), 8000);",
            "  w.on('message', (d) => {",
            "    if (d && d.type === 'ready') w.postMessage({ type: 'args', payload: 21 });",
            "    if (d && d.type === 'result') { clearTimeout(t); done({ payload: d.payload }); }",
            "  });",
            "  w.on('error', (e) => { clearTimeout(t); done({ err: String(e && e.message) }); });",
            "}",
          ].join('\n'),
        },
      },
    });

    const proc = await container.spawn('node', ['task.js']);
    const out = await readUntilResult(proc);

    const r = resultOf(out);
    expect(r, `no RESULT; output:\n${out.slice(0, 700)}`).toBeTruthy();
    expect(r!.err, `kit-style forked() handshake stalled: ${JSON.stringify(r)}`).toBeUndefined();
    expect(r!.payload, 'child never computed the result').toBe(42);
  }, 60_000);
});

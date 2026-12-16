/**
 * A filename worker whose ES module awaits at the top level.
 *
 * rolldown's WASI binding from 1.5 on ships `wasi-worker.mjs` as one bundle
 * whose body does `const { MessageHandler, ... } = await Promise.resolve()
 * .then(...)` inside a `try` block at module scope. Node runs it: a worker
 * file is a module, and modules may await at the top level. Here the worker
 * file went straight to the evaluator without the top-level-await wrap that
 * require() applies, so the body was compiled as a plain function and
 * threw "await is only valid in async functions and the top level bodies of
 * modules". That is what stopped every vite 8 build: rolldown's worker pool
 * never started.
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


describe('worker_threads: an ES module worker file with top-level await', () => {
  it('runs, awaits at the top level and posts its message', async () => {
    const container = newContainer('wt-tla-worker');
    await container.mount({
      'w.mjs': {
        file: {
          contents: [
            "import { parentPort } from 'node:worker_threads';",
            "let handler;",
            "try {",
            "  const { value } = await Promise.resolve().then(() => ({ value: 42 }));",
            "  handler = value;",
            "} catch (e) { handler = 'threw ' + e.message; }",
            "await null;",
            "parentPort.postMessage({ handler, after: 'top-level await done' });",
          ].join('\n'),
        },
      },
    });

    const proc = await container.spawn('node', ['-e', `
      const { Worker } = require('worker_threads');
      const w = new Worker('./w.mjs');
      const done = (o) => console.log('RESULT ' + JSON.stringify(o));
      const t = setTimeout(() => done({ err: 'worker never messaged' }), 8000);
      w.on('message', (m) => { clearTimeout(t); done(m); });
      w.on('error', (e) => { clearTimeout(t); done({ err: String(e && e.message) }); });
    `]);
    const out = await readUntilResult(proc);

    const r = resultOf(out);
    expect(r, `no RESULT; output:\n${out.slice(0, 700)}`).toBeTruthy();
    expect(r, `worker failed: ${JSON.stringify(r)}`).toEqual({ handler: 42, after: 'top-level await done' });
  }, 60_000);
});

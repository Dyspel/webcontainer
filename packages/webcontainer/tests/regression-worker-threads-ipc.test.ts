/**
 * Regression lock (P9a): worker_threads parentPort round-trip.
 *
 * This is the channel SvelteKit's postbuild actually uses —
 * @sveltejs/kit/src/utils/fork.js is `import { Worker, parentPort } from
 * 'node:worker_threads'`, NOT child_process.fork. The handshake is:
 *   child: parentPort.postMessage({type:'ready', module})
 *   parent: worker.on('message') -> postMessage({type:'args', ...})
 *   child: parentPort.on('message') -> postMessage({type:'result', payload})
 * Any broken leg leaves kit's `await analyse()` pending forever (B15).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let kernel: KernelWasm; let manager: WorkerManager; let cwd: string;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wm = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (w: string) => KernelWasm; };
  await wm.default(compiled);
  kernel = new wm.Kernel('wt-ipc-lock');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 60_000);

async function drain(proc: { output: ReadableStream<string> }, ms: number): Promise<string> {
  let out = ''; const reader = proc.output.getReader();
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const race = await Promise.race([
      reader.read(),
      new Promise<{ t: true }>((r) => setTimeout(() => r({ t: true }), 4000)),
    ]) as { t?: true; done?: boolean; value?: string };
    if (race.t || race.done) break;
    if (race.value) out += race.value;
    if (out.includes('WT-END')) break;
  }
  try { reader.releaseLock(); } catch { /* */ }
  return out;
}

describe('worker_threads parentPort round-trip (kit postbuild channel, B15)', () => {
  it('completes the ready/args/result handshake kit relies on', async () => {
    // Child mirrors kit's forked() child branch exactly.
    kernel.fs_write_file_str(`${cwd}/wt-child.js`, [
      "const { parentPort } = require('worker_threads');",
      "if (!parentPort) { console.log('WT no-parentPort'); }",
      "else {",
      "  parentPort.on('message', (data) => {",
      "    if (data && data.type === 'args') parentPort.postMessage({ type: 'result', module: data.module, payload: data.payload + 1 });",
      "  });",
      "  parentPort.postMessage({ type: 'ready', module: 'M' });",
      "}",
    ].join('\n'));
    const probe = [
      "const { Worker } = require('worker_threads');",
      "const say = (m) => console.log('W: ' + m);",
      "let ready = false, result = null;",
      "const w = new Worker(process.cwd() + '/wt-child.js');",
      "w.on('error', (e) => say('worker-error ' + (e && e.message)));",
      "w.on('message', (data) => {",
      "  if (data && data.type === 'ready' && data.module === 'M') { ready = true; say('ready'); w.postMessage({ type: 'args', module: 'M', payload: 41 }); }",
      "  if (data && data.type === 'result') { result = data.payload; say('result=' + result); }",
      "});",
      "setTimeout(() => {",
      "  say('RESULT ready=' + ready + ' result=' + result);",
      "  console.log('WT-END');",
      "  setTimeout(() => process.exit(0), 100);",
      "}, 2500);",
    ].join('\n');
    const proc = manager.spawn('node', ['-e', probe], cwd);
    const out = await drain(proc, 30_000);
    const lines = out.split('\n').filter((l) => l.startsWith('W: ') || l.includes('WT no-parentPort'));
    const summary = lines.join('\n');
    expect(summary, `worker_threads handshake output:\n${summary}\nraw tail: ${out.slice(-400)}`)
      .toContain('RESULT ready=true result=42');
  }, 60_000);

  it('forwards `env` to the worker — kit gates its whole child branch on it', async () => {
    // kit: new Worker(file, { env: {...process.env, SVELTEKIT_FORK: 'true'} })
    // child: if (process.env.SVELTEKIT_FORK && parentPort) { ...register, send ready... }
    // If env is not forwarded the child registers nothing, never sends 'ready',
    // and the parent's promise never settles — exactly B15's shape.
    kernel.fs_write_file_str(`${cwd}/wt-env-child.js`, [
      "const { parentPort } = require('worker_threads');",
      "const flag = process.env.WC_FORK_FLAG;",
      "if (flag && parentPort) parentPort.postMessage({ type: 'ready', flag: flag });",
      "else if (parentPort) parentPort.postMessage({ type: 'no-env', flag: String(flag), keys: Object.keys(process.env || {}).length });",
    ].join('\n'));
    const probe = [
      "const { Worker } = require('worker_threads');",
      "const say = (m) => console.log('W: ' + m);",
      "let got = null;",
      "const w = new Worker(process.cwd() + '/wt-env-child.js', { env: Object.assign({}, process.env, { WC_FORK_FLAG: 'yes' }) });",
      "w.on('error', (e) => say('worker-error ' + (e && e.message)));",
      "w.on('message', (d) => { got = d; say('msg ' + JSON.stringify(d)); });",
      "setTimeout(() => { say('RESULT ' + JSON.stringify(got)); console.log('WT-END'); setTimeout(() => process.exit(0), 100); }, 2500);",
    ].join('\n');
    const proc = manager.spawn('node', ['-e', probe], cwd);
    const out = await drain(proc, 30_000);
    const summary = out.split('\n').filter((l) => l.startsWith('W: ')).join('\n');
    expect(summary, `env-forwarding probe:\n${summary}\nraw tail: ${out.slice(-400)}`)
      .toContain('"type":"ready"');
  }, 60_000);
});

/**
 * Regression lock (P9a / B15): fork IPC must DELIVER, both directions.
 *
 * Measured in the P7c head-to-head: {hasFork: true, ipcMessage: false} — a
 * forked child's process.send never reached the parent. That single gap
 * stalls SvelteKit's build: kit's writeBundle awaits forked analyse(), whose
 * result comes back over exactly this channel (docs/repros/B15).
 *
 * This drives the DEFAULT in-container fork path (node -e in a container,
 * fork a script from the VFS), not a specially-wired harness — the shape kit
 * actually uses.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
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
  kernel = new wm.Kernel('fork-ipc-lock');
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
    if (out.includes('IPC-END')) break;
  }
  try { reader.releaseLock(); } catch { /* */ }
  return out;
}

describe('fork IPC delivery (B15 class)', () => {
  it('child process.send reaches parent; parent send reaches child', async () => {
    kernel.fs_write_file_str(`${cwd}/child.js`, [
      "process.on('message', (m) => {",
      "  if (m && m.ping) process.send({ pong: m.ping + 1 });",
      "});",
      "if (process.send) process.send({ hello: 'from-child' });",
      "else console.log('CHILD-NO-SEND');",
      "setTimeout(() => process.exit(0), 3500);",
    ].join('\n'));
    const probe = [
      "const cp = require('child_process');",
      "const say = (m) => console.log('K: ' + m);",
      "const c = cp.fork(process.cwd() + '/child.js');",
      "let hello = false, pong = false;",
      "c.on('message', (m) => {",
      "  if (m && m.hello) { hello = true; say('got-hello'); c.send({ ping: 41 }); }",
      "  if (m && m.pong === 42) { pong = true; say('got-pong'); }",
      "});",
      "c.on('error', (e) => say('child-error ' + (e && e.message)));",
      "setTimeout(() => {",
      "  say('RESULT hello=' + hello + ' pong=' + pong);",
      "  console.log('IPC-END');",
      "  setTimeout(() => process.exit(0), 100);",
      "}, 2500);",
    ].join('\n');
    const proc = manager.spawn('node', ['-e', probe], cwd);
    const out = await drain(proc, 30_000);
    const lines = out.split('\n').filter((l) => l.startsWith('K: ') || l.includes('CHILD-NO-SEND'));
    const summary = lines.join('\n');
    expect(summary, `fork IPC probe output:\n${summary}\nraw tail: ${out.slice(-400)}`).toContain('RESULT hello=true pong=true');
  }, 60_000);
});

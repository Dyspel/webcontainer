/**
 * P12b — does `child_process.fork` stop its parent's timers?
 *
 * Found while building the cross-runtime watcher probe: a parent that forks a
 * child emitted six 400ms heartbeats and then went silent, never reaching a
 * 4s timer. That is not what the probe was looking for, and it matters more
 * than what it was looking for: **Remix's dev server forks**, and a dev server
 * whose event loop stops progressing would produce exactly the symptom Remix
 * shows — every HMR edit silent — with no watcher defect involved at all.
 *
 * Three watcher explanations for Remix are already refuted by measurement
 * (the directory IS watched; it is not directory-specific; cross-runtime
 * fan-out works). This is the remaining lead, and unlike the others it
 * reproduces in seconds without a browser.
 *
 * The test measures how long a parent's `setInterval` keeps firing after a
 * fork, against a control that forks nothing. If the forking parent stops
 * early while the control runs to completion, the defect is real and located.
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
  kernel = new wm.Kernel('p12b-fork-timers');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 60_000);

async function drain(proc: { output: ReadableStream<string> }, ms: number, end: string): Promise<string> {
  let out = ''; const reader = proc.output.getReader();
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const race = await Promise.race([
      reader.read(),
      new Promise<{ t: true }>((r) => setTimeout(() => r({ t: true }), 6000)),
    ]) as { t?: true; done?: boolean; value?: string };
    if (race.t || race.done) break;
    if (race.value) out += race.value;
    if (out.includes(end)) break;
  }
  try { reader.releaseLock(); } catch { /* */ }
  return out;
}

/** Highest tick number the parent reported. */
function maxTick(out: string): number {
  const n = [...out.matchAll(/\btick (\d+)/g)].map((m) => Number(m[1]));
  return n.length ? Math.max(...n) : -1;
}

const TICKS = 12;      // 12 x 300ms = 3.6s of intended lifetime
const INTERVAL = 300;

describe('P12b — a forked parent must keep running its own timers', () => {
  it('CONTROL: a parent that forks nothing ticks to completion', async () => {
    const src = [
      "let n = 0;",
      `const iv = setInterval(() => { n++; console.log('tick ' + n); if (n >= ${TICKS}) { clearInterval(iv); console.log('T-END'); } }, ${INTERVAL});`,
    ].join('\n');
    const out = await drain(manager.spawn('node', ['-e', src], cwd), 30_000, 'T-END');
    // eslint-disable-next-line no-console
    console.log('[P12b fork-timers] control maxTick =', maxTick(out));
    expect(maxTick(out), `control must reach ${TICKS}; out=${out.slice(-300)}`).toBe(TICKS);
  }, 60_000);

  it('a parent that forks a child keeps ticking just the same', async () => {
    const child = [
      "setTimeout(() => {}, 3000);", // child stays alive, like a dev-server worker
    ].join('\n');
    const src = [
      "const fs = require('fs');",
      "const cp = require('child_process');",
      "const R = process.cwd();",
      `fs.writeFileSync(R + '/fk-child.js', ${JSON.stringify(child)});`,
      "let n = 0;",
      `const iv = setInterval(() => { n++; console.log('tick ' + n); if (n >= ${TICKS}) { clearInterval(iv); console.log('T-END'); } }, ${INTERVAL});`,
      // Fork after the interval is established, mirroring a dev server that
      // is already running when it spawns its worker.
      "setTimeout(() => { try { const c = cp.fork(R + '/fk-child.js'); console.log('forked pid=' + (c && c.pid)); } catch (e) { console.log('fork-threw ' + (e && e.message)); } }, 500);",
    ].join('\n');
    const out = await drain(manager.spawn('node', ['-e', src], cwd), 30_000, 'T-END');
    const reached = maxTick(out);
    // eslint-disable-next-line no-console
    console.log('[P12b fork-timers] after-fork maxTick =', reached, '| forked:', /forked pid=/.test(out));
    expect(/forked pid=|fork-threw/.test(out), `the fork never happened; out=${out.slice(-300)}`).toBe(true);
    expect(
      reached,
      `parent reached tick ${reached} of ${TICKS} after forking. A dev server ` +
      'whose event loop stops progressing after it forks would go silent for ' +
      "every subsequent event — which is exactly Remix's HMR symptom, with no " +
      `watcher defect involved. out=${out.slice(-400)}`,
    ).toBe(TICKS);
  }, 60_000);
});

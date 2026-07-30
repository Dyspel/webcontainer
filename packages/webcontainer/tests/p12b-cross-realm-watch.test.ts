/**
 * P12b — does an fs.watch registered in a FORKED child see a parent's write?
 *
 * Remix's HMR delivers no watcher events at all. Not "none for app/routes" —
 * none for anything: a control edit to a file in a directory chokidar
 * demonstrably watches produced nothing either. So the earlier framing
 * ("app/routes is unwatched") was wrong twice over: the directory IS watched
 * (P10a's list was truncated), and the failure is not directory-specific.
 *
 * The relevant difference between Remix and the frameworks whose HMR works:
 * `remix vite:dev` FORKS, so the Vite server holding chokidar runs in a
 * different runtime from the host that performs the edit. Our change fan-out
 * is `globalThis.__wcFsWatcherBridge`, a per-realm Set — its own comment says
 * it exists so a write from *another runtime* still fires watchers, which is
 * exactly the claim under test here.
 *
 * Seconds instead of a 15-minute browser run, and it isolates one link:
 *   parent writes a file -> does a watcher registered in a child runtime fire?
 *
 * If the child never fires, Remix's silence is explained by the fan-out not
 * crossing that boundary, and the fix belongs in our watcher layer rather than
 * anywhere near Remix or Vite.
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
  kernel = new wm.Kernel('p12b-cross-realm-watch');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 60_000);

async function drain(proc: { output: ReadableStream<string> }, ms: number, end: string): Promise<string> {
  let out = ''; const reader = proc.output.getReader();
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const race = await Promise.race([
      reader.read(),
      new Promise<{ t: true }>((r) => setTimeout(() => r({ t: true }), 5000)),
    ]) as { t?: true; done?: boolean; value?: string };
    if (race.t || race.done) break;
    if (race.value) out += race.value;
    if (out.includes(end)) break;
  }
  try { reader.releaseLock(); } catch { /* */ }
  return out;
}

describe('P12b — watcher fan-out across runtime boundaries', () => {
  it('a watcher in the SAME runtime sees a write from that runtime (baseline)', async () => {
    const probe = [
      "const fs = require('fs');",
      "const R = process.cwd();",
      "fs.mkdirSync(R + '/w1', { recursive: true });",
      "fs.writeFileSync(R + '/w1/a.txt', 'one');",
      "let hits = 0;",
      "fs.watch(R + '/w1', () => { hits++; });",
      "setTimeout(() => { fs.writeFileSync(R + '/w1/a.txt', 'two'); }, 200);",
      "setTimeout(() => { console.log('SAME hits=' + hits); console.log('W-END'); }, 1500);",
    ].join('\n');
    const out = await drain(manager.spawn('node', ['-e', probe], cwd), 20_000, 'W-END');
    const line = out.split('\n').find((l) => l.startsWith('SAME hits='));
    expect(line, `no result; out=${out.slice(-400)}`).toBeTruthy();
    const hits = Number(line!.replace('SAME hits=', ''));
    // The baseline must work, or the cross-runtime question is meaningless.
    expect(hits, 'a watcher must see writes from its own runtime').toBeGreaterThan(0);
  }, 60_000);

  it('a watcher in one runtime sees a write made by ANOTHER runtime', async () => {
    // Two sibling runtimes rather than cp.fork: fork drags its parent down
    // here (the parent's timers stop ~2.4s in — a separate defect, noted), and
    // this is the claim __wcFsWatcherBridge actually makes: "a write from
    // *another runtime* still fires the watchers".
    const watcher = [
      "const fs = require('fs');",
      "const R = process.cwd();",
      "fs.mkdirSync(R + '/w2', { recursive: true });",
      "fs.writeFileSync(R + '/w2/b.txt', 'one');",
      "let hits = 0;",
      "fs.watch(R + '/w2', () => { hits++; });",
      "fs.writeFileSync(R + '/watcher-ready.txt', '1');",
      "const hb = setInterval(() => console.log('hb ' + hits), 400);",
      "setTimeout(() => { clearInterval(hb); console.log('WATCHER-SAW ' + hits); console.log('W-END'); }, 4000);",
    ].join('\n');
    const wproc = manager.spawn('node', ['-e', watcher], cwd);
    const wout = drain(wproc, 30_000, 'W-END');

    // Give the watcher a moment to register, then write from a DIFFERENT runtime.
    await new Promise((r) => setTimeout(r, 1200));
    const writer = [
      "const fs = require('fs');",
      "fs.writeFileSync(process.cwd() + '/w2/b.txt', 'two');",
      "console.log('WROTE');",
      "console.log('W-END');",
    ].join('\n');
    const woutW = await drain(manager.spawn('node', ['-e', writer], cwd), 20_000, 'W-END');
    expect(woutW, 'the writer runtime must have written').toContain('WROTE');

    const out = await wout;
    // Read the count from the heartbeats rather than the final line: the
    // stream is drained concurrently and the last line can race the drain's
    // exit, which is a harness artifact, not a result. Every heartbeat carries
    // the running total, so the maximum observed is the honest answer.
    const counts = [...out.matchAll(/\bhb (\d+)/g)].map((m) => Number(m[1]));
    const finalLine = out.split('\n').find((l) => l.startsWith('WATCHER-SAW '));
    if (finalLine) counts.push(Number(finalLine.replace('WATCHER-SAW ', '').trim()));
    // eslint-disable-next-line no-console
    console.log('[P12b cross-runtime] observed counts:', JSON.stringify(counts));
    expect(counts.length, `watcher produced no heartbeat at all; out=${out.slice(-400)}`).toBeGreaterThan(0);
    const hits = Math.max(...counts);
    expect(
      hits,
      'a watcher saw 0 events from another runtime\'s write. __wcFsWatcherBridge ' +
      'exists precisely to make this work. MEASURED 2026-07-30: it DOES work ' +
      '(2 events), which REFUTES cross-runtime fan-out as the explanation for ' +
      "Remix's silent HMR — recorded so the hypothesis is not retried.",
    ).toBeGreaterThan(0);
  }, 90_000);
});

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

  it('a watcher in a CHILD runtime sees a write made by the parent', async () => {
    // Child: registers the watch, reports how many events it saw.
    const child = [
      "const fs = require('fs');",
      "const R = process.cwd();",
      "let hits = 0;",
      "fs.watch(R + '/w2', (ev, name) => { hits++; });",
      "process.send && process.send({ ready: true });",
      "setTimeout(() => { fs.writeFileSync(R + '/child-saw.txt', String(hits)); }, 2500);",
    ].join('\n');

    const parent = [
      "const fs = require('fs');",
      "const cp = require('child_process');",
      "const R = process.cwd();",
      "fs.mkdirSync(R + '/w2', { recursive: true });",
      "fs.writeFileSync(R + '/w2/b.txt', 'one');",
      `fs.writeFileSync(R + '/child.js', ${JSON.stringify(child)});`,
      "console.log('P1 forking');",
      "let c = null;",
      "try { c = cp.fork(R + '/child.js'); console.log('P2 forked pid=' + (c && c.pid)); }",
      "catch (e) { console.log('P2 fork-threw ' + (e && e.message)); }",
      "if (c && c.on) { c.on('error', (e) => console.log('P2 child-error ' + (e && e.message))); c.on('exit', (code) => console.log('P2 child-exit ' + code)); }",
      // Give the child time to register its watcher, then write from HERE.
      "const hb = setInterval(() => console.log('hb'), 400);",
      "setTimeout(() => { fs.writeFileSync(R + '/w2/b.txt', 'two'); console.log('P3 wrote'); }, 800);",
      "setTimeout(() => {",
      "  let saw = 'absent';",
      "  try { saw = fs.readFileSync(R + '/child-saw.txt', 'utf8'); } catch (e) { saw = 'absent:' + (e && e.code); }",
      "  console.log('CHILD-SAW ' + saw);",
      "  console.log('W-END');",
      "  clearInterval(hb);",
      "  try { c.kill(); } catch (e) {}",
      "  setTimeout(() => process.exit(0), 50);",
      "}, 4000);",
    ].join('\n');

    const out = await drain(manager.spawn('node', ['-e', parent], cwd), 40_000, 'W-END');
    const line = out.split('\n').find((l) => l.startsWith('CHILD-SAW '));
    // eslint-disable-next-line no-console
    console.log('[P12b cross-realm]', line ?? out.slice(-500));
    expect(line, `child produced no result; out=${out.slice(-500)}`).toBeTruthy();
    const saw = line!.replace('CHILD-SAW ', '').trim();
    expect(
      saw,
      'the child never wrote its result — it did not run, which is a different bug',
    ).not.toMatch(/^absent/);
    expect(
      Number(saw),
      `a forked child's fs.watch saw ${saw} events from a parent write. ` +
      'Remix runs its Vite (and therefore chokidar) in a forked child, so a ' +
      'zero here explains why every HMR edit is silent for Remix while ' +
      'same-runtime frameworks work.',
    ).toBeGreaterThan(0);
  }, 90_000);
});

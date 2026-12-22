/**
 * A process that has exited is not kept in memory. Every node process's fs
 * module joined a realm-wide watcher bridge (a Set on globalThis) and stayed
 * there after the process ended, so its whole runtime, with its process
 * object, streams and module cache, stayed reachable: about 195 KB per node
 * process, for the life of the page or host. The bridge now refers to each
 * subscriber weakly.
 *
 * Run with --expose-gc to measure; without it the heap check is skipped and
 * only the watcher bridge's size is checked.
 */
import { describe, expect, test } from 'vitest';
import { runProcess } from './helpers/run-process.js';
import { WebContainer } from '../src/index.js';

const gc = (globalThis as { gc?: () => void }).gc;

describe('exited processes are released', () => {
  test('the watcher bridge does not grow with each process, and watching still works', async () => {
    const c = await WebContainer.boot();
    try {
      const bridge = () => (globalThis as { __wcFsWatcherBridge?: Set<unknown> }).__wcFsWatcherBridge;
      await runProcess(c, 'node', ['-e', '1']);
      const heap0 = gc ? (gc(), gc(), process.memoryUsage().heapUsed) : 0;
      for (let i = 0; i < 60; i++) await runProcess(c, 'node', ['-e', `require('fs').writeFileSync('f${i % 3}.txt', '${i}')`]);
      // Let finalizers run: they need a GC and then a turn of the loop.
      for (let k = 0; k < 6; k++) { gc?.(); await new Promise((r) => setTimeout(r, 30)); }
      if (gc) {
        const kbPerProcess = (process.memoryUsage().heapUsed - heap0) / 1024 / 60;
        expect(kbPerProcess).toBeLessThan(40);
      }
      const size = bridge()?.size ?? 0;
      if (gc) expect(size).toBeLessThan(20);

      // A long-running process still sees writes made by others.
      await c.fs.writeFile('w.cjs', `
const fs = require('fs'); const seen = [];
fs.watch('.', (ev, name) => { if (name === 'hit.txt') { seen.push(name); console.log('SAW', name); process.exit(0); } });
console.log('watching');
setTimeout(() => { console.log('NOTHING'); process.exit(1); }, 8000);
`);
      const w = await c.spawn('node', ['w.cjs']);
      let out = '';
      w.output.pipeTo(new WritableStream({ write: (t) => { out += t; } }));
      for (let i = 0; i < 200 && !out.includes('watching'); i++) await new Promise((r) => setTimeout(r, 20));
      for (let i = 0; i < 20; i++) await runProcess(c, 'node', ['-e', '1']);   // other processes come and go
      for (let k = 0; k < 4; k++) { gc?.(); await new Promise((r) => setTimeout(r, 30)); }
      await runProcess(c, 'node', ['-e', "require('fs').writeFileSync('hit.txt', 'x')"]);
      expect(await w.exit).toBe(0);
      expect(out).toContain('SAW hit.txt');
    } finally { await c.teardown(); }
  }, 180_000);
});

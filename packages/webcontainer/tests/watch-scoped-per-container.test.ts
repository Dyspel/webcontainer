/**
 * fs.watch sees only its own container's writes. The watcher bridge is
 * realm-wide, so with several containers on one Node host (or page) a
 * watcher in one fired on every write in every other: ten agent containers
 * meant every dev server rebuilt on every container's edits. Events now
 * carry their container, and subscribers skip other containers' events.
 */
import { describe, expect, test } from 'vitest';
import { runProcess } from './helpers/run-process.js';
import { bootNode } from '../src/node.js';

describe('fs.watch is scoped to its container', () => {
  test("a watcher in A sees A's writes and none of B's", async () => {
    const [a, b] = await Promise.all([bootNode(), bootNode()]);
    try {
      await a.fs.writeFile('w.cjs', `
const fs = require('fs'); const seen = [];
fs.watch('.', (e, n) => { if (n && n.endsWith('.txt')) seen.push(n); });
console.log('watching');
setTimeout(() => { console.log(JSON.stringify([...new Set(seen)].sort())); process.exit(0); }, 2500);
`);
      const w = await a.spawn('node', ['w.cjs']);
      let out = '';
      w.output.pipeTo(new WritableStream({ write: (t) => { out += t; } }));
      for (let i = 0; i < 200 && !out.includes('watching'); i++) await new Promise((r) => setTimeout(r, 20));
      await b.fs.writeFile('b-host.txt', 'x');
      await runProcess(b, 'node', ['-e', "require('fs').writeFileSync('b-guest.txt', 'y')"]);
      await a.fs.writeFile('a-host.txt', 'x');
      await runProcess(a, 'node', ['-e', "require('fs').writeFileSync('a-guest.txt', 'y')"]);
      await w.exit;
      const seen = JSON.parse(out.trim().split('\n').pop() ?? '[]');
      expect(seen).toEqual(['a-guest.txt', 'a-host.txt']);
    } finally {
      await Promise.all([a, b].map((c) => (c as { teardown?: () => Promise<void> }).teardown?.()));
    }
  }, 60_000);
});

/**
 * `for await` over a Readable, against real Node. Chunks that arrived while
 * the loop body ran were lost, and an error left the loop waiting forever.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const { Readable } = require('stream');
const out = {};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = (p) => Promise.race([p, tick(1500).then(() => 'NEVER')]);
const collect = async (r, body) => { const got = []; try { for await (const c of r) { got.push(String(c)); if (body && await body(c, got) === 'break') break; } } catch (e) { got.push('ERR ' + (e.code || e.message)); } return got; };
const pushing = (chunks, end) => { const r = new Readable({ read() {} }); for (const c of chunks) r.push(c); if (end) r.push(null); return r; };
const cases = {
  from: () => collect(Readable.from(['a', 'b', 'c'])),
  slowBody: () => collect(Readable.from(['a', 'b', 'c']), () => tick(5)),
  asyncSource: () => collect(Readable.from((async function* () { yield 'a'; await tick(5); yield 'b'; yield 'c'; })()), () => tick(2)),
  // Joined: Node hands over buffered bytes in one piece, we do it chunk by chunk.
  burst: async () => { const r = pushing(['a'], false); setTimeout(() => { r.push('b'); r.push('c'); r.push('d'); r.push(null); }, 5); return (await collect(r, () => tick(20))).join(''); },
  empty: () => collect(Readable.from([])),
  error: () => collect(Readable.from((async function* () { yield 'a'; throw new Error('boom'); })())),
  destroyed: () => { const r = pushing(['a'], false); setTimeout(() => r.destroy(new Error('gone')), 10); return collect(r); },
  closedEarly: () => { const r = pushing(['a'], false); setTimeout(() => r.destroy(), 10); return collect(r); },
  breaks: async () => { const r = Readable.from(['a', 'b', 'c']); const got = await collect(r, () => 'break'); await tick(5); return [got, r.destroyed]; },
  many: async () => (await collect(Readable.from(Array.from({ length: 500 }, (_, i) => 'x' + i)), (c, got) => (got.length % 50 ? undefined : tick()))).length,
};
(async () => {
  for (const [name, fn] of Object.entries(cases)) out[name] = await until(fn());
  console.log('@@' + JSON.stringify(out)); process.exit(0);
})();
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('for await over a stream, checked against real Node', () => {
  it('sees every chunk, the end and the error', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(JSON.stringify(real)).not.toContain('NEVER');
    expect(ours).toEqual(real);
  }, 60_000);
});

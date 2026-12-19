/** process: stdout/stderr streams, warnings, exitCode, memoryUsage, against real Node. */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const { Writable, Readable } = require('stream');
const { EventEmitter } = require('events');
const out = {};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = (p) => Promise.race([p, tick(1500).then(() => 'NEVER')]);
const code = (f) => { try { const v = f(); return v === undefined ? 'ok' : v; } catch (e) { return [e.code, e.message]; } };
const cases = {
  stdout: () => { const o = process.stdout; return [o instanceof EventEmitter, o instanceof Writable, o.writable, o.fd, process.stderr.fd, typeof o.cork, o.listenerCount('x'), o.destroyed, o.writableEnded]; },
  listeners: () => { const f = () => {}; process.stdout.on('x', f); const n = process.stdout.listenerCount('x'); process.stdout.off('x', f); return [n, process.stdout.listenerCount('x'), process.stdout.emit('x')]; },
  pipeKeepsOpen: async () => { const r = Readable.from(['']); const p = until(new Promise((d) => process.stderr.once('unpipe', () => d('unpipe')))); r.pipe(process.stderr); return [await p, process.stderr.writableEnded]; },
  writeCallback: async () => until(new Promise((r) => process.stderr.write('', 'utf8', () => r('cb')))),
  writeTypes: () => [code(() => process.stderr.write(5)), process.stderr.write(Buffer.from('')), process.stderr.write(new Uint8Array(0))],
  warning: async () => { const seen = []; const f = (w) => seen.push([w.name, w.code, w.message, w instanceof Error]); process.on('warning', f); process.emitWarning('careful'); process.emitWarning('old', 'DeprecationWarning', 'DEP0999'); process.emitWarning('x', { type: 'Custom', code: 'C1', detail: 'd' }); process.emitWarning(new Error('as error')); const sync = seen.length; await tick(5); process.off('warning', f); return [sync, seen, code(() => process.emitWarning(5))[0]]; },
  exitCode: () => { const b = process.exitCode; const r = []; for (const v of [3, '4', null, 'x', 1.5, true]) { r.push(code(() => { process.exitCode = v; return process.exitCode === undefined ? 'unset' : String(process.exitCode); })); } process.exitCode = undefined; return [b, r]; },
  memory: () => { const m = process.memoryUsage(); return [Object.keys(m), typeof process.memoryUsage.rss(), m.heapUsed <= m.heapTotal]; },
  misc: () => [typeof process.cpuUsage().user, process.allowedNodeEnvironmentFlags instanceof Set, typeof process.getuid(), process.release.name, typeof process.report, typeof process.hrtime.bigint(), process.hrtime([0, 0]).length],
};
(async () => {
  for (const [name, fn] of Object.entries(cases)) { try { out[name] = await until(Promise.resolve(fn())); } catch (e) { out[name] = 'THROW ' + (e.code || e.message); } }
  console.log('@@' + JSON.stringify(out)); process.exit(0);
})();
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('process, checked against real Node', () => {
  it('gives the same result in every case', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(JSON.stringify(real)).not.toMatch(/NEVER|THROW/);
    expect(ours).toEqual(real);
  }, 60_000);
});

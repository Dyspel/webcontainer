/** net sockets and servers against real Node. */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const net = require('net');
const { Duplex } = require('stream');
const out = {};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = (p) => Promise.race([p, tick(1500).then(() => 'NEVER')]);
const once = (e, n) => new Promise((r) => e.once(n, (...a) => r(a)));
const log = (s, names) => { const seen = []; for (const e of names) s.on(e, (v) => seen.push(v instanceof Error ? e + ':' + v.code : e)); return seen; };
const serve = async (handler, options) => { const s = options ? net.createServer(options, handler) : net.createServer(handler); await new Promise((r) => s.listen(0, '127.0.0.1', r)); return s; };
const cases = {
  echo: async () => { const s = await serve((c) => c.pipe(c)); const c = net.connect(s.address().port, '127.0.0.1'); c.setEncoding('utf8'); let t = ''; c.on('data', (d) => t += d); c.end('ping'); await until(once(c, 'close')); s.close(); return t; },
  shape: () => { const s = new net.Socket(); const r = [s instanceof Duplex, s.readableHighWaterMark > 0, s.writableLength, s.connecting, s.pending, s.readyState, s.bytesRead, s.bytesWritten, s.destroyed]; s.destroy(); return r; },
  order: async () => { const s = await serve((c) => { c.resume(); c.on('end', () => c.end()); }); const c = net.connect(s.address().port, '127.0.0.1'); const seen = log(c, ['connect', 'ready', 'finish', 'end', 'close']); c.resume(); const states = [c.connecting, c.readyState]; c.write('6869', 'hex', () => { seen.push('cb'); c.end(() => seen.push('endcb')); }); await until(once(c, 'close')); s.close(); return [states, seen, c.bytesWritten, c.destroyed, c.readyState]; },
  iterate: async () => { const s = await serve((c) => { c.write('a'); setTimeout(() => c.end('b'), 5); }); const c = net.connect(s.address().port, '127.0.0.1'); let t = ''; for await (const d of c) t += d; s.close(); return t; },
  refused: async () => { const c = net.connect(1, '127.0.0.1'); const seen = log(c, ['error', 'close']); const e = await until(once(c, 'error')); await tick(5); return [e[0].code, e[0].syscall, e[0].address, e[0].port, e[0].errno, seen]; },
  halfOpen: async () => { const s = await serve((c) => { let t = ''; c.on('data', (d) => t += d); c.on('end', () => c.end('got ' + t)); }, { allowHalfOpen: true }); const c = net.connect(s.address().port, '127.0.0.1'); let t = ''; c.on('data', (d) => t += d); c.end('x'); await until(once(c, 'close')); s.close(); return t; },
  notHalfOpen: async () => { let server; const s = await serve((c) => { server = c; c.resume(); }); const c = net.connect(s.address().port, '127.0.0.1'); await once(s, 'connection'); const seen = log(server, ['end', 'finish', 'close']); c.end(); await until(once(server, 'close')); s.close(); return seen; },
  connections: async () => { const s = await serve(() => {}); const c = net.connect(s.address().port, '127.0.0.1'); await once(s, 'connection'); const n = await new Promise((r) => s.getConnections((e, k) => r(k))); c.destroy(); await tick(10); const m = await new Promise((r) => s.getConnections((e, k) => r(k))); s.close(); return [n, m]; },
  connectionOnce: async () => { let n = 0; const s = net.createServer(); s.on('connection', (c) => { n++; c.destroy(); }); await new Promise((r) => s.listen(0, r)); const c = net.connect(s.address().port); c.on('error', () => {}); await until(once(c, 'close')); s.close(); return n; },
  destroyPeer: async () => { let server; const s = await serve((c) => { server = c; }); const c = net.connect(s.address().port, '127.0.0.1'); await once(s, 'connection'); const seen = log(server, ['end', 'close']); c.destroy(); await until(once(server, 'close')); s.close(); return seen; },
  writeBeforeConnect: async () => { const s = await serve((c) => c.pipe(c)); const c = net.connect(s.address().port, '127.0.0.1'); const r = c.write('early'); let t = ''; c.on('data', (d) => { t += d; c.end(); }); await until(once(c, 'close')); s.close(); return [r, t]; },
  backpressure: async () => { let server; const s = await serve((c) => { server = c; c.pause(); }); const c = net.connect(s.address().port, '127.0.0.1'); await once(c, 'connect'); let w = 0; while (c.write(Buffer.alloc(16384)) && w < 1000) w++; const full = w < 1000; await tick(10); const gotBuffered = server.readableLength > 0; server.resume(); await until(once(c, 'drain')); c.destroy(); s.close(); return [full, gotBuffered]; },
  timeout: async () => { const s = await serve(() => {}); const c = net.connect(s.address().port, '127.0.0.1'); c.setTimeout(20); const r = await until(once(c, 'timeout')); c.destroy(); s.close(); return [r.length, c.timeout]; },
  addresses: async () => { const s = await serve((c) => { c.end(); }); const c = net.connect(s.address().port, '127.0.0.1'); await once(c, 'connect'); const r = [c.remoteAddress, c.remotePort === s.address().port, c.remoteFamily, typeof c.localPort, c.address().family]; c.destroy(); s.close(); return r; },
  badPort: () => { try { net.connect(70000); } catch (e) { return e.code; } },
  closeNotRunning: async () => new Promise((r) => net.createServer().close((e) => r(e && e.code))),
  encodingBytes: async () => { const s = await serve((c) => { c.end('héllo'); }); const c = net.connect(s.address().port, '127.0.0.1'); c.setEncoding('latin1'); let t = ''; c.on('data', (d) => t += d); await until(once(c, 'end')); s.close(); return [t, c.bytesRead]; },
};
(async () => {
  for (const [name, fn] of Object.entries(cases)) { try { out[name] = await until(Promise.resolve(fn())); } catch (e) { out[name] = 'THROW ' + (e.code || e.message); } }
  console.log('@@' + JSON.stringify(out)); process.exit(0);
})();
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('net, checked against real Node', () => {
  it('gives the same result in every case', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(JSON.stringify(real)).not.toMatch(/NEVER|THROW/);
    expect(ours).toEqual(real);
  }, 60_000);
});

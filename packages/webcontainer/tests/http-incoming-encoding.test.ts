/**
 * `setEncoding()` on HTTP messages against real Node. It did nothing: 'data'
 * gave Buffers, and a program adding them up as strings broke every
 * character that was split over two chunks.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { createHttpModule } from '../worker/builtins/http.js';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const http = require('http');
const out = {};
const read = (m, enc) => new Promise((done) => { if (enc) m.setEncoding(enc); const t = []; m.on('data', (d) => t.push(d)); m.on('end', () => done([t.every((d) => typeof d === 'string'), t.join('')])); });
(async () => {
  let seen;
  const server = http.createServer(async (q, r) => { seen = await read(q, 'utf8'); r.end('\uFEFFé€😀!'); });
  await new Promise((r) => server.listen(0, r));
  for (const enc of ['utf8', 'UTF-8', 'hex', 'base64', 'latin1', 'utf16le', undefined]) {
    out[enc] = await new Promise((done) => { const q = http.request({ port: server.address().port, host: '127.0.0.1', method: 'POST', agent: false }, (m) => done(read(m, enc))); q.end('päth'); });
    out[enc].push(seen);
  }
  console.log('@@' + JSON.stringify(out)); process.exit(0);
})();
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('setEncoding on HTTP messages', () => {
  it('gives the same strings as real Node', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(ours).toEqual(real);
  }, 60_000);

  it.each(['utf8', 'utf16le', 'base64', 'hex'])('joins %s split at every byte', async (enc) => {
    const http = createHttpModule({ addHandle() {}, removeHandle() {} } as never);
    const bytes = Buffer.from('é€😀 text', enc === 'utf16le' ? 'utf16le' : 'utf8');
    const bodyStream = new ReadableStream<Uint8Array>({
      start(c) { for (const b of bytes) c.enqueue(Uint8Array.of(b)); c.close(); },
    });
    const m = new http.IncomingMessage({ id: 0, method: 'GET', url: '/', headers: {}, port: 0, bodyStream });
    m.setEncoding(enc);
    const text = await new Promise<string>((done) => { let t = ''; m.on('data', (d) => { t += d as string; }); m.on('end', () => done(t)); });
    expect(text).toBe(bytes.toString(enc as BufferEncoding));
  });
});

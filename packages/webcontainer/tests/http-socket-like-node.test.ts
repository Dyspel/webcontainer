/** The socket an http server's request arrived on, checked against real Node. */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const http = require('http'), net = require('net');
const out = { connections: 0 };
const server = http.createServer((req, res) => {
  const s = req.socket;
  if (req.url === '/kill') {
    req.on('close', () => { out.reqClose = true; });
    res.on('close', () => { out.resClose = [res.writableFinished, res.destroyed]; });
    s.destroy();
    return;
  }
  out.shape = [typeof s, s === res.socket, s === req.connection, res.connection === s, s.remoteAddress, typeof s.remotePort, s.localAddress, s.localPort === server.address().port, s.remoteFamily, s.readyState, s.writable, s.destroyed, s instanceof net.Socket];
  out.methods = ['setTimeout', 'setNoDelay', 'setKeepAlive', 'destroy', 'end', 'address', 'ref', 'unref', 'pause', 'resume', 'cork', 'uncork'].map((m) => typeof s[m]);
  out.chain = [s.setNoDelay(true) === s, s.setKeepAlive(true) === s, s.setTimeout(0) === s];
  out.address = [s.address().address, s.address().family, s.address().port === server.address().port];
  res.on('finish', () => { out.afterFinish = [res.socket, typeof req.socket]; });
  res.end('ok');
});
server.on('connection', (s) => { out.connections++; out.connectionIsSocket = s instanceof net.Socket; });
const ns = net.createServer((s) => { out.netServerSocket = s instanceof net.Socket; s.end(); });
class Mine extends net.Socket {}
out.subclass = [new net.Socket() instanceof Mine, new Mine() instanceof Mine, new Mine() instanceof net.Socket];
server.listen(0, '127.0.0.1', () => ns.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  http.get({ host: '127.0.0.1', port, agent: false }, (r) => { r.resume(); r.on('end', () => {
    http.get({ host: '127.0.0.1', port, path: '/kill', agent: false }).on('error', (e) => {
      out.killErr = [e.code, e.message];
      net.connect(ns.address().port, '127.0.0.1').on('close', () => {
        server.close(); ns.close();
        setTimeout(() => { console.log('@@' + JSON.stringify(out)); process.exit(0); }, 30);
      }).resume();
    });
  }); });
}));
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('http server sockets, checked against real Node', () => {
  it('gives the same result', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(ours).toEqual(real);
  }, 60_000);
});

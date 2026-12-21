/**
 * A WebSocket between two processes in one container behaves as between two
 * Node processes. A message is delivered after send() returns, not inside it,
 * so the receiver's handlers do not run on (or throw into) the sender's
 * stack; and a client's socket closes when its process exits, so the server
 * sees 'close' and stops sending to it. Before, a client calling
 * process.exit() in its 'message' handler threw ProcessExitError inside the
 * server's send(), and kept doing so on every later broadcast.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { WebContainer } from '../src/index.js';

let c: WebContainer;
beforeAll(async () => { c = await WebContainer.boot(); }, 60_000);
afterAll(async () => { await c?.teardown(); });

describe('WebSockets between processes', () => {
  test('delivery is asynchronous and an exited client is closed', async () => {
    await c.fs.writeFile('srv.cjs', `
const http = require('http'); const { WebSocketServer } = require('ws');
const srv = http.createServer(); const wss = new WebSocketServer({ server: srv });
const log = [];
wss.on('connection', (ws) => {
  ws.on('close', () => { log.push('server saw close'); });
  let threw = null;
  try { log.push('send returns before delivery: ' + (ws.send('bye'), 'yes')); } catch (e) { threw = e.name; }
  log.push('send threw: ' + threw);
  const iv = setInterval(() => { try { ws.send('again'); } catch (e) { log.push('later send threw: ' + e.name); } }, 20);
  setTimeout(() => { clearInterval(iv); console.log(JSON.stringify(log)); process.exit(0); }, 600);
});
srv.listen(4200, () => console.log('ready'));
`);
    await c.fs.writeFile('cli.cjs', `
const WebSocket = require('ws');
const ws = new WebSocket('ws://localhost:4200/');
ws.on('message', (m) => { process.exit(0); });
`);
    const server = await c.spawn('node', ['srv.cjs']);
    let out = '';
    server.output.pipeTo(new WritableStream({ write: (t) => { out += t; } }));
    for (let i = 0; i < 200 && !out.includes('ready'); i++) await new Promise((r) => setTimeout(r, 25));
    const client = await c.spawn('node', ['cli.cjs']);
    let cout = '';
    client.output.pipeTo(new WritableStream({ write: (t) => { cout += t; } }));
    const within = <T,>(p: Promise<T>, what: string) => Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(what + ' did not exit; server: ' + out + ' client: ' + cout)), 15_000))]);
    expect(await within(client.exit, 'client')).toBe(0);
    expect(await within(server.exit, 'server')).toBe(0);
    const log = JSON.parse(out.split('\n').find((l) => l.startsWith('[')) ?? '[]');
    expect(log).toContain('send returns before delivery: yes');
    expect(log).toContain('send threw: null');
    expect(log).toContain('server saw close');
    expect(log.filter((l: string) => l.startsWith('later send threw'))).toEqual([]);
    expect(out).not.toContain('ProcessExitError');
  }, 60_000);
});

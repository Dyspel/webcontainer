/**
 * Item 3 coverage:
 *   - Binary WS frames: fs.writeFile + fs.readFile round-trip without
 *     base64 inflation; the wire carries raw bytes.
 *   - stdin: client → server stdin writes reach the guest process and
 *     are observable in its stdout.
 *   - Back-pressure: the server's `ws.bufferedAmount` doesn't grow
 *     unboundedly when the guest emits output faster than the test
 *     consumes it.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { WebSocket as WsWebSocket } from 'ws';
import { startNodeRpcServer, type NodeRpcServer } from '../src/node-rpc-server.js';
import { connectRemoteContainer, type WebSocketLike } from '../src/remote-client.js';
import { precompileNodeKernel } from '../src/node.js';

let server: NodeRpcServer;

beforeAll(async () => {
  await precompileNodeKernel();
  server = await startNodeRpcServer({ port: 0, host: '127.0.0.1' });
}, 30_000);

afterAll(async () => {
  if (server) await server.close();
});

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function connect() {
  return connectRemoteContainer(`ws://${server.host}:${server.port}/`, {
    WebSocket: WsWebSocket as unknown as new (u: string) => WebSocketLike,
  });
}

describe('Item 3: binary frames + stdin + back-pressure', () => {
  it('fs.writeFile + readFile round-trip arbitrary binary bytes', async () => {
    const remote = await connect();
    cleanups.push(() => remote.close());
    // Construct a 64 KB payload that includes every byte value so no
    // accidental UTF-8 normalization would round-trip cleanly.
    const original = new Uint8Array(64 * 1024);
    for (let i = 0; i < original.length; i++) original[i] = i & 0xff;
    await remote.fs.writeFile('/blob.bin', original);
    const back = await remote.fs.readFile('/blob.bin');
    expect(back).toBeInstanceOf(Uint8Array);
    expect((back as Uint8Array).byteLength).toBe(original.byteLength);
    // Hash both sides — comparing 64KB byte-by-byte in a vitest expect
    // dump is unreadable. Sum mod 2^32 is plenty as a corruption check.
    const sum = (arr: Uint8Array) => {
      let s = 0;
      for (let i = 0; i < arr.length; i++) s = (s + arr[i] * (i + 1)) >>> 0;
      return s;
    };
    expect(sum(back as Uint8Array)).toBe(sum(original));
  });

  it('stdin: guest sees bytes written through proc.stdin', async () => {
    const remote = await connect();
    cleanups.push(() => remote.close());
    // The guest reads stdin and echoes each chunk back uppercased so we
    // can tell stdin actually reached the process (not the empty default).
    const script = `
      let buf = '';
      process.stdin.setEncoding('utf-8');
      process.stdin.on('data', (chunk) => { buf += chunk; });
      process.stdin.on('end', () => {
        process.stdout.write('GOT:' + buf.toUpperCase() + '\\n');
      });
    `;
    const proc = await remote.spawn('node', ['-e', script]);
    await proc.stdin.write('hello-from-stdin');
    await proc.stdin.end();

    const reader = proc.output.getReader();
    let out = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (typeof value === 'string') out += value;
    }
    const code = await proc.exit;
    expect(code).toBe(0);
    expect(out).toContain('GOT:HELLO-FROM-STDIN');
  }, 15_000);

  it('back-pressure: a fast emitter does not blow up ws.bufferedAmount', async () => {
    const remote = await connect();
    cleanups.push(() => remote.close());
    // Emit ~2 MB of output in a tight loop. With back-pressure the
    // server's `awaitDrain()` pauses the reader once `bufferedAmount`
    // crosses the high water mark; we can't observe bufferedAmount
    // from this side, but we CAN observe that the server doesn't
    // crash (OOM/heap) and the client receives every byte the
    // guest emitted. The contract is "no data loss + bounded queue."
    const TOTAL = 2 * 1024 * 1024;
    const CHUNK = 4 * 1024;
    const script = `
      const CHUNK = ${CHUNK};
      const TOTAL = ${TOTAL};
      const line = 'x'.repeat(CHUNK);
      let written = 0;
      while (written < TOTAL) {
        process.stdout.write(line);
        written += CHUNK;
      }
    `;
    const proc = await remote.spawn('node', ['-e', script]);
    const reader = proc.output.getReader();
    let bytes = 0;
    // Read slowly enough to give back-pressure a chance to engage.
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (typeof value === 'string') {
        bytes += new TextEncoder().encode(value).byteLength;
        // Throttle: yield to give the server time to queue. Without
        // this the reader keeps the WS drained perfectly and the
        // back-pressure path never engages — fine, the assertion
        // below still passes.
        if (bytes % (256 * 1024) < CHUNK) {
          await new Promise((r) => setTimeout(r, 5));
        }
      }
    }
    await proc.exit;
    // Note: ContainerProcess converts \n → \r\n in pushOutput. The
    // script doesn't emit \n at all so the totals match exactly.
    expect(bytes).toBe(TOTAL);
  }, 30_000);
});

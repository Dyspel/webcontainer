/**
 * P1b contract — the isolation RPC bridge, end-to-end in Node.
 *
 * Runs the REAL guest (startRuntimeHost around a real-WASM WebContainer)
 * against the REAL host proxy (IsolatedWebContainer) over an actual
 * MessageChannel — the full wire surface minus only the iframe/DOM, which
 * the browser e2e covers (P1c). Locks the three previously-throwing APIs:
 * fs.watch (real VFS events forwarded), setPreviewScript, getPersistence
 * (host-origin storage, guest-served state).
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { PersistenceManager } from '../src/persistence.js';
import { encodeSnapshot, decodeSnapshot } from '../src/snapshot-format.js';
import { startRuntimeHost } from '../src/isolation/runtime-host.js';
import { IsolatedWebContainer } from '../src/isolation/isolated-container.js';
import { Rpc, negotiate } from '../src/isolation/rpc.js';
import type { PortLike } from '../src/isolation/rpc.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let iso: IsolatedWebContainer;
let guest: WebContainer;
let channel: MessageChannel;

beforeAll(async () => {
  const compiled = await WebAssembly.compile(
    readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'))
  );
  const km = (await import(join(__dirname, '../wasm/webcontainer_kernel.js'))) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (w: string) => KernelWasm;
  };
  await km.default(compiled);

  channel = new MessageChannel();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  guest = new (WebContainer as any)(new km.Kernel('iso-bridge'));
  // startRuntimeHost reads its port from the global the iframe bootstrap
  // normally stashes; provide it the same way here.
  (globalThis as Record<string, unknown>).__webcontainerPort = channel.port1;
  const guestUp = startRuntimeHost(guest); // negotiates as responder
  await negotiate(channel.port2 as unknown as PortLike, { initiate: true });
  await guestUp;
  const rpc = new Rpc(channel.port2 as unknown as PortLike);
  iso = new IsolatedWebContainer({ rpc, dispose: () => rpc.close() });
}, 30_000);

afterAll(() => {
  delete (globalThis as Record<string, unknown>).__webcontainerPort;
  try { channel.port1.close(); } catch { /* closed */ }
  try { channel.port2.close(); } catch { /* closed */ }
});

describe('P1b: fs bridge round-trips', () => {
  it('mount + readFile + writeFile + readdir through the proxy', async () => {
    await iso.mount({ 'hello.txt': { file: { contents: 'from host' } } });
    expect(await iso.fs.readFile('hello.txt', 'utf-8')).toBe('from host');
    await iso.fs.writeFile('bin.dat', new Uint8Array([1, 2, 250]));
    const bin = (await iso.fs.readFile('bin.dat')) as Uint8Array;
    expect([...bin]).toEqual([1, 2, 250]);
    expect(await iso.fs.readdir('.')).toEqual(
      expect.arrayContaining(['hello.txt', 'bin.dat'])
    );
  });
});

describe('GAP: mount/export parity under isolation (snapshots, binary contents, filters)', () => {
  // Same-realm mount() accepts StackBlitz's binary snapshot format and
  // FileNode contents given as a Uint8Array. The DEFAULT (isolated) boot must
  // too: these are the same public calls, and the proxy is the default path.
  it('mount(Uint8Array snapshot) lands the files — same as same-realm', async () => {
    const snap = encodeSnapshot({
      snapdir: { directory: { 'a.txt': { file: { contents: 'snap-a' } } } },
      'snap-root.txt': { file: { contents: 'snap-root' } },
    });
    await iso.mount(snap);
    expect(await iso.fs.readFile('snap-root.txt', 'utf-8')).toBe('snap-root');
    expect(await iso.fs.readFile('snapdir/a.txt', 'utf-8')).toBe('snap-a');
  });

  it('mount(ArrayBuffer snapshot) is accepted too', async () => {
    const snap = encodeSnapshot({ 'snap-ab.txt': { file: { contents: 'ab' } } });
    const ab = snap.buffer.slice(snap.byteOffset, snap.byteOffset + snap.byteLength) as ArrayBuffer;
    await iso.mount(ab);
    expect(await iso.fs.readFile('snap-ab.txt', 'utf-8')).toBe('ab');
  });

  it('a structurally invalid snapshot still rejects loudly', async () => {
    await expect(iso.mount(new Uint8Array([0xff, 0x00, 0x13, 0x37]))).rejects.toThrow();
  });

  it('mount(tree) with Uint8Array file contents round-trips the bytes', async () => {
    const bytes = new Uint8Array([0, 1, 2, 127, 128, 254, 255]);
    await iso.mount({ 'raw.bin': { file: { contents: bytes } } });
    const back = (await iso.fs.readFile('raw.bin')) as Uint8Array;
    expect([...back]).toEqual([...bytes]);
  });

  it("export({ format: 'binary' }) returns a snapshot that decodes to the tree", async () => {
    await iso.mount({ expdir: { directory: { 'x.txt': { file: { contents: 'x-body' } } } } });
    const out = await iso.export('expdir', { format: 'binary' });
    expect(out).toBeInstanceOf(Uint8Array);
    const tree = decodeSnapshot(out as Uint8Array) as Record<string, { file?: { contents?: unknown } }>;
    const contents = tree['x.txt']?.file?.contents;
    const text = typeof contents === 'string' ? contents : new TextDecoder().decode(contents as Uint8Array);
    expect(text).toBe('x-body');
  });

  it('export({ excludes }) is honoured, not silently dropped at the RPC boundary', async () => {
    await iso.mount({ flt: { directory: {
      'keep.txt': { file: { contents: 'k' } },
      'drop.log': { file: { contents: 'd' } },
    } } });
    const tree = (await iso.export('flt', { excludes: ['**/*.log'] })) as Record<string, unknown>;
    expect(Object.keys(tree)).toContain('keep.txt');
    expect(Object.keys(tree)).not.toContain('drop.log');
  });
});

describe('P1b: fs.watch forwards REAL guest VFS events', () => {
  it('change event arrives with the filename after a write', async () => {
    const events: Array<{ type: string; name: string | Uint8Array }> = [];
    // Watch semantics mirror same-realm exactly: matching is on the
    // path string as passed (fs-watch-coalesce.test.ts watches '/home'
    // recursively for the same reason).
    const watcher = iso.fs.watch('/home', { recursive: true }, (type, name) =>
      events.push({ type, name })
    );
    // Give the FsWatch registration RPC a beat to land guest-side.
    await new Promise((r) => setTimeout(r, 50));
    await iso.fs.writeFile('/home/iso-bridge/watched.txt', 'v1');
    await new Promise((r) => setTimeout(r, 50));
    expect(events.some((e) => String(e.name).includes('watched.txt'))).toBe(true);
    watcher.close();
    // After close, further writes must not reach the listener.
    const count = events.length;
    await new Promise((r) => setTimeout(r, 50));
    await iso.fs.writeFile('/home/iso-bridge/watched.txt', 'v2');
    await new Promise((r) => setTimeout(r, 50));
    expect(events.length).toBe(count);
  });

  it("encoding:'buffer' delivers Uint8Array filenames host-side", async () => {
    const names: unknown[] = [];
    const watcher = iso.fs.watch(
      '/home',
      { encoding: 'buffer' as never, recursive: true },
      (_t, n) => names.push(n)
    );
    await new Promise((r) => setTimeout(r, 50));
    await iso.fs.writeFile('/home/iso-bridge/buf-watched.txt', 'x');
    await new Promise((r) => setTimeout(r, 50));
    expect(names.length).toBeGreaterThan(0);
    expect(names[0]).toBeInstanceOf(Uint8Array);
    expect(new TextDecoder().decode(names[0] as Uint8Array)).toContain('buf-watched');
    watcher.close();
  });
});

describe('P1b: setPreviewScript forwards to the guest container', () => {
  it('guest applies the script on its preview HTML path', async () => {
    await iso.setPreviewScript('console.log("iso")', { type: 'module' });
    const html = (guest as unknown as {
      _applyPreviewScripts(u: string, h: string): string;
    })._applyPreviewScripts('/', '<html><body></body></html>');
    expect(html).toContain('<script type="module">console.log("iso")</script>');
  });
});

describe('P1b: getPersistence — host-origin storage, guest-served state', () => {
  it('returns a real PersistenceManager (no throw), cached', () => {
    const p = iso.getPersistence();
    expect(p).toBeInstanceOf(PersistenceManager);
    expect(iso.getPersistence()).toBe(p);
  });

  it('state access round-trips through the guest kernel over RPC', async () => {
    // Drive the same RPC surface PersistenceManager uses, against the
    // real kernel. (The IndexedDB/OPFS backends themselves need a
    // browser realm — covered by the P1c e2e.)
    await iso.fs.writeFile('persisted.txt', 'keep me');
    const rpc = (iso as unknown as { rpc: Rpc }).rpc;
    const json = (await rpc.send('persist.export')) as string;
    expect(json).toContain('persisted.txt');

    const b64 = (await rpc.send('persist.readFile', { path: 'persisted.txt' })) as string;
    expect(Buffer.from(b64, 'base64').toString()).toBe('keep me');

    await rpc.send('persist.writeFile', {
      path: 'restored.txt',
      data: Buffer.from('round trip').toString('base64'),
    });
    expect(await iso.fs.readFile('restored.txt', 'utf-8')).toBe('round trip');
  });
});

describe('P1c: host-SW HTTP dispatch pumps into the guest bridge', () => {
  it('serves a guest http server response over RPC.HttpDispatch', async () => {
    const code = [
      "const http = require('http');",
      "const server = http.createServer((req, res) => {",
      "  res.writeHead(200, { 'content-type': 'application/json' });",
      "  res.end(JSON.stringify({ from: 'guest', path: req.url }));",
      "});",
      "server.listen(6311, () => process.stdout.write('LISTENING\\n'));",
    ].join('\n');
    const proc = await iso.spawn('node', ['-e', code]);
    // Wait for the server to come up inside the guest realm.
    const reader = proc.output.getReader();
    let out = '';
    while (!out.includes('LISTENING')) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) out += value;
    }
    reader.releaseLock();

    const rpc = (iso as unknown as { rpc: Rpc }).rpc;
    const resp = (await rpc.send('http.dispatch', {
      requestId: 1,
      method: 'GET',
      url: '/_container/6311/hello',
      path: '/hello',
      headers: {},
      body: null,
      port: 6311,
    })) as { status: number; headers: Record<string, string>; body: string | null };
    expect(resp.status).toBe(200);
    expect(JSON.parse(resp.body ?? '')).toEqual({ from: 'guest', path: '/hello' });
    proc.kill();
  }, 20_000);
});


describe('P4a: outbound relay works over the isolation RPC bridge', () => {
  afterEach(() => {
    delete (globalThis as Record<string, unknown>).__wc_outboundFetch;
  });

  it('host handler answers a guest-originated outbound request', async () => {
    const seen: string[] = [];
    iso.setOutboundHandler(async (req) => {
      seen.push(`${req.method} ${req.url}`);
      return {
        status: 200,
        statusText: 'OK',
        headers: { 'content-type': 'text/plain' },
        body: new TextEncoder().encode(`ISO_RELAY:${req.method}`),
      };
    });

    // The host tells the guest to install the relay; wait for the guest to
    // apply it, then invoke it exactly as worker/builtins/http.ts would.
    for (let i = 0; i < 50; i++) {
      if ((globalThis as Record<string, unknown>).__wc_outboundFetch) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const relay = (globalThis as {
      __wc_outboundFetch?: (req: {
        url: string; method: string; headers: Record<string, string>; body?: Uint8Array;
      }) => Promise<{ status: number; body?: Uint8Array }>;
    }).__wc_outboundFetch;
    expect(relay, 'guest never installed the relay global').toBeTypeOf('function');

    const res = await relay!({
      url: 'https://cors-hostile.example/api',
      method: 'GET',
      headers: { accept: '*/*' },
    });
    expect(res.status).toBe(200);
    expect(new TextDecoder().decode(res.body!)).toBe('ISO_RELAY:GET');
    // The HOST performed it — the sandboxed guest never touched the network.
    expect(seen).toContain('GET https://cors-hostile.example/api');
  }, 20_000);

  it('request bodies survive the base64 leg', async () => {
    let received: Uint8Array | undefined;
    iso.setOutboundHandler(async (req) => {
      received = req.body;
      return { status: 201, body: new Uint8Array([1, 2, 3]) };
    });
    for (let i = 0; i < 50; i++) {
      if ((globalThis as Record<string, unknown>).__wc_outboundFetch) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const relay = (globalThis as {
      __wc_outboundFetch?: (req: {
        url: string; method: string; headers: Record<string, string>; body?: Uint8Array;
      }) => Promise<{ status: number; body?: Uint8Array }>;
    }).__wc_outboundFetch!;

    const payload = new Uint8Array([0, 255, 128, 7]);
    const res = await relay({
      url: 'https://cors-hostile.example/post',
      method: 'POST',
      headers: { 'content-type': 'application/octet-stream' },
      body: payload,
    });
    expect(res.status).toBe(201);
    expect(Array.from(res.body!)).toEqual([1, 2, 3]);
    expect(received, 'body lost crossing the bridge').toBeTruthy();
    expect(Array.from(received!)).toEqual([0, 255, 128, 7]);
  }, 20_000);

  it('setOutboundHandler(null) removes the relay in the guest', async () => {
    iso.setOutboundHandler(null);
    for (let i = 0; i < 50; i++) {
      if (!(globalThis as Record<string, unknown>).__wc_outboundFetch) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect((globalThis as Record<string, unknown>).__wc_outboundFetch).toBeUndefined();
  }, 20_000);
});

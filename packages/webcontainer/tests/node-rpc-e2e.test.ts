/**
 * Phase 4 end-to-end: start a `NodeRpcServer`, connect via
 * `connectRemoteContainer`, drive the container through the remote
 * proxy, and assert the server-resident container actually executed
 * the calls.
 *
 * The test runs entirely in Node — we feed `connectRemoteContainer`
 * the `ws` package's `WebSocket` so we can exercise the protocol
 * without spinning up a browser. The wire protocol is identical
 * whether the client is `ws` or the platform `WebSocket`.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { WebSocket as WsWebSocket } from 'ws';
import { startNodeRpcServer, type NodeRpcServer } from '../src/node-rpc-server.js';
import { connectRemoteContainer, type WebSocketLike } from '../src/remote-client.js';
import { precompileNodeKernel } from '../src/node.js';

beforeAll(async () => {
  // Prime the WASM cache once for the whole suite — each connection
  // calls `bootNode()` server-side which re-uses the compiled module.
  await precompileNodeKernel();
}, 30_000);

describe('Node RPC server end-to-end', () => {
  let server: NodeRpcServer;

  beforeAll(async () => {
    server = await startNodeRpcServer({
      port: 0,
      host: '127.0.0.1',
    });
  });

  it('writeFile + readFile round-trips through the wire', async () => {
    const url = `ws://${server.host}:${server.port}/`;
    const remote = await connectRemoteContainer(url, {
      WebSocket: WsWebSocket as unknown as new (u: string) => WebSocketLike,
    });
    try {
      await remote.fs.writeFile('/note.txt', 'phase4-rpc');
      const back = await remote.fs.readFile('/note.txt', 'utf-8');
      expect(back).toBe('phase4-rpc');
    } finally {
      await remote.close();
    }
  });

  it('mount + readdir reflects the server-side VFS', async () => {
    const url = `ws://${server.host}:${server.port}/`;
    const remote = await connectRemoteContainer(url, {
      WebSocket: WsWebSocket as unknown as new (u: string) => WebSocketLike,
    });
    try {
      await remote.mount({
        a: { file: { contents: 'one' } },
        sub: {
          directory: { b: { file: { contents: 'two' } } },
        },
      });
      // The container's default workdir is /home/<workdirName>. The
      // mount root corresponds to workdir, so the entries land under
      // it. We don't fetch the workdir from the remote — the simpler
      // assertion is readdir at the absolute path the mount produced.
      // Use a known absolute path that mount() places files at, then
      // assert both files are present.
      const homeChildren = await remote.fs.readdir('/home');
      // workdirName defaults to 'project' on both stub and real kernels.
      expect(homeChildren).toContain('project');
      const projChildren = await remote.fs.readdir('/home/project');
      expect(projChildren.sort()).toEqual(['a', 'sub']);
    } finally {
      await remote.close();
    }
  });

  it('spawn returns a stream of output frames and an exit code', async () => {
    const url = `ws://${server.host}:${server.port}/`;
    const remote = await connectRemoteContainer(url, {
      WebSocket: WsWebSocket as unknown as new (u: string) => WebSocketLike,
    });
    try {
      const proc = await remote.spawn('echo', ['rpc-echo-ok']);
      const reader = proc.output.getReader();
      let out = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (typeof value === 'string') out += value;
      }
      const code = await proc.exit;
      expect(code).toBe(0);
      expect(out).toContain('rpc-echo-ok');
    } finally {
      await remote.close();
    }
  });

  it('two concurrent RPC clients each get their own isolated container', async () => {
    const url = `ws://${server.host}:${server.port}/`;
    const a = await connectRemoteContainer(url, {
      WebSocket: WsWebSocket as unknown as new (u: string) => WebSocketLike,
    });
    const b = await connectRemoteContainer(url, {
      WebSocket: WsWebSocket as unknown as new (u: string) => WebSocketLike,
    });
    try {
      // Each tenant writes the same path with different bytes; if the
      // server-side containers shared state we'd see one win.
      await a.fs.writeFile('/who.txt', 'tenant-A');
      await b.fs.writeFile('/who.txt', 'tenant-B');
      const ba = await a.fs.readFile('/who.txt', 'utf-8');
      const bb = await b.fs.readFile('/who.txt', 'utf-8');
      expect(ba).toBe('tenant-A');
      expect(bb).toBe('tenant-B');
      // Sessions count should reflect both tenants.
      expect(server.sessions()).toBe(2);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('cleans up server-side sessions when the WS closes', async () => {
    const url = `ws://${server.host}:${server.port}/`;
    const remote = await connectRemoteContainer(url, {
      WebSocket: WsWebSocket as unknown as new (u: string) => WebSocketLike,
    });
    // Force the server to construct the container — sessions count
    // jumps to 1 only AFTER bootNode resolves, which only happens once
    // we issue at least one frame. mount({}) is the cheapest.
    await remote.mount({});
    expect(server.sessions()).toBe(1);
    await remote.close();
    // Give the close handler a turn to run.
    await new Promise((r) => setTimeout(r, 50));
    expect(server.sessions()).toBe(0);
  });

  afterAllClose();

  function afterAllClose(): void {
    // Vitest's beforeAll lives at describe scope; mirror it for close.
    // Using a tiny `afterAll`-style closure keeps the server lifetime
    // matched to the suite.
    // eslint-disable-next-line @typescript-eslint/no-unused-expressions
    (globalThis as { afterAll?: (fn: () => Promise<void>) => void }).afterAll?.(
      async () => {
        if (server) await server.close();
      }
    );
  }
});

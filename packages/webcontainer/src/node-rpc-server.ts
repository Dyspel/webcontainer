/**
 * Server-side: host a real Node-resident WebContainer behind a
 * WebSocket. Browser clients drive it via `remote-client.ts`.
 *
 * One WS connection == one container. The connection lifecycle owns
 * the container: connect → boot → handle frames → close → teardown.
 *
 * Two trade-offs deserve calling out:
 *   1. Process I/O is byte-streamed but NOT back-pressured. If a remote
 *      client falls behind, the server queues `process.output` frames
 *      in the WS's write buffer. The fix is back-pressure (await
 *      drain), but until a real workload shows it matters the simpler
 *      shape is enough.
 *   2. Spawn returns immediately with the assigned pid. The browser
 *      reconstructs a `ReadableStream` from the `process.output` events
 *      that follow. Exit codes come on the `process.exit` event.
 */

import { createServer, type Server, type IncomingMessage } from 'node:http';
import { WebSocketServer, WebSocket as WSWebSocket } from 'ws';
import type { Duplex } from 'node:stream';
import { bootNode, type NodeBootOptions } from './node.js';
import type { WebContainer } from './webcontainer.js';
import {
  REMOTE_PROTOCOL_VERSION,
  isClientRequest,
  encodeBinaryFrame,
  decodeBinaryFrame,
  type ClientRequest,
  type ServerEvent,
  type ServerFrame,
} from './remote-protocol.js';

/**
 * Soft cap on the WebSocket's bufferedAmount. When the server has more
 * than this many bytes queued for a slow client we pause the source
 * (currently: process.output stream readers) until drainAt is reached.
 * Picked to be a few times the typical Node `highWaterMark` (16KB) so
 * normal flow doesn't hit the pause path; chatty dev-server logs at a
 * slow consumer will.
 */
const BACK_PRESSURE_HIGH_WATER = 1 * 1024 * 1024;
const BACK_PRESSURE_LOW_WATER = 256 * 1024;

export interface NodeRpcServerOptions {
  /** Port to bind (default: 0 — OS-assigned). Ignored when `noServer: true`. */
  port?: number;
  /** Host interface (default: '127.0.0.1'). Ignored when `noServer: true`. */
  host?: string;
  /**
   * Optional WS path. Default '/'. Clients connect to
   * `ws://host:port<path>`. Multiple paths can share one server by
   * standing up multiple `NodeRpcServer` instances with different
   * `path` values pointing at separate logical scopes.
   *
   * When `noServer: true`, this is still honored — incoming upgrades
   * with a different pathname are rejected with 404. Set to a prefix
   * (e.g. `'/wc-rpc'`) and the caller can route a subtree of an
   * existing http.Server into this RPC layer.
   */
  path?: string;
  /**
   * Skip creating an internal http.Server. The caller is responsible
   * for routing WebSocket upgrades into `NodeRpcServer.handleUpgrade`.
   * Useful for mounting the RPC layer onto an existing http.Server
   * that already handles other routes.
   */
  noServer?: boolean;
  /** Forwarded to `bootNode()` for each accepted connection. */
  bootOptions?: NodeBootOptions;
  /**
   * Called before each incoming connection accepts the upgrade.
   * Return false to reject. Use to gate access via headers / cookies.
   */
  authorize?: (req: IncomingMessage) => boolean | Promise<boolean>;
  /**
   * Called after a session boots its container. Use this to attach
   * a host-side preview transport (`startNodePreviewServer(container)`)
   * or any other per-container wiring.
   *
   * Return shape:
   *   - `void` — no extras, default behaviour.
   *   - `() => void` — disposer called at session close.
   *   - `{ dispose?, mapHostUrl? }` — `mapHostUrl(guestPort)` lets the
   *     session report a host-side URL alongside guest URL when
   *     `server-ready` fires, so a thin client tab can iframe the
   *     preview without guessing the port.
   */
  onContainerReady?: (
    container: WebContainer,
  ) =>
    | void
    | (() => void)
    | { dispose?: () => void; mapHostUrl?: (guestPort: number) => string | undefined }
    | Promise<
        | void
        | (() => void)
        | { dispose?: () => void; mapHostUrl?: (guestPort: number) => string | undefined }
      >;
}

export interface NodeRpcServer {
  /** Resolved port (post-bind). Useful when `port: 0`. -1 when `noServer`. */
  port: number;
  /** Address bound on. Empty string when `noServer`. */
  host: string;
  /** Number of active sessions right now. */
  sessions(): number;
  close(): Promise<void>;
  /**
   * Present only when constructed with `noServer: true`. Route incoming
   * WS upgrades from your own http.Server into this RPC layer: it
   * path-checks, runs `authorize`, and hands the socket to the internal
   * WebSocketServer.
   */
  handleUpgrade?: (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ) => Promise<void>;
}

/**
 * Stand up the RPC server. Returns once the underlying TCP listener
 * is bound and accepting connections.
 */
export async function startNodeRpcServer(
  options: NodeRpcServerOptions = {}
): Promise<NodeRpcServer> {
  const host = options.host ?? '127.0.0.1';
  const path = options.path ?? '/';
  const wss = new WebSocketServer({ noServer: true });
  const sessions = new Set<Session>();

  wss.on('connection', (ws) => {
    const session = new Session(ws, options.bootOptions, options.onContainerReady);
    sessions.add(session);
    session.onClose(() => sessions.delete(session));
    session.start();
  });

  // Shared upgrade-routing logic. Path-checks against `options.path`
  // (so `noServer` callers can mount under a prefix in their own
  // http.Server), runs the optional authorize hook, then hands the
  // socket to the WebSocketServer.
  const handleUpgrade = async (
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname !== path && !url.pathname.startsWith(path + '/')) {
        rejectSocket(socket, 404, 'Not Found');
        return;
      }
      if (options.authorize) {
        const ok = await options.authorize(req);
        if (!ok) {
          rejectSocket(socket, 401, 'Unauthorized');
          return;
        }
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } catch {
      rejectSocket(socket, 500, 'Internal Server Error');
    }
  };

  if (options.noServer) {
    return {
      port: -1,
      host: '',
      sessions: () => sessions.size,
      handleUpgrade,
      async close() {
        await Promise.all(Array.from(sessions).map((s) => s.close()));
        wss.close();
      },
    };
  }

  const httpServer: Server = createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' });
    res.end('Upgrade required — connect via WebSocket\n');
  });

  httpServer.on('upgrade', (req, socket, head) => {
    void handleUpgrade(req, socket, head);
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(options.port ?? 0, host, () => resolve());
  });

  const addr = httpServer.address();
  const resolvedPort = addr && typeof addr === 'object' ? addr.port : 0;

  return {
    port: resolvedPort,
    host,
    sessions: () => sessions.size,
    handleUpgrade,
    async close() {
      await Promise.all(Array.from(sessions).map((s) => s.close()));
      wss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

function rejectSocket(socket: Duplex, status: number, reason: string): void {
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`
  );
  socket.destroy();
}

// ─── Per-connection session ─────────────────────────────────────────

class Session {
  private container: WebContainer | null = null;
  private closeListeners: Array<() => void> = [];
  /**
   * Per-spawned-process state. `stdin` is captured at spawn time so
   * incoming `spawn.stdin` frames can write through to the right
   * container process.
   */
  private processes = new Map<number, {
    exit: Promise<number>;
    kill: () => void;
    stdin: WritableStreamDefaultWriter<string> | null;
  }>();
  private closed = false;
  /** Drain waiters parked while ws.bufferedAmount is over the high water mark. */
  private drainWaiters: Array<() => void> = [];
  /** Disposal returned by `onContainerReady`. Called at session close. */
  private containerReadyDispose: (() => void) | null = null;
  /** Optional host-URL mapper from `onContainerReady`. Consulted when
   *  `server-ready` fires so the wire event can carry the host URL. */
  private mapHostUrl: ((guestPort: number) => string | undefined) | null = null;

  constructor(
    private ws: WSWebSocket,
    private bootOptions?: NodeBootOptions,
    private onContainerReady?: NodeRpcServerOptions['onContainerReady'],
  ) {}

  start(): void {
    this.ws.on('close', () => this.cleanup());
    this.ws.on('error', () => this.cleanup());
    this.ws.on('message', (raw, isBinary) => {
      if (isBinary) {
        // Binary frames carry a JSON header + raw payload — used for
        // file contents, stdin chunks, etc. Decode and route by header.kind.
        const bytes =
          raw instanceof ArrayBuffer
            ? new Uint8Array(raw)
            : Buffer.isBuffer(raw)
              ? new Uint8Array(raw)
              : new Uint8Array(Buffer.concat(raw as Buffer[]));
        let decoded: { header: unknown; payload: Uint8Array };
        try { decoded = decodeBinaryFrame(bytes); }
        catch (err) {
          this.send({
            kind: 'event.error',
            message: `binary frame decode: ${err instanceof Error ? err.message : String(err)}`,
          });
          return;
        }
        this.dispatchBinary(decoded.header, decoded.payload).catch((err) => {
          this.send({
            kind: 'event.error',
            message: err instanceof Error ? err.message : String(err),
          });
          this.cleanup();
        });
        return;
      }
      const text =
        typeof raw === 'string'
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString('utf-8')
            : Buffer.concat(raw as Buffer[]).toString('utf-8');
      this.dispatch(text).catch((err) => {
        this.send({
          kind: 'event.error',
          message: err instanceof Error ? err.message : String(err),
        });
        this.cleanup();
      });
    });

    // The `ws` package emits 'drain' when bufferedAmount falls; wake
    // anything parked in `awaitDrain()`.
    this.ws.on('drain' as never, () => {
      const waiters = this.drainWaiters.splice(0);
      for (const fn of waiters) fn();
    });

    // Greet so the client knows the protocol version. Same shape as
    // a response with id=0; the client may ignore id=0 if it likes.
    this.send({
      kind: 'response',
      id: 0,
      ok: true,
      result: { protocol: REMOTE_PROTOCOL_VERSION },
    });
  }

  /**
   * Pause until `ws.bufferedAmount` is back under the low water mark.
   * Resolves immediately when there's no pressure. Used by the output
   * pump so a chatty process at a slow client doesn't blow up the WS's
   * write queue.
   */
  private async awaitDrain(): Promise<void> {
    if (this.closed) return;
    if (this.ws.bufferedAmount < BACK_PRESSURE_HIGH_WATER) return;
    while (
      !this.closed &&
      this.ws.bufferedAmount > BACK_PRESSURE_LOW_WATER
    ) {
      // ws doesn't fire 'drain' on every byte released; poll on a
      // short interval as a backstop in case the event was missed.
      await new Promise<void>((resolve) => {
        this.drainWaiters.push(resolve);
        setTimeout(resolve, 25);
      });
    }
  }

  onClose(fn: () => void): void {
    this.closeListeners.push(fn);
  }

  async close(): Promise<void> {
    this.cleanup();
  }

  private cleanup(): void {
    if (this.closed) return;
    this.closed = true;
    for (const proc of this.processes.values()) {
      try { proc.kill(); } catch { /* ignore */ }
      // Release the stdin writer so the underlying WritableStream
      // doesn't stay locked across teardown — matters when the host
      // pools containers (Item 1 lets us run N).
      try { proc.stdin?.releaseLock(); } catch { /* ignore */ }
    }
    this.processes.clear();
    // Wake any drain waiters so they don't hang past teardown.
    const waiters = this.drainWaiters.splice(0);
    for (const fn of waiters) fn();
    // Run the onContainerReady disposer (e.g. close the preview
    // transport) BEFORE tearing down the container so its bridge is
    // still alive while listeners detach.
    if (this.containerReadyDispose) {
      try { this.containerReadyDispose(); } catch { /* ignore */ }
      this.containerReadyDispose = null;
    }
    try { this.container?.teardown(); } catch { /* ignore */ }
    this.container = null;
    try { this.ws.close(); } catch { /* ignore */ }
    for (const fn of this.closeListeners) {
      try { fn(); } catch { /* ignore */ }
    }
  }

  private send(frame: ServerFrame): void {
    if (this.ws.readyState !== WSWebSocket.OPEN) return;
    try { this.ws.send(JSON.stringify(frame)); } catch { /* ignore */ }
  }

  /**
   * Send a frame with a binary payload. The header rides in the WS
   * frame's first chunk per the binary envelope; `ws.send(Buffer, { binary: true })`
   * tells the peer it's a binary frame.
   */
  private sendBinary(header: ServerFrame, payload: Uint8Array): void {
    if (this.ws.readyState !== WSWebSocket.OPEN) return;
    try {
      const encoded = encodeBinaryFrame(header, payload);
      this.ws.send(Buffer.from(encoded), { binary: true });
    } catch { /* ignore */ }
  }

  private async ensureContainer(): Promise<WebContainer> {
    if (this.container) return this.container;
    this.container = await bootNode(this.bootOptions);

    // Wire onContainerReady FIRST so its mapHostUrl is in place before
    // the first server-ready frame can fire. The container event
    // listeners are attached below, so even a same-tick listen() can't
    // race past this.
    if (this.onContainerReady) {
      try {
        const ret = await this.onContainerReady(this.container);
        if (typeof ret === 'function') {
          this.containerReadyDispose = ret;
        } else if (ret && typeof ret === 'object') {
          if (typeof ret.dispose === 'function') this.containerReadyDispose = ret.dispose;
          if (typeof ret.mapHostUrl === 'function') this.mapHostUrl = ret.mapHostUrl;
        }
      } catch (err) {
        this.send({
          kind: 'event.error',
          message: `onContainerReady: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }

    // Forward container events to the wire.
    this.container.on('server-ready', (port, url) => {
      // The container fires server-ready synchronously when the guest
      // bridge.register's a port — but the host-side preview transport
      // (also subscribed to onPortReady) is starting its TCP listener
      // asynchronously, so mapHostUrl() returns undefined on the same
      // tick. Poll for up to 2 seconds so the wire's `server-ready`
      // carries a usable host URL when one is being prepared. Cap is
      // short on purpose: if the preview server isn't running at all,
      // we'd rather deliver an unhosted server-ready frame than hang.
      (async () => {
        let hostUrl: string | undefined = this.mapHostUrl?.(port);
        if (!hostUrl && this.mapHostUrl) {
          const deadline = Date.now() + 2_000;
          while (!hostUrl && Date.now() < deadline) {
            await new Promise((r) => setTimeout(r, 25));
            hostUrl = this.mapHostUrl(port);
          }
        }
        this.send({ kind: 'event.server-ready', port, url, hostUrl });
      })();
    });
    this.container.on('port', (port, type, url) =>
      this.send({ kind: 'event.port', port, type, url })
    );
    this.container.on('error', (err) =>
      this.send({ kind: 'event.error', message: err.message })
    );

    return this.container;
  }

  private async dispatch(text: string): Promise<void> {
    let frame: unknown;
    try { frame = JSON.parse(text); } catch {
      this.send({ kind: 'response', id: 0, ok: false, error: 'invalid JSON' });
      return;
    }
    if (!isClientRequest(frame)) {
      this.send({ kind: 'response', id: 0, ok: false, error: 'invalid frame' });
      return;
    }
    await this.handleRequest(frame as ClientRequest);
  }

  /** Binary frames route here. The header is a ClientRequest; payload
   *  is the bulk data (file contents, stdin chunk, etc). */
  private async dispatchBinary(header: unknown, payload: Uint8Array): Promise<void> {
    if (!isClientRequest(header)) {
      this.send({ kind: 'response', id: 0, ok: false, error: 'invalid binary frame header' });
      return;
    }
    await this.handleRequest(header as ClientRequest, payload);
  }

  private async handleRequest(req: ClientRequest, payload?: Uint8Array): Promise<void> {
    const requestId = (req as { id?: number }).id ?? 0;
    try {
      const container = await this.ensureContainer();
      switch (req.kind) {
        case 'mount':
          await container.mount(req.tree as never, req.mountPoint ? { mountPoint: req.mountPoint } : undefined);
          this.send({ kind: 'response', id: req.id, ok: true });
          return;
        case 'fs.writeFile': {
          if (!payload) {
            this.send({ kind: 'response', id: req.id, ok: false, error: 'fs.writeFile requires binary payload' });
            return;
          }
          const data: string | Uint8Array = req.text
            ? new TextDecoder('utf-8').decode(payload)
            : payload;
          await container.fs.writeFile(req.path, data as never);
          this.send({ kind: 'response', id: req.id, ok: true });
          return;
        }
        case 'fs.readFile': {
          const buf = (await container.fs.readFile(req.path)) as Uint8Array;
          // Response header rides on a binary frame; payload is the raw bytes.
          this.sendBinary(
            { kind: 'response', id: req.id, ok: true },
            buf,
          );
          return;
        }
        case 'fs.readdir': {
          const entries = await container.fs.readdir(req.path);
          this.send({ kind: 'response', id: req.id, ok: true, result: entries });
          return;
        }
        case 'fs.mkdir':
          if (req.recursive) {
            await container.fs.mkdir(req.path, { recursive: true });
          } else {
            await container.fs.mkdir(req.path);
          }
          this.send({ kind: 'response', id: req.id, ok: true });
          return;
        case 'fs.rm':
          await container.fs.rm(req.path, { recursive: req.recursive, force: true });
          this.send({ kind: 'response', id: req.id, ok: true });
          return;
        case 'fs.rename':
          await container.fs.rename(req.from, req.to);
          this.send({ kind: 'response', id: req.id, ok: true });
          return;
        case 'spawn': {
          const proc = await container.spawn(req.command, req.args, {
            cwd: req.cwd,
            env: req.env,
          });
          const pid = procPid(proc);
          // Grab the stdin writer once so successive `spawn.stdin`
          // frames can push without re-locking. `proc.input` is a
          // WritableStream<string>; the writer's lifetime ends at
          // process exit (cleanup) or spawn.stdin-end.
          let stdin: WritableStreamDefaultWriter<string> | null = null;
          try {
            stdin = (proc as unknown as { input?: WritableStream<string> })
              .input?.getWriter() ?? null;
          } catch { /* already locked or unavailable */ }
          this.processes.set(pid, {
            exit: proc.exit,
            kill: () => proc.kill(),
            stdin,
          });
          this.send({ kind: 'response', id: req.id, ok: true, result: { pid } });
          this.pumpProcess(pid, proc);
          return;
        }
        case 'spawn.kill': {
          const entry = this.processes.get(req.pid);
          if (entry) entry.kill();
          this.send({ kind: 'response', id: req.id, ok: true });
          return;
        }
        case 'spawn.stdin': {
          const entry = this.processes.get(req.pid);
          if (!entry || !entry.stdin) return;
          if (!payload) return;
          const chunk = req.text
            ? new TextDecoder('utf-8').decode(payload)
            : new TextDecoder('utf-8', { fatal: false }).decode(payload);
          // Fire-and-forget on purpose — stdin is high-frequency and
          // we don't want every keystroke to round-trip an ack. The
          // writer's promise can reject (e.g. process exited mid-write);
          // swallow so it doesn't bubble as unhandled.
          entry.stdin.write(chunk).catch(() => { /* see comment */ });
          return;
        }
        case 'spawn.stdin-end': {
          const entry = this.processes.get(req.pid);
          if (!entry || !entry.stdin) return;
          entry.stdin.close().catch(() => { /* already closed */ });
          entry.stdin = null;
          return;
        }
        default: {
          const _exhaustive: never = req;
          void _exhaustive;
          this.send({ kind: 'response', id: requestId, ok: false, error: 'unknown frame kind' });
        }
      }
    } catch (err) {
      this.send({
        kind: 'response',
        id: requestId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private pumpProcess(
    pid: number,
    proc: { output: ReadableStream<string>; exit: Promise<number> }
  ): void {
    (async () => {
      const reader = proc.output.getReader();
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (typeof value !== 'string' || value.length === 0) continue;
          // Pause if the WS write buffer is over the high water mark.
          // A spinning Vite dev server can produce output faster than a
          // slow consumer can drain — without this the bufferedAmount
          // grows unboundedly until the Node process OOMs.
          await this.awaitDrain();
          // Output frames carry the bytes raw on a binary WS frame.
          const bytes = new TextEncoder().encode(value);
          this.sendBinary({ kind: 'process.output', pid, text: true }, bytes);
        }
      } catch {
        // stream cancelled — fall through to exit
      }
      const code = await proc.exit.catch(() => -1);
      this.send({ kind: 'process.exit', pid, code });
      this.processes.delete(pid);
    })();
  }
}

/** Pull the pid off a process. `WebContainerProcess` doesn't expose
 *  one publicly; the in-realm impl tags it. Falls back to a counter so
 *  the wire frame is always well-formed even if a future change drops
 *  the internal pid field. */
let pidFallback = 1_000_000;
function procPid(proc: object): number {
  const p = proc as { pid?: number };
  return typeof p.pid === 'number' ? p.pid : pidFallback++;
}

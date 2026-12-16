/**
 * Node.js `net` built-in polyfill — real in-container TCP.
 *
 * Supports bidirectional socket pairs between processes inside the same
 * container. net.createServer() registers a listener on a port with a
 * shared TcpBridge; net.createConnection() looks up the listener and
 * creates a paired Socket so data flows in both directions.
 *
 * Limitations:
 *  - No real external TCP: connecting to a non-local host throws. In a
 *    browser you'd need WebSocket proxying, which is out of scope.
 *  - Half-close semantics are approximate.
 *  - Timeouts and keep-alive options are recorded but not enforced.
 */

import { EventEmitter } from './events.js';
import type { HandleTracker } from '../node-runtime.js';
import { pickEphemeralPort } from './ephemeral-port.js';

/**
 * Handler invoked when a client connects to a server on a given port.
 * The server's 'connection' listener receives the server-side Socket;
 * the function returns the matching client-side Socket for the caller.
 */
type ConnectionAcceptor = (clientSocket: Socket) => Socket;

/**
 * Shared TCP bridge singleton — maps listening ports to acceptor functions.
 * Both net.createServer().listen() and net.createConnection() use it.
 */
export class TcpBridge {
  private acceptors = new Map<number, ConnectionAcceptor>();
  private listeners = new Set<(port: number) => void>();

  register(port: number, acceptor: ConnectionAcceptor): boolean {
    if (this.acceptors.has(port)) return false;
    this.acceptors.set(port, acceptor);
    for (const l of this.listeners) l(port);
    return true;
  }

  unregister(port: number): void {
    this.acceptors.delete(port);
  }

  has(port: number): boolean {
    return this.acceptors.has(port);
  }

  ports(): number[] {
    return Array.from(this.acceptors.keys());
  }

  /**
   * Accept a connection on a port. Called by the client side
   * (net.createConnection). The bridge invokes the server's acceptor
   * with the new client-side socket and returns the server-side socket
   * for the acceptor to wire up.
   */
  connect(port: number, clientSocket: Socket): Socket | null {
    const acceptor = this.acceptors.get(port);
    if (!acceptor) return null;
    return acceptor(clientSocket);
  }
}

export function getTcpBridge(): TcpBridge {
  const g = globalThis as { __webcontainerTcpBridge?: TcpBridge };
  if (!g.__webcontainerTcpBridge) {
    g.__webcontainerTcpBridge = new TcpBridge();
  }
  return g.__webcontainerTcpBridge;
}

// -------------------------------------------------------------------------
//   Socket — Duplex-ish stream backed by an in-memory pipe
// -------------------------------------------------------------------------

/**
 * Paired-socket implementation. Data written to one end is emitted as
 * 'data' on the paired end. Closing one end ends the other.
 */
export class Socket extends EventEmitter {
  readable = true;
  writable = true;
  destroyed = false;
  remoteAddress = '127.0.0.1';
  remotePort = 0;
  localAddress = '127.0.0.1';
  localPort = 0;
  bytesRead = 0;
  bytesWritten = 0;

  // These fields are intentionally not `private` so the inferred
  // return-type of createNetModule (which references this class) does
  // not trip TS4094 ("Property X of exported anonymous class type may
  // not be private or protected"). Treat them as internal — nothing
  // outside this module should read or mutate them.
  peer: Socket | null = null;
  buffered: Array<Uint8Array | string> = [];
  ended = false;
  encoding: string | null = null;

  /** Link two sockets so data flows between them. */
  static pair(): [Socket, Socket] {
    const a = new Socket();
    const b = new Socket();
    a.peer = b;
    b.peer = a;
    return [a, b];
  }

  /** Link this socket to a peer (internal). */
  setPeer(peer: Socket): void {
    this.peer = peer;
  }

  setEncoding(encoding: string): this {
    this.encoding = encoding;
    return this;
  }

  write(
    data: string | Uint8Array,
    encodingOrCb?: string | ((err?: Error) => void),
    cb?: (err?: Error) => void
  ): boolean {
    if (this.destroyed || this.ended) {
      const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
      callback?.(new Error('write after end'));
      return false;
    }

    const bytes = typeof data === 'string'
      ? new TextEncoder().encode(data)
      : data;
    this.bytesWritten += bytes.length;

    // Deliver to the peer asynchronously to match Node semantics
    if (this.peer && this.peer.readable) {
      const peer = this.peer;
      queueMicrotask(() => {
        if (peer.destroyed) return;
        peer.bytesRead += bytes.length;
        const chunk = peer.encoding
          ? new TextDecoder(peer.encoding).decode(bytes)
          : bytes;
        peer.emit('data', chunk);
      });
    }

    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    callback?.();
    return true;
  }

  end(
    data?: string | Uint8Array,
    encodingOrCb?: string | (() => void),
    cb?: () => void
  ): this {
    if (data !== undefined) {
      this.write(data, encodingOrCb as string);
    }
    if (this.ended) return this;
    this.ended = true;
    this.writable = false;

    // Signal end to peer
    if (this.peer) {
      const peer = this.peer;
      queueMicrotask(() => {
        if (peer.destroyed) return;
        peer.readable = false;
        peer.emit('end');
      });
    }

    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    callback?.();
    return this;
  }

  destroy(err?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.readable = false;
    this.writable = false;
    const peer = this.peer;
    this.peer = null;

    queueMicrotask(() => {
      if (err) this.emit('error', err);
      this.emit('close', !!err);
    });

    if (peer) {
      peer.peer = null;
      queueMicrotask(() => {
        if (!peer.destroyed) {
          peer.readable = false;
          peer.emit('end');
          peer.emit('close', false);
        }
      });
    }

    return this;
  }

  setTimeout(_ms: number, _cb?: () => void): this {
    // Recorded but not enforced
    return this;
  }

  setNoDelay(_enabled?: boolean): this {
    return this;
  }

  setKeepAlive(_enabled?: boolean, _delay?: number): this {
    return this;
  }

  // Duplex-shape defensive stubs. Real Node's Socket extends Duplex
  // and inherits these; libraries call them polymorphically and
  // crash with TypeError if they're absent. cork/uncork specifically
  // are what ws's Sender.sendFrame uses to bracket header+payload
  // writes — the same call pattern that silently aborted every Vite
  // HMR broadcast until c4213a3 added them to ws-socket-adapter.
  cork(): void { /* no-op — writes already go through queueMicrotask */ }
  uncork(): void { /* no-op */ }
  pause(): this { return this; }
  resume(): this { return this; }
  /** libuv handle ref/unref — keeps or releases the event loop. No-op in WC. */
  ref(): this { return this; }
  unref(): this { return this; }

  address(): { port: number; family: string; address: string } {
    return {
      port: this.localPort,
      family: 'IPv4',
      address: this.localAddress,
    };
  }

  // Expose a minimal `pipe` that forwards data events to a writable
  pipe<T extends { write: (chunk: unknown) => unknown; end?: () => void }>(
    dest: T
  ): T {
    this.on('data', (chunk: unknown) => {
      dest.write(chunk);
    });
    this.on('end', () => {
      dest.end?.();
    });
    return dest;
  }
}

// -------------------------------------------------------------------------
//   Server
// -------------------------------------------------------------------------

class Server extends EventEmitter {
  private handler: ((socket: Socket) => void) | null;
  private port: number | null = null;
  private tracker: HandleTracker;
  private bridge: TcpBridge;
  listening = false;
  maxConnections = Infinity;

  /**
   * Accepts BOTH the internal `(tracker, bridge, handler?)` shape and Node's
   * PUBLIC `new net.Server([options][, connectionListener])`.
   *
   * `Server` is exported from this module, so a package can construct it
   * directly instead of via `createServer()`. Called the public way, the
   * listener landed in `tracker`, `bridge` stayed undefined, and `listen()`
   * threw `Cannot read properties of undefined (reading 'register')` — the same
   * defect measured on `http.Server` while serving Nuxt's `.output` (P18b).
   *
   * Detection is by SHAPE, not argument count: the internal call always passes
   * a tracker exposing `addHandle`.
   */
  constructor(
    trackerOrOptionsOrHandler?: HandleTracker | Record<string, unknown> | ((socket: Socket) => void),
    bridgeOrHandler?: TcpBridge | ((socket: Socket) => void),
    handler?: (socket: Socket) => void
  ) {
    super();
    const first = trackerOrOptionsOrHandler as HandleTracker | undefined;
    const internal = !!first && typeof first === 'object' && typeof (first as { addHandle?: unknown }).addHandle === 'function';
    if (internal) {
      this.tracker = first as HandleTracker;
      this.bridge = bridgeOrHandler as TcpBridge;
      this.handler = handler ?? null;
    } else {
      const fn = typeof trackerOrOptionsOrHandler === 'function'
        ? trackerOrOptionsOrHandler
        : (typeof bridgeOrHandler === 'function' ? bridgeOrHandler : handler);
      this.handler = (fn as ((socket: Socket) => void) | undefined) ?? null;
      this.tracker = moduleTracker;
      this.bridge = moduleBridge;
    }
  }

  override on(event: string, listener: (...args: unknown[]) => void): this {
    if (event === 'connection' && !this.handler) {
      this.handler = listener as (socket: Socket) => void;
    }
    super.on(event, listener);
    return this;
  }

  listen(...args: unknown[]): this {
    let port: number;
    let cb: (() => void) | undefined;

    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1') {
      try {
        proc.stderr?.write(`[wc-listen] net.Server.listen args=${JSON.stringify(args.map((a) => typeof a === 'function' ? '<fn>' : a))}\n`);
      } catch { /* ignore */ }
    }

    if (typeof args[0] === 'object' && args[0] !== null) {
      const opts = args[0] as { port?: number | string };
      port = typeof opts.port === 'number' ? opts.port : parseInt(String(opts.port ?? 0), 10);
      cb = args[1] as () => void | undefined;
    } else {
      // listen() / listen(cb) / listen(undefined, …): port 0, as in Node.
      port = args[0] === undefined || args[0] === null || typeof args[0] === 'function'
        ? 0
        : typeof args[0] === 'number' ? args[0] : parseInt(String(args[0]), 10);
      if (typeof args[0] === 'function') cb = args[0] as () => void;
      for (let i = 1; i < args.length; i++) {
        if (typeof args[i] === 'function') {
          cb = args[i] as () => void;
          break;
        }
      }
    }

    if (!Number.isFinite(port) || port < 0 || port > 65535) {
      queueMicrotask(() => this.emit('error', new Error(`Invalid port: ${port}`)));
      return this;
    }
    if (port === 0) port = pickEphemeralPort(this.bridge.ports());

    const acceptor: ConnectionAcceptor = (clientSocket: Socket) => {
      const serverSocket = new Socket();
      serverSocket.setPeer(clientSocket);
      clientSocket.setPeer(serverSocket);
      serverSocket.localPort = port;
      clientSocket.remotePort = port;

      // Deliver to the user handler next microtask so both ends are wired
      queueMicrotask(() => {
        this.handler?.(serverSocket);
        this.emit('connection', serverSocket);
      });

      return serverSocket;
    };

    const ok = this.bridge.register(port, acceptor);
    if (!ok) {
      const err = Object.assign(
        new Error(`EADDRINUSE: address already in use :::${port}`),
        { code: 'EADDRINUSE' }
      );
      queueMicrotask(() => this.emit('error', err));
      return this;
    }

    this.port = port;
    this.listening = true;
    this.tracker.addHandle(this);

    queueMicrotask(() => {
      this.emit('listening');
      cb?.();
    });
    return this;
  }

  close(cb?: (err?: Error) => void): this {
    if (this.port !== null) {
      this.bridge.unregister(this.port);
      this.tracker.removeHandle(this);
      this.port = null;
    }
    this.listening = false;
    queueMicrotask(() => {
      this.emit('close');
      cb?.();
    });
    return this;
  }

  address(): { port: number; address: string; family: string } | null {
    if (this.port === null) return null;
    return { port: this.port, address: '127.0.0.1', family: 'IPv4' };
  }

  // ref / unref — real Node uses these to toggle whether the server
  // keeps the event loop alive. Our worker has no libuv refcount,
  // so they're no-ops, but they MUST exist as functions: nuxi's
  // port-probing helper (get-port-please) calls server.unref()
  // unconditionally on every net.createServer() it spins up to
  // discover a free port, and the whole Nuxt boot crashes if
  // unref isn't a function.
  ref(): this { return this; }
  unref(): this { return this; }

  // Tail-of-API methods Express / Fastify / Nitro reach for.
  setTimeout(_msecs: number, _cb?: () => void): this { return this; }
  setMaxListeners(_n: number): this { return this; }
  getConnections(cb: (err: Error | null, count: number) => void): void {
    queueMicrotask(() => cb(null, 0));
  }
}

// -------------------------------------------------------------------------
//   Module factory
// -------------------------------------------------------------------------

/**
 * For non-local TCP destinations, optionally route bytes through a
 * host-side relay (the same one tls.ts uses). Enables real outbound
 * TCP from inside the container to e.g. a real PostgreSQL server,
 * which is the load-bearing piece of "production app talks to a
 * real DB" — pg / mongo / redis / mysql all open net.connect first
 * and only THEN consider STARTTLS. Without this, every external
 * driver fails at the very first ECONNREFUSED in net.connect.
 *
 * Env: WC_TLS_RELAY_URL (shared with tls.ts so deploys configure
 * a single relay endpoint).
 *
 * Wire format: identical to tls.ts —
 *   - First WS message (text JSON): {op:"connect", host, port}
 *   - Subsequent WS messages (binary): plaintext bytes
 *   - Replies (binary): bytes from upstream
 *   - Control replies (text JSON): {op:"connected"} | {op:"error",message}
 */
function attachWsRelay(
  client: Socket,
  host: string,
  port: number,
  relayUrl: string,
  cb?: () => void,
): void {
  queueMicrotask(() => {
    try {
      const WS = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
      if (!WS) {
        try {
          client.emit('error', Object.assign(
            new Error('net.connect: no WebSocket in this realm; cannot reach relay'),
            { code: 'ENOTSUP' },
          ));
        } catch (e) { if ((e as Error)?.name !== 'ProcessExitError') throw e; }
        return;
      }
      const ws = new WS(relayUrl);
      ws.binaryType = 'arraybuffer';
      let connected = false;
      const fireConnect = (): void => {
        if (connected) return;
        connected = true;
        try {
          client.emit('connect');
          client.emit('ready');
          cb?.();
        } catch (e) { if ((e as Error)?.name !== 'ProcessExitError') throw e; }
      };
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ op: 'connect', host, port }));
      });
      ws.addEventListener('message', (ev: MessageEvent) => {
        const data = ev.data;
        if (typeof data === 'string') {
          try {
            const ctl = JSON.parse(data) as { op?: string; message?: string };
            if (ctl.op === 'connected') {
              fireConnect();
            } else if (ctl.op === 'error') {
              try {
                client.emit('error', Object.assign(
                  new Error(`net.connect (relay): ${ctl.message ?? 'relay error'}`),
                  { code: 'ECONNREFUSED' },
                ));
              } catch (e) { if ((e as Error)?.name !== 'ProcessExitError') throw e; }
            }
          } catch { /* unknown control frame */ }
          return;
        }
        // Binary frame: bytes from upstream → emit as 'data'.
        // First binary frame also implies connected (for older relay
        // deployments that don't send the explicit ack).
        fireConnect();
        const bytes = data instanceof ArrayBuffer
          ? new Uint8Array(data)
          : new Uint8Array((data as Uint8Array).buffer, (data as Uint8Array).byteOffset, (data as Uint8Array).byteLength);
        client.bytesRead += bytes.length;
        // Convert to Buffer where available — drivers like `pg` call
        // `chunk.readUInt32BE(...)` directly on the data event payload,
        // and Uint8Array doesn't carry the BE/LE helpers. Real Node's
        // net.Socket emits Buffer for binary; match that.
        const B = (globalThis as { Buffer?: { from(b: Uint8Array): Uint8Array } }).Buffer;
        const payload = B ? B.from(bytes) : bytes;
        try {
          client.emit('data', payload);
        } catch (e) { if ((e as Error)?.name !== 'ProcessExitError') throw e; }
      });
      ws.addEventListener('error', () => {
        try { client.emit('error', new Error('net.connect: relay WebSocket errored')); }
        catch (e) { if ((e as Error)?.name !== 'ProcessExitError') throw e; }
      });
      ws.addEventListener('close', () => {
        try {
          client.readable = false;
          client.emit('end');
          client.emit('close');
        } catch (e) { if ((e as Error)?.name !== 'ProcessExitError') throw e; }
      });

      // Override Socket.write to send via WS instead of the peer-pair
      // path. This is the SAME pattern tls.ts uses for relay-routed
      // bytes.
      const originalWrite = client.write.bind(client);
      (client as unknown as { write: typeof client.write }).write = function (
        data: string | Uint8Array,
        encOrCb?: string | ((err?: Error) => void),
        maybeCb?: (err?: Error) => void,
      ): boolean {
        if (client.destroyed) {
          const callback = typeof encOrCb === 'function' ? encOrCb : maybeCb;
          callback?.(new Error('write after destroy'));
          return false;
        }
        const buf = typeof data === 'string' ? new TextEncoder().encode(data) : data;
        client.bytesWritten += buf.length;
        if (ws.readyState === ws.OPEN) {
          ws.send(buf);
        } else if (ws.readyState === ws.CONNECTING) {
          // Buffer the bytes until open. queueMicrotask + recursive call
          // is enough since open fires on a later tick.
          ws.addEventListener('open', () => { ws.send(buf); }, { once: true });
        }
        const callback = typeof encOrCb === 'function' ? encOrCb : maybeCb;
        callback?.();
        return true;
      };
      // Override end/destroy to close the WS.
      const originalEnd = client.end.bind(client);
      (client as unknown as { end: typeof client.end }).end = function (data, encOrCb, cb) {
        if (data !== undefined) (client as { write: typeof client.write }).write(data, encOrCb as string);
        try { ws.close(); } catch { /* ignore */ }
        return originalEnd();
      };
      const originalDestroy = client.destroy.bind(client);
      (client as unknown as { destroy: typeof client.destroy }).destroy = function (err) {
        try { ws.close(); } catch { /* ignore */ }
        return originalDestroy(err);
      };
      // originalWrite is preserved for symmetry but not called; the
      // overridden write fully handles the wire path.
      void originalWrite;
    } catch (err) {
      try { client.emit('error', err instanceof Error ? err : new Error(String(err))); }
      catch (e) { if ((e as Error)?.name !== 'ProcessExitError') throw e; }
    }
  });
}

/**
 * Module-scoped tracker/bridge for Servers built via Node's public form, which
 * carries neither. Set on every createNetModule call; last writer wins, which
 * matches the single-runtime reality and beats the previous `undefined`.
 */
let moduleTracker: HandleTracker;
let moduleBridge: TcpBridge;

export function createNetModule(tracker: HandleTracker, env: Record<string, string> = {}) {
  const bridge = getTcpBridge();
  moduleTracker = tracker;
  moduleBridge = bridge;

  function createServer(
    optionsOrHandler?: { allowHalfOpen?: boolean } | ((socket: Socket) => void),
    maybeHandler?: (socket: Socket) => void
  ): Server {
    const handler =
      typeof optionsOrHandler === 'function' ? optionsOrHandler : maybeHandler;
    return new Server(tracker, bridge, handler);
  }

  /**
   * Create a TCP connection.
   *
   * Signatures:
   *   connect(port)
   *   connect(port, host)
   *   connect(port, host, callback)
   *   connect(options, callback)
   */
  function connect(...args: unknown[]): Socket {
    let port: number;
    let host = '127.0.0.1';
    let cb: (() => void) | undefined;

    // PG-2 L8aa: detect UNIX socket-path arg (string) and abort with
    // ECONNREFUSED. Captured trace motivation: @nuxt/vite-builder
    // spawns vite-node IPC over an abstract UNIX socket via
    // node:net.createConnection(`\\0nuxt-vite-node-...sock`). Our
    // worker doesn't support UNIX sockets; the connect previously
    // hung silently because parseInt('\\0...') = NaN, port = NaN,
    // and bridge.connect(NaN) might never error or never resolve.
    // Per real Node: connecting to a non-existent UNIX socket throws
    // ENOENT/ECONNREFUSED immediately. Match that, so vite-node's
    // retry-with-backoff loop fires and eventually gives up,
    // unblocking nuxt's #initializeNuxt chain.
    let isUnixPath = false;
    let unixPath = '';
    if (typeof args[0] === 'object' && args[0] !== null) {
      const opts = args[0] as { port?: number; host?: string; path?: string };
      if (typeof opts.path === 'string' && opts.path.length > 0) {
        isUnixPath = true;
        unixPath = opts.path;
      }
      port = opts.port ?? 0;
      host = opts.host ?? '127.0.0.1';
      cb = args[1] as () => void | undefined;
    } else if (typeof args[0] === 'string' && (args[0].startsWith('/') || args[0].startsWith('\0') || args[0].startsWith('\\\\.\\pipe'))) {
      isUnixPath = true;
      unixPath = args[0];
      port = 0;
      for (let i = 1; i < args.length; i++) {
        if (typeof args[i] === 'function') { cb = args[i] as () => void; break; }
      }
    } else {
      port = typeof args[0] === 'number' ? args[0] : parseInt(String(args[0]), 10);
      if (typeof args[1] === 'string') host = args[1];
      for (let i = 1; i < args.length; i++) {
        if (typeof args[i] === 'function') {
          cb = args[i] as () => void;
          break;
        }
      }
    }
    if (isUnixPath) {
      const client = new Socket();
      // L8aa trace: emit APPLIED marker (visible in importantTrace's wc-patches filter)
      try {
        const proc = (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process;
        const msg = `[wc-render] wc-patches L8aa=APPLIED net.connect-unixpath path='${unixPath.replace(/\0/g, '\\0')}' → ECONNREFUSED`;
        proc?.stderr?.write?.(msg + '\n');
        const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
        if (Array.isArray(log)) log.push(msg);
      } catch { /* isolated */ }
      queueMicrotask(() => {
        client.emit(
          'error',
          Object.assign(new Error(`ECONNREFUSED: UNIX socket not supported in worker realm (${unixPath.slice(0, 60)})`), {
            code: 'ECONNREFUSED',
          })
        );
      });
      return client;
    }

    const client = new Socket();
    client.remoteAddress = host;
    client.remotePort = port;

    const isLocal = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '0.0.0.0';
    if (!isLocal) {
      // Non-local destination: route through the host-side TLS relay
      // when configured (the same one tls.ts uses; --no-tls flag puts
      // it in plain-TCP-over-WebSocket mode). Without a relay,
      // ECONNREFUSED matches the previous behavior.
      const relay = env.WC_TLS_RELAY_URL;
      if (relay) {
        attachWsRelay(client, host, port, relay, cb);
        return client;
      }
      queueMicrotask(() => {
        client.emit(
          'error',
          Object.assign(new Error(`ECONNREFUSED: external TCP not supported without WC_TLS_RELAY_URL (${host}:${port})`), {
            code: 'ECONNREFUSED',
          })
        );
      });
      return client;
    }
    // Local destinations get the same treatment IF a relay is set —
    // useful for tests that run a Postgres on 127.0.0.1 and want to
    // exercise the relay path. Off by default to keep in-realm TCP fast.
    if (env.WC_TLS_RELAY_URL && env.WC_NET_RELAY_LOCAL === '1') {
      attachWsRelay(client, host, port, env.WC_TLS_RELAY_URL, cb);
      return client;
    }

    const serverSocket = bridge.connect(port, client);
    if (!serverSocket) {
      queueMicrotask(() => {
        client.emit(
          'error',
          Object.assign(new Error(`ECONNREFUSED: connect ${host}:${port}`), {
            code: 'ECONNREFUSED',
          })
        );
      });
      return client;
    }

    // Successful connect — fire 'connect' and 'ready'
    queueMicrotask(() => {
      client.emit('connect');
      client.emit('ready');
      cb?.();
    });
    return client;
  }

  function isIPv4(input: string): boolean {
    return /^(\d{1,3}\.){3}\d{1,3}$/.test(input);
  }
  function isIPv6(input: string): boolean {
    return input.includes(':') && !input.includes('.');
  }
  function isIP(input: string): number {
    if (isIPv4(input)) return 4;
    if (isIPv6(input)) return 6;
    return 0;
  }

  // Runtime-bound Socket subclass: exposes a `connect(port,host?,cb?)`
  // (and `connect(options,cb?)`) method matching real Node, so client
  // libraries that do
  //     const sock = new net.Socket();
  //     sock.connect(port, host);
  // (which is the canonical pg / many other DB drivers' pattern) work
  // without going through the standalone `net.connect()`. Routes
  // through the same in-process bridge OR relay path that `connect()`
  // above uses.
  class RuntimeSocket extends Socket {
    connect(...args: unknown[]): this {
      // Same arg-parsing semantics as the standalone connect().
      let cport: number;
      let chost = '127.0.0.1';
      let ccb: (() => void) | undefined;
      if (typeof args[0] === 'object' && args[0] !== null) {
        const opts = args[0] as { port?: number; host?: string };
        cport = opts.port ?? 0;
        chost = opts.host ?? '127.0.0.1';
        ccb = args[1] as () => void | undefined;
      } else {
        cport = typeof args[0] === 'number' ? args[0] : parseInt(String(args[0]), 10);
        if (typeof args[1] === 'string') chost = args[1];
        for (let i = 1; i < args.length; i++) {
          if (typeof args[i] === 'function') { ccb = args[i] as () => void; break; }
        }
      }
      this.remoteAddress = chost;
      this.remotePort = cport;

      const isLocal = chost === '127.0.0.1' || chost === 'localhost' || chost === '::1' || chost === '0.0.0.0';
      if (!isLocal) {
        const relay = env.WC_TLS_RELAY_URL;
        if (relay) { attachWsRelay(this, chost, cport, relay, ccb); return this; }
        queueMicrotask(() => {
          this.emit('error', Object.assign(
            new Error(`ECONNREFUSED: external TCP not supported without WC_TLS_RELAY_URL (${chost}:${cport})`),
            { code: 'ECONNREFUSED' },
          ));
        });
        return this;
      }
      if (env.WC_TLS_RELAY_URL && env.WC_NET_RELAY_LOCAL === '1') {
        attachWsRelay(this, chost, cport, env.WC_TLS_RELAY_URL, ccb);
        return this;
      }
      const serverSocket = bridge.connect(cport, this);
      if (!serverSocket) {
        queueMicrotask(() => {
          this.emit('error', Object.assign(
            new Error(`ECONNREFUSED: connect ${chost}:${cport}`),
            { code: 'ECONNREFUSED' },
          ));
        });
        return this;
      }
      queueMicrotask(() => { this.emit('connect'); this.emit('ready'); ccb?.(); });
      return this;
    }
    setNoDelay(): this { return this; }
    setKeepAlive(): this { return this; }
    setTimeout(): this { return this; }
  }

  return {
    createServer,
    createConnection: connect,
    connect,
    Server,
    Socket: RuntimeSocket,
    isIP,
    isIPv4,
    isIPv6,
  };
}

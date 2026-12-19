/**
 * Node.js `net` built-in polyfill — real in-container TCP.
 *
 * net.createServer().listen() registers a port with a shared TcpBridge;
 * net.connect() looks the port up and joins a client socket to a new
 * server-side socket, so bytes written on one come out of the other.
 * Sockets are Duplex streams, as in Node: backpressure, pause/resume,
 * setEncoding, half-open connections and `for await` all work.
 *
 * Other hosts are reached through a WebSocket relay when WC_TLS_RELAY_URL is
 * set (see attachWsRelay); without one, connecting to them is refused.
 */

import { Duplex } from './stream.js';
import { EventEmitter } from './events.js';
import type { HandleTracker } from '../node-runtime.js';
import { pickEphemeralPort } from './ephemeral-port.js';
import { wrapAsBuffer } from './buffer.js';
import { createSocketFile, removeSocketFile } from './socket-files.js';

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
  /**
   * Unix socket / named pipe paths. A server listening on a path is bound to
   * a private ephemeral port; connecting to the path connects to that port.
   */
  private paths = new Map<string, number>();

  registerPath(path: string, port: number): boolean {
    if (this.paths.has(path)) return false;
    this.paths.set(path, port);
    return true;
  }

  unregisterPath(path: string): void {
    this.paths.delete(path);
  }

  portForPath(path: string): number | undefined {
    return this.paths.get(path);
  }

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
//   Socket
// -------------------------------------------------------------------------

/** Where a socket's bytes go once it is connected. */
interface Transport {
  /** `done` once the bytes are taken: for a peer, when its reader has room. */
  send(bytes: Uint8Array, done: () => void): void;
  /** No more bytes: the other end reads EOF. */
  end(): void;
  /** The socket is gone. */
  destroy(): void;
}

type Done = (err?: Error | null) => void;

interface SocketOptions { allowHalfOpen?: boolean; readable?: boolean; writable?: boolean; [key: string]: unknown }

function socketError(message: string, fields: Record<string, unknown>): Error {
  return Object.assign(new Error(message), fields);
}

const isLocalHost = (host: string): boolean => host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '0.0.0.0' || host === '::';

/**
 * A transport that hands bytes to `peer`, one microtask later, keeping their
 * order. A write completes once the peer's reader has room for more, which is
 * what gives the writer backpressure, as a kernel's socket buffers do.
 */
function toPeer(peer: Socket): Transport {
  let open = true;
  /** Bytes sent and not yet handed over. */
  let inFlight = 0;
  return {
    send(bytes, done) {
      // Room now: the write is done now, as a write a kernel takes at once.
      const room = peer.destroyed || (peer as unknown as { readableLength: number }).readableLength + inFlight + bytes.length <= (peer as unknown as { readableHighWaterMark: number }).readableHighWaterMark;
      inFlight += bytes.length;
      queueMicrotask(() => {
        inFlight -= bytes.length;
        const more = peer.receive(bytes);
        if (room) return;
        if (more || peer.destroyed) done();
        else peer.wanted.push(done);
      });
      if (room) done();
    },
    end() { if (open) { open = false; queueMicrotask(() => peer.receive(null)); } },
    destroy() { this.end(); },
  };
}

export class Socket extends Duplex {
  remoteAddress: string | undefined = undefined;
  remotePort: number | undefined = undefined;
  remoteFamily: string | undefined = undefined;
  localAddress: string | undefined = undefined;
  localPort: number | undefined = undefined;
  connecting = false;
  bytesRead = 0;
  allowHalfOpen: boolean;
  /** @internal */ transport: Transport | null = null;
  /** @internal */ sent = 0;
  /** @internal */ waiting: Array<() => void> = [];
  /** @internal Writers on the other end, waiting for this reader to want more. */ wanted: Array<() => void> = [];
  timeout: number | undefined = undefined;
  /** @internal */ timer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: SocketOptions = {}) {
    super({ ...options, allowHalfOpen: !!options.allowHalfOpen, emitClose: false, autoDestroy: true });
    this.allowHalfOpen = !!options.allowHalfOpen;
  }

  get pending(): boolean { return !this.transport || this.connecting; }
  get bytesWritten(): number { return this.sent; }
  get readyState(): string {
    if (this.connecting) return 'opening';
    if (this.readable && this.writable) return 'open';
    if (this.readable) return 'readOnly';
    if (this.writable) return 'writeOnly';
    return 'closed';
  }

  /** @internal Use `transport` from now on, sending what was written before. */
  attach(transport: Transport): void {
    this.transport = transport;
    for (const go of this.waiting.splice(0)) go();
  }

  /** @internal The socket is connected: Node's 'connect', then 'ready'. */
  opened(transport: Transport | null): void {
    if (this.destroyed) return;
    this.connecting = false;
    this.emit('connect');
    if (transport) this.attach(transport);
    this.emit('ready');
  }

  /** @internal Bytes from the other end; null is EOF. False when the reader is full. */
  receive(bytes: Uint8Array | null): boolean {
    if (this.destroyed) return false;
    this.touch();
    if (bytes === null) {
      this.push(null);
      // As Node does on EOF, so 'end' comes even with no reader.
      this.read(0);
      return false;
    }
    this.bytesRead += bytes.length;
    return this.push(wrapAsBuffer(bytes));
  }

  _read(): void {
    for (const done of this.wanted.splice(0)) done();
  }

  _write(chunk: Uint8Array, _encoding: string, done: Done): void {
    const go = (): void => {
      if (!this.transport) { done(socketError('This socket has been ended by the other party', { code: 'EPIPE' })); return; }
      this.touch();
      this.sent += chunk.length;
      this.transport.send(chunk, () => done());
    };
    if (this.transport) go(); else this.waiting.push(go);
  }

  _final(done: Done): void {
    const go = (): void => { this.transport?.end(); done(); };
    if (this.transport) go(); else this.waiting.push(go);
  }

  _destroy(err: Error | null, done: Done): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.connecting = false;
    const transport = this.transport;
    this.transport = null;
    this.waiting.length = 0;
    for (const release of this.wanted.splice(0)) release();
    transport?.destroy();
    done(err);
    // After 'error', as in Node, where it comes once the handle has closed.
    queueMicrotask(() => this.emit('close', !!err));
  }

  /** @internal Activity: restart the idle timer. */
  touch(): void {
    if (!this.timeout) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; this.emit('timeout'); }, this.timeout);
    (this.timer as { unref?: () => void }).unref?.();
  }

  setTimeout(ms: number, callback?: () => void): this {
    this.timeout = ms;
    if (callback) { if (ms === 0) this.removeListener('timeout', callback); else this.once('timeout', callback); }
    if (ms === 0) { if (this.timer) clearTimeout(this.timer); this.timer = null; } else this.touch();
    return this;
  }

  setNoDelay(_enabled?: boolean): this { return this; }
  setKeepAlive(_enabled?: boolean, _delay?: number): this { return this; }
  /** libuv handle ref/unref — keeps or releases the event loop. No-op in WC. */
  ref(): this { return this; }
  unref(): this { return this; }
  resetAndDestroy(): this { return this.destroy(socketError('Socket reset', { code: 'ECONNRESET' })); }

  address(): { port: number; family: string; address: string } | Record<string, never> {
    if (this.localPort === undefined) return {};
    return { port: this.localPort, family: 'IPv4', address: this.localAddress ?? '127.0.0.1' };
  }

  /** Replaced by the runtime's module, which knows the bridge. */
  connect(..._args: unknown[]): this {
    throw socketError('net.Socket.connect is not available outside a runtime', { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' });
  }
}

// -------------------------------------------------------------------------
//   Server
// -------------------------------------------------------------------------

class Server extends EventEmitter {
  private port: number | null = null;
  /** Set when listening on a unix socket / pipe path instead of a port. */
  private pipePath: string | null = null;
  private tracker: HandleTracker;
  private bridge: TcpBridge;
  private connections = new Set<Socket>();
  private options: { allowHalfOpen?: boolean; pauseOnConnect?: boolean };
  listening = false;
  maxConnections = Infinity;

  /**
   * Accepts BOTH the internal `(tracker, bridge, options, handler?)` shape and
   * Node's PUBLIC `new net.Server([options][, connectionListener])`.
   *
   * `Server` is exported from this module, so a package can construct it
   * directly instead of via `createServer()`. Detection is by SHAPE: the
   * internal call always passes a tracker exposing `addHandle`.
   */
  constructor(...args: unknown[]) {
    super();
    const first = args[0] as HandleTracker | undefined;
    const internal = !!first && typeof first === 'object' && typeof (first as { addHandle?: unknown }).addHandle === 'function';
    const rest = internal ? args.slice(2) : args;
    this.tracker = internal ? first as HandleTracker : moduleTracker;
    this.bridge = internal ? args[1] as TcpBridge : moduleBridge;
    const options = rest.find((a) => a !== null && typeof a === 'object') as typeof this.options | undefined;
    this.options = options ?? {};
    const handler = rest.find((a) => typeof a === 'function') as ((socket: Socket) => void) | undefined;
    if (handler) this.on('connection', handler as (...args: unknown[]) => void);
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

    let pipePath: string | null = null;
    if (typeof args[0] === 'object' && args[0] !== null) {
      const opts = args[0] as { port?: number | string; path?: string };
      if (typeof opts.path === 'string' && opts.path.length > 0) pipePath = opts.path;
      port = typeof opts.port === 'number' ? opts.port : parseInt(String(opts.port ?? 0), 10);
      cb = args[1] as () => void | undefined;
    } else if (typeof args[0] === 'string' && !/^\s*\d+\s*$/.test(args[0])) {
      // listen(path[, backlog][, cb]): a unix socket / named pipe.
      pipePath = args[0];
      port = 0;
      for (let i = 1; i < args.length; i++) {
        if (typeof args[i] === 'function') { cb = args[i] as () => void; break; }
      }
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

    if (pipePath !== null) {
      if (this.bridge.portForPath(pipePath) !== undefined) {
        const err = Object.assign(new Error(`listen EADDRINUSE: address already in use ${pipePath}`), {
          code: 'EADDRINUSE', errno: -98, syscall: 'listen', address: pipePath,
        });
        queueMicrotask(() => this.emit('error', err));
        return this;
      }
      port = 0;
    }
    if (!Number.isFinite(port) || port < 0 || port > 65535) {
      queueMicrotask(() => this.emit('error', new Error(`Invalid port: ${port}`)));
      return this;
    }
    if (port === 0) port = pickEphemeralPort(this.bridge.ports());

    const acceptor: ConnectionAcceptor = (clientSocket: Socket) => {
      const serverSocket = new Socket({ allowHalfOpen: this.options.allowHalfOpen });
      const clientPort = clientSocket.localPort ?? pickEphemeralPort([]);
      serverSocket.localAddress = '127.0.0.1';
      serverSocket.localPort = port;
      serverSocket.remoteAddress = '127.0.0.1';
      serverSocket.remotePort = clientPort;
      serverSocket.remoteFamily = 'IPv4';
      serverSocket.attach(toPeer(clientSocket));
      this.connections.add(serverSocket);
      serverSocket.once('close', () => this.connections.delete(serverSocket));
      if (this.options.pauseOnConnect) serverSocket.pause();
      queueMicrotask(() => this.emit('connection', serverSocket));
      return serverSocket;
    };

    const ok = this.bridge.register(port, acceptor);
    if (!ok) {
      const err = socketError(`listen EADDRINUSE: address already in use :::${port}`, { code: 'EADDRINUSE', errno: -98, syscall: 'listen', address: '::', port });
      queueMicrotask(() => this.emit('error', err));
      return this;
    }

    if (pipePath !== null) {
      this.bridge.registerPath(pipePath, port);
      this.pipePath = pipePath;
      createSocketFile(pipePath);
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
    if (this.port === null) {
      if (cb) queueMicrotask(() => cb(socketError('Server is not running.', { code: 'ERR_SERVER_NOT_RUNNING' })));
      return this;
    }
    if (this.pipePath !== null) {
      this.bridge.unregisterPath(this.pipePath);
      removeSocketFile(this.pipePath);
      this.pipePath = null;
    }
    this.bridge.unregister(this.port);
    this.tracker.removeHandle(this);
    this.port = null;
    this.listening = false;
    queueMicrotask(() => {
      this.emit('close');
      cb?.();
    });
    return this;
  }

  address(): { port: number; address: string; family: string } | string | null {
    if (this.port === null) return null;
    // A server on a unix socket / pipe reports its path, as in Node.
    if (this.pipePath !== null) return this.pipePath;
    return { port: this.port, address: '127.0.0.1', family: 'IPv4' };
  }

  // ref / unref must exist: get-port-please (nuxi) calls server.unref() on
  // every server it starts to find a free port.
  ref(): this { return this; }
  unref(): this { return this; }

  setTimeout(_msecs: number, _cb?: () => void): this { return this; }
  getConnections(cb: (err: Error | null, count: number) => void): this {
    const count = this.connections.size;
    queueMicrotask(() => cb(null, count));
    return this;
  }
}

// -------------------------------------------------------------------------
//   Relay
// -------------------------------------------------------------------------

/**
 * For non-local TCP destinations, route bytes through a host-side relay (the
 * same one tls.ts uses). pg / mongo / redis / mysql all open net.connect
 * first, so this is what lets a production app reach a real database.
 *
 * Env: WC_TLS_RELAY_URL (shared with tls.ts so deploys configure
 * a single relay endpoint).
 *
 * Wire format: identical to tls.ts —
 *   - First WS message (text JSON): {op:"connect", host, port}
 *   - Subsequent WS messages (binary): plaintext bytes
 *   - Replies (binary): bytes from upstream
 *   - Control replies (text JSON): {op:"connected"} | {op:"error",message}
 *
 * Bytes written before the relay acknowledges go out once the WebSocket is
 * open; 'connect' waits for the acknowledgement (or the first bytes back,
 * for relays that send none).
 */
function attachWsRelay(socket: Socket, host: string, port: number, relayUrl: string): void {
  const WS = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
  if (!WS) {
    queueMicrotask(() => socket.destroy(socketError('net.connect: no WebSocket in this realm; cannot reach relay', { code: 'ENOTSUP' })));
    return;
  }
  let ws: WebSocket;
  try { ws = new WS(relayUrl); } catch (err) {
    queueMicrotask(() => socket.destroy(err instanceof Error ? err : new Error(String(err))));
    return;
  }
  ws.binaryType = 'arraybuffer';
  let connected = false;
  let closed = false;
  const close = (): void => { if (!closed) { closed = true; try { ws.close(); } catch { /* already closed */ } } };
  const fireConnect = (): void => {
    if (connected) return;
    connected = true;
    socket.opened(null);
  };
  ws.addEventListener('open', () => {
    ws.send(JSON.stringify({ op: 'connect', host, port }));
    // Ending a socket ends its write side only; the relay has no half-close,
    // so the WebSocket stays open until the socket is destroyed.
    socket.attach({ send: (bytes, done) => { ws.send(bytes); done(); }, end: () => {}, destroy: close });
  });
  ws.addEventListener('message', (ev: MessageEvent) => {
    const data = ev.data;
    if (typeof data === 'string') {
      try {
        const ctl = JSON.parse(data) as { op?: string; message?: string };
        if (ctl.op === 'connected') fireConnect();
        else if (ctl.op === 'error') socket.destroy(socketError(`net.connect (relay): ${ctl.message ?? 'relay error'}`, { code: 'ECONNREFUSED', syscall: 'connect', address: host, port }));
      } catch { /* unknown control frame */ }
      return;
    }
    fireConnect();
    const bytes = data instanceof ArrayBuffer
      ? new Uint8Array(data)
      : new Uint8Array((data as Uint8Array).buffer, (data as Uint8Array).byteOffset, (data as Uint8Array).byteLength);
    socket.receive(bytes);
  });
  ws.addEventListener('error', () => { if (!closed) socket.destroy(new Error('net.connect: relay WebSocket errored')); });
  ws.addEventListener('close', () => { closed = true; socket.receive(null); });
}

// -------------------------------------------------------------------------
//   Module factory
// -------------------------------------------------------------------------

/**
 * Module-scoped tracker/bridge for Servers built via Node's public form, which
 * carries neither. Set on every createNetModule call; last writer wins, which
 * matches the single-runtime reality and beats the previous `undefined`.
 */
let moduleTracker: HandleTracker;
let moduleBridge: TcpBridge;

interface ConnectOptions { port?: number | string; host?: string; path?: string; allowHalfOpen?: boolean; timeout?: number; [key: string]: unknown }

/** Node's connect() overloads, as one options object and a listener. */
function connectArgs(args: unknown[]): [ConnectOptions, (() => void) | undefined] {
  const listener = args.find((a) => typeof a === 'function') as (() => void) | undefined;
  if (args[0] !== null && typeof args[0] === 'object') return [{ ...(args[0] as ConnectOptions) }, listener];
  if (typeof args[0] === 'string' && !/^\s*\d+\s*$/.test(args[0])) return [{ path: args[0] }, listener];
  return [{ port: args[0] as number, host: typeof args[1] === 'string' ? args[1] : undefined }, listener];
}

export function createNetModule(tracker: HandleTracker, env: Record<string, string> = {}) {
  const bridge = getTcpBridge();
  moduleTracker = tracker;
  moduleBridge = bridge;

  function createServer(...args: unknown[]): Server {
    return new Server(tracker, bridge, ...args);
  }

  // A Socket whose connect() reaches servers in this runtime, unix socket
  // paths, and (through the relay) other hosts. `new net.Socket().connect()`
  // is how pg and most database drivers connect.
  class RuntimeSocket extends Socket {
    // Every socket is a net.Socket, as in Node: a server's sockets too.
    static [Symbol.hasInstance](value: unknown): boolean {
      return this === RuntimeSocket ? value instanceof Socket : Function.prototype[Symbol.hasInstance].call(this, value);
    }
    override connect(...args: unknown[]): this {
      const [options, listener] = connectArgs(args);
      if (listener) this.once('connect', listener);
      if (typeof options.timeout === 'number') this.setTimeout(options.timeout);
      this.connecting = true;
      const fail = (err: Error): this => { queueMicrotask(() => this.destroy(err)); return this; };

      let port: number;
      const host = options.path ? 'localhost' : options.host ?? 'localhost';
      if (typeof options.path === 'string' && options.path.length > 0) {
        const bound = bridge.portForPath(options.path);
        if (bound === undefined) return fail(socketError(`connect ENOENT ${options.path}`, { code: 'ENOENT', errno: -2, syscall: 'connect', address: options.path }));
        port = bound;
      } else {
        port = typeof options.port === 'number' ? options.port : parseInt(String(options.port), 10);
        if (!Number.isInteger(port) || port < 0 || port > 65535) {
          this.connecting = false;
          throw Object.assign(new RangeError(`Port should be >= 0 and < 65536. Received ${typeof options.port === 'string' ? `type string ('${options.port}')` : `type ${typeof options.port} (${String(options.port)})`}.`), { code: 'ERR_SOCKET_BAD_PORT' });
        }
      }
      const address = host === 'localhost' ? '127.0.0.1' : host;
      this.remoteAddress = address;
      this.remotePort = port;
      this.remoteFamily = address.includes(':') ? 'IPv6' : 'IPv4';

      const relay = env.WC_TLS_RELAY_URL;
      if (!isLocalHost(host) || (relay && env.WC_NET_RELAY_LOCAL === '1')) {
        if (relay) { attachWsRelay(this, host, port, relay); return this; }
        return fail(socketError(`connect ECONNREFUSED ${address}:${port}: external TCP not supported without WC_TLS_RELAY_URL`, { code: 'ECONNREFUSED', errno: -111, syscall: 'connect', address, port }));
      }
      this.localAddress = '127.0.0.1';
      this.localPort = pickEphemeralPort(bridge.ports());
      const serverSocket = bridge.connect(port, this);
      if (!serverSocket) return fail(socketError(`connect ECONNREFUSED ${address}:${port}`, { code: 'ECONNREFUSED', errno: -111, syscall: 'connect', address, port }));
      const transport = toPeer(serverSocket);
      queueMicrotask(() => this.opened(transport));
      return this;
    }
  }

  function connect(...args: unknown[]): Socket {
    const [options] = connectArgs(args);
    return new RuntimeSocket({ allowHalfOpen: options.allowHalfOpen }).connect(...args);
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

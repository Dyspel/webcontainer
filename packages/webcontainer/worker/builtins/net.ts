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

  private peer: Socket | null = null;
  private buffered: Array<Uint8Array | string> = [];
  private ended = false;
  private encoding: string | null = null;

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

  constructor(
    tracker: HandleTracker,
    bridge: TcpBridge,
    handler?: (socket: Socket) => void
  ) {
    super();
    this.tracker = tracker;
    this.bridge = bridge;
    this.handler = handler ?? null;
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

    if (typeof args[0] === 'object' && args[0] !== null) {
      const opts = args[0] as { port?: number };
      port = opts.port ?? 0;
      cb = args[1] as () => void | undefined;
    } else {
      port = typeof args[0] === 'number' ? args[0] : parseInt(String(args[0]), 10);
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
}

// -------------------------------------------------------------------------
//   Module factory
// -------------------------------------------------------------------------

export function createNetModule(tracker: HandleTracker) {
  const bridge = getTcpBridge();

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

    if (typeof args[0] === 'object' && args[0] !== null) {
      const opts = args[0] as { port?: number; host?: string };
      port = opts.port ?? 0;
      host = opts.host ?? '127.0.0.1';
      cb = args[1] as () => void | undefined;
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

    const client = new Socket();
    client.remoteAddress = host;
    client.remotePort = port;

    if (host !== '127.0.0.1' && host !== 'localhost' && host !== '::1') {
      // Real external TCP is not supported in the browser.
      queueMicrotask(() => {
        client.emit(
          'error',
          Object.assign(new Error(`ECONNREFUSED: external TCP not supported (${host}:${port})`), {
            code: 'ECONNREFUSED',
          })
        );
      });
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

  return {
    createServer,
    createConnection: connect,
    connect,
    Server,
    Socket,
    isIP,
    isIPv4,
    isIPv6,
  };
}

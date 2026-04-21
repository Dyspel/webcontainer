/**
 * `ws` npm module polyfill — the WebSocket library Vite, Next,
 * SvelteKit, and most framework HMR servers depend on.
 *
 * Exposes just enough surface for the server-side pattern those
 * frameworks use:
 *
 *   const { WebSocketServer } = require('ws');
 *   const wss = new WebSocketServer({ server });    // attach to http.Server
 *   wss.on('connection', (ws, req) => {
 *     ws.on('message', (data) => …);
 *     ws.send('…');
 *   });
 *
 * Each connection is backed by a BridgePeer (from
 * NetworkBridge.dispatchUpgrade) that the in-container HTTP server
 * surfaces via `socket.peer` on its 'upgrade' event. Incoming
 * frames flow peer.onMessage → ws.emit('message'); outgoing
 * ws.send calls peer.send directly (no frame encoding — the peer
 * already is the framed transport on the browser side through the
 * Service Worker bridge).
 *
 * Does NOT implement the wire-protocol ws library (frame codec,
 * handshake). That's ws-socket-adapter.ts's job, used only when
 * the guest loads the real npm `ws` package from node_modules.
 * This is the drop-in replacement for code that just wants the
 * public surface.
 */

import { EventEmitter } from './events.js';

interface BridgePeer {
  send: (data: string | Uint8Array) => void;
  close: () => void;
  onMessage: (cb: (data: string | Uint8Array) => void) => void;
  onClose: (cb: () => void) => void;
}

interface UpgradeSocket {
  peer?: BridgePeer;
  write?: (data: string | Uint8Array) => boolean;
  end?: () => void;
  destroy?: (err?: Error) => void;
}

interface HttpServerLike extends EventEmitter {
  listen?: (port?: number, ...rest: unknown[]) => unknown;
}

/** Single connected client as seen by the guest's wss.on('connection') handler. */
class WebSocket extends EventEmitter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState: number = WebSocket.OPEN;
  private peer: BridgePeer;
  protocol = '';
  url = '';

  constructor(peer: BridgePeer) {
    super();
    this.peer = peer;
    peer.onMessage((data) => {
      // The ws library hands the guest a Buffer by default. Our peer
      // delivers either string or Uint8Array; coerce to Buffer when
      // available so guest code written to `Buffer.isBuffer(data)` or
      // `data.toString()` works without change.
      const payload = this.toBuffer(data);
      this.emit('message', payload);
    });
    peer.onClose(() => {
      if (this.readyState === WebSocket.CLOSED) return;
      this.readyState = WebSocket.CLOSED;
      this.emit('close');
    });
  }

  send(data: string | Uint8Array | ArrayBuffer, cb?: (err?: Error) => void): void {
    if (this.readyState !== WebSocket.OPEN) {
      if (cb) queueMicrotask(() => cb(new Error('WebSocket is not open')));
      return;
    }
    try {
      if (data instanceof ArrayBuffer) {
        this.peer.send(new Uint8Array(data));
      } else {
        this.peer.send(data as string | Uint8Array);
      }
      if (cb) queueMicrotask(() => cb());
    } catch (err) {
      if (cb) queueMicrotask(() => cb(err as Error));
    }
  }

  close(_code?: number, _reason?: string): void {
    if (this.readyState === WebSocket.CLOSED || this.readyState === WebSocket.CLOSING) return;
    this.readyState = WebSocket.CLOSING;
    try { this.peer.close(); } catch { /* already torn down */ }
  }

  terminate(): void { this.close(); }
  ping(_data?: unknown, _mask?: boolean, _cb?: (err?: Error) => void): void { /* no-op: bridge doesn't need keepalives */ }
  pong(_data?: unknown, _mask?: boolean, _cb?: (err?: Error) => void): void {}

  private toBuffer(data: string | Uint8Array): Uint8Array | string {
    if (typeof data === 'string') {
      // Mirror `ws`'s default: message events deliver Buffer for binary,
      // string for text. We pass text through as string so consumers
      // calling .toString() still work.
      return data;
    }
    const B = (globalThis as { Buffer?: { from(b: Uint8Array): Uint8Array } }).Buffer;
    return B ? B.from(data) : data;
  }
}

class WebSocketServer extends EventEmitter {
  readonly options: Record<string, unknown>;
  readonly clients = new Set<WebSocket>();
  private detach: (() => void) | null = null;

  constructor(opts: { server?: HttpServerLike; port?: number; host?: string; path?: string; noServer?: boolean } = {}) {
    super();
    this.options = opts as Record<string, unknown>;

    if (opts.noServer) return; // caller will invoke handleUpgrade manually

    if (opts.server) {
      this.attachTo(opts.server);
      return;
    }
    if (typeof opts.port === 'number') {
      // When the caller passes `port` directly, ws normally creates
      // its own http.Server. We defer that to the runtime's http
      // module — but the guest-facing server here must already be
      // wired, so we surface an error pointing at the fix.
      throw new Error(
        "ws WebSocketServer: passing `port` without `server` isn't yet " +
        'supported. Create an http.Server + listen() and pass it as ' +
        '`new WebSocketServer({ server })`.',
      );
    }
  }

  /** Hook into the http.Server's 'upgrade' event. */
  private attachTo(server: HttpServerLike): void {
    // EventEmitter.on signature is `(…args: unknown[]) => void`, so
    // the 'upgrade' handler's socket arg arrives typed as unknown.
    // Narrow at the boundary rather than trying to constrain the
    // base EventEmitter type.
    const onUpgrade = (...args: unknown[]) => {
      const req = args[0];
      const socket = args[1] as UpgradeSocket | undefined;
      const peer = socket?.peer;
      if (!peer) return; // not a bridge-backed upgrade
      const ws = new WebSocket(peer);
      this.clients.add(ws);
      ws.once?.('close', () => this.clients.delete(ws));
      this.emit('connection', ws, req);
    };
    server.on('upgrade', onUpgrade);
    this.detach = () => {
      server.off?.('upgrade', onUpgrade);
    };
  }

  /** Manual upgrade entry — used by some frameworks that own the http layer. */
  handleUpgrade(req: unknown, socket: UpgradeSocket, _head: Uint8Array, cb: (ws: WebSocket) => void): void {
    const peer = socket.peer;
    if (!peer) throw new Error('ws handleUpgrade: socket has no bridge peer');
    const ws = new WebSocket(peer);
    this.clients.add(ws);
    ws.once?.('close', () => this.clients.delete(ws));
    cb(ws);
    void req;
  }

  close(cb?: () => void): void {
    this.detach?.();
    this.detach = null;
    for (const c of this.clients) c.close();
    this.clients.clear();
    if (cb) queueMicrotask(cb);
  }

  address(): { port: number; family: string; address: string } {
    return { port: (this.options.port as number) ?? 0, family: 'IPv4', address: '127.0.0.1' };
  }
}

export function createWsModule(): Record<string, unknown> {
  // Both default export and named exports are wired, so all import
  // styles work:
  //   const WebSocket = require('ws')            // default export
  //   const { WebSocketServer } = require('ws')  // named
  //   const ws = require('ws'); new ws.Server()  // legacy alias
  const mod = {
    WebSocket,
    WebSocketServer,
    Server: WebSocketServer, // legacy alias some libs still use
    createWebSocketStream: () => {
      throw new Error('ws.createWebSocketStream not implemented in container');
    },
  } as Record<string, unknown>;
  mod.default = WebSocket;
  return mod;
}

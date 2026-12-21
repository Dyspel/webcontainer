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
import { getNetworkBridge } from './http.js';
import type { HandleTracker } from '../node-runtime.js';

interface BridgePeer {
  send: (data: string | Uint8Array) => void;
  close: () => void;
  onMessage: (cb: (data: string | Uint8Array) => void) => void;
  onClose: (cb: () => void) => void;
}

/** Each WebSocket instance pins a handle on its OWNING runtime's
 * HandleTracker so the runtime doesn't auto-exit during the 250 ms
 * grace window after a guest's script body finishes registering
 * listeners. Without this pin, the spawned-process common pattern
 *     const ws = new WebSocket('ws://...:5173/');
 *     ws.on('message', (m) => { ... });   // body returns here
 * loses every frame after the first one (received before the grace
 * timer fires). Held until 'close', matching http.Server's behavior
 * for inbound connections.
 *
 * The tracker is captured per-runtime by createWsModule() and woven
 * into a runtime-scoped WebSocket subclass — so two NodeRuntimes in
 * the same JS realm don't race a single module-level tracker ref. */

interface UpgradeSocket {
  peer?: BridgePeer;
  write?: (data: string | Uint8Array) => boolean;
  end?: () => void;
  destroy?: (err?: Error) => void;
}

interface HttpServerLike extends EventEmitter {
  listen?: (port?: number, ...rest: unknown[]) => unknown;
}

/** Single connected client as seen by the guest's wss.on('connection') handler.
 *
 *  Dual-mode constructor:
 *    - server-side: `new WebSocket(peer)` — wraps a BridgePeer that
 *      our http.ts upgrade dispatcher already paired with the
 *      server. This is what WebSocketServer's connection event
 *      hands to the guest.
 *    - client-side: `new WebSocket(url, protocols?)` — Vite HMR
 *      clients (and any other in-container caller of `new WebSocket
 *      ('ws://localhost:PORT/...')`) use this. Routes through
 *      NetworkBridge.dispatchUpgrade against the in-container
 *      WebSocketServer registered for that port. Without this,
 *      Vite's HMR pipeline can't be observed from another spawn
 *      inside the same container.
 *
 *  External hosts (anything not 127.0.0.1/localhost) emit a
 *  deferred 'error' — same shape as tls.connect's no-relay path.
 */
class WebSocket extends EventEmitter {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState: number = WebSocket.CONNECTING;
  private peer: BridgePeer | null = null;
  private handle: { __kind: string; __wcOnExit?: () => void } | null = null;
  /** Per-instance tracker ref. Set by the runtime-bound subclass that
   * createWsModule() returns. Tests construct WebSocket directly with
   * no tracker; that's fine — no handle pinning, no runtime to keep
   * alive. */
  protected boundTracker: HandleTracker | null = null;
  protocol = '';
  url = '';

  constructor(target: BridgePeer | string, protocols?: string | string[], tracker?: HandleTracker | null) {
    super();
    if (tracker) this.boundTracker = tracker;
    if (typeof target === 'string') {
      this.connectFromUrl(target, protocols);
    } else {
      this.attachPeer(target);
    }
  }

  private pinHandle(): void {
    if (this.handle || !this.boundTracker) return;
    // forceExit calls __wcOnExit: a socket closes when its process exits, as
    // in Node, so the server stops sending to a process that is gone.
    this.handle = { __kind: 'ws-conn', __wcOnExit: () => this.close() };
    this.boundTracker.addHandle(this.handle);
  }

  private releaseHandle(): void {
    if (!this.handle || !this.boundTracker) return;
    this.boundTracker.removeHandle(this.handle);
    this.handle = null;
  }

  private attachPeer(peer: BridgePeer): void {
    this.peer = peer;
    this.readyState = WebSocket.OPEN;
    this.pinHandle();
    // The other end may be another process: its send() calls our
    // onMessage synchronously, inside its own stack. Deliver later instead,
    // as a socket read in Node does, so this process's handlers neither run
    // inside the sender's code nor throw into it (a client's process.exit()
    // in a message handler surfaced as an error in Vite's ws Sender, once
    // per broadcast). Order is kept: one queue, drained in sequence.
    peer.onMessage((data) => {
      // The ws library hands the guest a Buffer by default. Our peer
      // delivers either string or Uint8Array; coerce to Buffer when
      // available so guest code written to `Buffer.isBuffer(data)` or
      // `data.toString()` works without change.
      const payload = this.toBuffer(data);
      this.deliver(() => { if (this.readyState !== WebSocket.CLOSED) this.emit('message', payload); });
    });
    peer.onClose(() => {
      this.deliver(() => {
        if (this.readyState === WebSocket.CLOSED) return;
        this.readyState = WebSocket.CLOSED;
        this.releaseHandle();
        this.emit('close');
      });
    });
  }

  private deliver(fn: () => void): void {
    queueMicrotask(() => {
      try { fn(); } catch (err) {
        // process.exit() unwinds with ProcessExitError: the process is done.
        if ((err as Error | undefined)?.name === 'ProcessExitError') return;
        throw err;
      }
    });
  }

  private connectFromUrl(url: string, protocols?: string | string[]): void {
    this.url = url;
    if (typeof protocols === 'string') this.protocol = protocols;
    else if (Array.isArray(protocols) && protocols.length > 0) this.protocol = protocols[0];

    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch (e) {
      queueMicrotask(() => {
        try {
          this.readyState = WebSocket.CLOSED;
          this.emit('error', new Error(`Invalid WebSocket URL: ${url}`));
          this.emit('close');
        } catch (err) {
          if ((err as Error | undefined)?.name !== 'ProcessExitError') throw err;
        }
      });
      return;
    }

    const isLocal = parsed.hostname === '127.0.0.1'
      || parsed.hostname === 'localhost'
      || parsed.hostname === '0.0.0.0'
      || parsed.hostname === '::1';
    if (!isLocal) {
      queueMicrotask(() => {
        try {
          this.readyState = WebSocket.CLOSED;
          this.emit('error', Object.assign(
            new Error(`WebSocket: external host '${parsed.hostname}' not reachable. ` +
              'Configure a host-side ws relay (similar to WC_TLS_RELAY_URL) for outbound WS.'),
            { code: 'EPROTONOSUPPORT' },
          ));
          this.emit('close');
        } catch (err) {
          if ((err as Error | undefined)?.name !== 'ProcessExitError') throw err;
        }
      });
      return;
    }

    const port = parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'wss:' ? 443 : 80);
    const path = parsed.pathname + (parsed.search ?? '');

    queueMicrotask(() => {
      // This container's bridge, the one its servers register on; the
      // realm's default bridge is only a fallback. With one container per
      // realm they are the same; on a Node host with several they are not,
      // and a client found no upgrade handler for a server it could reach
      // over HTTP.
      const bridge = this.boundTracker?.getBridge?.() ?? getNetworkBridge();
      const headers: Record<string, string> = {
        host: `${parsed.hostname}:${port}`,
        upgrade: 'websocket',
        connection: 'Upgrade',
        'sec-websocket-version': '13',
      };
      if (this.protocol) headers['sec-websocket-protocol'] = this.protocol;
      const id = `wsclient-${Math.random().toString(36).slice(2)}`;
      const reqShape = {
        id,
        port,
        path,
        method: 'GET',
        headers,
        body: undefined,
      } as unknown as Parameters<typeof bridge.dispatchUpgrade>[0];
      const peer = bridge.dispatchUpgrade(reqShape);
      if (!peer) {
        try {
          this.readyState = WebSocket.CLOSED;
          this.emit('error', Object.assign(
            new Error(`WebSocket: no upgrade handler registered for ${parsed.hostname}:${port}`),
            { code: 'ECONNREFUSED' },
          ));
          this.emit('close');
        } catch (err) {
          if ((err as Error | undefined)?.name !== 'ProcessExitError') throw err;
        }
        return;
      }
      this.attachPeer(peer);
      try {
        this.emit('open');
      } catch (err) {
        if ((err as Error | undefined)?.name !== 'ProcessExitError') throw err;
      }
    });
  }

  send(data: string | Uint8Array | ArrayBuffer, cb?: (err?: Error) => void): void {
    if (this.readyState !== WebSocket.OPEN || !this.peer) {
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
    this.releaseHandle();
    try { this.peer?.close(); } catch { /* already torn down */ }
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
      const ws = this.makeConnection(peer);
      this.clients.add(ws);
      ws.once?.('close', () => this.clients.delete(ws));
      this.emit('connection', ws, req);
    };
    server.on('upgrade', onUpgrade);
    this.detach = () => {
      server.off?.('upgrade', onUpgrade);
    };
  }

  /** Hook for runtime-bound subclasses to inject their own WebSocket
   * constructor (so connection-event WebSocket wrappers pin the
   * server's runtime via HandleTracker). Default uses the base class. */
  protected makeConnection(peer: BridgePeer): WebSocket {
    return new WebSocket(peer);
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

export function createWsModule(tracker?: HandleTracker): Record<string, unknown> {
  // Each NodeRuntime instance gets a runtime-scoped WebSocket subclass
  // that captures THAT runtime's HandleTracker in its closure, so two
  // sibling runtimes in the same JS realm don't race a shared
  // module-level ref. Without this, a spawned guest's WebSocket could
  // pin a handle on the wrong runtime — keeping the wrong process
  // alive while ours exits silently after frame 1.
  const t = tracker ?? null;
  class RuntimeWebSocket extends WebSocket {
    constructor(target: BridgePeer | string, protocols?: string | string[]) {
      super(target, protocols, t);
    }
  }
  // Same for WebSocketServer — its connection-event WebSocket
  // wrappers should also pin the server's runtime.
  class RuntimeWebSocketServer extends WebSocketServer {
    protected override makeConnection(peer: BridgePeer): WebSocket {
      return new RuntimeWebSocket(peer);
    }
    override handleUpgrade(req: unknown, socket: UpgradeSocket, head: Uint8Array, cb: (ws: WebSocket) => void): void {
      const peer = socket.peer;
      if (!peer) throw new Error('ws handleUpgrade: socket has no bridge peer');
      const ws = new RuntimeWebSocket(peer);
      (this.clients as Set<WebSocket>).add(ws);
      ws.once?.('close', () => (this.clients as Set<WebSocket>).delete(ws));
      cb(ws);
      void req;
      void head;
    }
  }

  // As in the ws package, the module IS the WebSocket class, with the rest
  // hung on it, so every import style works:
  //   const WebSocket = require('ws'); new WebSocket(url)
  //   const { WebSocket, WebSocketServer } = require('ws')
  //   new (require('ws').Server)(opts)                 // legacy alias
  // A plain object here made `new (require('ws'))(url)` throw "is not a
  // constructor".
  const mod = RuntimeWebSocket as unknown as Record<string, unknown>;
  mod.WebSocket = RuntimeWebSocket;
  mod.WebSocketServer = RuntimeWebSocketServer;
  mod.Server = RuntimeWebSocketServer;
  mod.createWebSocketStream = () => {
    throw new Error('ws.createWebSocketStream not implemented in container');
  };
  mod.default = RuntimeWebSocket;
  return mod;
}

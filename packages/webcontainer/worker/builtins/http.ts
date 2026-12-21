/**
 * Node.js `http` built-in polyfill — real, working implementation.
 *
 * This provides `http.createServer()` that actually serves requests.
 * Servers are registered with a shared `networkBridge` singleton; when
 * external code (the Service Worker bridge) receives an incoming fetch,
 * it dispatches it through the bridge to the matching server.
 *
 * The implementation is synchronous on the request path: a fetch comes
 * in, the handler runs, `res.end()` resolves the bridge's promise, and
 * the bridge sends the response back. No polling loops are used.
 *
 * Limitations compared to real Node `http`:
 * - No streaming request bodies — the full body is buffered before the
 *   handler sees it
 * - No HTTP keep-alive semantics (each fetch is independent)
 * - Trailers, upgrade, and CONNECT are not supported
 * - `request` / `get` (outgoing HTTP) fall through to the global `fetch`
 */

import { EventEmitter } from './events.js';
import { createSocketFile, removeSocketFile } from './socket-files.js';
import type { HandleTracker } from '../node-runtime.js';
import { WsSocketAdapter } from './ws-socket-adapter.js';
import { stringToBytes, wrapAsBuffer } from './buffer.js';
import { nodeError, validateHeaderName, validateHeaderValue } from './node-surface.js';
import { Stream } from './stream.js';
import { chunkDecoder } from './string-decoder.js';
import { bindToCurrentGuest } from '../host-realm.js';
import { pickEphemeralPort } from './ephemeral-port.js';
import { Socket as NetSocket } from './net.js';
import { renderTraceOn } from '../render-trace.js';

/**
 * The socket a server-side request arrived on: a net.Socket, as in Node.
 * Requests cross the bridge whole, so it carries no bytes; what is written to
 * it is dropped. Destroying it aborts the request.
 */
function makeServerSocket(localPort: number): NetSocket {
  const socket = new NetSocket({ allowHalfOpen: true });
  socket.localAddress = '127.0.0.1';
  socket.localPort = localPort;
  socket.remoteAddress = '127.0.0.1';
  socket.remotePort = pickEphemeralPort([]);
  socket.remoteFamily = 'IPv4';
  socket.opened({ send: (_bytes, done) => done(), end: () => {}, destroy: () => {} });
  return socket;
}

/**
 * The connected socket a ClientRequest reports. Requests cross the bridge
 * whole, so it carries no bytes; it exists for the code that waits for the
 * request's 'socket' event or reads `req.socket`.
 */
function makeClientSocket(remotePort: number, onDestroy: (err?: Error) => void) {
  const sock = Object.assign(new EventEmitter(), {
    pending: false,
    connecting: false,
    readable: true,
    writable: true,
    destroyed: false,
    remoteAddress: '127.0.0.1',
    remoteFamily: 'IPv4',
    remotePort,
    localAddress: '127.0.0.1',
    localPort: 0,
    setTimeout(_ms: number, cb?: () => void) { if (cb) sock.once('timeout', cb); return sock; },
    setNoDelay() { return sock; },
    setKeepAlive() { return sock; },
    ref() { return sock; },
    unref() { return sock; },
    address: () => ({ address: '127.0.0.1', family: 'IPv4', port: 0 }),
    destroy: (err?: Error) => { sock.destroyed = true; onDestroy(err); return sock; },
    end: () => sock,
  });
  return sock;
}
type ClientSocket = ReturnType<typeof makeClientSocket>;

/**
 * Public surface of a ClientRequest. Typed as an EventEmitter so
 * emitted declarations don't leak private members of the class.
 */
export interface ClientRequestLike extends EventEmitter {
  url: string;
  method: string;
  headers: Record<string, string>;
  setHeader(name: string, value: string | number | readonly string[]): ClientRequestLike;
  getHeader(name: string): string | number | readonly string[] | undefined;
  write(chunk: string | Uint8Array, encoding?: string | (() => void) | null, cb?: () => void): boolean;
  end(chunk?: string | Uint8Array | (() => void) | null, encoding?: string | (() => void) | null, cb?: () => void): ClientRequestLike;
  setTimeout(ms: number, cb?: () => void): ClientRequestLike;
  abort(): void;
  destroy(err?: Error): ClientRequestLike;
}

/**
 * Shape of a request entering the runtime from external code.
 * Matches what the Service Worker bridge forwards.
 */
export interface IncomingHttpRequest {
  id: number;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: Uint8Array;
  port: number;
}

/**
 * Shape of an outgoing response the bridge sends back.
 */
export interface OutgoingHttpResponse {
  id: number;
  status: number;
  statusText?: string;
  /** Lowercase names; several values of one header are joined with ", ". */
  headers: Record<string, string>;
  /**
   * The `Set-Cookie` values one by one. Cookies contain commas (`Expires`),
   * so the joined form in `headers` cannot be taken apart again.
   */
  setCookie?: string[];
  body: Uint8Array;
  /** The server destroyed the connection before it answered. */
  aborted?: true;
}

/**
 * Handler registered for a port. Called when a request arrives.
 * Returns a promise that resolves with the response once `res.end()` is called.
 */
type PortHandler = (req: IncomingHttpRequest) => Promise<OutgoingHttpResponse>;

/**
 * Shared singleton that maps listening port → handler. The Service Worker
 * bridge (src/network-bridge.ts) calls `dispatch()` when it receives a fetch.
 *
 * This lives on `globalThis` so that code loaded into the Node runtime
 * (which has its own eval scope) can find the same bridge instance that
 * the main thread's SW listener is using.
 */
/** Handler that receives an HTTP upgrade request (Connection: upgrade + Upgrade header). */
export type UpgradeHandler = (
  req: IncomingHttpRequest,
  peer: { send: (data: string | Uint8Array) => void; close: () => void; onMessage: (cb: (data: string | Uint8Array) => void) => void; onClose: (cb: () => void) => void }
) => void;

export class NetworkBridge {
  // Identity tag — set once at construction. Used by WC_DEBUG_LISTEN
  // to detect when a forked runtime creates its own bridge instance
  // separately from the page-realm singleton (which causes registers
  // in the child to be invisible to the page that polls ports()).
  readonly id = `bridge-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  private handlers = new Map<number, PortHandler>();
  private upgradeHandlers = new Map<number, UpgradeHandler>();
  private listeners = new Set<(port: number) => void>();
  private closeListeners = new Set<(port: number) => void>();
  /*
   * Unix socket paths an HTTP server listens on, each backed by an internal
   * port. Such a port is not a port the guest opened, so registering it
   * stays silent: no 'port' / server-ready event reaches the host.
   */
  private socketPaths = new Map<string, number>();
  private silentPorts = new Set<number>();

  /**
   * Register a server handler for a port.
   * Returns true if the port was free, false if already taken.
   */
  register(port: number, handler: PortHandler, opts: { socketPath?: string } = {}): boolean {
    if (this.handlers.has(port)) return false;
    if (opts.socketPath !== undefined && this.socketPaths.has(opts.socketPath)) return false;
    // Requests arrive from the host; run them as code of the listening guest.
    this.handlers.set(port, bindToCurrentGuest(handler));
    if (opts.socketPath !== undefined) {
      this.socketPaths.set(opts.socketPath, port);
      this.silentPorts.add(port);
      return true;
    }
    for (const listener of this.listeners) listener(port);
    return true;
  }

  /** The internal port an HTTP server listening on `path` is reachable at. */
  portForSocketPath(path: string): number | undefined {
    return this.socketPaths.get(path);
  }

  /** Register an upgrade handler (for WebSocket) on the same port. */
  registerUpgrade(port: number, handler: UpgradeHandler): void {
    this.upgradeHandlers.set(port, bindToCurrentGuest(handler));
  }

  /** Unregister the handler for a port. */
  unregister(port: number): void {
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1') {
      try { proc.stderr?.write(`[wc-listen] bridge.unregister(${port}) (bridge=${this.id}, had=${this.handlers.has(port)})\n`); } catch { /* ignore */ }
    }
    const had = this.handlers.delete(port);
    this.upgradeHandlers.delete(port);
    if (this.silentPorts.delete(port)) {
      for (const [path, p] of this.socketPaths) if (p === port) this.socketPaths.delete(path);
      return;
    }
    if (had) for (const listener of this.closeListeners) listener(port);
  }

  /** Clear all bridge state. */
  resetWithLog(reason: string): void {
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1') {
      try { proc.stderr?.write(`[wc-listen] bridge.reset (bridge=${this.id}, reason=${reason}, had_ports=[${this.ports().join(',')}])\n`); } catch { /* ignore */ }
    }
    this.handlers.clear();
    this.upgradeHandlers.clear();
    this.socketPaths.clear();
    this.silentPorts.clear();
    this.listeners.clear();
    this.closeListeners.clear();
  }

  /** Check if a port has an active handler. */
  has(port: number): boolean {
    return this.handlers.has(port);
  }

  /** List all ports with active handlers. */
  ports(): number[] {
    return Array.from(this.handlers.keys());
  }

  /**
   * Dispatch an incoming request to the handler for its port.
   * Returns a promise with the response, or a 502 if no handler exists.
   */
  async dispatch(req: IncomingHttpRequest): Promise<OutgoingHttpResponse> {
    const handler = this.handlers.get(req.port);
    // Unconditional dispatch-entry trace — gates inside the portHandler
    // (renderDebug) sometimes elide handler-invoke logs even when an
    // upstream trace array is initialised, so this is the ground-truth
    // record that the bridge actually saw the request.
    try {
      const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
      if (Array.isArray(log)) {
        log.push(`[wc-render] bridge-dispatch ENTRY port=${req.port} id=${req.id} ${req.method} ${req.url} hasHandler=${!!handler}`);
      }
    } catch { /* ignore */ }
    if (!handler) {
      return {
        id: req.id,
        status: 502,
        statusText: 'Bad Gateway',
        headers: { 'content-type': 'text/plain' },
        body: new TextEncoder().encode(`No server listening on port ${req.port}`),
      };
    }
    // Browsers forbid JS (including the Service Worker) from reading
    // the `Host` request header, so it never makes it through the
    // SW → bridge hand-off. Guest servers that gate on the host
    // header fail closed: Vite's `allowedHosts` check reads
    // `req.headers.host`, sees `undefined`, and responds:
    //   "Blocked request. This host (undefined) is not allowed."
    // Synthesize a sensible `host: localhost:<port>` if none was
    // forwarded — matches what Node's http.createServer receives
    // from a local client.
    if (!req.headers) req.headers = {};
    if (!req.headers.host && !req.headers.Host) {
      req.headers.host = `localhost:${req.port}`;
    }
    try {
      const resp = await handler(req);
      try {
        const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
        if (Array.isArray(log)) {
          const bodyLen = resp.body instanceof Uint8Array ? resp.body.length : 0;
          log.push(`[wc-render] bridge-dispatch EXIT port=${req.port} id=${req.id} status=${resp.status} bodyLen=${bodyLen}`);
        }
      } catch { /* ignore */ }
      return resp;
    } catch (err) {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      try {
        const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
        if (Array.isArray(log)) {
          log.push(`[wc-render] bridge-dispatch CATCH port=${req.port} id=${req.id} err=${msg.slice(0, 400)}`);
        }
      } catch { /* ignore */ }
      return {
        id: req.id,
        status: 500,
        statusText: 'Internal Server Error',
        headers: { 'content-type': 'text/plain' },
        body: new TextEncoder().encode(msg),
      };
    }
  }

  /**
   * Dispatch an upgrade request. Returns a { send, close, onMessage,
   * onClose } object representing the CLIENT end of the WS
   * connection. The server's upgrade handler (Vite's `ws`, socket.io
   * server, etc.) receives the paired peer object. Returns null if
   * no upgrade handler is registered for the port.
   */
  dispatchUpgrade(req: IncomingHttpRequest): ReturnType<typeof makePeerPair>[0] | null {
    const handler = this.upgradeHandlers.get(req.port);
    if (!handler) return null;
    if (!req.headers) req.headers = {};
    if (!req.headers.host && !req.headers.Host) {
      req.headers.host = `localhost:${req.port}`;
    }
    completeHandshakeHeaders(req.headers);
    const [clientEnd, serverEnd] = makePeerPair();
    // Fire async so the caller can `await` and attach listeners
    // before the server handler runs.
    queueMicrotask(() => {
      try { handler(req, serverEnd); } catch { /* handler errors aren't fatal */ }
    });
    return clientEnd;
  }

  /** Subscribe to port-ready events. Returns an unsubscribe function. */
  onPortReady(fn: (port: number) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  /** Subscribe to a registered port being released. Returns an unsubscribe. */
  onPortClosed(fn: (port: number) => void): () => void {
    this.closeListeners.add(fn);
    return () => { this.closeListeners.delete(fn); };
  }

  /**
   * Clear all bridge state. Called on WebContainer.teardown() so a
   * subsequent boot() in the same page (or a subsequent test in the
   * same vitest worker) starts from a clean slate. Without this,
   * stale port handlers and onPortReady listeners from the previous
   * container leak into the next one and fire spurious 'server-ready'
   * events for ports that don't actually exist.
   */
  reset(): void {
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1') {
      try { proc.stderr?.write(`[wc-listen] bridge.reset (bridge=${this.id}, had_ports=[${this.ports().join(',')}])\n`); } catch { /* ignore */ }
    }
    this.handlers.clear();
    this.upgradeHandlers.clear();
    this.socketPaths.clear();
    this.silentPorts.clear();
    this.listeners.clear();
    this.closeListeners.clear();
  }
}

/**
 * Fill in the handshake headers a real WebSocket client sends, so a server
 * that checks them (the `ws` library, which Vite bundles) completes the
 * upgrade. Callers inside the runtime send few or none of them: a preview
 * page's shim sends only `host`, and a 19-byte key from our own ws client
 * failed ws's check for 16 bytes in base64, answered with a 400.
 */
const WS_KEY = /^[+/0-9A-Za-z]{22}==$/;
function completeHandshakeHeaders(h: Record<string, string>): void {
  const has = (k: string) => Object.keys(h).some((x) => x.toLowerCase() === k);
  if (!has('upgrade')) h.upgrade = 'websocket';
  if (!has('connection')) h.connection = 'Upgrade';
  if (!has('sec-websocket-version')) h['sec-websocket-version'] = '13';
  const keyName = Object.keys(h).find((x) => x.toLowerCase() === 'sec-websocket-key');
  if (!keyName || !WS_KEY.test(h[keyName])) {
    if (keyName) delete h[keyName];
    const bytes = new Uint8Array(16);
    globalThis.crypto.getRandomValues(bytes);
    h['sec-websocket-key'] = btoa(String.fromCharCode(...bytes));
  }
}

/**
 * Build a pair of connected peers. Each peer's `send()` delivers the
 * data to the other peer's `onMessage` callback; `close()` fires the
 * other peer's `onClose`. Pure in-process, no framing / handshake.
 */
function makePeerPair() {
  type Peer = {
    send: (data: string | Uint8Array) => void;
    close: () => void;
    onMessage: (cb: (data: string | Uint8Array) => void) => void;
    onClose: (cb: () => void) => void;
  };
  let aOnMsg: ((d: string | Uint8Array) => void) | null = null;
  let bOnMsg: ((d: string | Uint8Array) => void) | null = null;
  let aOnClose: (() => void) | null = null;
  let bOnClose: (() => void) | null = null;
  let closed = false;
  const fire = (cb: (() => void) | null) => { if (cb) { try { cb(); } catch { /* swallow */ } } };
  const a: Peer = {
    send: (d) => { if (!closed && bOnMsg) bOnMsg(d); },
    close: () => { if (closed) return; closed = true; queueMicrotask(() => { fire(aOnClose); fire(bOnClose); }); },
    onMessage: (cb) => { aOnMsg = cb; },
    onClose: (cb) => { aOnClose = cb; },
  };
  const b: Peer = {
    send: (d) => { if (!closed && aOnMsg) aOnMsg(d); },
    close: a.close,
    onMessage: (cb) => { bOnMsg = cb; },
    onClose: (cb) => { bOnClose = cb; },
  };
  return [a, b] as const;
}

/**
 * Global bridge accessor. Lazily creates one so the same instance is
 * shared between the runtime's http module and any main-thread code
 * that wants to dispatch requests (Service Worker bridge).
 */
export function getNetworkBridge(): NetworkBridge {
  const g = globalThis as { __webcontainerNetworkBridge?: NetworkBridge };
  if (!g.__webcontainerNetworkBridge) {
    g.__webcontainerNetworkBridge = new NetworkBridge();
  }
  return g.__webcontainerNetworkBridge;
}

// -------------------------------------------------------------------------
//   Request / Response classes
// -------------------------------------------------------------------------

class IncomingMessage extends Stream {
  method: string;
  url: string;
  headers: Record<string, string>;
  /** Header names and values as sent, alternating, as in Node. */
  rawHeaders: string[];
  statusCode = 0;
  statusMessage = '';
  httpVersion = '1.1';
  httpVersionMajor = 1;
  httpVersionMinor = 1;
  readable = true;
  complete = false;
  destroyed = false;
  socket: { remoteAddress?: string; remotePort?: number } | null = { remoteAddress: '127.0.0.1', remotePort: 0 };
  connection = this.socket;

  /**
   * Body source — either a pre-buffered Uint8Array (server-side requests
   * where the full body is available from the NetworkBridge) or a
   * ReadableStream (client-side responses from fetch where chunks arrive
   * progressively).
   */
  private bodyBytes: Uint8Array | null;
  private bodyStream: ReadableStream<Uint8Array> | null;
  private bodyEmitted = false;
  private paused = false;
  private pendingFlush = false;

  constructor(req: IncomingHttpRequest & {
    bodyStream?: ReadableStream<Uint8Array>;
    setCookie?: string[];
  }) {
    super();
    this.method = req.method;
    try {
      this.url = new URL(req.url).pathname + new URL(req.url).search;
    } catch {
      this.url = req.url;
    }
    // Node lowercases every name in `headers` and keeps the names as sent
    // in `rawHeaders`. A request from another in-container client keeps its
    // own spelling, so `X-Forwarded-For` was unreadable as
    // `req.headers['x-forwarded-for']`, which is how servers look it up.
    const headers: Record<string, string> = {};
    const rawHeaders: string[] = [];
    for (const [name, value] of Object.entries(req.headers ?? {})) {
      const key = name.toLowerCase();
      if (key === 'set-cookie') {
        // Always an array in Node, the one header that is.
        const cookies = req.setCookie ?? [String(value)];
        for (const cookie of cookies) rawHeaders.push(name, cookie);
        (headers as Record<string, unknown>)[key] = cookies;
        continue;
      }
      rawHeaders.push(name, String(value));
      headers[key] = key in headers ? `${headers[key]}, ${value}` : String(value);
    }
    this.headers = headers;
    this.rawHeaders = rawHeaders;
    this.bodyStream = req.bodyStream ?? null;
    this.bodyBytes = this.bodyStream ? null : (req.body ?? new Uint8Array(0));
  }

  private decoder: ((bytes: Uint8Array | null) => string) | null = null;

  /** 'data' gives strings from here on; a character split over two chunks arrives whole. */
  setEncoding(encoding?: string): this {
    this.decoder = chunkDecoder(encoding || 'utf8');
    return this;
  }

  /** Emit a chunk of the body; null marks its end. */
  private emitChunk(bytes: Uint8Array | null): void {
    if (this.decoder) {
      const text = this.decoder(bytes);
      if (text) this.emit('data', text);
    } else if (bytes) this.emit('data', wrapAsBuffer(bytes));
  }

  // Expose the body via the Readable-ish interface most frameworks use:
  // `req.on('data', ...)` followed by `req.on('end', ...)`.
  override on(event: string, listener: (...args: unknown[]) => void): this {
    super.on(event, listener);
    // Node semantics: attaching a 'data' listener switches the stream to
    // flowing mode; attaching an 'end' listener does NOT. Next.js's dev
    // pipeline registers passive 'end' listeners (request tracking)
    // before the API handler runs — if that started the flow, the body
    // was fully drained by the time raw-body attached its listeners,
    // and its promise never settled (503 idle-bailout on every
    // /api/* request; before the idle guard, an infinite hang).
    if (event === 'data' && !this.bodyEmitted) {
      this.bodyEmitted = true;
      if (this.bodyStream) {
        // Progressive streaming mode — read chunks as they arrive
        this.streamBody(this.bodyStream);
      } else {
        // Buffered mode — emit the full body in one go (deferred while paused)
        this.flushBuffered();
      }
    }
    return this;
  }

  /**
   * Node Readable flow-control: pause() stops 'data' emission until
   * resume(). @sveltejs/kit's POST-body handling (getRequest -> Node
   * stream) calls req.pause(); without it, `req.pause is not a function`
   * crashed form actions. Next.js never calls pause(), so its (delicate)
   * body-flow path is unaffected — paused stays false there.
   */
  pause(): this {
    this.paused = true;
    return this;
  }

  /**
   * Readable#destroy: no more 'data' or 'end'; 'error' if given one, then
   * 'close'. httpxy destroys each proxied response once it has been
   * relayed, and threw "proxyRes.destroy is not a function" on every one.
   */
  destroy(err?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.readable = false;
    void this.bodyReader?.cancel().catch(() => { /* already finished */ });
    queueMicrotask(() => {
      if (err) this.emit('error', err);
      this.emit('close');
    });
    return this;
  }

  private bodyReader: ReadableStreamDefaultReader<Uint8Array> | null = null;

  private flushBuffered(): void {
    queueMicrotask(() => {
      if (this.destroyed) return;
      if (this.paused) { this.pendingFlush = true; return; }
      if (this.bodyBytes && this.bodyBytes.length > 0) {
        // Buffer, not raw Uint8Array: Node emits Buffers here, and the
        // near-universal `body += chunk` idiom relies on Buffer's utf8
        // toString(). A bare Uint8Array stringifies to comma-separated
        // byte values ("80,52,65,…"), silently corrupting every consumer
        // that concatenates chunks — the same class of bug as the
        // fs.readFileSync Buffer fix (real_roadmap Phase 0.1).
        this.emitChunk(this.bodyBytes);
      }
      this.emitChunk(null);
      this.complete = true;
      this.readable = false;
      this.emit('end');
    });
  }

  resume(): this {
    this.paused = false;
    // Flush a body deferred by a prior pause(), or start the flow if it
    // hasn't begun yet.
    if (this.pendingFlush) {
      this.pendingFlush = false;
      this.flushBuffered();
    } else if (!this.bodyEmitted) {
      this.on('data', () => {});
    }
    return this;
  }

  /**
   * Readable#pipe: write each chunk to `dest`, pause while `dest.write()`
   * returns false until it emits 'drain', and end `dest` when the body ends
   * (unless `{ end: false }`). Proxies are built on this: httpxy and
   * http-proxy do `req.pipe(proxyReq)` and `proxyRes.pipe(res)`, and nitro's
   * dev server proxies every request to its worker that way. Without it the
   * request failed with "req.pipe is not a function".
   */
  pipe<T extends { write(chunk: unknown): unknown; end(): unknown; once?(ev: string, fn: () => void): unknown; emit?(ev: string, ...a: unknown[]): unknown }>(dest: T, opts?: { end?: boolean }): T {
    const onData = (chunk: unknown) => {
      if (dest.write(chunk) === false && typeof dest.once === 'function') {
        this.pause();
        dest.once('drain', () => this.resume());
      }
    };
    const onEnd = () => {
      this.off('data', onData);
      if (opts?.end !== false) dest.end();
    };
    (this.pipes ??= []).push({ dest, onData, onEnd });
    this.once('end', onEnd);
    try { dest.emit?.('pipe', this); } catch { /* listener errors stay with dest */ }
    this.on('data', onData);
    return dest;
  }

  unpipe(dest?: unknown): this {
    for (const p of [...(this.pipes ?? [])]) {
      if (dest !== undefined && p.dest !== dest) continue;
      this.off('data', p.onData);
      this.off('end', p.onEnd);
      try { (p.dest as { emit?(ev: string, ...a: unknown[]): unknown }).emit?.('unpipe', this); } catch { /* ignore */ }
      this.pipes = (this.pipes ?? []).filter((q) => q !== p);
    }
    return this;
  }

  private pipes?: { dest: unknown; onData: (chunk: unknown) => void; onEnd: () => void }[];

  /** `for await (const chunk of req)` — Readable's async iterator. */
  [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    const queue: Uint8Array[] = [];
    let ended = false;
    let failure: unknown = null;
    let wake: (() => void) | null = null;
    const notify = () => { const w = wake; wake = null; w?.(); };
    this.on('data', (c: unknown) => { queue.push(c as Uint8Array); notify(); });
    this.once('end', () => { ended = true; notify(); });
    this.once('error', (e: unknown) => { failure = e; notify(); });
    return {
      next: async (): Promise<IteratorResult<Uint8Array>> => {
        for (;;) {
          if (queue.length > 0) return { value: queue.shift()!, done: false };
          if (failure) throw failure;
          if (ended) return { value: undefined, done: true };
          await new Promise<void>((r) => { wake = r; });
        }
      },
      return: async (): Promise<IteratorResult<Uint8Array>> => { ended = true; return { value: undefined, done: true }; },
    };
  }

  /**
   * Read chunks from a ReadableStream and emit 'data' events as they
   * arrive. This gives callers real-time streaming: for an API response
   * that takes 30 seconds, tokens appear as they're generated instead
   * of all at once at the end.
   */
  private async streamBody(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    this.bodyReader = reader;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done || this.destroyed) break;
        if (value && value.length > 0) {
          // Buffer for the same reason as flushBuffered() above.
          this.emitChunk(value);
        }
      }
      if (!this.destroyed) this.emitChunk(null);
    } catch (err) {
      if (!this.destroyed) this.emit('error', err);
    } finally {
      reader.releaseLock();
      this.bodyReader = null;
      if (!this.destroyed) {
        this.complete = true;
        this.readable = false;
        this.emit('end');
      }
    }
  }
}

const STATUS_CODES: Record<number, string> = {
  100: 'Continue', 101: 'Switching Protocols', 102: 'Processing', 103: 'Early Hints',
  200: 'OK', 201: 'Created', 202: 'Accepted', 203: 'Non-Authoritative Information', 204: 'No Content',
  205: 'Reset Content', 206: 'Partial Content', 207: 'Multi-Status', 208: 'Already Reported', 226: 'IM Used',
  300: 'Multiple Choices', 301: 'Moved Permanently', 302: 'Found', 303: 'See Other', 304: 'Not Modified',
  305: 'Use Proxy', 307: 'Temporary Redirect', 308: 'Permanent Redirect',
  400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden', 404: 'Not Found',
  405: 'Method Not Allowed', 406: 'Not Acceptable', 407: 'Proxy Authentication Required', 408: 'Request Timeout',
  409: 'Conflict', 410: 'Gone', 411: 'Length Required', 412: 'Precondition Failed', 413: 'Payload Too Large',
  414: 'URI Too Long', 415: 'Unsupported Media Type', 416: 'Range Not Satisfiable', 417: 'Expectation Failed',
  418: "I'm a Teapot", 421: 'Misdirected Request', 422: 'Unprocessable Entity', 423: 'Locked',
  424: 'Failed Dependency', 425: 'Too Early', 426: 'Upgrade Required', 428: 'Precondition Required',
  429: 'Too Many Requests', 431: 'Request Header Fields Too Large', 451: 'Unavailable For Legal Reasons',
  500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway', 503: 'Service Unavailable',
  504: 'Gateway Timeout', 505: 'HTTP Version Not Supported', 506: 'Variant Also Negotiates',
  507: 'Insufficient Storage', 508: 'Loop Detected', 509: 'Bandwidth Limit Exceeded', 510: 'Not Extended',
  511: 'Network Authentication Required',
};

export type HeaderValue = string | number | readonly string[];

/** What `http.request()` takes besides a URL. */
export interface RequestOptions {
  method?: string;
  headers?: Record<string, HeaderValue> | unknown[];
  hostname?: string;
  host?: string;
  port?: number | string | null;
  path?: string;
  protocol?: string;
  socketPath?: string;
  auth?: string;
  timeout?: number;
  signal?: AbortSignal;
}

type Callback = (err?: Error | null) => void;

/** Run `fn` after the current code, as Node does for stream callbacks. */
function later(fn: () => void): void {
  queueMicrotask(() => {
    // A callback may call process.exit(), which unwinds by throwing.
    try { fn(); } catch (e) { if ((e as Error | undefined)?.name !== 'ProcessExitError') throw e; }
  });
}

/**
 * What a server's response and a client's request share: the headers and a
 * body that is collected until end() and then handed to `_deliver`.
 */
class OutgoingMessage extends Stream {
  headersSent = false;
  /** Set once the headers are sent. `compression` and others test it. */
  _header: string | null = null;
  finished = false;
  writable = true;
  writableEnded = false;
  writableFinished = false;
  destroyed = false;
  protected hasBody = true;
  private outHeaders = new Map<string, { name: string; value: HeaderValue }>();
  private chunks: Uint8Array[] = [];

  private assertNotSent(action: string): void {
    if (this.headersSent) throw nodeError(Error, 'ERR_HTTP_HEADERS_SENT', `Cannot ${action} headers after they are sent to the client`);
  }

  setHeader(name: string, value: HeaderValue): this {
    this.assertNotSent('set');
    validateHeaderName(name);
    validateHeaderValue(name, value);
    this.outHeaders.set(name.toLowerCase(), { name, value });
    return this;
  }

  setHeaders(headers: Headers | Map<string, HeaderValue>): this {
    this.assertNotSent('set');
    if (!headers || typeof headers !== 'object' || typeof (headers as Map<string, HeaderValue>).entries !== 'function' || Array.isArray(headers)) {
      throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "headers" argument must be an instance of Headers or Map.');
    }
    // Headers lists each Set-Cookie on its own.
    const cookies: string[] = [];
    for (const [name, value] of headers as Iterable<[string, HeaderValue]>) {
      if (name.toLowerCase() === 'set-cookie') cookies.push(...(Array.isArray(value) ? value : [String(value)]));
      else this.setHeader(name, value);
    }
    if (cookies.length) this.setHeader('set-cookie', cookies);
    return this;
  }

  /** Add values to a header, keeping any already set (Node 18.3+). */
  appendHeader(name: string, value: HeaderValue): this {
    this.assertNotSent('append');
    validateHeaderName(name);
    validateHeaderValue(name, value);
    const known = this.outHeaders.get(name.toLowerCase());
    if (!known) return this.setHeader(name, value);
    const list = (v: HeaderValue) => (Array.isArray(v) ? v as string[] : [String(v)]);
    known.value = [...list(known.value), ...list(value)];
    return this;
  }

  /** The value as it was set: a number stays a number, an array an array. */
  getHeader(name: string): HeaderValue | undefined {
    return this.outHeaders.get(name.toLowerCase())?.value;
  }

  getHeaders(): Record<string, HeaderValue> {
    const out = Object.create(null) as Record<string, HeaderValue>;
    for (const [key, { value }] of this.outHeaders) out[key] = value;
    return out;
  }

  getHeaderNames(): string[] { return [...this.outHeaders.keys()]; }
  getRawHeaderNames(): string[] { return [...this.outHeaders.values()].map((h) => h.name); }
  hasHeader(name: string): boolean { return this.outHeaders.has(name.toLowerCase()); }

  removeHeader(name: string): void {
    this.assertNotSent('remove');
    this.outHeaders.delete(name.toLowerCase());
  }

  /** Nothing goes out before end(), but the headers are final from here on. */
  flushHeaders(): void {
    if (!this.headersSent) this._implicitHeader();
  }

  /**
   * Node calls this when a body starts without writeHead(). `on-headers`
   * (express-session, compression) works by replacing writeHead, so a
   * response must reach it on this path too.
   */
  _implicitHeader(): void {
    throw nodeError(Error, 'ERR_METHOD_NOT_IMPLEMENTED', 'The _implicitHeader() method is not implemented');
  }

  protected markHeadersSent(firstLine: string): void {
    this.headersSent = true;
    this._header = `${firstLine}\r\n\r\n`;
  }

  private fail(err: Error, cb?: Callback | null): void {
    later(() => {
      cb?.(err);
      if (!this.destroyed) this.emit('error', err);
    });
  }

  write(chunk: string | Uint8Array, encoding?: string | Callback | null, cb?: Callback): boolean {
    if (typeof encoding === 'function') { cb = encoding; encoding = null; }
    if (chunk === null) throw nodeError(TypeError, 'ERR_STREAM_NULL_VALUES', 'May not write null values to stream');
    if (typeof chunk !== 'string' && !ArrayBuffer.isView(chunk)) {
      throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "chunk" argument must be of type string or an instance of Buffer or Uint8Array.');
    }
    if (this.finished || this.destroyed) {
      this.fail(this.destroyed
        ? nodeError(Error, 'ERR_STREAM_DESTROYED', 'Cannot call write after a stream was destroyed')
        : nodeError(Error, 'ERR_STREAM_WRITE_AFTER_END', 'write after end'), cb);
      return false;
    }
    if (!this.headersSent) this._implicitHeader();
    if (this.hasBody) {
      // A copy: the caller may reuse its buffer once `cb` has run.
      this.chunks.push(typeof chunk === 'string'
        ? stringToBytes(chunk, encoding || 'utf8')
        : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength).slice());
    }
    if (cb) { const done = cb; later(() => done()); }
    return true;
  }

  end(chunk?: string | Uint8Array | Callback | null, encoding?: string | Callback | null, cb?: Callback): this {
    if (typeof chunk === 'function') { cb = chunk; chunk = null; encoding = null; }
    else if (typeof encoding === 'function') { cb = encoding; encoding = null; }
    if (this.finished) {
      if (chunk) this.fail(nodeError(Error, 'ERR_STREAM_WRITE_AFTER_END', 'write after end'), cb);
      else if (cb && !this.writableFinished) this.once('finish', cb as () => void);
      else cb?.(nodeError(Error, 'ERR_STREAM_ALREADY_FINISHED', 'Cannot call end after a stream was finished'));
      return this;
    }
    if (chunk) this.write(chunk, encoding);
    else if (!this.headersSent) this._implicitHeader();
    if (cb) this.once('finish', cb as () => void);
    this.finished = true;
    this.writable = false;
    this.writableEnded = true;

    const body = new Uint8Array(this.chunks.reduce((n, c) => n + c.length, 0));
    let at = 0;
    for (const c of this.chunks) { body.set(c, at); at += c.length; }
    this.chunks = [];
    later(() => {
      this.writableFinished = true;
      this._beforeFinish();
      this.emit('finish');
      this._afterFinish();
    });
    this._deliver(body);
    return this;
  }

  /** Send the finished message. */
  protected _deliver(_body: Uint8Array): void { /* a bare OutgoingMessage has no receiver */ }
  protected _beforeFinish(): void { /* for subclasses */ }
  protected _afterFinish(): void { /* for subclasses */ }

  /** The headers as the bridge carries them. */
  protected wireHeaders(spelling: 'lowercase' | 'as set'): { headers: Record<string, string>; setCookie?: string[] } {
    const headers: Record<string, string> = {};
    let setCookie: string[] | undefined;
    for (const [key, { name, value }] of this.outHeaders) {
      if (key === 'set-cookie') setCookie = (Array.isArray(value) ? value : [value]).map(String);
      headers[spelling === 'lowercase' ? key : name] = Array.isArray(value) ? value.join(key === 'cookie' ? '; ' : ', ') : String(value);
    }
    return { headers, ...(setCookie && { setCookie }) };
  }

  // The body is in memory until end(), so there is nothing to hold back.
  cork(): void { /* no-op */ }
  uncork(): void { /* no-op */ }

  /** Writable only, as in Node. */
  pipe(): void {
    this.emit('error', nodeError(Error, 'ERR_STREAM_CANNOT_PIPE', 'Cannot pipe, not readable'));
  }

  destroy(err?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.writable = false;
    later(() => {
      if (err) this.emit('error', err);
      this.emit('close');
    });
    return this;
  }
}

class ServerResponse extends OutgoingMessage {
  statusCode = 200;
  statusMessage = '';
  /** The request this answers. */
  req?: IncomingMessage;
  private resolver?: (resp: OutgoingHttpResponse) => void;
  private requestId: number;

  /** `new ServerResponse(req)` as in Node; the server also passes where the response goes. */
  constructor(req: IncomingMessage | number, resolver?: (resp: OutgoingHttpResponse) => void, requestId = 0) {
    super();
    this.requestId = typeof req === 'number' ? req : requestId;
    if (typeof req === 'object' && req !== null) {
      this.req = req;
      if (req.method === 'HEAD') this.hasBody = false;
    }
    this.resolver = resolver;
  }

  override _implicitHeader(): void {
    if (!this.headersSent) this.writeHead(this.statusCode);
  }

  writeHead(
    status: number,
    reason?: string | Record<string, HeaderValue> | unknown[] | null,
    headers?: Record<string, HeaderValue> | unknown[] | null
  ): this {
    if (this.headersSent) throw nodeError(Error, 'ERR_HTTP_HEADERS_SENT', 'Cannot write headers after they are sent to the client');
    const code = Number(status) | 0;
    if (code < 100 || code > 999) throw nodeError(RangeError, 'ERR_HTTP_INVALID_STATUS_CODE', `Invalid status code: ${String(status)}`);
    if (typeof reason === 'string') this.statusMessage = reason;
    else {
      headers ??= reason;
      this.statusMessage ||= STATUS_CODES[code] ?? 'unknown';
    }
    this.statusCode = code;
    if (Array.isArray(headers)) {
      // [name, value, name, value, …] or [[name, value], …]; a repeated
      // name adds a value, and all of them replace what was set before.
      if (!Array.isArray(headers[0]) && headers.length % 2 !== 0) {
        throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', "The argument 'headers' is invalid.");
      }
      const flat = (Array.isArray(headers[0]) ? (headers as unknown[][]).flatMap(([n, v]) => [n, v]) : headers) as HeaderValue[];
      for (let i = 0; i < flat.length; i += 2) this.removeHeader(String(flat[i]));
      for (let i = 0; i < flat.length; i += 2) this.appendHeader(flat[i] as string, flat[i + 1]);
    } else if (headers) {
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
    }
    if (code === 204 || code === 304) this.hasBody = false;
    this.markHeadersSent(`HTTP/1.1 ${code} ${this.statusMessage}`);
    return this;
  }

  protected override _deliver(body: Uint8Array): void {
    this.resolver?.({
      id: this.requestId,
      status: this.statusCode,
      statusText: this.statusMessage,
      ...this.wireHeaders('lowercase'),
      body,
    });
  }

  protected override _beforeFinish(): void {
    // As Node: a finished response lets go of its socket.
    this.socket = null;
    this.connection = null;
  }

  protected override _afterFinish(): void {
    if (!this.destroyed) this.emit('close');
  }

  /** The connection this response is written to; null once it has finished. */
  socket: NetSocket | null = null;
  connection: NetSocket | null = null;

  /** Before it has finished, the client sees the connection reset. */
  override destroy(err?: Error): this {
    if (this.destroyed) return this;
    if (!this.writableFinished && !this.finished) {
      this.resolver?.({ id: this.requestId, status: 502, headers: {}, body: new Uint8Array(0), aborted: true });
      this.resolver = undefined;
    }
    return super.destroy(err);
  }
}

// -------------------------------------------------------------------------
//   Server class
// -------------------------------------------------------------------------

class Server extends EventEmitter {
  private handler: ((req: IncomingMessage, res: ServerResponse) => void) | null;
  private port: number | null = null;
  /** Set when listening on a unix socket path rather than a port. */
  private socketPath: string | null = null;
  private tracker: HandleTracker;
  private bridge: NetworkBridge;

  /**
   * Accepts BOTH the internal shape `(tracker, bridge, handler?)` and Node's
   * PUBLIC shape `new http.Server([options,] [handler])`.
   *
   * `Server` is exported from this module, and `new http.Server(handler)` is a
   * documented Node API — nitro's built output uses it (via srvx). Called that
   * way, `handler` landed in `tracker` and `bridge` stayed undefined, so
   * `listen()` threw `Cannot read properties of undefined (reading 'register')`
   * and the server never bound. Measured 2026-08-02 serving Nuxt's `.output`
   * (P18b); the same shape would break any package constructing a Server
   * directly rather than through `createServer`.
   *
   * Detection is by ARITY/shape, not by argument count: the internal call
   * always passes a tracker object exposing `addHandle`.
   */
  constructor(
    trackerOrOptionsOrHandler?: HandleTracker | Record<string, unknown> | ((req: IncomingMessage, res: ServerResponse) => void),
    bridgeOrHandler?: NetworkBridge | ((req: IncomingMessage, res: ServerResponse) => void),
    handler?: (req: IncomingMessage, res: ServerResponse) => void
  ) {
    super();
    const first = trackerOrOptionsOrHandler as HandleTracker | undefined;
    const internal = !!first && typeof first === 'object' && typeof (first as { addHandle?: unknown }).addHandle === 'function';
    if (internal) {
      this.tracker = first as HandleTracker;
      this.bridge = bridgeOrHandler as NetworkBridge;
      this.handler = handler ?? null;
    } else {
      // Node-public form: (handler) | (options, handler) | ().
      const fn = typeof trackerOrOptionsOrHandler === 'function'
        ? trackerOrOptionsOrHandler
        : (typeof bridgeOrHandler === 'function' ? bridgeOrHandler : handler);
      this.handler = (fn as ((req: IncomingMessage, res: ServerResponse) => void) | undefined) ?? null;
      this.tracker = moduleTracker;
      this.bridge = moduleBridge;
    }
  }

  /**
   * Node's `server.on('request', handler)` attaches an additional request
   * handler. If no handler was provided in the constructor, this becomes
   * the primary handler.
   */
  override on(event: string, listener: (...args: unknown[]) => void): this {
    if (event === 'request' && !this.handler) {
      this.handler = listener as (req: IncomingMessage, res: ServerResponse) => void;
    }
    super.on(event, listener);
    return this;
  }

  /**
   * Listen on a port. Signatures:
   *   listen(port)
   *   listen(port, callback)
   *   listen(port, host)
   *   listen(port, host, callback)
   *   listen(options)
   */
  listen(...args: unknown[]): this {
    let port: number;
    let cb: (() => void) | undefined;

    // PG-2 diagnostic — gated on WC_DEBUG_LISTEN so it stays silent
    // by default. Logs every listen() call shape so we can see if
    // Nitro/listhen is actually reaching us and with what args.
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1') {
      try {
        proc.stderr?.write(`[wc-listen] http.Server.listen args=${JSON.stringify(args.map((a) => typeof a === 'function' ? '<fn>' : a))}\n`);
      } catch { /* ignore */ }
    }

    // listen(path) / listen({ path }): a unix socket path, which is how
    // nitro's dev worker serves nuxt's pages. Not a port the guest opened:
    // it gets an internal port that only http.request({ socketPath }) dials.
    let socketPath: string | undefined;
    if (typeof args[0] === 'string' && !/^\s*\d+\s*$/.test(args[0])) socketPath = args[0];
    else if (typeof args[0] === 'object' && args[0] !== null
      && typeof (args[0] as { path?: unknown }).path === 'string'
      && ((args[0] as { path: string }).path.length > 0)) socketPath = (args[0] as { path: string }).path;

    if (typeof args[0] === 'object' && args[0] !== null) {
      const opts = args[0] as { port?: number | string };
      // P31a: env-derived ports are STRINGS (adapter-node forwards
      // process.env.PORT through polka's {path, host, port}); real Node's
      // net.Server normalizes listen args in both forms, and the positional
      // branch below already parseInt()s. Keeping the raw string here made
      // Number.isFinite("5199") false and killed the serve with
      // "Invalid port: 5199".
      port = typeof opts.port === 'number' ? opts.port : parseInt(String(opts.port ?? 0), 10);
      cb = args[1] as () => void | undefined;
    } else {
      // listen() / listen(cb) / listen(undefined, …): port 0, as in Node.
      port = args[0] === undefined || args[0] === null || typeof args[0] === 'function'
        ? 0
        : typeof args[0] === 'number' ? args[0] : parseInt(String(args[0]), 10);
      if (typeof args[0] === 'function') cb = args[0] as () => void;
      // Find callback in the remaining args
      for (let i = 1; i < args.length; i++) {
        if (typeof args[i] === 'function') {
          cb = args[i] as () => void;
          break;
        }
      }
    }

    if (socketPath !== undefined) {
      port = 0;
      cb = args.slice(1).find((a): a is () => void => typeof a === 'function');
    }
    if (!Number.isFinite(port) || port < 0 || port > 65535) {
      const err = new Error(`Invalid port: ${port}`);
      queueMicrotask(() => this.emit('error', err));
      return this;
    }
    if (port === 0) port = pickEphemeralPort(this.bridge.ports());

    // PG-2: the handler closure keeps every piece of state it needs
    // alive (the user's request handler, its imported modules, this
    // Server instance, this.bridge). Even after the spawning runtime
    // is treated as "drained" by waitForExit, the closure is still
    // viable — so we dispatch unconditionally. The earlier isDisposed
    // 503 short-circuit caused a race: nuxt's slow async boot can call
    // listen() AFTER the initial waitForExit grace timer has fired
    // (handles=0 at script-body return), at which point disposed=true
    // is set but the Server is in fact perfectly capable of serving.
    const portHandler: PortHandler = (req: IncomingHttpRequest) => {
      return new Promise<OutgoingHttpResponse>((resolve) => {
        if (!this.handler) {
          resolve({
            id: req.id,
            status: 503,
            headers: { 'content-type': 'text/plain' },
            body: new TextEncoder().encode('No request handler'),
          });
          return;
        }
        // Deadline guard: if the user's handler never calls
        // response.end (e.g. process.exit threw mid-handler and
        // unwound past res.end, or an async path silently dropped
        // the response), resolve the bridge promise with 504 so the
        // page-side dispatch unblocks instead of hanging forever.
        //
        // Bumped to 120s after Nuxt SSR's first GET / observed to
        // genuinely take 30+s (Vite dep-optimizer pre-bundle of
        // Nuxt's vue/runtime/petite-vue + auto-imports analysis
        // runs in-container on the first request). 120s leaves
        // headroom for slow boots while still preventing a true
        // deadlock from sinking the test budget.
        //
        // WC_DEBUG_RENDER trace: every handler invocation logs entry +
        // exit timestamps so a hung handler is visible as a long gap
        // between handler-invoke and handler-return on a given req.id.
        // Activation can be via the kernel's process.env OR via a
        // globalThis flag (the page can set this directly without
        // re-injecting env through spawn options).
        const proc = (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process;
        const renderDebug = renderTraceOn();
        const tStart = Date.now();
        let settled = false;
        const wrappedResolve = (resp: OutgoingHttpResponse) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          // PG-2 L8i: deregister from the in-flight set so the
          // exit-suppress hook in process-object.ts doesn't try to
          // re-resolve a settled request.
          const setRef = (globalThis as { __wc_pending_http_resolvers?: Set<(resp: OutgoingHttpResponse) => void> }).__wc_pending_http_resolvers;
          setRef?.delete(forceResolveWith500);
          if (renderDebug) {
            const m = `[wc-render] handler-return port=${port} id=${req.id} status=${resp.status} after=${Date.now() - tStart}ms`;
            try { proc?.stderr?.write(m + '\n'); } catch { /* ignore */ }
            try { ((globalThis as { __wc_trace_log?: string[] }).__wc_trace_log ??= []).push(m); } catch { /* ignore */ }
          }
          resolve(resp);
        };
        // PG-2 L8i: when process.exit(N!=0) is suppressed mid-request
        // (e.g. nitro's first-request scan throws ENOENT for missing
        // <rootDir>/server, uncaughtException → process.exit(1) →
        // suppress keeps port alive but the handler closure never
        // calls res.end), the exit-suppress hook in process-object.ts
        // iterates this Set and resolves each pending handler with 500
        // so the bridge dispatch unblocks. Without this the request
        // hangs for the full 120s DEADLINE.
        const forceResolveWith500 = (): void => {
          wrappedResolve({
            id: req.id,
            status: 500,
            headers: { 'content-type': 'text/plain' },
            body: new TextEncoder().encode('Internal Server Error: handler aborted (process.exit suppressed)'),
          });
        };
        const pendingSet = ((globalThis as { __wc_pending_http_resolvers?: Set<() => void> }).__wc_pending_http_resolvers
          ??= new Set<() => void>());
        pendingSet.add(forceResolveWith500);
        const DEADLINE_MS = 120_000;
        // PG-2 L8k: periodic activity snapshot every 5s during the
        // request. If the runtime falls silent (no evalModule activity,
        // no setTimeout scheduling), the hang is on a never-resolving
        // await. If activity keeps growing, it's a polling loop.
        // Track via globalThis.__wc_eval_count (incremented in
        // node-runtime.ts evalModule) and a snapshot of pending
        // resolvers + active timers seen at request entry.
        const evalCountAtStart = (globalThis as { __wc_eval_count?: number }).__wc_eval_count ?? 0;
        let lastEvalCount = evalCountAtStart;
        let lastEvalChangeMs = Date.now();
        const periodicId = setInterval(() => {
          if (settled) { clearInterval(periodicId); return; }
          // Liveness = evalModule activity OR kernel work activity
        // (__wc_activity_count: AST transforms, esbuild worker
        // completions, fs writes from webpack emits). Compiles do
        // most of their work OUTSIDE evalModule — counting only
        // evals made a LIVE app-route compile look hung at 35s,
        // 503'd it, and the caller's retry stacked another compile:
        // the amplifier loop behind the app-router OOM (see
        // docs/NEXT-APP-ROUTER-OOM-2026-07-03.md).
        const now = ((globalThis as { __wc_eval_count?: number }).__wc_eval_count ?? 0)
          + ((globalThis as { __wc_activity_count?: number }).__wc_activity_count ?? 0);
          const dt = Date.now() - tStart;
          const elapsedSinceLastChange = Date.now() - lastEvalChangeMs;
          const recent = (globalThis as { __wc_recent_evals?: string[] }).__wc_recent_evals ?? [];
          const evalsThisInterval = now - lastEvalCount;
          const m = `[wc-render] handler-tick port=${port} id=${req.id} elapsed=${dt}ms evals-since-start=${now - evalCountAtStart} evals-this-tick=${evalsThisInterval} idle-since=${elapsedSinceLastChange}ms last-evals=${recent.slice(-3).join('|')}`;
          try { proc?.stderr?.write(m + '\n'); } catch { /* ignore */ }
          try { ((globalThis as { __wc_trace_log?: string[] }).__wc_trace_log ??= []).push(m); } catch { /* ignore */ }
          if (evalsThisInterval > 0) {
            lastEvalChangeMs = Date.now();
            lastEvalCount = now;
          }
          // PG-2 L8v: idle-bailout — if no evals fire for 30s, the
          // handler is hung on an unresolved Promise (per L8k
          // ROOT CAUSE analysis: 'For the FULL 120s, the runtime
          // fires ZERO evalModule calls. The runtime is awaiting a
          // Promise that never fires.'). Don't wait the full
          // DEADLINE — bail out at 30s with a 503 and a structured
          // message. Captured trace context (post-L8u):
          //   httpStatus: 503 → 504 after L8u suppressed citty's
          //   process.exit; the dead-server flag isn't set, so
          //   L8k's fast-path doesn't fire; handler hangs 120s
          //   → DEADLINE → 504.
          // Cross-framework benefit: any framework whose request
          // handler awaits a Promise abandoned by an upstream init
          // failure (the L8i unresolved-Promise pattern surfaces
          // identically in Astro/Qwik/Remix SSR error paths).
          if (elapsedSinceLastChange > 30_000 && !settled) {
            settled = true;
            clearInterval(periodicId);
            const m1 = `[wc-render] handler-IDLE-BAILOUT port=${port} id=${req.id} idle=${elapsedSinceLastChange}ms — 503 returned (L8v: handler appears hung; no evalModule activity in 30s)`;
            try { proc?.stderr?.write(m1 + '\n'); } catch { /* ignore */ }
            try { ((globalThis as { __wc_trace_log?: string[] }).__wc_trace_log ??= []).push(m1); } catch { /* ignore */ }
            resolve({
              id: req.id,
              status: 503,
              statusText: 'Service Unavailable',
              headers: { 'content-type': 'text/plain' },
              body: new TextEncoder().encode(
                `Service Unavailable: handler idle ${Math.round(elapsedSinceLastChange / 1000)}s with zero evalModule activity (L8v idle-bailout). Likely root cause: unresolved Promise from earlier init failure. See /tmp/pg-<framework>-fail.json importantTrace for full diagnostics.`,
              ),
            });
          }
        }, 5_000);
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          clearInterval(periodicId);
          if (renderDebug) {
            const recent = (globalThis as { __wc_recent_evals?: string[] }).__wc_recent_evals ?? [];
            const recentTail = recent.slice(-10).join(' | ');
            const evalCountNow = (globalThis as { __wc_eval_count?: number }).__wc_eval_count ?? 0;
            const totalEvals = evalCountNow - evalCountAtStart;
            const idleMs = Date.now() - lastEvalChangeMs;
            const m1 = `[wc-render] handler-DEADLINE port=${port} id=${req.id} after=${DEADLINE_MS}ms — 504 returned`;
            const m2 = `[wc-render] handler-DEADLINE-DIAG port=${port} id=${req.id} total-evals=${totalEvals} idle-since=${idleMs}ms last-10-evals=${recentTail}`;
            try { proc?.stderr?.write(m1 + '\n' + m2 + '\n'); } catch { /* ignore */ }
            try {
              const log = ((globalThis as { __wc_trace_log?: string[] }).__wc_trace_log ??= []);
              log.push(m1, m2);
            } catch { /* ignore */ }
          }
          resolve({
            id: req.id,
            status: 504,
            headers: { 'content-type': 'text/plain' },
            body: new TextEncoder().encode(`Gateway Timeout: request handler did not respond within ${DEADLINE_MS}ms`),
          });
        }, DEADLINE_MS);
        const incoming = new IncomingMessage(req);
        const response = new ServerResponse(incoming, wrappedResolve, req.id);
        const socket = makeServerSocket(port);
        incoming.socket = incoming.connection = socket;
        response.socket = response.connection = socket;
        socket.once('close', () => {
          if (!response.writableFinished) { incoming.destroy(); response.destroy(); }
        });
        // One request per connection: it closes once the response is out.
        response.once('finish', () => { socket.end(); socket.destroy(); });
        try { this.emit('connection', socket); } catch { /* a listener's error does not stop the request */ }
        if (renderDebug) {
          const m = `[wc-render] handler-invoke port=${port} id=${req.id} ${req.method} ${req.url}`;
          try { proc?.stderr?.write(m + '\n'); } catch { /* ignore */ }
          try { (globalThis as { console?: { warn: (s: string) => void } }).console?.warn(m); } catch { /* ignore */ }
          try { ((globalThis as { __wc_trace_log?: string[] }).__wc_trace_log ??= []).push(m); } catch { /* ignore */ }
        }
        // PG-2 L8k: if a previous request triggered process.exit
        // suppress (server dead, framework's cached init promise
        // is abandoned), respond 503 immediately. Without this,
        // each subsequent request waits the full 120s DEADLINE
        // on the same dead handler closure.
        const deadCode = (globalThis as { __wc_http_server_dead?: number }).__wc_http_server_dead;
        if (deadCode) {
          clearInterval(periodicId);
          clearTimeout(timer);
          if (renderDebug) {
            const m = `[wc-render] handler-503 port=${port} id=${req.id} reason=server-dead-after-exit(${deadCode})`;
            try { proc?.stderr?.write(m + '\n'); } catch { /* ignore */ }
            try { ((globalThis as { __wc_trace_log?: string[] }).__wc_trace_log ??= []).push(m); } catch { /* ignore */ }
          }
          const setRef = (globalThis as { __wc_pending_http_resolvers?: Set<() => void> }).__wc_pending_http_resolvers;
          setRef?.delete(forceResolveWith500);
          settled = true;
          resolve({
            id: req.id,
            status: 503,
            headers: { 'content-type': 'text/plain' },
            body: new TextEncoder().encode(`Service Unavailable: server init failed (process.exit ${deadCode} suppressed during first request)`),
          });
          return;
        }
        // PG-2 L8i: catch BOTH sync throws and async-Promise rejections
        // from the user's handler. h3/Connect-style handlers may return
        // a Promise that rejects (e.g. nitro's first-request scan hits
        // ENOENT for missing `<rootDir>/server`). Without the .catch
        // attachment, the rejection escapes to uncaughtException →
        // process.exit(1) → suppress → handler never resolves → 120s
        // DEADLINE → 504. Wrapping the call lets us send a 500 with
        // the error body and unblock the bridge dispatch immediately.
        const handleErr = (err: unknown, kind: 'sync' | 'async'): void => {
          if (renderDebug) {
            const m = `[wc-render] handler-${kind === 'sync' ? 'SYNC' : 'ASYNC'}-THROW port=${port} id=${req.id} after=${Date.now() - tStart}ms err=${err instanceof Error ? err.message : String(err)}`;
            try { proc?.stderr?.write(m + '\n'); } catch { /* ignore */ }
            try { ((globalThis as { __wc_trace_log?: string[] }).__wc_trace_log ??= []).push(m); } catch { /* ignore */ }
          }
          if (response.writableEnded) return;
          if (!response.headersSent) {
            response.writeHead(500, { 'content-type': 'text/plain' });
          }
          const msg = err instanceof Error ? err.stack || err.message : String(err);
          response.end(msg);
        };
        try {
          const ret = this.handler(incoming, response) as unknown;
          if (ret && typeof (ret as { then?: unknown }).then === 'function') {
            (ret as Promise<unknown>).catch((err) => handleErr(err, 'async'));
          }
        } catch (err) {
          handleErr(err, 'sync');
        }
      });
    };

    const ok = this.bridge.register(port, portHandler, socketPath !== undefined ? { socketPath } : {});
    if (proc?.env?.WC_DEBUG_LISTEN === '1') {
      try { proc.stderr?.write(`[wc-listen] http bridge.register(${port}) → ${ok} (bridge=${this.bridge.id}, ports=[${this.bridge.ports().join(',')}])\n`); } catch { /* ignore */ }
    }
    if (!ok) {
      const where = socketPath ?? `port ${port}`;
      const err = Object.assign(new Error(`listen EADDRINUSE: address already in use ${where}`), {
        code: 'EADDRINUSE', errno: -98, syscall: 'listen', address: socketPath ?? '127.0.0.1', ...(socketPath ? {} : { port }),
      });
      queueMicrotask(() => this.emit('error', err));
      return this;
    }

    // Register the upgrade handler. When an upgrade arrives we wrap
    // the peer in a Socket-shaped adapter (see ws-socket-adapter.ts)
    // so Vite's `ws` library — which expects a real net.Socket to
    // write its 101 handshake and subsequent RFC 6455 frames into —
    // can complete the handshake and talk to the peer's browser-
    // side end. The peer itself is still exposed on `socket.peer`
    // for code that wants the simpler send/close/onMessage
    // interface without framing.
    this.bridge.registerUpgrade(port, (req, peer) => {
      const incoming = new IncomingMessage(req);
      const socket = new WsSocketAdapter(peer);
      // In Node an upgrade request's req.socket IS the socket argument. Next
      // hands req.socket to its ws (hot-reloader onHMR), which called
      // .on('error') on our address-only stub and threw, so Next's HMR
      // socket never connected.
      (incoming as { socket: unknown; connection: unknown }).socket = socket;
      (incoming as { socket: unknown; connection: unknown }).connection = socket;
      try { this.emit('upgrade', incoming, socket, new Uint8Array(0)); } catch { /* handler errors don't crash listen */ }
    });

    this.port = port;
    this.socketPath = socketPath ?? null;
    if (socketPath !== undefined) createSocketFile(socketPath);
    // Keep the runtime alive while listening
    this.tracker.addHandle(this);

    // 'listening' event is emitted asynchronously, matching Node's behavior
    queueMicrotask(() => {
      this.emit('listening');
      cb?.();
    });

    return this;
  }

  /**
   * Stop listening. Releases the runtime handle so the process can exit.
   */
  close(cb?: (err?: Error) => void): this {
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1') {
      try { proc.stderr?.write(`[wc-listen] http.Server.close called port=${this.port} stack=${new Error().stack?.split('\n').slice(1, 5).join(' | ')}\n`); } catch { /* ignore */ }
    }
    if (this.port !== null) {
      this.bridge.unregister(this.port);
      this.tracker.removeHandle(this);
      this.port = null;
      if (this.socketPath !== null) removeSocketFile(this.socketPath);
      this.socketPath = null;
    }
    queueMicrotask(() => {
      // 'close' callbacks routinely do `process.exit(0)` (the Next.js
      // SIGTERM-then-server-close-then-exit pattern). The exit throws
      // ProcessExitError; without this catch it would escape the
      // microtask boundary as an uncaught exception at the host level.
      try {
        this.emit('close');
        cb?.();
      } catch (e) {
        if ((e as Error | undefined)?.name !== 'ProcessExitError') throw e;
      }
    });
    return this;
  }

  address(): { port: number; address: string; family: string } | string | null {
    if (this.port === null) return null;
    // Node returns the path itself for a server on a unix socket.
    if (this.socketPath !== null) return this.socketPath;
    return { port: this.port, address: '127.0.0.1', family: 'IPv4' };
  }

  // ref / unref — in real Node these toggle whether the server keeps
  // the event loop alive. Our worker doesn't have a libuv-style
  // refcount, but every server that gets these must return `this`
  // (chainable) and not throw. Nuxt's `_tryPort` from get-port-please
  // calls server.unref() unconditionally; missing this method makes
  // every Nuxt/Nitro dev server crash at port-listen time.
  ref(): this { return this; }
  unref(): this { return this; }

  // setTimeout / getMaxListeners stubs — used by Express/Fastify's
  // graceful-shutdown helpers and the long tail of HTTP middleware
  // that probes the server's keep-alive settings.
  setTimeout(_msecs: number, _cb?: () => void): this { return this; }
  setMaxListeners(_n: number): this { return this; }
}

// -------------------------------------------------------------------------
//   Module factory
// -------------------------------------------------------------------------

/**
 * Create the `http` builtin module bound to a runtime's handle tracker.
 */
/**
 * Module-scoped tracker/bridge for Servers constructed via Node's public
 * `new http.Server(...)` form, which carries neither. Set on every
 * createHttpModule call; last writer wins, which matches the single-runtime
 * reality and is strictly better than the previous `undefined`.
 */
let moduleTracker: HandleTracker;
let moduleBridge: NetworkBridge;

/**
 * The `https` module: the http one with other defaults. Servers stay plain,
 * since requests cross the bridge and no TLS is involved.
 */
export function createHttpsModule(http: ReturnType<typeof createHttpModule>) {
  type Args = Parameters<typeof http.request>;
  class Agent extends http.Agent {
    protocol = 'https:';
    defaultPort = 443;
  }
  const request = (...args: Args) => {
    const [input, second, third] = args;
    // A URL says which protocol it wants; options leave it to the module.
    if (typeof input === 'string' || input instanceof URL || (input as { href?: unknown })?.href) return http.request(input, second, third);
    return http.request({ protocol: 'https:', ...(input as object) }, second, third);
  };
  return {
    createServer: http.createServer,
    Server: http.Server,
    Agent,
    globalAgent: new Agent(),
    request,
    get: (...args: Args) => { const req = request(...args); req.end(); return req; },
  };
}

export function createHttpModule(tracker: HandleTracker) {
  // Prefer the runtime's scoped bridge (per-container multi-tenant
  // path) and fall back to the realm singleton for older callers that
  // construct an HTTP module from a tracker without `getBridge`.
  const bridge = tracker.getBridge?.() ?? getNetworkBridge();
  moduleTracker = tracker;
  moduleBridge = bridge;
  // Every server this runtime starts is tracked so we can unregister
  // their ports on dispose — otherwise a crashed runtime leaves
  // "ghost" entries on the shared bridge, and the NEXT runtime's
  // Vite boot hits EADDRINUSE on every port it tries.
  const ownedServers = new Set<Server>();

  type RequestHandler = (req: IncomingMessage, res: ServerResponse) => void;
  /** createServer([options][, handler]); the options tune sockets, which do not exist here. */
  function createServer(options?: RequestHandler | object | null, maybeHandler?: RequestHandler): Server {
    const handler = typeof options === 'function' ? options as RequestHandler : maybeHandler;
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1') {
      try { proc.stderr?.write(`[wc-listen] http.createServer called (handler=${typeof handler})\n`); } catch { /* ignore */ }
    }
    const s = new Server(tracker, bridge, handler);
    ownedServers.add(s);
    s.on('close', () => ownedServers.delete(s));
    return s;
  }

  /**
   * Outgoing ClientRequest. The target, in this order:
   *   1. In-container: localhost/127.0.0.1 with a NetworkBridge handler on
   *      the port is dispatched through it (no real fetch). This lets
   *      scripts talk to their own servers even when the browser can't
   *      fetch from localhost:N.
   *   2. The host's outbound relay, if it installed one.
   *   3. The global fetch.
   */
  class ClientRequest extends OutgoingMessage {
    url: string;
    method: string;
    path: string;
    host: string;
    protocol: string;
    aborted = false;
    reusedSocket = false;
    timeout?: number;
    /** The response, once it has arrived. */
    res: IncomingMessage | null = null;
    private requestHandle = {};
    private closed = false;
    private cancel = new AbortController();
    private idleTimer: ReturnType<typeof setTimeout> | undefined;

    /** Set by request() when the request cannot be made (e.g. no server on a socketPath). */
    presetError: Error | null = null;

    /**
     * The request's socket. There is no real one (the request crosses the
     * bridge at end()), but Node assigns a connected socket and emits
     * 'socket' on the next tick, and callers wait for that: httpxy pipes
     * the incoming body in only from its 'socket' handler, so without the
     * event a proxied request was never sent.
     */
    socket: ClientSocket;
    connection: ClientSocket;

    constructor(target: { url: string; method: string; path: string; host: string; protocol: string }) {
      super();
      this.url = target.url;
      this.method = target.method;
      this.path = target.path;
      this.host = target.host;
      this.protocol = target.protocol;
      let port = 0;
      try { port = Number(new URL(target.url).port) || 0; } catch { /* keep 0 */ }
      this.socket = makeClientSocket(port, (err) => this.destroy(err));
      this.connection = this.socket;
    }

    /** The headers set so far, spelled as they were set. */
    get headers(): Record<string, string> { return this.wireHeaders('as set').headers; }

    override _implicitHeader(): void {
      if (!this.headersSent) this.markHeadersSent(`${this.method} ${this.path} HTTP/1.1`);
    }

    /** 'timeout' once nothing has happened for `ms`; the request goes on. */
    setTimeout(ms: number, cb?: () => void): this {
      if (cb) this.once('timeout', cb);
      this.timeout = ms;
      this.touch();
      return this;
    }

    private touch(): void {
      clearTimeout(this.idleTimer);
      if (!this.timeout || this.closed || this.destroyed) return;
      this.idleTimer = setTimeout(() => {
        this.socket.emit('timeout');
        this.emit('timeout');
      }, this.timeout);
    }

    // There is no TCP socket to tune.
    setNoDelay(): void { /* no-op */ }
    setSocketKeepAlive(): void { /* no-op */ }

    /** The request is over: let the process exit and emit 'close', once. */
    private close(): void {
      clearTimeout(this.idleTimer);
      tracker.removeHandle(this.requestHandle);
      if (this.closed) return;
      this.closed = true;
      later(() => this.emit('close'));
    }

    private failRequest(err: unknown): void {
      if (this.destroyed) return;
      this.destroyed = true;
      later(() => this.emit('error', err));
      this.close();
    }

    private respond(im: IncomingMessage, status: number, statusMessage: string): void {
      if (this.destroyed) { im.destroy(); return; }
      im.statusCode = status;
      im.statusMessage = statusMessage;
      this.res = im;
      im.once('end', () => this.close());
      im.once('close', () => this.close()); // destroyed before 'end'
      this.touch();
      // Nobody is listening: read the body away, or the request never ends.
      if (!this.emit('response', im)) im.resume();
    }

    protected override _deliver(body: Uint8Array): void {
      if (this.destroyed) return;
      // Keep the runtime alive for the duration of the outgoing request.
      tracker.addHandle(this.requestHandle);
      this.touch();
      if (this.presetError) { this.failRequest(this.presetError); return; }

      const { headers } = this;
      let parsed: URL | null = null;
      try { parsed = new URL(this.url); } catch { /* fetch reports it */ }
      const port = Number(parsed?.port) || 80;
      const buffered = (resp: { status: number; statusText?: string; headers?: Record<string, string>; body?: Uint8Array; setCookie?: string[]; aborted?: true }) => {
        if (resp.aborted) { this.failRequest(Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })); return; }
        this.respond(new IncomingMessage({
          id: 0, method: this.method, url: this.url, headers: resp.headers ?? {}, body: resp.body, port, setCookie: resp.setCookie,
        }), resp.status, resp.statusText ?? '');
      };
      const loopback = parsed?.hostname === 'localhost' || parsed?.hostname === '127.0.0.1';

      if (parsed && loopback && bridge.has(port)) {
        bridge.dispatch({
          id: Math.floor(Math.random() * 1e9),
          method: this.method,
          url: this.url,
          headers,
          body: body.length > 0 ? body : undefined,
          port,
        }).then(buffered, (err) => this.failRequest(err));
        return;
      }

      // External URLs. If the HOST installed an outbound relay
      // (container.setOutboundHandler), route through it: the guest realm
      // is subject to the browser's CORS rules, so a request to a third
      // party that doesn't send ACAO can only succeed if the embedder
      // performs/proxies it. Without a relay we keep the previous
      // behaviour (direct fetch), which is right for Node hosts and for
      // CORS-open endpoints.
      const relay = (globalThis as {
        __wc_outboundFetch?: (req: {
          url: string; method: string; headers: Record<string, string>; body?: Uint8Array;
        }) => Promise<{ status: number; statusText?: string; headers?: Record<string, string>; body?: Uint8Array }>;
      }).__wc_outboundFetch;
      if (typeof relay === 'function') {
        relay({ url: this.url, method: this.method, headers, body: body.length > 0 ? body : undefined })
          .then(buffered, (err) => this.failRequest(err));
        return;
      }

      const init: RequestInit = { method: this.method, headers, signal: this.cancel.signal };
      if (this.method !== 'GET' && this.method !== 'HEAD' && body.length > 0) init.body = body as Uint8Array<ArrayBuffer>;
      (async () => fetch(this.url, init))().then((resp) => {
        // 'response' fires with the headers; 'data' follows as chunks
        // arrive, which streaming (SSE) APIs need.
        const received = Object.fromEntries(resp.headers.entries());
        const im = new IncomingMessage({
          id: 0,
          method: this.method,
          url: this.url,
          headers: received,
          port,
          setCookie: received['set-cookie'] === undefined ? undefined : resp.headers.getSetCookie?.(),
          bodyStream: resp.body ?? undefined,
        });
        this.respond(im, resp.status, resp.statusText);
      }, (err) => {
        // fetch says only "failed"; callers look at `code` (wait-on, retries).
        const cause = (err as { cause?: { code?: string } } | undefined)?.cause;
        if (loopback) {
          this.failRequest(Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${port}`), {
            code: 'ECONNREFUSED', errno: -111, syscall: 'connect', address: '127.0.0.1', port,
          }));
        } else this.failRequest(cause?.code ? cause : err);
      });
    }

    abort(): void {
      if (this.aborted) return;
      this.aborted = true;
      later(() => this.emit('abort'));
      this.destroy();
    }

    override destroy(err?: Error): this {
      if (this.destroyed) return this;
      this.destroyed = true;
      this.writable = false;
      this.cancel.abort();
      const hangUp = (message: string) => Object.assign(new Error(message), { code: 'ECONNRESET' });
      if (!this.res) later(() => this.emit('error', err ?? hangUp('socket hang up')));
      else if (!this.res.complete) {
        const { res } = this;
        // Node reports the cut-off body only to a listener.
        res.destroy(res.listenerCount('error') > 0 ? err ?? hangUp('aborted') : undefined);
      }
      this.close();
      return this;
    }
  }

  const fromUrl = (u: URL): RequestOptions => ({
    protocol: u.protocol,
    hostname: u.hostname,
    path: `${u.pathname}${u.search}`,
    ...(u.port && { port: u.port }),
    ...((u.username || u.password) && { auth: `${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}` }),
  });

  /**
   * Build a ClientRequest: request(url[, options][, callback]) or
   * request(options[, callback]), where `url` is a string or a URL and
   * `options` override it.
   */
  function request(
    input: string | URL | RequestOptions,
    maybeOptionsOrCb?: RequestOptions | ((res: IncomingMessage) => void) | null,
    maybeCb?: (res: IncomingMessage) => void
  ): ClientRequestLike {
    const cb = typeof maybeOptionsOrCb === 'function' ? maybeOptionsOrCb : maybeCb;
    const extra = typeof maybeOptionsOrCb === 'object' && maybeOptionsOrCb ? maybeOptionsOrCb : {};
    const isUrl = typeof input === 'object' && input !== null && 'href' in input && 'searchParams' in input;
    const opts: RequestOptions = typeof input === 'string' ? { ...fromUrl(new URL(input)), ...extra }
      : isUrl ? { ...fromUrl(input as URL), ...extra }
      : { ...(input as RequestOptions), ...extra };

    const method = (opts.method ?? 'GET').toUpperCase();
    validateHeaderName(method, 'Method');
    const path = opts.path || '/';
    if (/[^\u0021-\u00ff]/.test(path)) throw nodeError(TypeError, 'ERR_UNESCAPED_CHARACTERS', 'Request path contains unescaped characters');
    const protocol = opts.protocol || 'http:';
    const host = opts.hostname || opts.host || 'localhost';
    let port: number | string = opts.port || (protocol === 'https:' ? 443 : 80);
    let urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
    let socketError: Error | null = null;
    // socketPath: the request goes to the HTTP server listening on that
    // unix socket path (httpxy proxying to nitro's dev worker does this).
    if (typeof opts.socketPath === 'string') {
      const sp = opts.socketPath;
      const bound = bridge.portForSocketPath(sp);
      urlHost = 'localhost';
      port = bound ?? 0;
      if (bound === undefined) {
        socketError = Object.assign(new Error(`connect ENOENT ${sp}`), {
          code: 'ENOENT', errno: -2, syscall: 'connect', address: sp,
        });
      }
    }

    const req = new ClientRequest({ url: `${protocol}//${urlHost}:${port}${path}`, method, path, host, protocol });
    req.presetError = socketError;
    if (Array.isArray(opts.headers)) {
      const flat = (Array.isArray(opts.headers[0]) ? (opts.headers as unknown[][]).flat(1) : opts.headers) as HeaderValue[];
      for (let i = 0; i + 1 < flat.length; i += 2) req.appendHeader(String(flat[i]), flat[i + 1]);
    } else {
      for (const [name, value] of Object.entries(opts.headers ?? {})) req.setHeader(name, value);
    }
    if (opts.auth && !req.hasHeader('authorization')) {
      req.setHeader('Authorization', `Basic ${wrapAsBuffer(new TextEncoder().encode(opts.auth)).toString('base64')}`);
    }
    if (cb) req.once('response', cb as (...args: unknown[]) => void);
    if (opts.timeout) req.setTimeout(opts.timeout);
    const { signal } = opts;
    if (signal) {
      const stop = () => { req.destroy(Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', cause: signal.reason })); };
      if (signal.aborted) later(stop);
      else {
        signal.addEventListener('abort', stop, { once: true });
        req.once('close', () => signal.removeEventListener('abort', stop));
      }
    }
    // Node assigns the socket on the next tick, after the caller has had a
    // chance to add its 'socket' listener.
    queueMicrotask(() => { if (!req.destroyed) req.emit('socket', req.socket); });
    return req as unknown as ClientRequestLike;
  }

  /**
   * Shorthand for request() + immediate end(). Returns the ClientRequest
   * so the caller can still attach event listeners.
   */
  function get(
    optionsOrUrl: Parameters<typeof request>[0],
    maybeOptionsOrCb?: Parameters<typeof request>[1],
    maybeCb?: Parameters<typeof request>[2]
  ): ClientRequestLike {
    const req = request(optionsOrUrl, maybeOptionsOrCb, maybeCb);
    req.end();
    return req;
  }

  // Agent stub — bundled CLIs extend http.Agent for proxy-agent support
  class Agent extends EventEmitter {
    maxSockets = Infinity;
    maxFreeSockets = 256;
    maxTotalSockets = Infinity;
    sockets: Record<string, unknown[]> = {};
    freeSockets: Record<string, unknown[]> = {};
    requests: Record<string, unknown[]> = {};
    options: Record<string, unknown>;
    constructor(opts?: Record<string, unknown>) {
      super();
      this.options = opts || {};
    }
    createConnection(_options: unknown, cb?: (err: Error | null, socket?: unknown) => void) {
      if (cb) cb(new Error('createConnection not implemented'));
    }
    destroy() {}
  }
  const globalAgent = new Agent();

  /**
   * Called by NodeRuntime.disposeBuiltins — closes every server this
   * runtime registered so the next runtime's listen() isn't blocked
   * by ghost port entries on the shared bridge.
   */
  function __disposeServers(): void {
    for (const s of ownedServers) {
      try { s.close(); } catch { /* already closing */ }
    }
    ownedServers.clear();
  }

  // http.ClientRequest: `new http.ClientRequest(url, options, cb)` starts a
  // request, as http.request() does, and every request is an instance of it.
  const PublicClientRequest = function ClientRequest(input: unknown, options?: unknown, cb?: unknown): ClientRequestLike {
    return request(input as never, options as never, cb as never);
  } as unknown as { prototype: object };
  PublicClientRequest.prototype = ClientRequest.prototype;

  return {
    createServer,
    Server,
    IncomingMessage,
    OutgoingMessage,
    ServerResponse,
    ClientRequest: PublicClientRequest,
    Agent,
    globalAgent,
    request,
    get,
    __disposeServers,
    // Node's tables, whole. Express builds one router method per entry of
    // METHODS (`app.copy`, `app.propfind`, …): with seven of the 35,
    // `app.copy(...)` was "not a function".
    METHODS: [
      'ACL', 'BIND', 'CHECKOUT', 'CONNECT', 'COPY', 'DELETE', 'GET', 'HEAD', 'LINK', 'LOCK', 'M-SEARCH', 'MERGE',
      'MKACTIVITY', 'MKCALENDAR', 'MKCOL', 'MOVE', 'NOTIFY', 'OPTIONS', 'PATCH', 'POST', 'PROPFIND', 'PROPPATCH',
      'PURGE', 'PUT', 'QUERY', 'REBIND', 'REPORT', 'SEARCH', 'SOURCE', 'SUBSCRIBE', 'TRACE', 'UNBIND', 'UNLINK',
      'UNLOCK', 'UNSUBSCRIBE',
    ],
    STATUS_CODES,
  };
}

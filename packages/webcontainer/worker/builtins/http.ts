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
import type { HandleTracker } from '../node-runtime.js';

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
  headers: Record<string, string>;
  body: Uint8Array;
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
export class NetworkBridge {
  private handlers = new Map<number, PortHandler>();
  private listeners = new Set<(port: number) => void>();

  /**
   * Register a server handler for a port.
   * Returns true if the port was free, false if already taken.
   */
  register(port: number, handler: PortHandler): boolean {
    if (this.handlers.has(port)) return false;
    this.handlers.set(port, handler);
    for (const listener of this.listeners) listener(port);
    return true;
  }

  /** Unregister the handler for a port. */
  unregister(port: number): void {
    this.handlers.delete(port);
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
    if (!handler) {
      return {
        id: req.id,
        status: 502,
        statusText: 'Bad Gateway',
        headers: { 'content-type': 'text/plain' },
        body: new TextEncoder().encode(`No server listening on port ${req.port}`),
      };
    }
    try {
      return await handler(req);
    } catch (err) {
      const msg = err instanceof Error ? err.stack || err.message : String(err);
      return {
        id: req.id,
        status: 500,
        statusText: 'Internal Server Error',
        headers: { 'content-type': 'text/plain' },
        body: new TextEncoder().encode(msg),
      };
    }
  }

  /** Subscribe to port-ready events. Returns an unsubscribe function. */
  onPortReady(fn: (port: number) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }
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

class IncomingMessage extends EventEmitter {
  method: string;
  url: string;
  headers: Record<string, string>;
  httpVersion = '1.1';
  httpVersionMajor = 1;
  httpVersionMinor = 1;
  readable = true;
  socket = { remoteAddress: '127.0.0.1', remotePort: 0 };
  connection = this.socket;

  private bodyBytes: Uint8Array;
  private bodyEmitted = false;

  constructor(req: IncomingHttpRequest) {
    super();
    this.method = req.method;
    this.url = new URL(req.url).pathname + new URL(req.url).search;
    this.headers = req.headers;
    this.bodyBytes = req.body ?? new Uint8Array(0);
  }

  // Expose the body via the Readable-ish interface most frameworks use:
  // `req.on('data', ...)` followed by `req.on('end', ...)`.
  override on(event: string, listener: (...args: unknown[]) => void): this {
    super.on(event, listener);
    if ((event === 'data' || event === 'end') && !this.bodyEmitted) {
      this.bodyEmitted = true;
      // Defer to microtask so handlers can register both listeners
      queueMicrotask(() => {
        if (this.bodyBytes.length > 0) {
          this.emit('data', this.bodyBytes);
        }
        this.emit('end');
      });
    }
    return this;
  }
}

class ServerResponse extends EventEmitter {
  statusCode = 200;
  statusMessage = '';
  headersSent = false;
  private headers: Record<string, string> = {};
  private chunks: Uint8Array[] = [];
  private finished = false;
  private resolver: (resp: OutgoingHttpResponse) => void;
  private requestId: number;

  constructor(requestId: number, resolver: (resp: OutgoingHttpResponse) => void) {
    super();
    this.requestId = requestId;
    this.resolver = resolver;
  }

  setHeader(name: string, value: string | number | string[]): void {
    this.headers[name.toLowerCase()] = Array.isArray(value)
      ? value.join(', ')
      : String(value);
  }

  getHeader(name: string): string | undefined {
    return this.headers[name.toLowerCase()];
  }

  removeHeader(name: string): void {
    delete this.headers[name.toLowerCase()];
  }

  writeHead(
    status: number,
    statusMessageOrHeaders?: string | Record<string, string>,
    headers?: Record<string, string>
  ): this {
    this.statusCode = status;
    let h: Record<string, string> | undefined;
    if (typeof statusMessageOrHeaders === 'string') {
      this.statusMessage = statusMessageOrHeaders;
      h = headers;
    } else {
      h = statusMessageOrHeaders;
    }
    if (h) {
      for (const [k, v] of Object.entries(h)) {
        this.setHeader(k, v);
      }
    }
    this.headersSent = true;
    return this;
  }

  write(chunk: string | Uint8Array): boolean {
    if (this.finished) return false;
    const bytes = typeof chunk === 'string'
      ? new TextEncoder().encode(chunk)
      : chunk;
    this.chunks.push(bytes);
    return true;
  }

  end(chunk?: string | Uint8Array): void {
    if (this.finished) return;
    if (chunk !== undefined) this.write(chunk);
    this.finished = true;

    const total = this.chunks.reduce((a, c) => a + c.length, 0);
    const body = new Uint8Array(total);
    let off = 0;
    for (const c of this.chunks) {
      body.set(c, off);
      off += c.length;
    }

    this.resolver({
      id: this.requestId,
      status: this.statusCode,
      statusText: this.statusMessage,
      headers: { ...this.headers },
      body,
    });

    this.emit('finish');
    this.emit('close');
  }
}

// -------------------------------------------------------------------------
//   Server class
// -------------------------------------------------------------------------

class Server extends EventEmitter {
  private handler: ((req: IncomingMessage, res: ServerResponse) => void) | null;
  private port: number | null = null;
  private tracker: HandleTracker;
  private bridge: NetworkBridge;

  constructor(
    tracker: HandleTracker,
    bridge: NetworkBridge,
    handler?: (req: IncomingMessage, res: ServerResponse) => void
  ) {
    super();
    this.handler = handler ?? null;
    this.tracker = tracker;
    this.bridge = bridge;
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

    if (typeof args[0] === 'object' && args[0] !== null) {
      const opts = args[0] as { port?: number };
      port = opts.port ?? 0;
      cb = args[1] as () => void | undefined;
    } else {
      port = typeof args[0] === 'number' ? args[0] : parseInt(String(args[0]), 10);
      // Find callback in the remaining args
      for (let i = 1; i < args.length; i++) {
        if (typeof args[i] === 'function') {
          cb = args[i] as () => void;
          break;
        }
      }
    }

    if (!Number.isFinite(port) || port < 0 || port > 65535) {
      const err = new Error(`Invalid port: ${port}`);
      queueMicrotask(() => this.emit('error', err));
      return this;
    }

    // Register with the bridge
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
        const incoming = new IncomingMessage(req);
        const response = new ServerResponse(req.id, resolve);
        try {
          this.handler(incoming, response);
        } catch (err) {
          if (!response.headersSent) {
            response.writeHead(500, { 'content-type': 'text/plain' });
          }
          const msg = err instanceof Error ? err.stack || err.message : String(err);
          response.end(msg);
        }
      });
    };

    const ok = this.bridge.register(port, portHandler);
    if (!ok) {
      const err = Object.assign(new Error(`EADDRINUSE: port ${port} already in use`), {
        code: 'EADDRINUSE',
      });
      queueMicrotask(() => this.emit('error', err));
      return this;
    }

    this.port = port;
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
    if (this.port !== null) {
      this.bridge.unregister(this.port);
      this.tracker.removeHandle(this);
      this.port = null;
    }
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

/**
 * Create the `http` builtin module bound to a runtime's handle tracker.
 */
export function createHttpModule(tracker: HandleTracker) {
  const bridge = getNetworkBridge();

  function createServer(
    handler?: (req: IncomingMessage, res: ServerResponse) => void
  ): Server {
    return new Server(tracker, bridge, handler);
  }

  // Simple outgoing request wrapper around the global fetch API.
  // Fire-and-forget callbacks receive a minimal IncomingMessage-like object.
  function request(
    optionsOrUrl: string | { method?: string; headers?: Record<string, string>; hostname?: string; port?: number; path?: string },
    cb?: (res: IncomingMessage) => void
  ): {
    write: (data: string) => void;
    end: () => void;
    on: (event: string, cb: (...args: unknown[]) => void) => void;
  } {
    let url: string;
    let method = 'GET';
    let headers: Record<string, string> = {};

    if (typeof optionsOrUrl === 'string') {
      url = optionsOrUrl;
    } else {
      method = optionsOrUrl.method ?? 'GET';
      headers = optionsOrUrl.headers ?? {};
      const host = optionsOrUrl.hostname ?? 'localhost';
      const port = optionsOrUrl.port ?? 80;
      url = `http://${host}:${port}${optionsOrUrl.path ?? '/'}`;
    }

    const bodyChunks: string[] = [];
    const errListeners: Array<(err: Error) => void> = [];

    return {
      write(data: string) { bodyChunks.push(data); },
      end() {
        const body = bodyChunks.join('');
        fetch(url, { method, headers, body: body || undefined }).then(async (resp) => {
          const buf = await resp.arrayBuffer();
          const im = new IncomingMessage({
            id: 0,
            method,
            url,
            headers: Object.fromEntries(resp.headers.entries()),
            body: new Uint8Array(buf),
            port: Number(new URL(url).port) || 80,
          });
          (im as unknown as { statusCode: number }).statusCode = resp.status;
          cb?.(im);
        }).catch((err) => {
          for (const l of errListeners) l(err);
        });
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        if (event === 'error') errListeners.push(listener as (e: Error) => void);
      },
    };
  }

  function get(
    optionsOrUrl: string | Record<string, unknown>,
    cb?: (res: IncomingMessage) => void
  ) {
    const req = request(optionsOrUrl as string, cb);
    req.end();
    return req;
  }

  return {
    createServer,
    Server,
    IncomingMessage,
    ServerResponse,
    request,
    get,
    METHODS: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'],
    STATUS_CODES: {
      200: 'OK', 201: 'Created', 204: 'No Content',
      301: 'Moved Permanently', 302: 'Found', 304: 'Not Modified',
      400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found',
      500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable',
    },
  };
}

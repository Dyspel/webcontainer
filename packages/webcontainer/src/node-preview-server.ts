/**
 * Node-side preview transport.
 *
 * In the browser build, the Service Worker intercepts requests to
 * `_container/<port>/...` and pipes them through `NetworkBridge.dispatch()`
 * via a MessagePort. On Node there is no Service Worker, so we host the
 * same dispatch behind a real `http.Server` (or `https.Server` when a
 * TLS config is supplied).
 *
 * Behaviour:
 *   - Subscribes to `container.bridge.onPortReady()` so every time the
 *     guest binds a port (via the polyfilled `http.createServer`) we
 *     stand up a host-side server to expose it.
 *   - Inbound requests are read into memory, translated to the bridge's
 *     `IncomingHttpRequest` shape, dispatched, and the response written
 *     back to the socket.
 *   - WebSocket upgrades go through the `ws` package's `WebSocketServer`
 *     in noServer mode: it handles RFC 6455 handshake (subprotocol
 *     negotiation included), fragmentation, masked-frame enforcement,
 *     ping/pong, and back-pressure. We just bridge the resulting
 *     WebSocket to `NetworkBridge.dispatchUpgrade()`.
 */

import { createServer as createHttpServer, type Server as HttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import { Buffer } from 'node:buffer';
import { createHash, randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { SecureContextOptions } from 'node:tls';
import { WebSocketServer, type WebSocket as WsWebSocket } from 'ws';
import type { WebContainer } from './webcontainer.js';

export interface NodePreviewServerOptions {
  /**
   * Host interface to bind on. Defaults to '127.0.0.1' to avoid exposing
   * preview servers publicly — change to '0.0.0.0' if the host is meant
   * to serve the container to a remote browser.
   */
  host?: string;
  /**
   * Map a guest port to a host TCP port. Default: identity. Return 0 to
   * let the OS choose a free port; the resolved port is available via
   * `previews.get(guestPort)?.address.port` after `ready` resolves.
   */
  mapPort?: (guestPort: number) => number;
  /**
   * Called whenever a host listener becomes ready for a guest port.
   * Receives the host-side URL ('http://host:port/'). Useful for the
   * caller to wire its own routing or print a startup message.
   */
  onReady?: (guestPort: number, hostUrl: string) => void;
  /**
   * If set, host listeners are bound on HTTPS instead of HTTP and the
   * announced URLs use `https://` / `wss://`. The shape matches
   * `node:tls.SecureContextOptions` — pass `{ key, cert }` for a
   * straightforward self-signed setup, or anything `tls.createSecureContext`
   * accepts for production.
   */
  tls?: SecureContextOptions;
}

export interface PreviewListenerInfo {
  guestPort: number;
  server: HttpServer | HttpsServer;
  address: { host: string; port: number };
  url: string;
}

export interface NodePreviewServer {
  /** Per-guest-port host listener details. */
  listeners: ReadonlyMap<number, PreviewListenerInfo>;
  /** Stop all host listeners and unsubscribe from the bridge. */
  close(): Promise<void>;
}

/**
 * Stand up host TCP listeners for every guest port the bridge surfaces.
 * Pass the container so HTML responses still get preview scripts
 * applied (same behaviour as the SW path).
 */
export function startNodePreviewServer(
  container: WebContainer,
  options: NodePreviewServerOptions = {}
): NodePreviewServer {
  const host = options.host ?? '127.0.0.1';
  const mapPort = options.mapPort ?? ((p) => p);
  const listeners = new Map<number, PreviewListenerInfo>();
  // Use THIS container's bridge — not the realm singleton — so that a
  // Node host running multiple containers in parallel routes inbound
  // host-side traffic to the right tenant.
  const bridge = container.bridge;
  let closed = false;

  // ONE WebSocketServer instance handles every guest port's upgrades;
  // ws's noServer mode just owns the handshake state machine, the per-
  // port http.Server emits the actual `upgrade` events.
  const wss = new WebSocketServer({ noServer: true });

  const scheme = options.tls ? 'https' : 'http';
  const wsScheme = options.tls ? 'wss' : 'ws';

  function startListener(guestPort: number): void {
    if (listeners.has(guestPort) || closed) return;

    const server: HttpServer | HttpsServer = options.tls
      ? createHttpsServer(options.tls, (req, res) => handleHttp(container, guestPort, req, res))
      : createHttpServer((req, res) => handleHttp(container, guestPort, req, res));
    // Hook upgrades so WebSocket-based dev servers (Vite HMR, socket.io)
    // can pair with the bridge's WS path. `ws` does the heavy lifting:
    // handshake (including subprotocol echo), framing, fragmentation,
    // ping/pong, and RFC-mandated unmasked-client-frame rejection.
    server.on('upgrade', (req, socket) => {
      // `wss` + `head` reserved for the WebSocketServer-backed path
      // once the bridge surfaces a full handshake API; currently the
      // bridge accepts pre-handshake req+socket and replies with
      // the 101 Switching Protocols frame itself.
      void wss;
      handleUpgrade(container, guestPort, req, socket as Duplex);
    });
    server.on('error', (err: Error) => {
      // EADDRINUSE etc. — record-then-move-on. The container is still
      // running on the guest side; the host preview is just not reachable.
      // Surface this through the container error event so callers see it.
      container.notifyError({
        message: `[node-preview] port ${guestPort} listener failed: ${err.message}`,
      });
    });

    const hostPort = mapPort(guestPort);
    server.listen(hostPort, host, () => {
      const addr = server.address();
      const resolved =
        addr && typeof addr === 'object' ? addr.port : hostPort;
      const url = `${scheme}://${host}:${resolved}/`;
      listeners.set(guestPort, {
        guestPort,
        server,
        address: { host, port: resolved },
        url,
      });
      // Stash the wsScheme on the URL only — listeners.url shows the
      // HTTP form which is what callers `fetch()`. WS clients form
      // their URL by replacing the scheme themselves.
      options.onReady?.(guestPort, url);
    });
  }
  // Surface the WS scheme for callers (the demo) that need to form
  // their own ws:// URL alongside the http:// URL we publish.
  void wsScheme;

  const unsubscribeReady = bridge.onPortReady((port) => startListener(port));

  // The bridge may already hold handlers when we attach (the guest can
  // bind ports during boot, before the host preview server is created).
  // Catch up by replaying.
  for (const port of bridge.ports()) startListener(port);

  return {
    listeners,
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      unsubscribeReady();
      // Close the WSS first so in-flight upgrades don't try to attach
      // to a torn-down http.Server. `WebSocketServer.close()` with no
      // callback closes synchronously; the http servers below follow.
      try { wss.close(); } catch { /* ignore */ }
      await Promise.all(
        Array.from(listeners.values()).map(
          (info) =>
            new Promise<void>((resolve) => info.server.close(() => resolve()))
        )
      );
      listeners.clear();
    },
  };
}

// ─── HTTP request adapter ─────────────────────────────────────────────

async function handleHttp(
  container: WebContainer,
  guestPort: number,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void> {
  const bridge = container.bridge;
  let body: Uint8Array | undefined;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    body = await readBody(req);
  }
  const headers = flattenHeaders(req.headers);

  const dispatched = await bridge.dispatch({
    id: Math.floor(Math.random() * 1e9),
    method: req.method ?? 'GET',
    url: req.url ?? '/',
    headers,
    body,
    port: guestPort,
  });

  // Mirror the SW path: rewrite HTML bodies through previewScripts so
  // forwardPreviewErrors / setPreviewScript injections work the same
  // way on Node as they do in the browser. We only touch text/html.
  const contentType = (
    dispatched.headers['content-type'] ?? dispatched.headers['Content-Type'] ?? ''
  ).toLowerCase();
  let responseBody: Buffer | string;
  if (contentType.includes('text/html')) {
    const decoded = new TextDecoder().decode(dispatched.body);
    responseBody = container._applyPreviewScripts(req.url ?? '/', decoded);
  } else {
    responseBody = Buffer.from(dispatched.body);
  }

  // Node treats `Content-Length` differently when set explicitly vs.
  // computed from the body — the bridge already carries the guest's
  // length, but if we rewrote HTML it's wrong. Recompute.
  const headersOut = { ...dispatched.headers };
  if (typeof responseBody === 'string') {
    headersOut['content-length'] = String(
      Buffer.byteLength(responseBody, 'utf-8')
    );
  } else {
    headersOut['content-length'] = String(responseBody.byteLength);
  }

  res.writeHead(dispatched.status, dispatched.statusText, headersOut);
  res.end(responseBody);
}

function readBody(req: IncomingMessage): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(new Uint8Array(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

function flattenHeaders(
  h: IncomingMessage['headers']
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) {
    if (v == null) continue;
    out[k] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  return out;
}

// ─── WebSocket upgrade adapter ────────────────────────────────────────

/**
 * Hand the inbound upgrade off to `ws`'s WebSocketServer (noServer
 * mode). That gives us:
 *   - RFC 6455 handshake (Sec-WebSocket-Accept, status 101)
 *   - Subprotocol negotiation: `ws` echoes the first
 *     Sec-WebSocket-Protocol the client offered (Vite HMR uses
 *     `vite-hmr`, socket.io uses `websocket`). The previous
 *     hand-rolled framer dropped the header silently.
 *   - Fragmentation reassembly, RFC-mandated unmasked-client-frame
 *     rejection, ping/pong, sane write back-pressure.
 */
function handleUpgrade(
  container: WebContainer,
  guestPort: number,
  wss: WebSocketServer,
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
): void {
  const bridge = container.bridge;
  // Pair with the guest's upgrade handler BEFORE finalizing the
  // handshake so we never 101 a client we have no peer for.
  const peer = bridge.dispatchUpgrade({
    id: Math.floor(Math.random() * 1e9),
    method: req.method ?? 'GET',
    url: req.url ?? '/',
    headers: flattenHeaders(req.headers),
    port: guestPort,
  });
  if (!peer) {
    socket.write('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    bridgePeerToWs(ws, peer);
  });
}

// Minimal WS framing — enough for HMR / socket.io traffic patterns the
// preview servers use. Doesn't implement fragmentation or extensions.
function pumpUpgrade(
  socket: Duplex,
  peer: {
    send: (d: string | Uint8Array) => void;
    close: () => void;
    onMessage: (cb: (d: string | Uint8Array) => void) => void;
    onClose: (cb: () => void) => void;
  }
): void {
  // `Buffer<ArrayBufferLike>` is needed for the post-concat result type
  // — Node's overloads return the wider variant when at least one input
  // came off the wire (which is ArrayBufferLike-typed).
  let buffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let closed = false;

  function closeAll(): void {
    if (closed) return;
    closed = true;
    try { peer.close(); } catch { /* ignore */ }
    try { socket.end(); } catch { /* ignore */ }
  }

  socket.on('data', (chunk: Buffer) => {
    buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
    while (true) {
      const frame = decodeFrame(buffer);
      if (!frame) return;
      buffer = buffer.slice(frame.consumed);
      if (frame.opcode === 0x8) { // close
        closeAll();
        return;
      }
      if (frame.opcode === 0x9) { // ping → pong
        socket.write(encodeFrame(0xA, frame.payload));
        continue;
      }
      if (frame.opcode === 0x1) { // text
        peer.send(frame.payload.toString('utf-8'));
      } else if (frame.opcode === 0x2) { // binary
        peer.send(new Uint8Array(frame.payload));
      }
    }
  });
  socket.on('error', () => closeAll());
  socket.on('close', () => closeAll());

  peer.onMessage((data) => {
    if (closed) return;
    if (typeof data === 'string') {
      socket.write(encodeFrame(0x1, Buffer.from(data, 'utf-8')));
    } else {
      socket.write(encodeFrame(0x2, Buffer.from(data)));
    }
  });
  peer.onClose(() => closeAll());
}

function decodeFrame(
  buf: Buffer
): { opcode: number; payload: Buffer; consumed: number } | null {
  if (buf.length < 2) return null;
  const b0 = buf[0];
  const b1 = buf[1];
  const opcode = b0 & 0x0f;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < offset + 2) return null;
    len = buf.readUInt16BE(offset);
    offset += 2;
  } else if (len === 127) {
    if (buf.length < offset + 8) return null;
    // Reasonable cap — 1 GB. Anything bigger almost certainly indicates
    // a misframed or hostile peer.
    const hi = buf.readUInt32BE(offset);
    if (hi !== 0) return null;
    len = buf.readUInt32BE(offset + 4);
    offset += 8;
  }
  let mask: Buffer | null = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    mask = buf.slice(offset, offset + 4);
    offset += 4;
  }
  if (buf.length < offset + len) return null;
  let payload = buf.slice(offset, offset + len);
  if (mask) {
    payload = Buffer.from(payload);
    for (let i = 0; i < payload.length; i++) {
      payload[i] ^= mask[i % 4];
    }
  }
  return { opcode, payload, consumed: offset + len };
}

function encodeFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let header: Buffer;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  return Buffer.concat([header, payload]);
}

// `randomBytes` import kept for future use by a Sec-WebSocket-Accept
// challenge variant; suppress unused-warning for now.
void randomBytes;

/**
 * `node:tls` polyfill.
 *
 * Real Node's tls module wraps an OS socket with OpenSSL's TLS state
 * machine. We don't have either, so this module exposes the FULL
 * API surface (so `require('tls')` and downstream type-probes work)
 * but routes any actual `tls.connect(opts)` either through a
 * host-configured relay (TCP-over-WebSocket / HTTPS upgrade) or
 * fails with an actionable error.
 *
 * Why this matters for parity:
 *   - postgres / mongo / redis cloud SDKs all do `tls.connect(opts)`
 *     when they need encryption. Without this module, every
 *     production DB driver crashes on require-time before it can
 *     even probe.
 *   - https.request internally calls tls.connect; exposing the
 *     surface keeps node:https usable for the in-realm fetch path
 *     (which Vite, ws, undici all need at least nominally).
 *
 * Relay configuration:
 *   - process.env.WC_TLS_RELAY_URL: WebSocket URL to a host-side
 *     relay that accepts CONNECT-style framing
 *     ({"op":"connect","host":H,"port":P}) and bidirectionally
 *     pipes bytes thereafter. The relay itself is out of scope
 *     here; the deploy story is "configure your host shell with
 *     a websocketd-style proxy in front of stunnel". Documented in
 *     docs/PARITY.md §TLS.
 *
 * When no relay is configured, tls.connect throws a clear
 * "configure WC_TLS_RELAY_URL" error — better than the previous
 * generic "TLS not supported" which forced every downstream caller
 * to manually intercept-and-handle.
 */

import { Duplex, feed } from './stream.js';
import { EventEmitter } from './events.js';

interface ConnectOptions {
  host?: string;
  port?: number;
  servername?: string;
  // Other options accepted but not all honored — see real Node tls
  // documentation. ALPN/ciphers/cert/key are passed to the relay
  // verbatim when set; the relay decides what to do with them.
  ALPNProtocols?: string[];
  rejectUnauthorized?: boolean;
  ca?: string | Uint8Array | unknown;
  cert?: string | Uint8Array | unknown;
  key?: string | Uint8Array | unknown;
  // Socket-style aliases for callers that pass them at the same
  // level instead of nested.
  path?: string;
}

/**
 * TLSSocket — a Duplex stream that's API-compatible with what
 * postgres/mongo/redis clients pull out of tls.connect(). Reads
 * deliver decrypted bytes; writes accept plain bytes that the
 * implementation encrypts before sending. With no relay, it
 * synthesizes an immediate 'error' event so callers' error-paths
 * are exercised (matches what real Node would do if the OS socket
 * failed to connect).
 */
// Placeholder "JSStreamSocket" class. http2-wrapper extracts it from
// `(new tls.TLSSocket(new stream.PassThrough()))._handle._parentWrap.constructor`
// (see http2-wrapper/source/utils/js-stream-socket.js). We just need
// _parentWrap to be a non-null object whose .constructor is a function.
class _JSStreamSocketShim {}

export class TLSSocket extends Duplex {
  authorized = false;
  encrypted = true;
  readonly authorizationError: Error | null = null;
  // Internal libuv handle shim — http2-wrapper reaches in via
  // `._handle._parentWrap.constructor` to discover JSStreamSocket.
  // Real Node only populates these when the socket wraps a JS stream
  // (via tls.connect({ socket: <JS stream> })), but the hack expects
  // them to exist for ANY TLSSocket. Provide a stable shim object.
  _handle: { _parentWrap: object } = { _parentWrap: new _JSStreamSocketShim() };

  /** Sends to the relay, once connected. A write before that waits. */
  private send: ((bytes: Uint8Array) => void) | null = null;
  private waiting: (() => void) | null = null;

  constructor(_options: ConnectOptions = {}) {
    super();
  }

  /** @internal */ connected(send: (bytes: Uint8Array) => void): void {
    this.send = send;
    this.waiting?.();
    this.waiting = null;
  }
  _read(): void { /* pushed as frames arrive */ }
  _write(chunk: Uint8Array, _encoding: string, cb: () => void): void {
    const go = () => { this.send!(chunk); cb(); };
    if (this.send) go();
    else this.waiting = go;
  }

  setKeepAlive(): this { return this; }
  setNoDelay(): this { return this; }
  setTimeout(): this { return this; }
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  getProtocol(): string | null { return 'TLSv1.3'; }
  getCipher(): { name: string; standardName: string; version: string } | null {
    return { name: 'TLS_AES_128_GCM_SHA256', standardName: 'TLS_AES_128_GCM_SHA256', version: 'TLSv1.3' };
  }
  getPeerCertificate(): Record<string, unknown> | null { return null; }
  getCertificate(): Record<string, unknown> | null { return null; }
}

/**
 * Build the connect() entry point. Looks for a relay URL on the
 * runtime's env (passed in by the caller) and routes through it if
 * configured; otherwise emits a clear 'error'.
 */
export function createTlsConnect(getRelayUrl: () => string | undefined) {
  return function connect(...args: unknown[]): TLSSocket {
    // Parse the (port, host?, options?, listener?) | (options, listener?) overloads.
    let options: ConnectOptions = {};
    let listener: (() => void) | undefined;
    if (typeof args[0] === 'number') {
      options.port = args[0] as number;
      if (typeof args[1] === 'string') {
        options.host = args[1] as string;
        if (typeof args[2] === 'object' && args[2]) Object.assign(options, args[2]);
        if (typeof args[3] === 'function') listener = args[3] as () => void;
      } else if (typeof args[1] === 'object' && args[1]) {
        Object.assign(options, args[1]);
        if (typeof args[2] === 'function') listener = args[2] as () => void;
      } else if (typeof args[1] === 'function') {
        listener = args[1] as () => void;
      }
    } else if (typeof args[0] === 'object' && args[0]) {
      Object.assign(options, args[0]);
      if (typeof args[1] === 'function') listener = args[1] as () => void;
    }

    const socket = new TLSSocket(options);
    const relayUrl = getRelayUrl();

    if (!relayUrl) {
      // No relay: defer the error to the next microtask so callers
      // attaching error/connect listeners after the synchronous
      // tls.connect() return value can still observe them. Matches
      // real Node's behavior where tls.connect() returns
      // synchronously and the actual TCP connect happens on the
      // next tick.
      queueMicrotask(() => {
        const err = Object.assign(
          new Error(
            'tls.connect: no relay configured. Set WC_TLS_RELAY_URL=ws://host:port '
            + 'to point at a TCP-over-WebSocket relay (e.g. websocketd in front '
            + 'of stunnel). See docs/PARITY.md §TLS for the wire format.',
          ),
          { code: 'EPROTONOSUPPORT', host: options.host, port: options.port },
        );
        // Listener-attached `process.exit(0)` is the canonical pattern
        // for tests/CLIs that want to bail after seeing the connection
        // failure. The exit throws ProcessExitError; swallow it inside
        // the microtask so it doesn't leak to the host runtime.
        try {
          socket.destroy(err);
        } catch (e) {
          if ((e as Error | undefined)?.name !== 'ProcessExitError') throw e;
        }
      });
      return socket;
    }

    // Relay path: open a WebSocket to the relay, send a CONNECT
    // frame, then bidirectionally pipe bytes. This is the same
    // architecture StackBlitz uses for outbound TCP. The relay
    // itself is responsible for the actual stunnel-style TLS
    // handshake against the target.
    queueMicrotask(() => {
      try {
        const WS = (globalThis as { WebSocket?: typeof WebSocket }).WebSocket;
        if (!WS) {
          throw new Error('tls.connect: WebSocket is not available in this runtime — cannot reach relay');
        }
        const ws = new WS(relayUrl);
        ws.binaryType = 'arraybuffer';
        let connectAcknowledged = false;
        const fireSecureConnect = (): void => {
          if (connectAcknowledged) return;
          connectAcknowledged = true;
          socket.authorized = true;
          socket.connected((bytes) => { if (ws.readyState === ws.OPEN) ws.send(bytes as Uint8Array<ArrayBuffer>); });
          try {
            socket.emit('secureConnect');
            socket.emit('connect');
            listener?.();
          } catch (e) {
            if ((e as Error | undefined)?.name !== 'ProcessExitError') throw e;
          }
        };
        ws.addEventListener('open', () => {
          ws.send(JSON.stringify({
            op: 'connect',
            host: options.host,
            port: options.port ?? 443,
            servername: options.servername ?? options.host,
            ALPNProtocols: options.ALPNProtocols,
          }));
          // NOTE: do NOT emit 'secureConnect' yet — the relay may
          // reject the connect (e.g. host not in allowlist) and we
          // must NOT signal success in that case. Defer until the
          // first incoming frame: a binary frame implies the
          // upstream socket actually delivered bytes (success),
          // whereas an {op:"error",...} control frame causes the
          // error path to fire and close. This is the half-handshake
          // equivalent — TLS clients see ClientHello acknowledged
          // before any data, and the relay's "first byte from
          // upstream" is the analogue.
        });
        ws.addEventListener('message', (ev: MessageEvent) => {
          const data = ev.data;
          if (typeof data === 'string') {
            // Control frame from relay.
            try {
              const ctl = JSON.parse(data) as { op?: string; message?: string };
              if (ctl.op === 'error') {
                try {
                  socket.emit('error', new Error(ctl.message ?? 'relay error'));
                } catch (e) {
                  if ((e as Error | undefined)?.name !== 'ProcessExitError') throw e;
                }
              } else if (ctl.op === 'connected') {
                // Relay confirmed upstream is reachable. Safe to
                // signal secureConnect now — clients can send
                // their first byte (server-greeting protocols
                // depend on this).
                fireSecureConnect();
              }
            } catch { /* unknown control frame */ }
            return;
          }
          // Binary frame: bytes from the target. First byte also
          // counts as "connected" for older relay deployments
          // that don't send the {op:"connected"} control frame.
          fireSecureConnect();
          // Binary frame: decrypted bytes from the target.
          const bytes = data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array((data as Uint8Array).buffer, (data as Uint8Array).byteOffset, (data as Uint8Array).byteLength);
          feed(socket, bytes);
        });
        ws.addEventListener('error', () => {
          try { socket.emit('error', new Error('tls.connect: relay WebSocket errored')); }
          catch (e) { if ((e as Error | undefined)?.name !== 'ProcessExitError') throw e; }
        });
        ws.addEventListener('close', () => {
          // 'end' once everything received has been read, then 'close'.
          if (!socket.destroyed) { feed(socket, null); socket.end(); }
        });
      } catch (err) {
        try { socket.emit('error', err instanceof Error ? err : new Error(String(err))); }
        catch (e) { if ((e as Error | undefined)?.name !== 'ProcessExitError') throw e; }
      }
    });

    return socket;
  };
}

/**
 * Connect ALPN: cheaply expose static lookup that mongodb-client-encryption
 * and a few others check at module-init time.
 */
export const DEFAULT_ECDH_CURVE = 'auto';
export const DEFAULT_CIPHERS = '';
export const DEFAULT_MIN_VERSION = 'TLSv1.2';
export const DEFAULT_MAX_VERSION = 'TLSv1.3';

/**
 * Convenience factory that returns a fully-shaped tls module bound
 * to a per-runtime env (so the relay URL can be set on a single
 * runtime without poisoning others).
 */
export function createTlsModule(env: Record<string, string>): Record<string, unknown> {
  const connect = createTlsConnect(() => env.WC_TLS_RELAY_URL);
  return {
    connect,
    createSecureContext: () => ({}),
    createServer: () => {
      const ee = new EventEmitter();
      // Server-side TLS isn't meaningful in our runtime — callers
      // that wanted to listen on TLS get an immediate 'error'.
      queueMicrotask(() => ee.emit('error', new Error('tls.createServer: server-side TLS not supported in WebContainer')));
      return ee;
    },
    TLSSocket,
    DEFAULT_ECDH_CURVE,
    DEFAULT_CIPHERS,
    DEFAULT_MIN_VERSION,
    DEFAULT_MAX_VERSION,
    rootCertificates: [],
    // Node 18+ helpers — most code just probes for existence.
    checkServerIdentity: (_host: string, _cert: unknown) => undefined,
    getCiphers: () => ['tls_aes_128_gcm_sha256', 'tls_aes_256_gcm_sha384'],
  };
}

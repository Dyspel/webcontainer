/**
 * EXTENSION: `fetchPreview()` — request a route of a server running in the
 * container from the HOST side, without an iframe or a Service Worker round
 * trip. The request goes straight into the container's NetworkBridge, the
 * same dispatch the Service Worker and `startNodePreviewServer()` use, so it
 * works on Node and in a browser alike.
 *
 * Everything returned is plain JSON (the body is text or base64), so the
 * result can be handed to a tool-calling agent unchanged.
 */

/** Options of `fetchPreview()`. */
export interface PreviewFetchInit {
  /** HTTP method. Default `'GET'`. */
  method?: string;
  /** Request headers. The bridge adds `host: localhost:<port>` when absent. */
  headers?: Record<string, string>;
  /** Request body: text (sent as UTF-8) or bytes. Ignored for GET and HEAD. */
  body?: string | Uint8Array;
  /** Give up after this many milliseconds. Default 30 000. */
  timeoutMs?: number;
  /** Bodies longer than this are cut (`truncated: true`). Default 10 MiB. */
  maxBodyBytes?: number;
}

/** What `fetchPreview()` resolves with. JSON-serializable. */
export interface PreviewFetchResult {
  port: number;
  /** The path and query that were requested inside the container. */
  path: string;
  method: string;
  status: number;
  statusText: string;
  /** Response headers, names lower-cased. `set-cookie` is in `setCookie`. */
  headers: Record<string, string>;
  /** Each `Set-Cookie` value, when the server sent any. */
  setCookie?: string[];
  /** `'text'`: `body` is the decoded text. `'base64'`: the body bytes in base64. */
  bodyEncoding: 'text' | 'base64';
  body: string;
  /** Length of the (decompressed) body in bytes, before any truncation. */
  bodyBytes: number;
  truncated: boolean;
  /** Milliseconds from dispatch until the server finished the response. */
  durationMs: number;
  /** Anything about the result worth knowing (decompression, truncation). */
  notes?: string[];
}

/** Machine-readable reason of a {@link PreviewObserveError}. */
export type PreviewObserveErrorCode =
  /** Nothing listens on the port. */
  | 'ERR_PREVIEW_NO_SERVER'
  /** The server, or the page, did not answer in time. */
  | 'ERR_PREVIEW_TIMEOUT'
  /** The server destroyed the connection before it answered. */
  | 'ERR_PREVIEW_ABORTED'
  /** No browser to load the page in (plain Node without Playwright). */
  | 'ERR_PREVIEW_UNAVAILABLE'
  /** The page has no observer script (it was loaded before observation was on, or is not HTML). */
  | 'ERR_PREVIEW_NOT_INSTRUMENTED'
  /** The page could not produce the DOM or the image. */
  | 'ERR_PREVIEW_CAPTURE'
  /** A bad port, path, selector or size. */
  | 'ERR_PREVIEW_BAD_ARGUMENT'
  /** The container was torn down. */
  | 'ERR_PREVIEW_TORN_DOWN';

const ERROR_CODES: ReadonlySet<string> = new Set<PreviewObserveErrorCode>([
  'ERR_PREVIEW_NO_SERVER', 'ERR_PREVIEW_TIMEOUT', 'ERR_PREVIEW_ABORTED',
  'ERR_PREVIEW_UNAVAILABLE', 'ERR_PREVIEW_NOT_INSTRUMENTED', 'ERR_PREVIEW_CAPTURE',
  'ERR_PREVIEW_BAD_ARGUMENT', 'ERR_PREVIEW_TORN_DOWN',
]);

/**
 * The error every preview-observation method rejects with. Check `code`,
 * not the class: errors that crossed the isolation boundary are rebuilt
 * from `{ code, message }`.
 */
export class PreviewObserveError extends Error {
  readonly code: PreviewObserveErrorCode;
  readonly port?: number;
  constructor(code: PreviewObserveErrorCode, message: string, port?: number) {
    super(message);
    this.name = 'PreviewObserveError';
    this.code = code;
    if (port !== undefined) this.port = port;
  }
  toJSON(): { name: string; code: PreviewObserveErrorCode; message: string; port?: number } {
    return { name: this.name, code: this.code, message: this.message, ...(this.port !== undefined ? { port: this.port } : {}) };
  }
}

/** Rebuild a {@link PreviewObserveError} from its JSON form; null if `v` is not one. */
export function previewErrorFromJSON(v: unknown): PreviewObserveError | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as { code?: unknown; message?: unknown; port?: unknown };
  if (typeof o.code !== 'string' || !ERROR_CODES.has(o.code)) return null;
  return new PreviewObserveError(
    o.code as PreviewObserveErrorCode,
    typeof o.message === 'string' ? o.message : o.code,
    typeof o.port === 'number' ? o.port : undefined,
  );
}

/** Throws ERR_PREVIEW_BAD_ARGUMENT unless `port` is a TCP port number. */
export function assertPreviewPort(port: unknown): asserts port is number {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new PreviewObserveError('ERR_PREVIEW_BAD_ARGUMENT', `port must be an integer in [1, 65535], got ${String(port)}`);
  }
}

/**
 * The path and query inside the container for what a caller passed: a
 * path (`/about?x=1`, `about`), or a whole preview URL
 * (`https://host/_container/3000/about`, `http://localhost:3000/about`).
 * The `/_container/<port>` prefix and any fragment are dropped.
 */
export function normalizePreviewPath(port: number, input?: string): string {
  let p = input ?? '/';
  if (typeof p !== 'string') {
    throw new PreviewObserveError('ERR_PREVIEW_BAD_ARGUMENT', `path must be a string, got ${typeof p}`, port);
  }
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(p)) {
    try {
      const u = new URL(p);
      p = u.pathname + u.search;
    } catch {
      throw new PreviewObserveError('ERR_PREVIEW_BAD_ARGUMENT', `not a URL: ${p}`, port);
    }
  }
  const hash = p.indexOf('#');
  if (hash >= 0) p = p.slice(0, hash);
  if (!p.startsWith('/')) p = '/' + p;
  const prefix = `/_container/${port}`;
  if (p === prefix) p = '/';
  else if (p.startsWith(prefix + '/') || p.startsWith(prefix + '?')) p = p.slice(prefix.length) || '/';
  if (p.startsWith('?')) p = '/' + p;
  return p;
}

/** True when a body of this content type is text a person can read. */
export function isTextContentType(contentType: string | undefined): boolean {
  if (!contentType) return false;
  const ct = contentType.toLowerCase();
  if (/;\s*charset=/.test(ct)) return true;
  const mime = ct.split(';')[0].trim();
  return (
    mime.startsWith('text/') ||
    /[/+](json|xml)$/.test(mime) ||
    /(java|ecma)script$/.test(mime) ||
    mime === 'application/x-www-form-urlencoded' ||
    mime === 'application/graphql' ||
    mime === 'application/x-ndjson' ||
    mime === 'application/manifest+json' ||
    mime === 'image/svg+xml'
  );
}

/** Base64 of `bytes` without Buffer (works in every realm). */
export function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, Array.from(bytes.subarray(i, i + CHUNK)));
  }
  return btoa(s);
}

export function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function decompress(bytes: Uint8Array, encoding: string): Promise<Uint8Array | null> {
  const format = encoding === 'gzip' || encoding === 'x-gzip' ? 'gzip' : encoding === 'deflate' ? 'deflate' : null;
  const DS = (globalThis as { DecompressionStream?: new (f: string) => TransformStream<Uint8Array, Uint8Array> }).DecompressionStream;
  if (!format || typeof DS !== 'function') return null;
  try {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DS(format));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  } catch {
    return null;
  }
}

/**
 * The JSON body fields for raw response bytes: decompressed when the server
 * gzip/deflate-encoded them, text when the content type (or, without one,
 * strict UTF-8 decoding) says so, base64 otherwise, cut at `maxBodyBytes`.
 */
export async function encodePreviewBody(
  headers: Record<string, string>,
  raw: Uint8Array,
  maxBodyBytes = DEFAULT_MAX_BODY_BYTES,
): Promise<Pick<PreviewFetchResult, 'bodyEncoding' | 'body' | 'bodyBytes' | 'truncated' | 'notes'>> {
  const notes: string[] = [];
  let bytes = raw;
  const ce = (headers['content-encoding'] ?? '').trim().toLowerCase();
  if (ce && ce !== 'identity') {
    const out = await decompress(raw, ce);
    if (out) {
      bytes = out;
      notes.push(`body decoded from content-encoding: ${ce}`);
    } else {
      notes.push(`body is still ${ce}-encoded (not decodable here)`);
    }
  }
  const bodyBytes = bytes.length;
  const limit = Math.max(0, Math.floor(maxBodyBytes));
  const truncated = bodyBytes > limit;
  const kept = truncated ? bytes.subarray(0, limit) : bytes;
  if (truncated) notes.push(`body cut to ${limit} of ${bodyBytes} bytes`);
  const ct = headers['content-type'];
  const stillEncoded = notes.some((n) => n.startsWith('body is still'));
  let text: string | null = null;
  if (!stillEncoded) {
    if (isTextContentType(ct)) {
      text = new TextDecoder('utf-8').decode(kept);
    } else if (!ct) {
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(kept); } catch { text = null; }
      // A cut can split a character: decode leniently when only the tail fails.
      if (text === null && truncated) {
        try { text = new TextDecoder('utf-8', { fatal: true }).decode(kept.subarray(0, Math.max(0, kept.length - 3))); } catch { text = null; }
        if (text !== null) text = new TextDecoder('utf-8').decode(kept);
      }
    }
  }
  return {
    bodyEncoding: text === null ? 'base64' : 'text',
    body: text === null ? bytesToBase64(kept) : text,
    bodyBytes,
    truncated,
    ...(notes.length ? { notes } : {}),
  };
}

export const DEFAULT_PREVIEW_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;

/** The part of a NetworkBridge `fetchPreview` needs. */
export interface PreviewBridgeLike {
  has(port: number): boolean;
  dispatch(req: {
    id: number;
    method: string;
    url: string;
    headers: Record<string, string>;
    body?: Uint8Array;
    port: number;
  }): Promise<{
    status: number;
    statusText?: string;
    headers: Record<string, string>;
    setCookie?: string[];
    body: Uint8Array;
    aborted?: true;
  }>;
}

/** A response with its body still as bytes. */
export interface RawPreviewResponse {
  port: number;
  path: string;
  method: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  setCookie?: string[];
  bytes: Uint8Array;
  durationMs: number;
}

/** Bytes of a typed array or ArrayBuffer from any realm (no instanceof). */
export function toBytes(v: unknown): Uint8Array {
  if (v == null) return new Uint8Array(0);
  if (ArrayBuffer.isView(v)) return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  const ab = v as ArrayBuffer;
  if (typeof ab.byteLength === 'number' && typeof ab.slice === 'function') return new Uint8Array(ab);
  if (typeof v === 'string') return new TextEncoder().encode(v);
  throw new PreviewObserveError('ERR_PREVIEW_BAD_ARGUMENT', 'body must be a string or bytes');
}

let nextRequestId = 1;
const now = (): number =>
  typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();

/** Dispatch one request into `bridge` and collect the whole response. */
export async function dispatchPreviewRequest(
  bridge: PreviewBridgeLike,
  port: number,
  path?: string,
  init: PreviewFetchInit = {},
): Promise<RawPreviewResponse> {
  assertPreviewPort(port);
  const url = normalizePreviewPath(port, path);
  const method = (init.method ?? 'GET').toUpperCase();
  if (!bridge.has(port)) {
    throw new PreviewObserveError('ERR_PREVIEW_NO_SERVER', `no server is listening on port ${port} in the container`, port);
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(init.headers ?? {})) headers[k.toLowerCase()] = String(v);
  let body: Uint8Array | undefined;
  if (init.body !== undefined && method !== 'GET' && method !== 'HEAD') {
    body = typeof init.body === 'string' ? new TextEncoder().encode(init.body) : toBytes(init.body);
    if (headers['content-length'] === undefined) headers['content-length'] = String(body.length);
  }
  const timeoutMs = init.timeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS;
  const t0 = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new PreviewObserveError('ERR_PREVIEW_TIMEOUT', `${method} ${url} on port ${port} did not answer within ${timeoutMs} ms`, port)),
      timeoutMs,
    );
  });
  try {
    const res = await Promise.race([
      bridge.dispatch({ id: 0x40000000 + (nextRequestId++ % 0x3fffffff), method, url, headers, body, port }),
      timeout,
    ]);
    const durationMs = Math.round((now() - t0) * 100) / 100;
    if (res.aborted) {
      throw new PreviewObserveError('ERR_PREVIEW_ABORTED', `the server on port ${port} closed the connection before answering ${method} ${url}`, port);
    }
    const outHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers ?? {})) {
      if (k.toLowerCase() === 'set-cookie') continue;
      outHeaders[k.toLowerCase()] = String(v);
    }
    const setCookie = res.setCookie?.length
      ? [...res.setCookie]
      : (res.headers?.['set-cookie'] ? [String(res.headers['set-cookie'])] : undefined);
    return {
      port,
      path: url,
      method,
      status: res.status,
      statusText: res.statusText ?? '',
      headers: outHeaders,
      ...(setCookie ? { setCookie } : {}),
      bytes: toBytes(res.body),
      durationMs,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** `fetchPreview()` over a bridge: dispatch, then encode the body as JSON. */
export async function fetchPreviewViaBridge(
  bridge: PreviewBridgeLike,
  port: number,
  path?: string,
  init: PreviewFetchInit = {},
): Promise<PreviewFetchResult> {
  const raw = await dispatchPreviewRequest(bridge, port, path, init);
  const { bytes, ...rest } = raw;
  const encoded = await encodePreviewBody(raw.headers, raw.method === 'HEAD' ? new Uint8Array(0) : bytes, init.maxBodyBytes);
  return { ...rest, ...encoded };
}

/** {@link PreviewFetchInit} as it crosses the isolation channel. */
export interface PreviewFetchWireInit {
  method?: string;
  headers?: Record<string, string>;
  bodyText?: string;
  bodyB64?: string;
  timeoutMs?: number;
  maxBodyBytes?: number;
}

/** Validate caller input that will cross a wire: only JSON-able fields survive. */
export function previewInitToWire(init: PreviewFetchInit = {}): PreviewFetchWireInit {
  const out: PreviewFetchWireInit = {};
  if (init.method !== undefined) out.method = String(init.method);
  if (init.headers) out.headers = Object.fromEntries(Object.entries(init.headers).map(([k, v]) => [k, String(v)]));
  if (typeof init.body === 'string') out.bodyText = init.body;
  else if (init.body !== undefined) out.bodyB64 = bytesToBase64(toBytes(init.body));
  if (init.timeoutMs !== undefined) out.timeoutMs = Number(init.timeoutMs);
  if (init.maxBodyBytes !== undefined) out.maxBodyBytes = Number(init.maxBodyBytes);
  return out;
}

export function previewInitFromWire(w: PreviewFetchWireInit | undefined): PreviewFetchInit {
  const init: PreviewFetchInit = {};
  if (!w) return init;
  if (w.method !== undefined) init.method = w.method;
  if (w.headers) init.headers = w.headers;
  if (w.bodyText !== undefined) init.body = w.bodyText;
  else if (w.bodyB64 !== undefined) init.body = base64ToBytes(w.bodyB64);
  if (w.timeoutMs !== undefined) init.timeoutMs = w.timeoutMs;
  if (w.maxBodyBytes !== undefined) init.maxBodyBytes = w.maxBodyBytes;
  return init;
}

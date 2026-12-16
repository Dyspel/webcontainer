/**
 * Route the guest's global `fetch` through the P4a outbound relay.
 *
 * WHY THIS EXISTS: P4a gave `node:http`/`node:https` a relay seam
 * (`globalThis.__wc_outboundFetch`) so a host handler can perform outbound
 * calls the guest realm cannot make itself (opaque origin, CORS). But guest
 * `fetch` was the realm's NATIVE fetch, hoisted unchanged — so the relay only
 * covered half the outbound surface.
 *
 * That gap is what blocked `require('axios')` from reaching the relay: axios
 * selects its browser build here and that build's adapter uses `fetch`/XHR,
 * never `node:http`. Fixing it one library at a time (or by flipping export
 * conditions so axios picks its node build) would leave every other
 * browser-targeted client — ky, supabase-js, openai, undici-less SDKs —
 * bypassing the relay. Wrapping `fetch` fixes the class.
 *
 * SCOPE, deliberately narrow:
 *   - Only absolute http(s) URLs are relayed. Relative URLs address the
 *     guest's own preview server and must keep going through the service
 *     worker; sending those to a host handler would break preview routing.
 *   - With no handler installed, this is a straight pass-through to native
 *     fetch — the default path stays byte-identical to before.
 *   - Any failure to normalise a request falls back to native fetch rather
 *     than failing the call.
 */

/** Marker so repeated per-module hoists don't wrap the wrapper. */
const RELAY_MARK = '__wc_relayFetchInstalled';

/**
 * Re-entrancy depth. A relay handler performs the outbound call itself, and
 * the natural way to write one is `await fetch(req.url, …)`. When handler and
 * guest share a realm — the Node-hosted kernel, and every test that installs a
 * handler — that call re-enters this wrapper and recurses until the stack
 * blows. Guard: while a relay call is in flight, fetch goes direct.
 *
 * Honest limitation of the single-realm case: an UNRELATED guest fetch issued
 * while a relay call is in flight also goes direct. In the browser deployment
 * the handler runs in the host realm and the guest in a worker, so this
 * counter is never non-zero on the guest side and the limitation does not
 * apply there. Recursing to a stack overflow is strictly worse than this.
 */
let relayDepth = 0;

interface RelayRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
}

interface RelayResponse {
  status: number;
  statusText?: string;
  headers?: Record<string, string>;
  body?: Uint8Array;
}

type RelayFn = (req: RelayRequest) => Promise<RelayResponse>;

/** A 204/304 response must be constructed with a null body or Response throws. */
function bodyForStatus(status: number, body?: Uint8Array): BodyInit | null {
  if (status === 204 || status === 304 || status < 200) return null;
  if (!body || body.byteLength === 0) return null;
  // Copy into a plain ArrayBuffer: the relay's view may be backed by a
  // SharedArrayBuffer, which Response rejects.
  return body.slice().buffer as ArrayBuffer;
}

/**
 * Install the relay-aware `fetch` on globalThis. Idempotent.
 *
 * The handler is read at CALL time, not here, so `setOutboundHandler()` after
 * boot still takes effect for already-loaded guest modules.
 */
export function installRelayFetch(): void {
  const gg = globalThis as unknown as Record<string, unknown>;
  // The mark lives on the function, not on globalThis: in a Node host each
  // guest has its own `fetch` (host-realm.ts), so "installed" is per guest.
  if ((gg.fetch as Record<string, unknown> | undefined)?.[RELAY_MARK]) return;

  const native = gg.fetch as typeof fetch | undefined;
  if (typeof native !== 'function') return;
  const RequestCtor = gg.Request as typeof Request | undefined;
  const ResponseCtor = gg.Response as typeof Response | undefined;
  if (!RequestCtor || !ResponseCtor) return;

  const wrapped = async function fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
    const relay = gg.__wc_outboundFetch as RelayFn | undefined;
    if (typeof relay !== 'function' || relayDepth > 0) return native(input as RequestInfo, init);

    let req: Request;
    try {
      req = new RequestCtor(input as RequestInfo, init);
    } catch {
      // Unnormalisable (e.g. a relative URL with no base) — leave it to the
      // native path, which is where preview-relative requests belong anyway.
      return native(input as RequestInfo, init);
    }

    if (!/^https?:\/\//i.test(req.url)) return native(input as RequestInfo, init);

    const headers: Record<string, string> = {};
    req.headers.forEach((value, key) => { headers[key] = value; });

    let body: Uint8Array | undefined;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      try {
        const buf = await req.arrayBuffer();
        if (buf.byteLength > 0) body = new Uint8Array(buf);
      } catch { /* no readable body — send headers only */ }
    }

    relayDepth++;
    let resp: RelayResponse;
    try {
      resp = await relay({ url: req.url, method: req.method, headers, body });
    } finally {
      relayDepth--;
    }
    return new ResponseCtor(bodyForStatus(resp.status, resp.body), {
      status: resp.status,
      statusText: resp.statusText ?? '',
      headers: resp.headers ?? {},
    });
  };

  (wrapped as unknown as Record<string, unknown>)[RELAY_MARK] = true;
  gg.fetch = wrapped;
}

/**
 * A working `XMLHttpRequest` for the guest realm, implemented over global
 * `fetch` (and therefore over the P4a outbound relay).
 *
 * WHY: the previous global was a no-op stub — `open()` and `send()` did
 * nothing and no event ever fired. It existed so modules that merely touch
 * XHR at import time don't crash, and for that it worked. But any library
 * that actually issues a request through it hangs forever, with no error and
 * no timeout, which is worse than XHR being absent: a library that
 * feature-detects would have fallen back to fetch had it not found one.
 *
 * That is not a niche path. axios's default adapter order is
 * ["xhr", "http", "fetch"], so axios picks XHR the moment one exists —
 * which is exactly why `require('axios')` + `axios.get()` never settled even
 * after the relay-aware fetch landed (docs/repros/P4-axios-require-shape.md).
 * The same applies to every client that prefers XHR when present.
 *
 * Surface is what real clients use, not the full spec: the readyState
 * machine, status/statusText, responseText/response with responseType,
 * getAllResponseHeaders/getResponseHeader, abort via AbortController,
 * timeout, and an `upload` event target (axios attaches progress listeners to
 * it). Not implemented: synchronous mode (`async === false`) — no
 * browser-realm primitive can block on a fetch — which throws rather than
 * hanging silently, and streaming progress events, which report only at
 * completion.
 */

type Listener = (ev: Record<string, unknown>) => void;

/** Minimal EventTarget-ish base: addEventListener + on<name> handler props. */
class MiniTarget {
  private listeners = new Map<string, Set<Listener>>();

  addEventListener(type: string, fn: Listener): void {
    if (typeof fn !== 'function') return;
    let set = this.listeners.get(type);
    if (!set) { set = new Set(); this.listeners.set(type, set); }
    set.add(fn);
  }

  removeEventListener(type: string, fn: Listener): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchEvent(ev: { type: string } & Record<string, unknown>): boolean {
    const handler = (this as unknown as Record<string, unknown>)[`on${ev.type}`];
    if (typeof handler === 'function') {
      try { (handler as Listener).call(this, ev); } catch { /* listener threw */ }
    }
    for (const fn of this.listeners.get(ev.type) ?? []) {
      try { fn.call(this, ev); } catch { /* listener threw */ }
    }
    return true;
  }
}

export class WcXMLHttpRequest extends MiniTarget {
  static readonly UNSENT = 0;
  static readonly OPENED = 1;
  static readonly HEADERS_RECEIVED = 2;
  static readonly LOADING = 3;
  static readonly DONE = 4;

  readonly UNSENT = 0;
  readonly OPENED = 1;
  readonly HEADERS_RECEIVED = 2;
  readonly LOADING = 3;
  readonly DONE = 4;

  readyState = 0;
  status = 0;
  statusText = '';
  response: unknown = null;
  responseText = '';
  responseType = '';
  responseURL = '';
  timeout = 0;
  withCredentials = false;
  /** axios and friends attach progress listeners here. */
  readonly upload = new MiniTarget();

  private method = 'GET';
  private url = '';
  private reqHeaders: Record<string, string> = {};
  private respHeaders: Record<string, string> = {};
  private controller: AbortController | null = null;
  private sent = false;
  private done = false;

  open(method: string, url: string, async = true): void {
    if (async === false) {
      // Better a clear throw than the silent hang this class exists to kill.
      throw new Error('XMLHttpRequest: synchronous mode is not supported in this runtime');
    }
    this.method = String(method || 'GET').toUpperCase();
    this.url = String(url);
    this.reqHeaders = {};
    this.respHeaders = {};
    this.status = 0;
    this.statusText = '';
    this.responseText = '';
    this.response = null;
    this.sent = false;
    this.done = false;
    this.setReadyState(1);
  }

  setRequestHeader(name: string, value: string): void {
    this.reqHeaders[String(name)] = String(value);
  }

  getAllResponseHeaders(): string {
    return Object.entries(this.respHeaders)
      .map(([k, v]) => `${k.toLowerCase()}: ${v}`)
      .join('\r\n');
  }

  getResponseHeader(name: string): string | null {
    const key = String(name).toLowerCase();
    for (const [k, v] of Object.entries(this.respHeaders)) {
      if (k.toLowerCase() === key) return v;
    }
    return null;
  }

  overrideMimeType(): void { /* no-op: we never sniff */ }

  abort(): void {
    if (this.done) return;
    this.done = true;
    try { this.controller?.abort(); } catch { /* already gone */ }
    this.setReadyState(4);
    this.dispatchEvent({ type: 'abort' });
    this.dispatchEvent({ type: 'loadend' });
  }

  send(body?: unknown): void {
    if (this.sent) return;
    this.sent = true;
    const g = globalThis as unknown as Record<string, unknown>;
    const doFetch = g.fetch as typeof fetch | undefined;
    if (typeof doFetch !== 'function') {
      this.fail('XMLHttpRequest: no fetch implementation available');
      return;
    }

    const AC = g.AbortController as typeof AbortController | undefined;
    this.controller = AC ? new AC() : null;

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (this.timeout > 0) {
      timer = setTimeout(() => {
        if (this.done) return;
        this.done = true;
        try { this.controller?.abort(); } catch { /* ignore */ }
        this.setReadyState(4);
        this.dispatchEvent({ type: 'timeout' });
        this.dispatchEvent({ type: 'loadend' });
      }, this.timeout);
    }

    this.dispatchEvent({ type: 'loadstart' });

    const init: RequestInit = {
      method: this.method,
      headers: this.reqHeaders,
      signal: this.controller?.signal,
    };
    if (this.method !== 'GET' && this.method !== 'HEAD' && body !== undefined && body !== null) {
      init.body = body as BodyInit;
    }

    doFetch(this.url, init)
      .then(async (resp) => {
        if (this.done) return;
        this.status = resp.status;
        this.statusText = resp.statusText ?? '';
        this.responseURL = resp.url || this.url;
        resp.headers.forEach((v, k) => { this.respHeaders[k] = v; });
        this.setReadyState(2);

        const buf = await resp.arrayBuffer();
        if (this.done) return;

        switch (this.responseType) {
          case 'arraybuffer':
            this.response = buf;
            break;
          case 'blob': {
            const BlobCtor = (globalThis as unknown as Record<string, unknown>).Blob as typeof Blob | undefined;
            this.response = BlobCtor ? new BlobCtor([buf]) : buf;
            break;
          }
          case 'json': {
            const text = new TextDecoder().decode(new Uint8Array(buf));
            this.responseText = text;
            try { this.response = JSON.parse(text); } catch { this.response = null; }
            break;
          }
          default: {
            const text = new TextDecoder().decode(new Uint8Array(buf));
            this.responseText = text;
            this.response = text;
          }
        }

        if (timer !== undefined) clearTimeout(timer);
        this.done = true;
        this.setReadyState(3);
        this.setReadyState(4);
        this.dispatchEvent({ type: 'load' });
        this.dispatchEvent({ type: 'loadend' });
      })
      .catch((err: unknown) => {
        if (timer !== undefined) clearTimeout(timer);
        if (this.done) return;
        const name = (err as { name?: string } | null)?.name;
        if (name === 'AbortError') return; // abort()/timeout already reported
        this.fail(String((err as { message?: string } | null)?.message ?? err));
      });
  }

  private fail(_message: string): void {
    this.done = true;
    this.status = 0;
    this.setReadyState(4);
    this.dispatchEvent({ type: 'error' });
    this.dispatchEvent({ type: 'loadend' });
  }

  private setReadyState(state: number): void {
    this.readyState = state;
    this.dispatchEvent({ type: 'readystatechange' });
  }
}

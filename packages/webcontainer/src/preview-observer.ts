/**
 * EXTENSION: observe the running app. Host-side half of the preview
 * observer: collects the console / error / network records preview pages
 * post (preview-observer-script.ts), keeps them in bounded per-port
 * buffers, and asks a page for its DOM or a screenshot.
 *
 * Two backends:
 *
 *   - **iframe** (a browser host, same-realm or isolated): preview pages
 *     are served by the host page's Service Worker with the observer
 *     script injected. Pages the embedder shows report too; for requests
 *     the observer loads the route in a hidden iframe of its own. All
 *     traffic is postMessage, so this also works when previews are on a
 *     different origin (`previewUrlFormat: 'subdomain'`).
 *   - **playwright** (Node, no DOM): when the optional `playwright`
 *     package is installed, pages load in headless Chromium with every
 *     request answered by the container's network bridge. Without it the
 *     DOM and screenshot calls reject with `ERR_PREVIEW_UNAVAILABLE`.
 *
 * Every result is plain JSON. Records and results that come from a page
 * are rebuilt field by field: a guest page can only ever hand the host
 * strings and numbers of bounded size.
 */

import {
  PreviewObserveError, assertPreviewPort, normalizePreviewPath, previewErrorFromJSON,
  bytesToBase64, toBytes,
  type PreviewFetchInit, type RawPreviewResponse,
} from './preview-fetch.js';
import { OBSERVER_MARK, DOM_OP_SOURCE, buildObserverScript, injectObserverScript } from './preview-observer-script.js';

// ─── Public types ─────────────────────────────────────────────────────

export type PreviewLogKind = 'console' | 'error' | 'network' | 'page';
export type PreviewConsoleLevel = 'log' | 'info' | 'warn' | 'error' | 'debug' | 'trace';

export interface PreviewSourceLocation {
  url: string;
  line: number;
  column: number;
}

interface PreviewLogBase {
  /** Increasing over the container's life, across ports: pass as `since`. */
  seq: number;
  port: number;
  /** One page load; a reload gets a new id. */
  pageId: string;
  /** The page's URL when the record was sent. */
  pageUrl: string;
  /** `'page'`: the injected observer. `'playwright'`: the Node browser. */
  source: 'page' | 'playwright';
  /** Milliseconds since the epoch, taken in the page. */
  time: number;
}

export interface PreviewConsoleRecord extends PreviewLogBase {
  kind: 'console';
  level: PreviewConsoleLevel;
  text: string;
  location?: PreviewSourceLocation;
}

export interface PreviewErrorRecord extends PreviewLogBase {
  kind: 'error';
  errorType: 'uncaught' | 'unhandledrejection';
  message: string;
  stack?: string;
  location?: PreviewSourceLocation;
}

export interface PreviewNetworkRecord extends PreviewLogBase {
  kind: 'network';
  /** fetch() / XMLHttpRequest, an element's resource, or the page itself. */
  initiator: 'fetch' | 'xhr' | 'resource' | 'navigation';
  /** What loaded it: 'script', 'img', 'link', 'css', 'document', ... */
  resourceType?: string;
  method: string;
  url: string;
  /** HTTP status; null when there was no response or the browser does not say. */
  status: number | null;
  /** True for a network error and for HTTP status 400 and up. */
  failed: boolean;
  /** Why it failed, when it never got a response. */
  error?: string;
  /** Request start to response (fetch, xhr: headers; resources: whole body). */
  durationMs: number | null;
  /** Bytes transferred, when the browser says. */
  size?: number;
}

export interface PreviewPageRecord extends PreviewLogBase {
  kind: 'page';
  event: 'start' | 'domcontentloaded' | 'load' | 'unload';
  title?: string;
}

export type PreviewLogRecord = PreviewConsoleRecord | PreviewErrorRecord | PreviewNetworkRecord | PreviewPageRecord;

/** A record before the buffer numbers it. */
export type PreviewLogInput = PreviewLogRecord extends infer R ? (R extends PreviewLogRecord ? Omit<R, 'seq'> : never) : never;

/** Fires for every record as it arrives: `container.on('preview-log', fn)`. */
export type PreviewLogListener = (record: PreviewLogRecord) => void;

export interface PreviewLogsOptions {
  /** Only records with a larger `seq` (pass the previous `lastSeq`). */
  since?: number;
  kinds?: PreviewLogKind[];
  /** Console records of these levels only (other kinds unaffected). */
  levels?: PreviewConsoleLevel[];
  /** At most this many, oldest first (default 500). `hasMore` says if there are more. */
  limit?: number;
  /** Instead: the newest `tail` records. */
  tail?: number;
}

export interface PreviewLogsResult {
  port: number;
  records: PreviewLogRecord[];
  /** The `seq` of the last record returned, or `since` when none. */
  lastSeq: number;
  hasMore: boolean;
  /** Records lost for this port: the buffer was full, or a page's own queue overflowed. */
  dropped: number;
  /** Whether pages of this port are being observed right now. */
  capturing: boolean;
  /** Why not, or what to do, when `capturing` is false or was just turned on. */
  reason?: string;
}

export interface PreviewOpenOptions {
  /** Viewport size of the page. Default 1280 × 800. */
  width?: number;
  height?: number;
  /** Give up when the page has not loaded by then. Default 30 000 ms. */
  timeoutMs?: number;
  /** Wait this long after the load event, for late rendering. Default 300 ms. */
  settleMs?: number;
}

export interface PreviewPageInfo {
  port: number;
  path: string;
  url: string;
  title: string;
  loadMs: number;
  /** False when the page has no observer script (not HTML, or a CSP blocked it). */
  instrumented: boolean;
  width: number;
  height: number;
  backend: 'iframe' | 'playwright';
}

/** An iframe the embedder created that shows a preview page. */
export interface PreviewFrameLike {
  contentWindow: Window | null;
  src?: string;
}

export interface PreviewTargetOptions extends PreviewOpenOptions {
  /**
   * Browser only: read this preview iframe (one the embedder created)
   * instead of the observer's own hidden page. The page must have loaded
   * after observation was turned on.
   */
  frame?: PreviewFrameLike;
}

export interface PreviewDomOptions extends PreviewTargetOptions {
  /** Only the elements matching this CSS selector. */
  selector?: string;
  /** `innerText` instead of HTML. */
  text?: boolean;
  /** Cut the content at this many characters. Default 1 000 000. */
  maxLength?: number;
}

export interface PreviewDomResult {
  port: number;
  url: string;
  title: string;
  readyState: string;
  format: 'html' | 'text';
  selector: string | null;
  /** Elements the selector matched (1 without a selector). */
  matched: number;
  content: string;
  /** Length of the full content before any cut. */
  length: number;
  truncated: boolean;
}

export interface PreviewScreenshotOptions extends PreviewTargetOptions {
  /** The whole scrollable page instead of the viewport. */
  fullPage?: boolean;
  /** Device pixel ratio of the image (1–4). Default 1. */
  scale?: number;
}

export interface PreviewScreenshotResult {
  port: number;
  url: string;
  title: string;
  mimeType: 'image/png';
  /** The PNG, base64. */
  data: string;
  width: number;
  height: number;
  /**
   * `'dom-svg'`: the page's DOM and computed styles re-rendered by the
   * browser through an SVG foreignObject (see `fidelity`).
   * `'playwright'`: real pixels from headless Chromium.
   */
  renderer: 'dom-svg' | 'playwright';
  /** `'approximate'` for dom-svg, `'pixels'` for playwright. */
  fidelity: 'approximate' | 'pixels';
  /** What the image may get wrong, for this page. */
  notes: string[];
}

/** `BootOptions.observePreviews` in object form. */
export interface PreviewObserveOptions {
  /** Records kept per port. Default 1000. */
  bufferSize?: number;
  /** Node only: false never launches Playwright, even when installed. */
  playwright?: boolean;
}

// ─── Record shaping ───────────────────────────────────────────────────

const LEVELS: ReadonlySet<string> = new Set(['log', 'info', 'warn', 'error', 'debug', 'trace']);
const INITIATORS: ReadonlySet<string> = new Set(['fetch', 'xhr', 'resource', 'navigation']);
const PAGE_EVENTS: ReadonlySet<string> = new Set(['start', 'domcontentloaded', 'load', 'unload']);
const KINDS: ReadonlySet<string> = new Set(['console', 'error', 'network', 'page']);

/** Host-side limits on what a page may hand over. */
export const RECORD_LIMITS = { text: 8000, message: 4000, stack: 8000, url: 2048, title: 500, error: 500, records: 1000 } as const;

function str(v: unknown, max: number): string | undefined {
  if (typeof v !== 'string') return undefined;
  return v.length > max ? v.slice(0, max) + '\u2026' : v;
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function loc(v: unknown): PreviewSourceLocation | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  const url = str(o.url, RECORD_LIMITS.url);
  const line = num(o.line);
  const column = num(o.column);
  if (url === undefined || line === null) return undefined;
  return { url, line: Math.max(0, Math.floor(line)), column: column === null ? 0 : Math.max(0, Math.floor(column)) };
}

export interface RecordContext {
  port: number;
  pageId: string;
  pageUrl: string;
  source: 'page' | 'playwright';
}

/**
 * A record as the host stores it, rebuilt from what a page posted: known
 * fields only, each type-checked and size-capped. Null for anything that
 * is not a record. (No `seq` yet: the buffer assigns it.)
 */
export function sanitizeRecord(raw: unknown, ctx: RecordContext): PreviewLogInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const kind = typeof r.kind === 'string' && KINDS.has(r.kind) ? r.kind : null;
  if (!kind) return null;
  const time = num(r.time) ?? Date.now();
  const base = { port: ctx.port, pageId: ctx.pageId, pageUrl: ctx.pageUrl, source: ctx.source, time };
  switch (kind) {
    case 'console': {
      const level = typeof r.level === 'string' && LEVELS.has(r.level) ? (r.level as PreviewConsoleLevel) : 'log';
      const location = loc(r.location);
      return { ...base, kind, level, text: str(r.text, RECORD_LIMITS.text) ?? '', ...(location ? { location } : {}) };
    }
    case 'error': {
      const errorType = r.errorType === 'unhandledrejection' ? 'unhandledrejection' : 'uncaught';
      const stack = str(r.stack, RECORD_LIMITS.stack);
      const location = loc(r.location);
      return {
        ...base, kind, errorType,
        message: str(r.message, RECORD_LIMITS.message) ?? '',
        ...(stack !== undefined ? { stack } : {}),
        ...(location ? { location } : {}),
      };
    }
    case 'network': {
      const initiator = typeof r.initiator === 'string' && INITIATORS.has(r.initiator)
        ? (r.initiator as PreviewNetworkRecord['initiator']) : 'resource';
      const rawMethod = typeof r.method === 'string' ? r.method.toUpperCase() : 'GET';
      const method = /^[A-Z-]{1,16}$/.test(rawMethod) ? rawMethod : 'GET';
      const st = num(r.status);
      const status = st !== null && Number.isInteger(st) && st > 0 && st < 1000 ? st : null;
      const error = str(r.error, RECORD_LIMITS.error);
      const dur = num(r.durationMs);
      const size = num(r.size);
      const resourceType = str(r.resourceType, 32);
      return {
        ...base, kind, initiator,
        ...(resourceType !== undefined ? { resourceType } : {}),
        method,
        url: str(r.url, RECORD_LIMITS.url) ?? '',
        status,
        failed: error !== undefined || (status !== null && status >= 400),
        ...(error !== undefined ? { error } : {}),
        durationMs: dur !== null && dur >= 0 ? Math.round(dur * 100) / 100 : null,
        ...(size !== null && size >= 0 ? { size: Math.floor(size) } : {}),
      };
    }
    case 'page': {
      if (typeof r.event !== 'string' || !PAGE_EVENTS.has(r.event)) return null;
      const title = str(r.title, RECORD_LIMITS.title);
      return { ...base, kind, event: r.event as PreviewPageRecord['event'], ...(title !== undefined ? { title } : {}) };
    }
  }
  return null;
}

/** Bounded per-port record buffers with one increasing sequence. */
export class PreviewLogBuffer {
  private seq = 0;
  private readonly ports = new Map<number, { records: PreviewLogRecord[]; dropped: number }>();
  constructor(readonly capacity = 1000) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError('bufferSize must be a positive integer');
  }

  private slot(port: number) {
    let s = this.ports.get(port);
    if (!s) { s = { records: [], dropped: 0 }; this.ports.set(port, s); }
    return s;
  }

  push(rec: PreviewLogInput): PreviewLogRecord {
    const full = { ...rec, seq: ++this.seq } as PreviewLogRecord;
    const s = this.slot(rec.port);
    s.records.push(full);
    if (s.records.length > this.capacity) {
      s.records.splice(0, s.records.length - this.capacity);
      s.dropped += 1;
    }
    return full;
  }

  /** Count records a page could not deliver. */
  noteDropped(port: number, n: number): void {
    if (Number.isInteger(n) && n > 0) this.slot(port).dropped += Math.min(n, 1e6);
  }

  get lastSeq(): number {
    return this.seq;
  }

  query(port: number, opts: PreviewLogsOptions = {}): Omit<PreviewLogsResult, 'capturing' | 'reason'> {
    const s = this.ports.get(port);
    const since = typeof opts.since === 'number' && Number.isFinite(opts.since) ? opts.since : 0;
    const kinds = opts.kinds?.length ? new Set<string>(opts.kinds) : null;
    const levels = opts.levels?.length ? new Set<string>(opts.levels) : null;
    const all = (s?.records ?? []).filter((r) =>
      r.seq > since &&
      (!kinds || kinds.has(r.kind)) &&
      (!levels || r.kind !== 'console' || levels.has(r.level)));
    let records: PreviewLogRecord[];
    let hasMore = false;
    if (typeof opts.tail === 'number' && opts.tail >= 0) {
      records = opts.tail === 0 ? [] : all.slice(-Math.floor(opts.tail));
    } else {
      const limit = typeof opts.limit === 'number' && opts.limit >= 0 ? Math.floor(opts.limit) : 500;
      records = all.slice(0, limit);
      hasMore = all.length > records.length;
    }
    return {
      port,
      records,
      lastSeq: records.length ? records[records.length - 1].seq : since,
      hasMore,
      dropped: s?.dropped ?? 0,
    };
  }
}

// ─── Page results ─────────────────────────────────────────────────────

/** Rebuild a page's DOM answer as a {@link PreviewDomResult}. */
export function shapeDomResult(port: number, v: unknown): PreviewDomResult {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  if (typeof o.content !== 'string') throw new PreviewObserveError('ERR_PREVIEW_CAPTURE', 'the page answered without content', port);
  return {
    port,
    url: str(o.url, RECORD_LIMITS.url) ?? '',
    title: str(o.title, RECORD_LIMITS.title) ?? '',
    readyState: str(o.readyState, 16) ?? '',
    format: o.format === 'text' ? 'text' : 'html',
    selector: typeof o.selector === 'string' ? o.selector : null,
    matched: num(o.matched) ?? 0,
    content: o.content,
    length: num(o.length) ?? o.content.length,
    truncated: o.truncated === true,
  };
}

/** Rebuild a page's screenshot answer as a {@link PreviewScreenshotResult}. */
export function shapeScreenshotResult(port: number, v: unknown): PreviewScreenshotResult {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const data = typeof o.data === 'string' ? o.data : '';
  if (!data || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
    throw new PreviewObserveError('ERR_PREVIEW_CAPTURE', 'the page answered without a PNG', port);
  }
  const notes = Array.isArray(o.notes) ? o.notes.filter((n): n is string => typeof n === 'string').slice(0, 20).map((n) => n.slice(0, 300)) : [];
  return {
    port,
    url: str(o.url, RECORD_LIMITS.url) ?? '',
    title: str(o.title, RECORD_LIMITS.title) ?? '',
    mimeType: 'image/png',
    data,
    width: num(o.width) ?? 0,
    height: num(o.height) ?? 0,
    renderer: 'dom-svg',
    fidelity: 'approximate',
    notes: [...DOM_SVG_NOTES, ...notes],
  };
}

/** What a dom-svg image never shows, on any page. */
export const DOM_SVG_NOTES: readonly string[] = [
  're-rendered from the DOM and computed styles, not captured pixels: canvas/WebGL are copied as images, iframes and video are empty boxes, and cross-origin images and fonts may be missing',
];

// ─── The observer ─────────────────────────────────────────────────────

/** What the observer needs from the container it belongs to. */
export interface PreviewObserverHost {
  /** Base URL of a port's preview pages (ends with '/'). Browser backend. */
  previewUrl(port: number): string;
  /** True when something listens on the port. */
  hasPort(port: number): boolean;
  /** One request into the container's network bridge. Playwright backend. */
  dispatch(port: number, path: string, init: PreviewFetchInit): Promise<RawPreviewResponse>;
  /** The container's preview scripts, applied to HTML the Playwright backend serves. */
  applyPreviewScripts?(path: string, html: string): string;
  /** Deliver a record to `on('preview-log')` listeners. */
  emit(record: PreviewLogRecord): void;
  /** Settles once preview URLs can be served (the Service Worker is up). */
  ready?(): Promise<void>;
}

const DEFAULT_WIDTH = 1280;
const DEFAULT_HEIGHT = 800;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_SETTLE_MS = 300;

function hasDom(): boolean {
  return typeof window !== 'undefined' && typeof document !== 'undefined' &&
    typeof document.createElement === 'function' && typeof window.addEventListener === 'function';
}
function size(v: unknown, fallback: number): number {
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 16384) {
    throw new PreviewObserveError('ERR_PREVIEW_BAD_ARGUMENT', `width and height must be integers in [1, 16384], got ${String(v)}`);
  }
  return v;
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const clock = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

interface Backend {
  readonly name: 'iframe' | 'playwright';
  capturing(port: number): boolean;
  open(port: number, path: string, o: Required<Pick<PreviewOpenOptions, 'width' | 'height' | 'timeoutMs' | 'settleMs'>>): Promise<PreviewPageInfo>;
  close(port: number): Promise<void>;
  /** The page's current size, when the observer has one open for `port`. */
  openSize(port: number): { width: number; height: number; path: string } | null;
  resize(port: number, width: number, height: number): Promise<void>;
  dom(port: number, args: Record<string, unknown>, o: PreviewTargetOptions): Promise<PreviewDomResult>;
  screenshot(port: number, args: Record<string, unknown>, o: PreviewTargetOptions): Promise<PreviewScreenshotResult>;
  dispose(): Promise<void>;
}

/**
 * The per-container observer. Created lazily by the container; `enable()`
 * starts injecting the observer script into preview HTML.
 */
export class PreviewObserver {
  readonly buffer: PreviewLogBuffer;
  private enabled = false;
  private disposed = false;
  private backendRef: Backend | null = null;
  private readonly script = buildObserverScript();

  constructor(private readonly host: PreviewObserverHost, private readonly options: PreviewObserveOptions = {}) {
    this.buffer = new PreviewLogBuffer(options.bufferSize ?? 1000);
  }

  /** Whether HTML of preview pages gets the observer script. */
  get active(): boolean {
    return this.enabled && !this.disposed;
  }

  /** Turn observation on (idempotent). */
  enable(): void {
    if (this.disposed || this.enabled) return;
    this.enabled = true;
    if (hasDom()) this.backend();
  }

  /** HTML of a preview response, with the observer script when observation is on. */
  inject(html: string): string {
    return this.active ? injectObserverScript(html, this.script) : html;
  }

  private backend(): Backend {
    if (this.disposed) throw new PreviewObserveError('ERR_PREVIEW_TORN_DOWN', 'This WebContainer instance has been torn down.');
    if (!this.backendRef) {
      this.backendRef = hasDom()
        ? new IframeBackend(this.host, this.buffer)
        : new PlaywrightBackend(this.host, this.buffer, this.options.playwright !== false);
    }
    return this.backendRef;
  }

  async logs(port: number, opts: PreviewLogsOptions = {}): Promise<PreviewLogsResult> {
    assertPreviewPort(port);
    const wasOn = this.active;
    this.enable();
    const res = this.buffer.query(port, opts);
    if (hasDom()) {
      return {
        ...res,
        capturing: this.active,
        ...(!wasOn ? { reason: 'observation was off until now: pages loaded before this call are not observed; reload the preview or call openPreview()' } : {}),
      };
    }
    const capturing = this.backendRef?.capturing(port) ?? false;
    return {
      ...res,
      capturing,
      ...(!capturing ? { reason: 'on Node, only pages opened with openPreview(), previewDom() or screenshotPreview() are observed (needs Playwright)' } : {}),
    };
  }

  async open(port: number, path?: string, opts: PreviewOpenOptions = {}): Promise<PreviewPageInfo> {
    assertPreviewPort(port);
    const p = normalizePreviewPath(port, path);
    this.enable();
    if (!this.host.hasPort(port)) {
      throw new PreviewObserveError('ERR_PREVIEW_NO_SERVER', `no server is listening on port ${port} in the container`, port);
    }
    // A page loaded before the Service Worker serves previews would get the
    // host's own site instead of the guest's.
    if (hasDom()) await this.host.ready?.();
    return this.backend().open(port, p, {
      width: size(opts.width, DEFAULT_WIDTH),
      height: size(opts.height, DEFAULT_HEIGHT),
      timeoutMs: opts.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      settleMs: opts.settleMs ?? DEFAULT_SETTLE_MS,
    });
  }

  async close(port: number): Promise<void> {
    assertPreviewPort(port);
    await this.backendRef?.close(port);
  }

  /**
   * Make sure a page to read exists: the embedder's frame when given;
   * otherwise the observer's own page, (re)opened when `path` is given,
   * none is open, or (screenshots) its size differs.
   */
  private async ensurePage(port: number, path: string | undefined, opts: PreviewTargetOptions, sizeMatters: boolean): Promise<void> {
    if (opts.frame) return;
    const b = this.backend();
    const open = b.openSize(port);
    const width = size(opts.width, open?.width ?? DEFAULT_WIDTH);
    const height = size(opts.height, open?.height ?? DEFAULT_HEIGHT);
    if (path !== undefined || !open) {
      await this.open(port, path, { ...opts, width, height });
    } else if (sizeMatters && (open.width !== width || open.height !== height)) {
      await b.resize(port, width, height);
    }
  }

  async dom(port: number, path?: string, opts: PreviewDomOptions = {}): Promise<PreviewDomResult> {
    assertPreviewPort(port);
    this.enable();
    if (opts.selector !== undefined && typeof opts.selector !== 'string') {
      throw new PreviewObserveError('ERR_PREVIEW_BAD_ARGUMENT', 'selector must be a string', port);
    }
    await this.ensurePage(port, path, opts, false);
    const args = { selector: opts.selector, text: opts.text === true, maxLength: opts.maxLength };
    return this.backend().dom(port, args, opts);
  }

  async screenshot(port: number, path?: string, opts: PreviewScreenshotOptions = {}): Promise<PreviewScreenshotResult> {
    assertPreviewPort(port);
    const scale = opts.scale === undefined ? 1 : Number(opts.scale);
    if (!Number.isFinite(scale) || scale <= 0 || scale > 4) {
      throw new PreviewObserveError('ERR_PREVIEW_BAD_ARGUMENT', 'scale must be in (0, 4]', port);
    }
    this.enable();
    await this.ensurePage(port, path, opts, true);
    return this.backend().screenshot(port, { fullPage: opts.fullPage === true, scale }, opts);
  }

  /** Stop observing, remove hidden pages, close the browser. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const b = this.backendRef;
    this.backendRef = null;
    void b?.dispose().catch(() => { /* already gone */ });
  }
}

// ─── iframe backend (browser) ─────────────────────────────────────────

interface HiddenPage {
  frame: HTMLIFrameElement;
  win: Window;
  path: string;
  width: number;
  height: number;
}

interface Pending {
  win: Window;
  port: number;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

class IframeBackend implements Backend {
  readonly name = 'iframe' as const;
  private readonly pages = new Map<number, HiddenPage>();
  private readonly pending = new Map<number, Pending>();
  private readonly instrumented = new WeakSet<Window>();
  private readonly loadWaiters = new Map<Window, () => void>();
  private nextId = 1;
  private readonly onMessage = (ev: MessageEvent) => this.handle(ev);

  constructor(private readonly host: PreviewObserverHost, private readonly buffer: PreviewLogBuffer) {
    window.addEventListener('message', this.onMessage);
  }

  capturing(): boolean {
    return true;
  }

  private originOf(port: number): string {
    try { return new URL(this.host.previewUrl(port), location.href).origin; } catch { return location.origin; }
  }

  private portOfHidden(win: Window): number | null {
    for (const [port, page] of this.pages) if (page.win === win) return port;
    return null;
  }

  private handle(ev: MessageEvent): void {
    const d = ev.data as Record<string, unknown> | null;
    if (!d || typeof d !== 'object' || d[OBSERVER_MARK] !== 1) return;
    const src = ev.source as Window | null;
    if (!src || typeof (src as { postMessage?: unknown }).postMessage !== 'function') return;
    if (d.kind === 'res') {
      const id = typeof d.id === 'number' ? d.id : -1;
      const p = this.pending.get(id);
      // Only the window the request went to may answer it.
      if (!p || p.win !== src) return;
      this.pending.delete(id);
      clearTimeout(p.timer);
      if (d.ok === true) p.resolve(d.value);
      else {
        const e = d.error as { code?: unknown; message?: unknown } | undefined;
        p.reject(previewErrorFromJSON(e) ?? new PreviewObserveError('ERR_PREVIEW_CAPTURE', str(e?.message, 2000) ?? 'the page failed', p.port));
      }
      return;
    }
    if (d.kind !== 'records') return;
    // A page of ours has a known port. Another preview page (the
    // embedder's) states its port, and must come from that port's origin.
    let port = this.portOfHidden(src);
    if (port === null) {
      const claimed = d.port;
      if (typeof claimed !== 'number' || !Number.isInteger(claimed) || claimed < 1 || claimed > 65535) return;
      if (ev.origin !== this.originOf(claimed)) return;
      port = claimed;
    }
    this.instrumented.add(src);
    const ctx: RecordContext = {
      port,
      pageId: str(d.pageId, 64) ?? 'unknown',
      pageUrl: str(d.url, RECORD_LIMITS.url) ?? '',
      source: 'page',
    };
    const records = Array.isArray(d.records) ? d.records.slice(0, RECORD_LIMITS.records) : [];
    let loaded = false;
    for (const raw of records) {
      const rec = sanitizeRecord(raw, ctx);
      if (!rec) continue;
      if (rec.kind === 'page' && rec.event === 'load') loaded = true;
      this.host.emit(this.buffer.push(rec));
    }
    if (typeof d.dropped === 'number') this.buffer.noteDropped(port, d.dropped);
    if (loaded) this.loadWaiters.get(src)?.();
  }

  private pageUrl(port: number, path: string): string {
    const base = this.host.previewUrl(port);
    return new URL(path.slice(1), base.endsWith('/') ? base : base + '/').href;
  }

  openSize(port: number) {
    const p = this.pages.get(port);
    return p ? { width: p.width, height: p.height, path: p.path } : null;
  }

  async open(port: number, path: string, o: { width: number; height: number; timeoutMs: number; settleMs: number }): Promise<PreviewPageInfo> {
    await this.close(port);
    const url = this.pageUrl(port, path);
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.setAttribute('tabindex', '-1');
    frame.title = `preview observer: port ${port}`;
    // In the viewport but invisible and inert: off-screen frames may be
    // throttled by the browser, which would stall the app being observed.
    frame.style.cssText = `position:fixed;left:0;top:0;width:${o.width}px;height:${o.height}px;border:0;margin:0;padding:0;opacity:0;pointer-events:none;z-index:-2147483647;`;
    frame.src = url;
    const t0 = clock();
    (document.body ?? document.documentElement).appendChild(frame);
    const win = frame.contentWindow;
    if (!win) {
      frame.remove();
      throw new PreviewObserveError('ERR_PREVIEW_UNAVAILABLE', 'the browser did not create a window for the preview frame', port);
    }
    this.pages.set(port, { frame, win, path, width: o.width, height: o.height });
    let instrumented: boolean;
    try {
      instrumented = await this.waitForLoad(port, frame, win, o.timeoutMs);
    } catch (e) {
      await this.close(port);
      throw e;
    }
    if (o.settleMs > 0) await sleep(o.settleMs);
    let title = '';
    if (instrumented) {
      try {
        const ping = (await this.request(port, win, 'ping', {}, 5000)) as { title?: unknown; url?: unknown };
        title = str(ping?.title, RECORD_LIMITS.title) ?? '';
      } catch { /* answered by the records already */ }
    }
    return { port, path, url, title, loadMs: Math.round(clock() - t0), instrumented, width: o.width, height: o.height, backend: 'iframe' };
  }

  /** Resolves true on the observer's load record, false on a frame load without one. */
  private waitForLoad(port: number, frame: HTMLIFrameElement, win: Window, timeoutMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      let grace: ReturnType<typeof setTimeout> | undefined;
      const finish = (fn: () => void) => {
        clearTimeout(timer);
        if (grace !== undefined) clearTimeout(grace);
        this.loadWaiters.delete(win);
        frame.removeEventListener('load', onFrameLoad);
        fn();
      };
      const timer = setTimeout(() => finish(() => reject(new PreviewObserveError(
        'ERR_PREVIEW_TIMEOUT', `the preview page of port ${port} did not load within ${timeoutMs} ms`, port))), timeoutMs);
      this.loadWaiters.set(win, () => finish(() => resolve(true)));
      // The frame's own load event comes after the page's; an observed page
      // reports within moments of it. Without a report it is not observed.
      const onFrameLoad = () => {
        if (grace === undefined) grace = setTimeout(() => finish(() => resolve(this.instrumented.has(win))), 2000);
      };
      frame.addEventListener('load', onFrameLoad);
    });
  }

  async close(port: number): Promise<void> {
    const p = this.pages.get(port);
    if (!p) return;
    this.pages.delete(port);
    this.loadWaiters.delete(p.win);
    for (const [id, req] of this.pending) {
      if (req.win === p.win) {
        this.pending.delete(id);
        clearTimeout(req.timer);
        req.reject(new PreviewObserveError('ERR_PREVIEW_CAPTURE', 'the preview page was closed', port));
      }
    }
    p.frame.remove();
  }

  async resize(port: number, width: number, height: number): Promise<void> {
    const p = this.pages.get(port);
    if (!p) return;
    p.frame.style.width = `${width}px`;
    p.frame.style.height = `${height}px`;
    p.width = width;
    p.height = height;
    // Two frames for layout, plus slack for resize handlers.
    await sleep(250);
  }

  private request(port: number, win: Window, op: string, args: Record<string, unknown>, timeoutMs: number, origin = this.originOf(port)): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(this.instrumented.has(win)
          ? new PreviewObserveError('ERR_PREVIEW_TIMEOUT', `the preview page did not answer '${op}' within ${timeoutMs} ms`, port)
          : notInstrumented(port));
      }, timeoutMs);
      this.pending.set(id, { win, port, resolve, reject, timer });
      try {
        win.postMessage({ [OBSERVER_MARK]: 1, kind: 'req', id, op, args }, origin);
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new PreviewObserveError('ERR_PREVIEW_CAPTURE', `could not reach the preview page: ${(e as Error)?.message ?? e}`, port));
      }
    });
  }

  /** The window to ask, checked to answer a ping when not known to be observed. */
  private async target(port: number, o: PreviewTargetOptions): Promise<{ win: Window; origin: string }> {
    let win: Window | null;
    let origin: string;
    if (o.frame) {
      win = o.frame.contentWindow;
      if (!win) throw new PreviewObserveError('ERR_PREVIEW_BAD_ARGUMENT', 'the frame has no window (is it in the document?)', port);
      try { origin = new URL(o.frame.src || this.host.previewUrl(port), location.href).origin; } catch { origin = this.originOf(port); }
    } else {
      const p = this.pages.get(port);
      if (!p) throw new PreviewObserveError('ERR_PREVIEW_CAPTURE', `no preview page is open for port ${port}`, port);
      win = p.win;
      origin = this.originOf(port);
    }
    if (!this.instrumented.has(win)) await this.request(port, win, 'ping', {}, 1500, origin);
    return { win, origin };
  }

  async dom(port: number, args: Record<string, unknown>, o: PreviewTargetOptions): Promise<PreviewDomResult> {
    const { win, origin } = await this.target(port, o);
    return shapeDomResult(port, await this.request(port, win, 'dom', args, o.timeoutMs ?? DEFAULT_TIMEOUT_MS, origin));
  }

  async screenshot(port: number, args: Record<string, unknown>, o: PreviewTargetOptions): Promise<PreviewScreenshotResult> {
    const { win, origin } = await this.target(port, o);
    return shapeScreenshotResult(port, await this.request(port, win, 'screenshot', args, o.timeoutMs ?? 60_000, origin));
  }

  async dispose(): Promise<void> {
    window.removeEventListener('message', this.onMessage);
    for (const port of [...this.pages.keys()]) await this.close(port);
    for (const [id, req] of this.pending) {
      this.pending.delete(id);
      clearTimeout(req.timer);
      req.reject(new PreviewObserveError('ERR_PREVIEW_TORN_DOWN', 'This WebContainer instance has been torn down.', req.port));
    }
  }
}

function notInstrumented(port: number): PreviewObserveError {
  return new PreviewObserveError(
    'ERR_PREVIEW_NOT_INSTRUMENTED',
    'the preview page does not run the observer: it loaded before observation was on (reload it, or boot with observePreviews: true), it is not HTML, or its CSP blocks inline scripts',
    port,
  );
}

// ─── Playwright backend (Node) ────────────────────────────────────────

/* Structural types: playwright is optional and never imported statically. */
interface PwRequest {
  url(): string;
  method(): string;
  headers(): Record<string, string>;
  postDataBuffer(): Uint8Array | null;
  resourceType(): string;
  isNavigationRequest(): boolean;
  failure(): { errorText: string } | null;
  response(): Promise<{ status(): number } | null>;
  timing(): { startTime: number; responseStart: number; responseEnd: number };
}
interface PwRoute {
  request(): PwRequest;
  fulfill(r: { status: number; headers: Record<string, string>; body: Uint8Array | string }): Promise<void>;
  continue(): Promise<void>;
  abort(code?: string): Promise<void>;
}
interface PwConsoleMessage {
  type(): string;
  text(): string;
  location(): { url: string; lineNumber: number; columnNumber: number };
}
interface PwPage {
  on(ev: 'console', fn: (m: PwConsoleMessage) => void): void;
  on(ev: 'pageerror', fn: (e: Error) => void): void;
  on(ev: 'requestfinished' | 'requestfailed', fn: (r: PwRequest) => void): void;
  on(ev: 'load' | 'domcontentloaded', fn: () => void): void;
  route(url: string, handler: (route: PwRoute) => unknown): Promise<void>;
  goto(url: string, o: { waitUntil: 'load'; timeout: number }): Promise<unknown>;
  evaluate(expression: string): Promise<unknown>;
  screenshot(o: { type: 'png'; fullPage: boolean }): Promise<Uint8Array>;
  setViewportSize(s: { width: number; height: number }): Promise<void>;
  title(): Promise<string>;
  url(): string;
  close(): Promise<void>;
}
interface PwBrowser {
  newContext(o: { viewport: { width: number; height: number }; deviceScaleFactor?: number }): Promise<{ newPage(): Promise<PwPage>; close(): Promise<void> }>;
  close(): Promise<void>;
}

/** Load an optional module by a name bundlers do not follow. */
async function importOptional(name: string): Promise<unknown> {
  return import(/* @vite-ignore */ name);
}

const PW_LEVELS: Record<string, PreviewConsoleLevel> = {
  log: 'log', info: 'info', warning: 'warn', error: 'error', debug: 'debug', trace: 'trace',
  dir: 'log', dirxml: 'log', table: 'log', assert: 'error', count: 'log', timeEnd: 'log',
};

class PlaywrightBackend implements Backend {
  readonly name = 'playwright' as const;
  private browser: Promise<PwBrowser> | null = null;
  private readonly pages = new Map<number, { page: PwPage; close: () => Promise<void>; path: string; width: number; height: number }>();

  constructor(private readonly host: PreviewObserverHost, private readonly buffer: PreviewLogBuffer, private readonly allowed: boolean) {}

  capturing(port: number): boolean {
    return this.pages.has(port);
  }

  private launch(): Promise<PwBrowser> {
    if (!this.allowed) {
      return Promise.reject(new PreviewObserveError('ERR_PREVIEW_UNAVAILABLE',
        'no browser: this container has no DOM, and Playwright is turned off (observePreviews: { playwright: false })'));
    }
    this.browser ??= (async () => {
      let mod: { chromium?: { launch(o: { headless: boolean }): Promise<PwBrowser> } };
      try {
        mod = (await importOptional('playwright')) as typeof mod;
      } catch {
        try { mod = (await importOptional('playwright-core')) as typeof mod; } catch {
          throw new PreviewObserveError('ERR_PREVIEW_UNAVAILABLE',
            'no browser: this container has no DOM (plain Node). Install Playwright (npm i -D playwright && npx playwright install chromium) to load preview pages in headless Chromium; fetchPreview() works without it');
        }
      }
      const chromium = mod.chromium ?? (mod as { default?: typeof mod }).default?.chromium;
      if (!chromium) throw new PreviewObserveError('ERR_PREVIEW_UNAVAILABLE', 'the installed playwright has no chromium');
      try {
        return await chromium.launch({ headless: true });
      } catch (e) {
        throw new PreviewObserveError('ERR_PREVIEW_UNAVAILABLE', `Playwright is installed but Chromium did not start: ${String((e as Error)?.message ?? e).split('\n')[0]}`);
      }
    })();
    // A failed launch is not cached: installing the browser fixes the next call.
    this.browser.catch(() => { this.browser = null; });
    return this.browser;
  }

  openSize(port: number) {
    const p = this.pages.get(port);
    return p ? { width: p.width, height: p.height, path: p.path } : null;
  }

  async open(port: number, path: string, o: { width: number; height: number; timeoutMs: number; settleMs: number }): Promise<PreviewPageInfo> {
    const browser = await this.launch();
    await this.close(port);
    const context = await browser.newContext({ viewport: { width: o.width, height: o.height } });
    const page = await context.newPage();
    const entry = { page, close: () => context.close(), path, width: o.width, height: o.height };
    this.pages.set(port, entry);
    const pageId = Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    const push = (raw: Record<string, unknown>) => {
      const rec = sanitizeRecord({ time: Date.now(), ...raw }, { port, pageId, pageUrl: safeUrl(page), source: 'playwright' });
      if (rec) this.host.emit(this.buffer.push(rec));
    };
    page.on('console', (m) => {
      const l = m.location();
      push({
        kind: 'console', level: PW_LEVELS[m.type()] ?? 'log', text: m.text(),
        location: l?.url ? { url: l.url, line: (l.lineNumber ?? 0) + 1, column: (l.columnNumber ?? 0) + 1 } : undefined,
      });
    });
    page.on('pageerror', (e) => push({ kind: 'error', errorType: 'uncaught', message: e?.message ?? String(e), stack: e?.stack }));
    const network = async (r: PwRequest, failed: boolean) => {
      const t = r.timing();
      const resp = failed ? null : await r.response().catch(() => null);
      const rt = r.resourceType();
      push({
        kind: 'network',
        initiator: rt === 'fetch' ? 'fetch' : rt === 'xhr' ? 'xhr' : r.isNavigationRequest() ? 'navigation' : 'resource',
        resourceType: rt, method: r.method(), url: r.url(),
        status: resp ? resp.status() : null,
        error: failed ? r.failure()?.errorText ?? 'failed' : undefined,
        durationMs: t && t.responseEnd >= 0 ? t.responseEnd : null,
      });
    };
    page.on('requestfinished', (r) => { void network(r, false); });
    page.on('requestfailed', (r) => { void network(r, true); });
    page.on('domcontentloaded', () => push({ kind: 'page', event: 'domcontentloaded' }));
    page.on('load', () => push({ kind: 'page', event: 'load' }));
    // Every request to localhost:<port of the container> is answered by the
    // container's bridge; anything else goes to the network as usual.
    await page.route('**/*', async (route) => {
      const req = route.request();
      let u: URL;
      try { u = new URL(req.url()); } catch { return route.continue(); }
      const p = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
      if (u.hostname !== 'localhost' || !this.host.hasPort(p)) return route.continue();
      try {
        const body = req.postDataBuffer();
        const res = await this.host.dispatch(p, u.pathname + u.search, {
          method: req.method(), headers: req.headers(), body: body ? toBytes(body) : undefined,
        });
        const headers: Record<string, string> = { ...res.headers };
        if (res.setCookie?.length) headers['set-cookie'] = res.setCookie.join('\n');
        let out: Uint8Array | string = res.bytes;
        if ((headers['content-type'] ?? '').toLowerCase().includes('text/html') && this.host.applyPreviewScripts) {
          out = this.host.applyPreviewScripts(u.pathname + u.search, new TextDecoder().decode(res.bytes));
          delete headers['content-length'];
        }
        await route.fulfill({ status: res.status, headers, body: typeof out === 'string' ? out : nodeBuffer(out) });
      } catch {
        await route.abort('failed').catch(() => {});
      }
    });
    push({ kind: 'page', event: 'start' });
    const url = `http://localhost:${port}${path}`;
    const t0 = clock();
    try {
      await page.goto(url, { waitUntil: 'load', timeout: o.timeoutMs });
    } catch (e) {
      await this.close(port);
      const msg = String((e as Error)?.message ?? e).split('\n')[0];
      throw new PreviewObserveError(/timeout/i.test(msg) ? 'ERR_PREVIEW_TIMEOUT' : 'ERR_PREVIEW_CAPTURE', `loading ${url} failed: ${msg}`, port);
    }
    if (o.settleMs > 0) await sleep(o.settleMs);
    const title = await page.title().catch(() => '');
    return { port, path, url, title, loadMs: Math.round(clock() - t0), instrumented: true, width: o.width, height: o.height, backend: 'playwright' };
  }

  async close(port: number): Promise<void> {
    const p = this.pages.get(port);
    if (!p) return;
    this.pages.delete(port);
    await p.close().catch(() => {});
  }

  async resize(port: number, width: number, height: number): Promise<void> {
    const p = this.pages.get(port);
    if (!p) return;
    await p.page.setViewportSize({ width, height });
    p.width = width;
    p.height = height;
    await sleep(100);
  }

  private page(port: number, o: PreviewTargetOptions): PwPage {
    if (o.frame) throw new PreviewObserveError('ERR_PREVIEW_BAD_ARGUMENT', 'frame needs a browser host', port);
    const p = this.pages.get(port);
    if (!p) throw new PreviewObserveError('ERR_PREVIEW_CAPTURE', `no preview page is open for port ${port}`, port);
    return p.page;
  }

  async dom(port: number, args: Record<string, unknown>, o: PreviewTargetOptions): Promise<PreviewDomResult> {
    const page = this.page(port, o);
    try {
      return shapeDomResult(port, await page.evaluate(`(${DOM_OP_SOURCE})(${JSON.stringify(args)})`));
    } catch (e) {
      if ((e as { code?: unknown })?.code) throw e;
      const msg = String((e as Error)?.message ?? e);
      throw new PreviewObserveError(/invalid selector/.test(msg) ? 'ERR_PREVIEW_BAD_ARGUMENT' : 'ERR_PREVIEW_CAPTURE', msg.split('\n')[0], port);
    }
  }

  async screenshot(port: number, args: Record<string, unknown>, o: PreviewTargetOptions): Promise<PreviewScreenshotResult> {
    const page = this.page(port, o);
    const entry = this.pages.get(port)!;
    let png: Uint8Array;
    try {
      png = toBytes(await page.screenshot({ type: 'png', fullPage: args.fullPage === true }));
    } catch (e) {
      throw new PreviewObserveError('ERR_PREVIEW_CAPTURE', String((e as Error)?.message ?? e).split('\n')[0], port);
    }
    const dims = pngSize(png);
    const notes = (args.scale as number) !== 1 ? ['scale is not applied by the Playwright backend (device scale factor 1)'] : [];
    return {
      port, url: safeUrl(page), title: await page.title().catch(() => ''), mimeType: 'image/png',
      data: bytesToBase64(png), width: dims?.width ?? entry.width, height: dims?.height ?? entry.height,
      renderer: 'playwright', fidelity: 'pixels', notes,
    };
  }

  async dispose(): Promise<void> {
    for (const port of [...this.pages.keys()]) await this.close(port);
    const b = this.browser;
    this.browser = null;
    if (b) await (await b.catch(() => null))?.close().catch(() => {});
  }
}

function safeUrl(page: { url(): string }): string {
  try { return page.url(); } catch { return ''; }
}

/** Node's Buffer for Playwright's fulfill(), without a static node import. */
function nodeBuffer(bytes: Uint8Array): Uint8Array {
  const B = (globalThis as { Buffer?: { from(b: Uint8Array): Uint8Array } }).Buffer;
  return B ? B.from(bytes) : bytes;
}

/** Width and height from a PNG's IHDR chunk. */
export function pngSize(png: Uint8Array): { width: number; height: number } | null {
  if (png.length < 24 || png[0] !== 0x89 || png[1] !== 0x50 || png[2] !== 0x4e || png[3] !== 0x47) return null;
  const dv = new DataView(png.buffer, png.byteOffset, png.byteLength);
  return { width: dv.getUint32(16), height: dv.getUint32(20) };
}

/**
 * Wrap a Service Worker request handler so HTML responses get the
 * observer script while observation is on. Host-side only: the isolated
 * guest never sees it.
 */
export function withObserverInjection<Req, Res extends { headers: Record<string, string>; body: string | null }>(
  handler: (req: Req) => Promise<Res>,
  observer: () => PreviewObserver | null,
): (req: Req) => Promise<Res> {
  return async (req) => {
    const res = await handler(req);
    const obs = observer();
    if (!obs?.active || typeof res.body !== 'string') return res;
    const ct = (res.headers['content-type'] ?? res.headers['Content-Type'] ?? '').toLowerCase();
    if (!ct.includes('text/html')) return res;
    return { ...res, body: obs.inject(res.body) };
  };
}

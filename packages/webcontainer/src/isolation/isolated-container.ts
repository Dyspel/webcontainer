/**
 * IsolatedWebContainer — host-side proxy with the same public API as
 * WebContainer, but every operation is forwarded over a postMessage RPC
 * to a real WebContainer running inside a sandboxed iframe.
 *
 * For callers this should be nearly transparent: `boot()`, `mount()`,
 * `spawn()`, `fs.*`, and `on()` all work the same. The exceptions are
 * explicit: no synchronous access to the underlying kernel, and some
 * APIs that rely on host-only state (persistence backends) are not
 * forwarded — they throw a clear error on attempt.
 */

import { EventEmitter } from '../events.js';
import { PersistenceManager } from '../persistence.js';
import { buildPreviewUrl } from '../preview-url.js';
import {
  assertPreviewPort, encodePreviewBody, normalizePreviewPath, previewErrorFromJSON, previewInitToWire, toBytes,
  DEFAULT_PREVIEW_TIMEOUT_MS, PreviewObserveError,
  type PreviewFetchInit, type PreviewFetchResult,
} from '../preview-fetch.js';
import { base64ToBytes as b64ToBytes } from '../preview-fetch.js';
import {
  PreviewObserver, withObserverInjection,
  type PreviewDomOptions, type PreviewDomResult, type PreviewLogListener, type PreviewLogsOptions, type PreviewLogsResult,
  type PreviewObserveOptions, type PreviewOpenOptions, type PreviewPageInfo, type PreviewScreenshotOptions, type PreviewScreenshotResult,
} from '../preview-observer.js';
import { decodeSnapshot } from '../snapshot-format.js';
import { normalizeTreeForMount } from '../mount-tree.js';
import { releasePageSlot } from '../page-slot.js';
import { attachSpawnLifecycle, serviceWorkerErrorMessage } from '../webcontainer.js';
import { buildForwarderScript, attachHostMessageListener } from '../preview-forwarder.js';
import type { ServiceWorkerBridge, UpgradePeer, UpgradeRequest } from '../boot.js';
import { upgradeRequestHeaders } from '../ws-upgrade.js';
import type {
  PreviewFetchReply,
  HttpDispatchResult,
  OutboundFetchPayload,
  OutboundFetchResult,
  FsDirEntPayload,
} from './wire.js';
import type { PreviewUrlFormat } from '../preview-url.js';
import type { PersistenceOptions, PersistenceStateAccess } from '../persistence.js';
import { Rpc, negotiate } from './rpc.js';
import type { PortLike } from './rpc.js';
import { RPC, EVT } from './wire.js';
import type {
  BootOptions,
  ExecOptions,
  ExecProcess,
  ExecResult,
  FileSystemAPI,
  FileSystemTree,
  MountOptions,
  SpawnOptions,
  WebContainerProcess,
  ServerReadyListener,
  PortListener,
  CodeListener,
  ErrorListener,
  XdgOpenListener,
  PreviewMessageListener,
  PreviewScriptOptions,
  ExportOptions,
  BufferEncoding,
  DiffOptions,
  ForkOptions,
  FsDiff,
  RestoreResult,
  SnapshotId,
  SnapshotInfo,
  SnapshotOptions,
  FSWatchOptions,
  FSWatchCallback,
  IFSWatcher,
} from '../types.js';

/** Longest teardown() waits for the guest before removing it anyway. */
const TEARDOWN_GUEST_TIMEOUT_MS = 5000;

export interface IsolatedHandle {
  rpc: Rpc;
  dispose(): void;
}

/**
 * The sandbox iframe one boot made, shared by that container and the forks
 * made from it, which run in the same guest realm. It goes when the last
 * of them is torn down.
 */
class SharedSandbox {
  private users = 1;
  constructor(private readonly disposeFrame: () => void) {}
  acquire(): void {
    this.users++;
  }
  release(): void {
    if (--this.users === 0) this.disposeFrame();
  }
}

export class IsolatedWebContainer {
  readonly fs: FileSystemAPI;
  private rpc: Rpc;
  private handle: IsolatedHandle;
  private events = new EventEmitter();
  private tornDown = false;
  private nextSpawnId = 1;
  private nextWatchId = 1;
  private watchListeners = new Map<number, (eventType: 'rename' | 'change', filename: string | Uint8Array) => void>();
  private persistenceManager: PersistenceManager | null = null;
  /** Host-side relay for guest-originated outbound requests (P4a). */
  private outboundHandler:
    | ((req: { url: string; method: string; headers: Record<string, string>; body?: Uint8Array })
        => Promise<{ status: number; statusText?: string; headers?: Record<string, string>; body?: Uint8Array }>)
    | null = null;
  private swBridge: ServiceWorkerBridge | null = null;
  private openPorts = new Set<number>();
  private spawnStreams = new Map<number, { push(chunk: string): void; close(): void; resolveExit: (code: number) => void }>();

  private readonly sandbox: SharedSandbox;

  constructor(handle: IsolatedHandle, sandbox?: SharedSandbox) {
    this.handle = handle;
    this.rpc = handle.rpc;
    this.sandbox = sandbox ?? new SharedSandbox(() => handle.dispose());
    this.fs = this.buildFileSystemProxy();

    // Bridge guest → host events.
    // Guest-originated outbound request. Answered by the host-installed
    // relay; without one we reject, so the guest surfaces a clear error
    // rather than hanging (the guest only calls this when told to).
    this.rpc.handle(RPC.OutboundFetch, async (p) => {
      const req = p as OutboundFetchPayload;
      if (!this.outboundHandler) {
        throw new Error('no outbound relay installed on the host (setOutboundHandler)');
      }
      const res = await this.outboundHandler({
        url: req.url,
        method: req.method,
        headers: req.headers ?? {},
        body: req.bodyB64 ? base64ToBytes(req.bodyB64) : undefined,
      });
      const out: OutboundFetchResult = {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
        bodyB64: res.body && res.body.length > 0 ? bytesToBase64(res.body) : undefined,
      };
      return out;
    });

    this.rpc.on(EVT.SpawnOutput, (p) => {
      const { id, chunk } = p as { id: number; chunk: string };
      this.spawnStreams.get(id)?.push(chunk);
    });
    this.rpc.on(EVT.SpawnExit, (p) => {
      const { id, code } = p as { id: number; code: number };
      const entry = this.spawnStreams.get(id);
      if (entry) {
        entry.close();
        entry.resolveExit(code);
        this.spawnStreams.delete(id);
      }
    });
    this.rpc.on(EVT.ExecDone, (p) => {
      const { id, result } = p as { id: number; result: ExecResult };
      const final = this.hostPorts(result);
      const waiter = this.execWaiters.get(id);
      if (waiter) {
        this.execWaiters.delete(id);
        waiter.resolve(final);
      } else {
        this.execDoneEarly.set(id, final);
      }
    });
    this.rpc.on(EVT.ServerReady, (p) => {
      const { port, url } = p as { port: number; url: string };
      // Rebuild the preview URL HOST-side. The guest constructs it from ITS
      // location, and the DEFAULT isolated guest is an opaque-origin srcdoc
      // iframe whose origin stringifies as the literal "null" — the relayed
      // URL was `null/_container/<port>/`, which the page then fetched as a
      // RELATIVE path; the outer dev server SPA-fallbacked its own index.html
      // for it, and every "isolated dev server works" row (P13a included)
      // went green against that shell (measured 2026-08-01: all six frameworks
      // returned byte-identical bodies; the fallback serves 13,078 bytes for
      // any path). The SW routing table is synced via EVT.Port, so a URL on
      // the HOST origin is exactly what it can serve.
      this.events.emit('server-ready', port, this.hostPreviewUrl(port, url));
    });
    this.rpc.on(EVT.FsWatch, (p) => {
      const { id, eventType, filename } = p as { id: number; eventType: 'rename' | 'change'; filename: string };
      this.watchListeners.get(id)?.(eventType, filename);
    });
    this.rpc.on(EVT.Port, (p) => {
      const { port, state, url } = p as { port: number; state: 'open' | 'close'; url: string };
      // Keep the HOST page's Service Worker routing table in sync with
      // guest ports so preview URLs resolve (same replay semantics as
      // the same-realm initServiceWorker).
      if (state === 'open') {
        this.openPorts.add(port);
        this.swBridge?.notifyPortOpen(port);
      } else {
        this.openPorts.delete(port);
        this.swBridge?.notifyPortClose(port);
      }
      // Same host-side rebuild as server-ready: the guest's URL carries its
      // opaque origin, which stringifies as "null".
      this.events.emit('port', port, state, this.hostPreviewUrl(port, url));
    });
    this.rpc.on(EVT.XdgOpen, (p) => {
      this.events.emit('xdg-open', (p as { text: string }).text);
    });
    this.rpc.on(EVT.Code, (p) => {
      const { type, event } = p as { type: 'open' | 'diff'; event: unknown };
      this.events.emit('code', type, event);
    });
    this.rpc.on(EVT.WsMessage, (p) => {
      const { wsId, data } = p as { wsId: number; data: string | Uint8Array };
      this.guestSockets.get(wsId)?.deliver(data);
    });
    this.rpc.on(EVT.WsClose, (p) => {
      this.guestSockets.get((p as { wsId: number }).wsId)?.closed();
    });
    this.rpc.on(EVT.Error, (p) => {
      this.events.emit('error', { message: (p as { message: string }).message });
    });
  }

  /** The guest's workdir, read from it at boot (see {@link syncFromGuest}). */
  private guestWorkdir = '/home/project';
  /** Detach for the forwardPreviewErrors host-side message listener. */
  private previewMessageDetach: (() => void) | null = null;

  get workdir(): string {
    return this.guestWorkdir;
  }

  /**
   * Apply the boot options that live host-side and read the guest's
   * workdir, so `workdir` is the real one from the first synchronous
   * access. Called once by `WebContainer.bootIsolated`.
   * @internal
   */
  async syncFromGuest(options?: Pick<BootOptions, 'previewUrlFormat' | 'forwardPreviewErrors' | 'observePreviews'>): Promise<void> {
    this.previewUrlFormat = options?.previewUrlFormat ?? 'path';
    const info = await this.rpc.send<{ workdir?: string }>(RPC.Info).catch(() => null);
    if (info?.workdir) this.guestWorkdir = info.workdir;
    // Preview pages are served from the HOST origin, so their messages
    // reach this window: the script is injected by the guest's HTTP
    // handler, and the listener lives here.
    if (options?.forwardPreviewErrors) {
      const includeConsoleError = options.forwardPreviewErrors !== 'exceptions-only';
      await this.rpc.send(RPC.SetPreviewScript, { src: buildForwarderScript(includeConsoleError) }).catch(() => {});
      this.previewMessageDetach = attachHostMessageListener({
        notifyPreviewMessage: (message) => this.events.emit('preview-message', message),
      });
    }
    // Observation lives host-side too: preview pages report to this window,
    // and the observer script is added to their HTML on its way to the
    // Service Worker (initServiceWorker), never by the guest.
    if (options?.observePreviews) {
      if (typeof options.observePreviews === 'object') this.observeOptions = { ...options.observePreviews };
      this.observer.enable();
    }
  }

  /** Preview observation, made on first use. */
  private _observer: PreviewObserver | null = null;
  private observeOptions: PreviewObserveOptions = {};
  /** Settles when the host Service Worker is registered (or failed to be). */
  private swReady: Promise<void> = Promise.resolve();

  private get observer(): PreviewObserver {
    if (this.tornDown) throw new PreviewObserveError('ERR_PREVIEW_TORN_DOWN', 'This WebContainer instance has been torn down.');
    this._observer ??= new PreviewObserver({
      previewUrl: (port) => buildPreviewUrl(port, this.previewUrlFormat === 'localhost' ? 'path' : this.previewUrlFormat),
      hasPort: (port) => this.openPorts.has(port),
      dispatch: async (port, path, init) => {
        const r = await this.fetchPreview(port, path, { ...init, maxBodyBytes: Number.MAX_SAFE_INTEGER });
        const { body, bodyEncoding, bodyBytes: _n, truncated: _t, notes: _notes, ...rest } = r;
        return { ...rest, bytes: bodyEncoding === 'base64' ? b64ToBytes(body) : new TextEncoder().encode(body) };
      },
      emit: (record) => this.events.emit('preview-log', record),
      ready: () => this.swReady,
    }, this.observeOptions);
    return this._observer;
  }

  /** Same contract as the same-realm `openPreview()`. */
  async openPreview(port: number, path?: string, options?: PreviewOpenOptions): Promise<PreviewPageInfo> {
    return this.observer.open(port, path, options);
  }

  /** Same contract as the same-realm `closePreview()`. */
  async closePreview(port: number): Promise<void> {
    if (this.tornDown) return;
    await this._observer?.close(port);
  }

  /** Same contract as the same-realm `previewLogs()`. */
  async previewLogs(port: number, options?: PreviewLogsOptions): Promise<PreviewLogsResult> {
    return this.observer.logs(port, options);
  }

  /** Same contract as the same-realm `previewDom()`. */
  async previewDom(port: number, path?: string, options?: PreviewDomOptions): Promise<PreviewDomResult> {
    return this.observer.dom(port, path, options);
  }

  /** Same contract as the same-realm `screenshotPreview()`. */
  async screenshotPreview(port: number, path?: string, options?: PreviewScreenshotOptions): Promise<PreviewScreenshotResult> {
    return this.observer.screenshot(port, path, options);
  }

  /**
   * `$PATH` for spawned processes — mirrors the same-realm getter (and
   * @webcontainer/api semantics: this is PATH, not the workdir).
   */
  get path(): string {
    const local = `${this.workdir}/node_modules/.bin`;
    return `${local}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
  }

  private previewUrlFormat: PreviewUrlFormat = 'path';

  /** A guest-built preview URL, rebuilt on the host origin when there is one. */
  private hostPreviewUrl(port: number, guestUrl: string): string {
    return typeof globalThis.location !== 'undefined' && globalThis.location.origin !== 'null'
      ? buildPreviewUrl(port, this.previewUrlFormat)
      : guestUrl;
  }

  /** Same construction as the same-realm previewUrl — shared builder. */
  previewUrl(port: number, format: PreviewUrlFormat = this.previewUrlFormat): string {
    return buildPreviewUrl(port, format);
  }

  /**
   * Same contract as the same-realm `fetchPreview()`: the request is
   * dispatched into the guest's network bridge over the channel and the
   * JSON result comes back unchanged.
   */
  async fetchPreview(port: number, path?: string, init?: PreviewFetchInit): Promise<PreviewFetchResult> {
    if (this.tornDown) throw new PreviewObserveError('ERR_PREVIEW_TORN_DOWN', 'This WebContainer instance has been torn down.', port);
    assertPreviewPort(port);
    const timeoutMs = init?.timeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS;
    let reply: PreviewFetchReply;
    try {
      // The guest enforces timeoutMs itself; this one only covers a guest
      // that stopped answering altogether.
      reply = await withPreviewTimeout(
        this.rpc.send<PreviewFetchReply>(RPC.PreviewFetch, { port, path, init: previewInitToWire(init) }),
        timeoutMs + 5000,
        port,
      );
    } catch (err) {
      // A guest runtime bundle built before preview.fetch existed.
      if (/Unknown RPC method/.test(String((err as { message?: unknown })?.message))) {
        return this.fetchPreviewOverHttpDispatch(port, path, init);
      }
      throw err;
    }
    if (reply.ok) return reply.result;
    throw previewErrorFromJSON(reply.error) ?? new PreviewObserveError('ERR_PREVIEW_CAPTURE', reply.error.message, port);
  }

  /** fetchPreview() through the Service Worker's dispatch method (text bodies only). */
  private async fetchPreviewOverHttpDispatch(port: number, path?: string, init?: PreviewFetchInit): Promise<PreviewFetchResult> {
    const url = normalizePreviewPath(port, path);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (!this.openPorts.has(port)) {
      throw new PreviewObserveError('ERR_PREVIEW_NO_SERVER', `no server is listening on port ${port} in the container`, port);
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(init?.headers ?? {})) headers[k.toLowerCase()] = String(v);
    const body = init?.body === undefined || method === 'GET' || method === 'HEAD'
      ? null
      : typeof init.body === 'string' ? init.body : new TextDecoder().decode(toBytes(init.body));
    const t0 = performance.now();
    const res = await withPreviewTimeout(
      this.rpc.send<HttpDispatchResult>(RPC.HttpDispatch, { requestId: Math.floor(Math.random() * 1e9), method, url, path: url, headers, body, port }),
      init?.timeoutMs ?? DEFAULT_PREVIEW_TIMEOUT_MS,
      port,
    );
    const durationMs = Math.round((performance.now() - t0) * 100) / 100;
    const outHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers ?? {})) outHeaders[k.toLowerCase()] = String(v);
    const setCookie = outHeaders['set-cookie'];
    delete outHeaders['set-cookie'];
    const encoded = await encodePreviewBody(outHeaders, method === 'HEAD' ? new Uint8Array(0) : new TextEncoder().encode(res.body ?? ''), init?.maxBodyBytes);
    return {
      port, path: url, method, status: res.status, statusText: '', headers: outHeaders,
      ...(setCookie ? { setCookie: [setCookie] } : {}),
      ...encoded,
      durationMs,
      notes: [...(encoded.notes ?? []), 'the guest runtime predates preview.fetch: the body crossed as UTF-8 text (binary bytes are not exact) and HTML carries the preview scripts'],
    };
  }

  // -- mount / export -----------------------------------------------------

  async mount(
    tree: FileSystemTree | Uint8Array | ArrayBuffer,
    options?: MountOptions
  ): Promise<void> {
    this.assertLive();
    // Same contract as the same-realm mount(): a Uint8Array / ArrayBuffer is
    // StackBlitz's @webcontainer/snapshot wire format (decodeSnapshot throws
    // on structurally invalid input), and FileNode contents may be a
    // Uint8Array. Both are resolved HOST-side into the JSON-safe tree shape
    // the kernel takes, so the guest needs no snapshot codec and the wire
    // payload stays a plain string.
    const source: FileSystemTree =
      tree instanceof ArrayBuffer ? decodeSnapshot(new Uint8Array(tree))
      : tree instanceof Uint8Array ? decodeSnapshot(tree)
      : tree;
    const treeJson = JSON.stringify(normalizeTreeForMount(source));
    await this.rpc.send(RPC.Mount, { treeJson, mountPoint: options?.mountPoint });
  }

  async export(path?: string, options?: ExportOptions): Promise<FileSystemTree | Uint8Array> {
    this.assertLive();
    // The guest container.export returns the FileSystemTree object for
    // 'json' and Uint8Array for 'zip' — both structured-clone across the
    // RPC boundary unchanged, so the host sees the same-realm types.
    const result = await this.rpc.send<FileSystemTree | Uint8Array>(RPC.Export, {
      path, format: options?.format, includes: options?.includes, excludes: options?.excludes,
    });
    return result;
  }

  // -- spawn --------------------------------------------------------------

  async spawn(
    command: string,
    argsOrOptions?: string[] | SpawnOptions,
    maybeOptions?: SpawnOptions
  ): Promise<WebContainerProcess> {
    this.assertLive();
    const args = Array.isArray(argsOrOptions) ? argsOrOptions : [];
    const opts: SpawnOptions | undefined = Array.isArray(argsOrOptions) ? maybeOptions : argsOrOptions;

    const id = this.nextSpawnId++;
    const cwd = opts?.cwd ?? this.workdir;
    const env = opts?.env
      ? Object.fromEntries(Object.entries(opts.env).map(([k, v]) => [k, String(v)]))
      : undefined;

    // Build output/input streams bridged to the guest via RPC.
    let outPush!: (chunk: string) => void;
    let outClose!: () => void;
    const output = new ReadableStream<string>({
      start(controller) {
        outPush = (chunk) => controller.enqueue(chunk);
        outClose = () => { try { controller.close(); } catch { /* closed */ } };
      },
    });
    const input = new WritableStream<string>({
      write: async (chunk) => {
        await this.rpc.send(RPC.SpawnStdin, { id, data: chunk });
      },
    });

    let resolveExit!: (code: number) => void;
    const exit = new Promise<number>((r) => { resolveExit = r; });
    this.spawnStreams.set(id, { push: outPush, close: outClose, resolveExit });

    await this.rpc.send(RPC.Spawn, { id, command, args, cwd, env, terminal: opts?.terminal, output: opts?.output });

    const kill = () => {
      void this.rpc.send(RPC.SpawnKill, { id }).catch(() => { /* already dead */ });
    };
    // timeout and signal are applied host-side (an AbortSignal cannot cross
    // the channel), with the same helper the same-realm spawn uses.
    attachSpawnLifecycle({ kill, exit }, opts);

    // Cast: we attach `getPid` as an augmentation that the public
    // WebContainerProcess doesn't advertise. Inner callers that
    // know about it can narrow via an explicit cast.
    return {
      output,
      input,
      exit,
      kill,
      resize: ({ cols, rows }: { cols: number; rows: number }) => {
        void this.rpc.send(RPC.SpawnResize, { id, cols, rows }).catch(() => { /* stale */ });
      },
      getPid: () => id,
    } as unknown as WebContainerProcess;
  }

  // -- exec ---------------------------------------------------------------

  private nextExecId = 1;
  /** Runs exec({ waitForPort }) left running: settles their final result. */
  private execWaiters = new Map<number, { early: ExecResult; resolve: (r: ExecResult) => void }>();
  /** Final results that arrived before their run's handle was made. */
  private execDoneEarly = new Map<number, ExecResult>();

  /**
   * Same contract as the same-realm `exec()`. The guest runs it next to its
   * kernel (file tracking and error parsing included) and answers with the
   * result; only preview URLs are rebuilt here, on the host origin.
   */
  async exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  async exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  async exec(
    command: string,
    argsOrOptions?: string[] | ExecOptions,
    maybeOptions?: ExecOptions
  ): Promise<ExecResult> {
    this.assertLive();
    const args = Array.isArray(argsOrOptions) ? argsOrOptions.map((a) => String(a)) : undefined;
    const opts = Array.isArray(argsOrOptions) ? maybeOptions : (argsOrOptions ?? maybeOptions);
    const { signal, ...options } = opts ?? {};
    const id = this.nextExecId++;
    const kill = () => { void this.rpc.send(RPC.ExecKill, { id }).catch(() => { /* already gone */ }); };
    // An AbortSignal cannot cross the channel: it is applied host-side.
    if (signal?.aborted) queueMicrotask(kill);
    else signal?.addEventListener('abort', kill, { once: true });
    let result: ExecResult;
    try {
      result = this.hostPorts(await this.rpc.send<ExecResult>(RPC.Exec, { id, command, args, options }));
    } catch (err) {
      signal?.removeEventListener('abort', kill);
      throw err;
    }
    if (!result.running) {
      signal?.removeEventListener('abort', kill);
      return result;
    }
    const final = new Promise<ExecResult>((resolve) => {
      const done = this.execDoneEarly.get(id);
      if (done) { this.execDoneEarly.delete(id); resolve(done); return; }
      this.execWaiters.set(id, { early: result, resolve });
    });
    void final.then(() => signal?.removeEventListener('abort', kill));
    const handle: ExecProcess = { kill, result: final };
    Object.defineProperty(result, 'process', { value: handle, enumerable: false });
    return result;
  }

  /** A guest result with its preview URLs rebuilt on the host origin. */
  private hostPorts(result: ExecResult): ExecResult {
    return { ...result, ports: result.ports.map((p) => ({ ...p, url: this.hostPreviewUrl(p.port, p.url) })) };
  }

  // -- events -------------------------------------------------------------

  on(event: 'server-ready', listener: ServerReadyListener): () => void;
  on(event: 'port', listener: PortListener): () => void;
  on(event: 'error', listener: ErrorListener): () => void;
  on(event: 'preview-message', listener: PreviewMessageListener): () => void;
  on(event: 'xdg-open', listener: XdgOpenListener): () => void;
  on(event: 'code', listener: CodeListener): () => void;
  on(event: 'preview-log', listener: PreviewLogListener): () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): () => void {
    return this.events.on(event, listener);
  }

  // -- teardown -----------------------------------------------------------

  async teardown(): Promise<void> {
    if (this.tornDown) return;
    this.tornDown = true;
    // The page may boot again as soon as teardown() is called.
    releasePageSlot(this);
    // Ask the guest to stop its processes and kernel, but never wait on it
    // for longer than a few seconds: a wedged guest must not be able to
    // keep the host from removing it.
    const guestDone = this.rpc.send(RPC.Teardown).catch(() => { /* already closing */ });
    await Promise.race([guestDone, new Promise((r) => setTimeout(r, TEARDOWN_GUEST_TIMEOUT_MS))]);
    // Same end state as the same-realm teardown: running processes report
    // exit -1, listeners are dropped and the Service Worker bridge is let go.
    for (const entry of this.spawnStreams.values()) {
      entry.close();
      entry.resolveExit(-1);
    }
    this.spawnStreams.clear();
    // A process exec() left running ends with the guest, as a spawned one
    // does: exit code -1.
    for (const { early, resolve } of this.execWaiters.values()) {
      resolve({ ...early, running: false, exitCode: -1 });
    }
    this.execWaiters.clear();
    this.execDoneEarly.clear();
    this.watchListeners.clear();
    this.events.removeAllListeners();
    this.previewMessageDetach?.();
    this.previewMessageDetach = null;
    this._observer?.dispose();
    this._observer = null;
    void this.swBridge?.teardown().catch(() => { /* already gone */ });
    this.swBridge = null;
    this.openPorts.clear();
    // Closes the channel; anything still in flight rejects instead of
    // hanging. The iframe goes with the last container it serves (forks
    // run in it too).
    this.rpc.close();
    this.sandbox.release();
  }

  // -- checkpoints and forks (extension) ----------------------------------
  // The guest's container does the work (see WebContainer); results are
  // plain JSON and cross the channel unchanged.

  async snapshot(options?: SnapshotOptions): Promise<SnapshotInfo> {
    this.assertLive();
    return await this.rpc.send<SnapshotInfo>(RPC.Snapshot, options?.label === undefined ? undefined : { label: options.label });
  }

  async restore(id: SnapshotId | number): Promise<RestoreResult> {
    this.assertLive();
    return await this.rpc.send<RestoreResult>(RPC.SnapshotRestore, { id });
  }

  async listSnapshots(): Promise<SnapshotInfo[]> {
    this.assertLive();
    return await this.rpc.send<SnapshotInfo[]>(RPC.SnapshotList);
  }

  async deleteSnapshot(id: SnapshotId | number): Promise<boolean> {
    this.assertLive();
    return await this.rpc.send<boolean>(RPC.SnapshotDelete, { id });
  }

  async diff(id: SnapshotId | number, options?: DiffOptions): Promise<FsDiff> {
    this.assertLive();
    return await this.rpc.send<FsDiff>(RPC.SnapshotDiff, { id, path: options?.path });
  }

  /**
   * Same contract as the same-realm fork(). The fork runs in this
   * container's sandbox iframe (the guest forks its kernel there, O(1)) and
   * is served on a channel of its own; the iframe stays until this
   * container and every fork are torn down. Like a same-realm fork in a
   * browser, it has no preview URLs.
   */
  async fork(options?: ForkOptions): Promise<IsolatedWebContainer> {
    this.assertLive();
    const channel = new MessageChannel();
    await this.rpc.send(RPC.Fork, { port: channel.port2, from: options?.from }, [channel.port2]);
    await negotiate(channel.port1 as unknown as PortLike, { initiate: true });
    const rpc = new Rpc(channel.port1 as unknown as PortLike);
    this.sandbox.acquire();
    const child = new IsolatedWebContainer({ rpc, dispose: () => rpc.close() }, this.sandbox);
    await child.syncFromGuest({ previewUrlFormat: this.previewUrlFormat });
    return child;
  }

  /**
   * Persistence in isolation: STORAGE runs in the host origin (the
   * sandboxed guest has no IndexedDB/OPFS), while VFS state is served by
   * the guest kernel over RPC. Same PersistenceManager class and options
   * as the same-realm path.
   */
  getPersistence(options?: PersistenceOptions): PersistenceManager {
    this.assertLive();
    if (!this.persistenceManager) {
      const rpc = this.rpc;
      const access: PersistenceStateAccess = {
        exportState: async () => (await rpc.send(RPC.PersistExport)) as string,
        importState: async (json) => { await rpc.send(RPC.PersistImport, { json }); },
        readFileBytes: async (path) =>
          base64ToBytes((await rpc.send(RPC.PersistReadFile, { path })) as string),
        writeFileBytes: async (path, data) => {
          await rpc.send(RPC.PersistWriteFile, { path, data: bytesToBase64(data) });
        },
      };
      this.persistenceManager = new PersistenceManager(access, options);
    }
    return this.persistenceManager;
  }

  async setPreviewScript(src: string, options?: PreviewScriptOptions): Promise<void> {
    this.assertLive();
    await this.rpc.send(RPC.SetPreviewScript, { src, options });
  }

  /**
   * Install a host-side relay for the guest's OUTBOUND requests to external
   * origins — same contract as the same-realm WebContainer.
   *
   * This matters more under isolation, not less: the guest is a sandboxed
   * opaque origin, so a cross-origin request it makes itself is essentially
   * always unreadable. The host performs the request (its own proxy,
   * server-side fetch, …) and the bytes come back over RPC.
   */
  setOutboundHandler(
    handler: ((req: {
      url: string;
      method: string;
      headers: Record<string, string>;
      body?: Uint8Array;
    }) => Promise<{
      status: number;
      statusText?: string;
      headers?: Record<string, string>;
      body?: Uint8Array;
    }>) | null
  ): void {
    this.assertLive();
    this.outboundHandler = handler;
    // Tell the guest to route external URLs through the relay (or stop).
    void this.rpc.send(RPC.SetOutboundRelay, { enabled: !!handler });
  }

  async reloadPreview(): Promise<void> {
    // Preview reload relies on same-origin messaging into iframes; the
    // sandboxed guest can't reach them. Fire a no-op so callers don't break.
  }

  /**
   * Register the HOST page's Service Worker and pump every captured
   * request over RPC into the guest realm's NetworkBridge. Preview URLs
   * work identically to same-realm because the SW, the routing table and
   * the URL format all live host-side; only serving moved to the guest.
   *
   * WebSocket upgrades are NOT forwarded yet (a live duplex peer can't
   * ride this RPC) — dev-server HTTP works; WS-based HMR in isolation is
   * documented as an open divergence in PARITY-CONTRACT.md.
   */
  /** @internal Register the Service Worker in the background (non-fatal). */
  startServiceWorker(): void {
    this.swReady = this.initServiceWorker().catch(() => { /* SW init failure is non-fatal */ });
  }

  async initServiceWorker(): Promise<void> {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }
    const { ServiceWorkerBridge } = await import('../boot.js');
    const bridge = new ServiceWorkerBridge();
    const ok = await bridge.init();
    if (!ok) {
      if (bridge.initError) this.events.emit('error', { message: serviceWorkerErrorMessage(bridge.initError) });
      return;
    }
    this.swBridge = bridge;
    bridge.onRequest(withObserverInjection(
      async (request) => (await this.rpc.send(RPC.HttpDispatch, request)) as HttpDispatchResult,
      () => this._observer,
    ));
    // WebSockets a preview page opens (an HMR client, a live app) go to the
    // guest's server over RPC; the bridge pairs each with the page's socket.
    bridge.onUpgrade((req) => this.openGuestSocket(req));
    // Replay ports that opened before the SW finished registering.
    for (const port of this.openPorts) bridge.notifyPortOpen(port);
    // Same replay after an SW idle-kill + re-handshake.
    bridge.onReconnected = () => {
      for (const port of this.openPorts) bridge.notifyPortOpen(port);
    };
  }

  // -- internals ----------------------------------------------------------

  /** Host ends of the sockets forwarded to the guest, by Service Worker wsId. */
  private readonly guestSockets = new Map<number, { deliver(d: string | Uint8Array): void; closed(): void }>();

  /**
   * The bridge needs a peer at once; the guest answers asynchronously. Frames
   * sent before the guest accepted are queued, and a refusal closes the peer.
   */
  private openGuestSocket(req: UpgradeRequest): UpgradePeer | null {
    if (this.tornDown) return null;
    const rpc = this.rpc;
    const { wsId } = req;
    let onMessage: ((d: string | Uint8Array) => void) | null = null;
    let onClose: (() => void) | null = null;
    let accepted = false;
    let closed = false;
    const queue: Array<string | Uint8Array> = [];
    const finish = () => {
      if (closed) return;
      closed = true;
      this.guestSockets.delete(wsId);
      try { onClose?.(); } catch { /* the bridge is gone */ }
    };
    this.guestSockets.set(wsId, {
      deliver: (d) => { if (!closed) onMessage?.(d); },
      closed: finish,
    });
    const parsed = new URL(req.url);
    rpc.send<{ ok?: boolean }>(RPC.WsOpen, {
      wsId,
      // Same request shape the same-realm boot dispatches.
      url: parsed.pathname + parsed.search,
      port: req.port,
      headers: upgradeRequestHeaders(req),
    }).then((r) => {
      if (!r?.ok) { finish(); return; }
      accepted = true;
      for (const d of queue.splice(0)) void rpc.send(RPC.WsSend, { wsId, data: d }).catch(() => {});
    }, finish);
    return {
      send: (d) => {
        if (closed) return;
        if (!accepted) queue.push(d);
        else void rpc.send(RPC.WsSend, { wsId, data: d }).catch(() => {});
      },
      close: () => {
        if (closed) return;
        void rpc.send(RPC.WsClose, { wsId }).catch(() => {});
        finish();
      },
      onMessage: (cb) => { onMessage = cb; },
      onClose: (cb) => { onClose = cb; },
    };
  }

  private assertLive(): void {
    if (this.tornDown) throw new Error('This WebContainer instance has been torn down. Boot a new instance.');
  }

  private buildFileSystemProxy(): FileSystemAPI {
    const rpc = this.rpc;
    // Every fs call after teardown() rejects at once, rather than queueing
    // on a channel that no longer has anyone on the other end.
    const live = () => this.assertLive();
    const api: FileSystemAPI = {
      async readFile(path: string, encoding?: string) {
        live();
        const res = (await rpc.send(RPC.FsReadFile, { path, encoding })) as
          { isBinary: false; data: string } | { isBinary: true; data: string };
        if (!res.isBinary) return res.data;
        // Binary → decode base64 back to Uint8Array.
        const s = atob(res.data);
        const out = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
        return out;
      },
      async writeFile(path: string, data: string | Uint8Array, options?: unknown) {
        live();
        const isBinary = data instanceof Uint8Array;
        const encoded = isBinary
          ? bytesToBase64(data as Uint8Array)
          : (typeof data === 'string' ? data : String(data));
        // A string is bytes in the given encoding ('hex', 'base64', …); the
        // guest's FileSystem decodes it exactly as the same-realm one does.
        const o = options as string | { encoding?: string | null } | null | undefined;
        const encoding = (typeof o === 'string' ? o : o?.encoding) ?? undefined;
        await rpc.send(RPC.FsWriteFile, { path, data: encoded, isBinary, encoding: isBinary ? undefined : encoding });
      },
      async readdir(path: string, options?: unknown) {
        live();
        // Same option handling as FileSystem.readdir.
        let wantBuffer = false;
        let wantTypes = false;
        if (typeof options === 'string') {
          wantBuffer = options === 'buffer';
        } else if (options && typeof options === 'object') {
          const o = options as { encoding?: string | null; withFileTypes?: boolean };
          wantBuffer = o.encoding === 'buffer';
          wantTypes = o.withFileTypes === true;
        }
        const encoder = new TextEncoder();
        if (wantTypes) {
          const raw = (await rpc.send(RPC.FsReaddir, { path, withFileTypes: true })) as FsDirEntPayload[];
          return raw.map((e) => ({
            name: wantBuffer ? encoder.encode(e.name) : e.name,
            isFile: () => e.isFile,
            isDirectory: () => e.isDirectory,
          }));
        }
        const names = (await rpc.send(RPC.FsReaddir, { path })) as string[];
        return wantBuffer ? names.map((n) => encoder.encode(n)) : names;
      },
      async mkdir(path: string, options?: { recursive?: boolean }) {
        live();
        // recursive: resolves with the path, as the same-realm mkdir does.
        return (await rpc.send(RPC.FsMkdir, { path, recursive: options?.recursive })) as string | undefined;
      },
      async rm(path: string, options?: { recursive?: boolean; force?: boolean }) {
        live();
        await rpc.send(RPC.FsRm, { path, recursive: options?.recursive, force: options?.force });
      },
      async rename(oldPath: string, newPath: string) {
        live();
        await rpc.send(RPC.FsRename, { oldPath, newPath });
      },
      watch: (
        filename: string,
        optionsOrListener?: FSWatchOptions | FSWatchCallback,
        maybeListener?: FSWatchCallback,
      ): IFSWatcher => {
        live();
        // Mirror FileSystem.watch's argument normalization exactly.
        let listener: FSWatchCallback | undefined;
        let recursive = false;
        let bufferEncoding = false;
        if (typeof optionsOrListener === 'function') {
          listener = optionsOrListener;
        } else if (typeof optionsOrListener === 'string') {
          bufferEncoding = optionsOrListener === 'buffer';
          listener = maybeListener;
        } else if (optionsOrListener && typeof optionsOrListener === 'object') {
          recursive = optionsOrListener.recursive === true;
          bufferEncoding = optionsOrListener.encoding === ('buffer' as unknown as BufferEncoding | null);
          listener = maybeListener;
        } else {
          listener = maybeListener;
        }
        const id = this.nextWatchId++;
        const encoder = new TextEncoder();
        const finalListener = listener ?? (() => {});
        // Wire format always carries the string filename; encoding:'buffer'
        // is applied host-side so the callback contract matches same-realm.
        this.watchListeners.set(id, (eventType, filename) => {
          const name = typeof filename === 'string' ? filename : new TextDecoder().decode(filename);
          finalListener(eventType, bufferEncoding ? encoder.encode(name) : name);
        });
        // Events are real guest VFS events (kernel notifyWatchers → RPC).
        void rpc.send(RPC.FsWatch, { id, path: filename, recursive });
        return {
          close: () => {
            this.watchListeners.delete(id);
            void rpc.send(RPC.FsUnwatch, { id });
          },
        };
      },
    } as unknown as FileSystemAPI;
    return api;
  }
}

/** Reject with ERR_PREVIEW_TIMEOUT when `p` takes longer than `ms`. */
function withPreviewTimeout<T>(p: Promise<T>, ms: number, port: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new PreviewObserveError('ERR_PREVIEW_TIMEOUT', `the container did not answer within ${ms} ms`, port)), ms);
    }),
  ]).finally(() => { if (timer !== undefined) clearTimeout(timer); });
}

function bytesToBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function base64ToBytes(b64: string): Uint8Array {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

// Ensure encoding type is imported (otherwise TS may tree-shake the re-export).
type _BufferEncodingMarker = BufferEncoding;

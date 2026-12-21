import type {
  BootOptions,
  CodeListener,
  DiffOptions,
  ErrorListener,
  ExecOptions,
  ExecResult,
  ExportOptions,
  ForkOptions,
  FsDiff,
  RestoreResult,
  SnapshotId,
  SnapshotInfo,
  SnapshotOptions,
  FileSystemAPI,
  FileSystemTree,
  MountOptions,
  PortListener,
  PreviewMessageListener,
  PreviewScriptOptions,
  ServerReadyListener,
  SpawnOptions,
  WebContainerProcess,
  XdgOpenListener,
} from './types.js';
import { EventEmitter } from './events.js';
import { FileSystem } from './filesystem.js';
import { loadKernel, type KernelWasm } from './kernel-bridge.js';
import { WorkerManager } from './worker-manager.js';
import { ServiceWorkerBridge } from './boot.js';
import { upgradeRequestHeaders } from './ws-upgrade.js';
import { createSafeEthHandler } from './eip1193-policy.js';
import { PersistenceManager, type PersistenceOptions } from './persistence.js';
import { NetworkBridge, getNetworkBridge } from '../worker/builtins/http.js';
import { buildForwarderScript, attachHostMessageListener } from './preview-forwarder.js';
import { buildPreviewUrl } from './preview-url.js';
import { dispatchPreviewRequest, fetchPreviewViaBridge, PreviewObserveError, type PreviewFetchInit, type PreviewFetchResult } from './preview-fetch.js';
import {
  PreviewObserver, withObserverInjection,
  type PreviewDomOptions, type PreviewDomResult, type PreviewLogListener, type PreviewLogsOptions, type PreviewLogsResult,
  type PreviewObserveOptions, type PreviewOpenOptions, type PreviewPageInfo, type PreviewScreenshotOptions, type PreviewScreenshotResult,
} from './preview-observer.js';
import { encodeSnapshot, decodeSnapshot } from './snapshot-format.js';
import { normalizeTreeForMount } from './mount-tree.js';
import { resolveFsPath } from './workdir-path.js';
import { claimPageSlot, releasePageSlot, transferPageSlot } from './page-slot.js';
import { runExec } from './exec.js';
import {
  checkpointKernel,
  formatSnapshotId,
  listSnapshots,
  parseSnapshotId,
  relativeToWorkdir,
  withSnapshot,
} from './checkpoints.js';

/**
 * Resolve a caller-supplied path the way the public API documents it:
 * absolute paths as-is, anything else relative to the workdir (`.`/`..`
 * collapsed). Used where the kernel entry point resolves from '/'.
 */
function resolveAgainstWorkdir(workdir: string, path: string): string {
  if (path.startsWith('/')) return path;
  const parts = workdir.split('/').filter(Boolean);
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}

/** Options of WebContainer.bootIsolated(). */
export type IsolatedBootOptions = BootOptions & {
  /** Custom guest runtime source. Defaults to the packaged bundle. */
  runtimeSource?: string;
  /**
   * Kernel .wasm bytes for the guest. Defaults to the host fetching
   * the package's own wasm asset. Pass explicitly in environments
   * where that fetch can't work (e.g. bundlers that relocate assets).
   */
  wasmBytes?: ArrayBuffer | Uint8Array;
  /**
   * CSP `connect-src` allowlist for the iframe. Defaults to `'none'`
   * — blocks all outbound fetch/WebSocket, preventing side-channel
   * exfiltration. Pass e.g. `['https://registry.npmjs.org']` to let
   * the guest install npm packages, or `'*'` to drop the restriction
   * entirely. See docs/isolation.md.
   */
  connectSrc?: string | string[];
};

/**
 * WebContainer - the main entry point for the runtime.
 * Drop-in compatible with @webcontainer/api.
 */
interface PreviewScriptEntry {
  src: string;
  type?: 'module' | 'importmap';
  defer?: boolean;
  async?: boolean;
}

/**
 * Heuristic: does the host realm look like a browser page (Service
 * Worker available + DOM)? The singleton-per-page rule applies only
 * here — on Node we explicitly want N containers to coexist.
 *
 * The check is permissive on purpose. jsdom and similar test envs that
 * fake `navigator.serviceWorker` get the browser treatment; pure Node
 * scripts (vitest, the RPC server) do not.
 */
function isBrowserRealm(): boolean {
  const g = globalThis as {
    navigator?: { serviceWorker?: unknown };
    document?: unknown;
  };
  return (
    typeof g.navigator !== 'undefined' &&
    'serviceWorker' in (g.navigator as object) &&
    typeof g.document !== 'undefined'
  );
}

/**
 * The `error` event text for a failed Service Worker registration. Without
 * the worker, preview URLs do not load, and the page would otherwise only
 * see a console warning. Shared by both boot modes.
 */
export function serviceWorkerErrorMessage(reason: string): string {
  return `Service Worker registration failed: ${reason}. Preview URLs will not load.`;
}

/**
 * Wire SpawnOptions.timeout / SpawnOptions.signal to process.kill().
 * Exported for unit tests — the production call site is `WebContainer.spawn`.
 */
export function attachSpawnLifecycle(
  process: { kill: () => void; exit: Promise<number> },
  opts?: Pick<SpawnOptions, 'timeout' | 'signal'>
): void {
  if (!opts?.timeout && !opts?.signal) return;
  const cleanups: Array<() => void> = [];
  if (opts.timeout && opts.timeout > 0) {
    const t = setTimeout(() => process.kill(), opts.timeout);
    cleanups.push(() => clearTimeout(t));
  }
  if (opts.signal) {
    if (opts.signal.aborted) {
      queueMicrotask(() => process.kill());
    } else {
      const onAbort = () => process.kill();
      opts.signal.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => opts.signal!.removeEventListener('abort', onAbort));
    }
  }
  process.exit.finally(() => {
    for (const fn of cleanups) fn();
  });
}

export class WebContainer {
  private static instance: WebContainer | null = null;

  readonly fs: FileSystemAPI;
  private kernel: KernelWasm;
  private workerManager: WorkerManager;
  private swBridge: ServiceWorkerBridge | null = null;
  private events = new EventEmitter();
  private tornDown = false;
  /** Track known open ports to emit events. */
  private openPorts = new Set<number>();
  /** Persistence manager (created lazily). */
  private persistenceManager: PersistenceManager | null = null;
  /** Preview scripts injected into HTML responses served via the SW. */
  private previewScripts: PreviewScriptEntry[] = [];
  /** Preview URL format chosen at boot. */
  private previewUrlFormat: 'path' | 'subdomain' | 'localhost' = 'path';
  /** Detach for the forwardPreviewErrors host-side message listener. */
  private previewMessageDetach: (() => void) | null = null;
  /** Preview observation (previewLogs / previewDom / screenshotPreview), made on first use. */
  private _observer: PreviewObserver | null = null;
  private observeOptions: PreviewObserveOptions = {};
  /** Settles when the Service Worker is registered (or failed to be). */
  private swReady: Promise<void> = Promise.resolve();
  /**
   * Per-container NetworkBridge. In the browser this aliases the realm
   * singleton (one container per page); on Node it's a private instance
   * so N containers in one process don't trample each other's guest
   * `http.createServer().listen()` registrations.
   */
  private readonly _bridge: NetworkBridge;
  /** Made by fork(): holds no page slot and no realm-wide state. */
  private readonly isFork: boolean;

  private constructor(kernel: KernelWasm, options?: { fork?: boolean }) {
    this.kernel = kernel;
    this.isFork = options?.fork === true;
    this.fs = new FileSystem(kernel);
    // Decide whether this container owns a private bridge or shares the
    // realm singleton. The SW path expects one bridge per page — the
    // SW MessagePort hand-off is global — so the browser keeps using
    // the singleton. On Node there's no SW, so each container gets its
    // own bridge to keep guest port spaces isolated across tenants. A
    // fork always gets its own: it runs beside its origin, whose servers
    // keep their ports.
    this._bridge = isBrowserRealm() && !this.isFork
      ? getNetworkBridge()
      : new NetworkBridge();
    this.workerManager = new WorkerManager(kernel, this._bridge);
    this.workerManager.setContainer(this);
    // Wire NetworkBridge port registrations into the WebContainer's
    // event surface. Without this, `container.on('server-ready', ...)`
    // never fires when an in-container http.Server.listen() succeeds —
    // consumers (like Dyspel's Preview pane) then time out waiting for
    // a URL even though Vite is already serving on the bridge.
    this._bridge.onPortReady((port) => {
      // No real PID for in-process dev servers; pass 0 so the kernel
      // port registry still gets a call (it's lenient about pid).
      this.notifyServerReady(port, 0);
    });
    // ...and releases into 'port' close events (server.close(), or the
    // process that owned the server being killed).
    this._bridge.onPortClosed((port) => {
      this.notifyServerStopped(port);
    });
  }

  /**
   * The container's NetworkBridge. Public so adapters (the Node
   * preview server, future SW alternatives) can dispatch incoming
   * traffic into THIS container's bridge instead of guessing via the
   * realm singleton. On a browser page this is the same instance
   * `getNetworkBridge()` would return.
   */
  get bridge(): NetworkBridge {
    return this._bridge;
  }

  /**
   * Boot a new WebContainer instance.
   *
   * In a browser, the default is `isolation: 'iframe'`: the container
   * runs in a sandboxed opaque-origin iframe and the resolved instance
   * is an {@link IsolatedWebContainer} proxy (same public surface).
   * Pass `isolation: 'same-realm'` (alias `'none'`) to opt out and run
   * in the host page's JS realm — fast but no security boundary. On
   * Node (no DOM) boot always runs same-realm. See README "Security".
   *
   * Only one instance is allowed per page.
   */
  static async boot(
    options: BootOptions & { isolation: 'same-realm' | 'none' }
  ): Promise<WebContainer>;
  static async boot(
    options?: BootOptions
  ): Promise<WebContainer | import('./isolation/isolated-container.js').IsolatedWebContainer>;
  static async boot(options?: BootOptions): Promise<WebContainer | import('./isolation/isolated-container.js').IsolatedWebContainer> {
    // ISOLATED BY DEFAULT: in a browser realm with DOM access the
    // container runs in a sandboxed opaque-origin iframe unless the
    // caller explicitly opts into the host realm. The two returned
    // types share the same public surface (parity-typecheck
    // _IsolatedSharesPublicApi, tsc-enforced).
    const wantsSameRealm =
      options?.isolation === 'same-realm' || options?.isolation === 'none';
    const insideIsolatedRuntime =
      (globalThis as { __wcInsideIsolatedRuntime?: boolean })
        .__wcInsideIsolatedRuntime === true;
    const canIframe =
      typeof document !== 'undefined' &&
      typeof document.createElement === 'function' &&
      !insideIsolatedRuntime;
    if (options?.isolation === 'iframe' && !canIframe) {
      throw new Error(
        insideIsolatedRuntime
          ? "boot({ isolation: 'iframe' }) inside the isolated runtime would recurse — the guest always boots same-realm."
          : "boot({ isolation: 'iframe' }) requires a browser environment (document is undefined)."
      );
    }
    if (!wantsSameRealm && canIframe) {
      return WebContainer.bootIsolated(options);
    }
    // Singleton check is browser-only: the SW MessagePort hand-off
    // is per-page, so two containers in one tab would fight over the
    // SW registration. On Node there's no SW and each container gets
    // its own NetworkBridge (see constructor) — N containers in one
    // process is the supported configuration.
    const pageToken = {};
    if (isBrowserRealm()) claimPageSlot(pageToken);

    let kernel: KernelWasm;
    try {
      kernel = await loadKernel(options?.workdirName);
    } catch (err) {
      releasePageSlot(pageToken);
      throw err;
    }
    const container = new WebContainer(kernel);
    transferPageSlot(pageToken, container);
    container.previewUrlFormat = options?.previewUrlFormat ?? 'path';
    // Track the first instance for browser back-compat. On Node we
    // still set it (so a single-tenant Node consumer's behaviour is
    // unchanged) but multiple boots no longer throw.
    WebContainer.instance ??= container;

    // Initialize Service Worker for HTTP intercept (non-blocking)
    container.swReady = container.initServiceWorker().catch(() => {
      // SW init failure is non-fatal
    });

    // Wire forwardPreviewErrors. The injected preview script captures
    // window error / unhandledrejection / console.error and posts as
    // PreviewMessage; the host listener forwards to notifyPreviewMessage.
    if (options?.forwardPreviewErrors) {
      const includeConsoleError = options.forwardPreviewErrors !== 'exceptions-only';
      container.setPreviewScript(buildForwarderScript(includeConsoleError)).catch(() => {});
      container.previewMessageDetach = attachHostMessageListener(container);
    }

    if (options?.observePreviews) {
      if (typeof options.observePreviews === 'object') container.observeOptions = { ...options.observePreviews };
      container.observer.enable();
    }

    return container;
  }

  /**
   * Boot a WebContainer inside a sandboxed cross-origin iframe.
   *
   * Every script — including every transitive npm dependency — runs in
   * an opaque origin that cannot read host cookies, localStorage,
   * indexedDB, or DOM. The returned proxy implements the same public
   * surface as WebContainer (mount/spawn/fs/on/…).
   *
   * Fully self-contained: the runtime bundle ships inside this package
   * (runtime-bundle.generated.ts) and the kernel WASM bytes are fetched
   * by the HOST from its own package asset, then handed to the iframe
   * over postMessage — the guest never fetches anything (its CSP is
   * connect-src 'none' unless you allowlist). Both are overridable.
   */
  static async bootIsolated(
    options?: IsolatedBootOptions
  ) {
    // Claimed before the first await: a concurrent boot() sees it taken.
    const pageToken = {};
    claimPageSlot(pageToken);
    try {
      const container = await WebContainer.bootIsolatedInner(options);
      transferPageSlot(pageToken, container);
      return container;
    } catch (err) {
      releasePageSlot(pageToken);
      throw err;
    }
  }

  private static async bootIsolatedInner(options?: IsolatedBootOptions) {
    const { bootIsolatedIframe } = await import('./isolation/iframe-host.js');
    const { IsolatedWebContainer } = await import('./isolation/isolated-container.js');
    let wasmBytes = options?.wasmBytes;
    if (!wasmBytes) {
      // Host-side fetch of our own asset — NOT the guest's job (CSP).
      // Throws on failure: silently continuing would boot the guest on
      // the stub kernel, faking a working container.
      const { fetchKernelWasmBytes } = await import('./kernel-bridge.js');
      wasmBytes = await fetchKernelWasmBytes();
    }
    // Best-effort: bundling frameworks (vite/etc) need esbuild-wasm, which
    // the opaque guest can't fetch — transfer it too. null when not served
    // (non-bundling projects don't need it).
    const { fetchEsbuildWasmBytes } = await import('./kernel-bridge.js');
    const esbuildWasmBytes = await fetchEsbuildWasmBytes();
    // Default connect-src: the guest must reach the npm registry (installs)
    // and the host origin (package assets like esbuild-wasm) — everything
    // else stays blocked. Callers can tighten to 'none' or widen explicitly.
    const defaultConnectSrc =
      typeof globalThis.location !== 'undefined'
        ? [globalThis.location.origin, 'https://registry.npmjs.org']
        : ['https://registry.npmjs.org'];
    const handle = await bootIsolatedIframe({
      runtimeSource: options?.runtimeSource,
      wasmBytes,
      esbuildWasmBytes,
      connectSrc: options?.connectSrc ?? defaultConnectSrc,
      guestBootOptions: { workdirName: options?.workdirName },
    });
    const container = new IsolatedWebContainer(handle);
    await container.syncFromGuest(options);
    // Host-side SW: preview URLs route through the HOST page's Service
    // Worker into the guest over RPC. Non-fatal, same as same-realm.
    container.startServiceWorker();
    return container;
  }

  /**
   * Build a shareable URL for a container-local port. The returned URL
   * is routed back to the container by the Service Worker.
   *
   * Format defaults to the BootOptions.previewUrlFormat ('path' by default).
   * `'path'` gives `{origin}/_container/{port}/` and works without any
   * DNS configuration. `'subdomain'` needs wildcard DNS resolving
   * `*.{hostname}` to the host page. `'localhost'` is the legacy
   * `http://localhost:{port}` form — only usable from the host machine.
   */
  previewUrl(
    port: number,
    format: 'path' | 'subdomain' | 'localhost' = this.previewUrlFormat
  ): string {
    // Reject non-integer ports up-front so the URL we hand back is
    // always a syntactically valid one. Without this, callers passing
    // a typo'd value (NaN, Infinity, a string-coerced-to-number) get a
    // URL that browsers reject with cryptic "ERR_INVALID_HTTP_RESPONSE"
    // errors much later in the request flow.
    return buildPreviewUrl(port, format);
  }

  /**
   * EXTENSION: request a route of a server running in the container, from
   * the host, and get the whole response as JSON: `{ status, headers, body,
   * bodyEncoding: 'text' | 'base64', durationMs, ... }`. Goes straight into
   * the container's network bridge (no iframe, no Service Worker), so it
   * works on Node too. The body is what the guest server sent: no preview
   * scripts are added. Rejects with a {@link PreviewObserveError}
   * (`code: 'ERR_PREVIEW_NO_SERVER'` when nothing listens on `port`).
   */
  async fetchPreview(port: number, path?: string, init?: PreviewFetchInit): Promise<PreviewFetchResult> {
    if (this.tornDown) throw new PreviewObserveError('ERR_PREVIEW_TORN_DOWN', 'This WebContainer instance has been torn down.', port);
    return fetchPreviewViaBridge(this._bridge, port, path, init);
  }

  private get observer(): PreviewObserver {
    if (this.tornDown) throw new PreviewObserveError('ERR_PREVIEW_TORN_DOWN', 'This WebContainer instance has been torn down.');
    this._observer ??= new PreviewObserver({
      // 'localhost' URLs cannot be loaded by the page; the observer's own frames use the path form.
      previewUrl: (port) => buildPreviewUrl(port, this.previewUrlFormat === 'localhost' ? 'path' : this.previewUrlFormat),
      hasPort: (port) => this._bridge.has(port),
      dispatch: (port, path, init) => dispatchPreviewRequest(this._bridge, port, path, init),
      applyPreviewScripts: (path, html) => this._applyPreviewScripts(path, html),
      emit: (record) => this.events.emit('preview-log', record),
      ready: () => this.swReady,
    }, this.observeOptions);
    return this._observer;
  }

  /**
   * EXTENSION: load a route of a guest server in a page the container
   * observes: a hidden iframe in a browser, headless Chromium on Node (when
   * Playwright is installed). Resolves once the page has loaded. Its
   * console, errors and network requests go to {@link previewLogs}; the
   * page stays open for {@link previewDom} / {@link screenshotPreview}
   * until {@link closePreview}, the next `openPreview` of the port, or
   * teardown.
   */
  async openPreview(port: number, path?: string, options?: PreviewOpenOptions): Promise<PreviewPageInfo> {
    return this.observer.open(port, path, options);
  }

  /** EXTENSION: close the page {@link openPreview} opened for `port`. */
  async closePreview(port: number): Promise<void> {
    if (this.tornDown) return;
    await this._observer?.close(port);
  }

  /**
   * EXTENSION: console messages, uncaught errors and unhandled rejections,
   * and network requests of the preview pages of `port`, oldest first.
   * Pass the previous result's `lastSeq` as `since` to get only new ones.
   * Turns observation on if it was off (see `BootOptions.observePreviews`).
   */
  async previewLogs(port: number, options?: PreviewLogsOptions): Promise<PreviewLogsResult> {
    return this.observer.logs(port, options);
  }

  /**
   * EXTENSION: the live DOM of a preview page, serialized after its
   * scripts ran: the whole document, the elements matching `selector`, or
   * their text. With `path`, that route is (re)loaded first; without it,
   * the page already open for the port is read (one is opened at `/` when
   * there is none). Pass `frame` to read an iframe you created instead.
   */
  async previewDom(port: number, path?: string, options?: PreviewDomOptions): Promise<PreviewDomResult> {
    return this.observer.dom(port, path, options);
  }

  /**
   * EXTENSION: a PNG of a preview page, base64. In a browser the page's DOM
   * and computed styles are re-rendered through an SVG foreignObject
   * (`renderer: 'dom-svg'`, `fidelity: 'approximate'`, with `notes` on
   * what it may miss); on Node with Playwright it is a real screenshot
   * (`'playwright'`, `'pixels'`). Same page selection as {@link previewDom}.
   */
  async screenshotPreview(port: number, path?: string, options?: PreviewScreenshotOptions): Promise<PreviewScreenshotResult> {
    return this.observer.screenshot(port, path, options);
  }

  /**
   * Connect a host EIP-1193 provider (typically `window.ethereum`)
   * to the guest's `window.ethereum` shim. The guest's
   * `ethereum.request(...)` calls flow through the SW relay into
   * `bridge.onEthRequest`, which this method wires to a
   * safe-by-default handler (see `createSafeEthHandler`).
   *
   * The handler classifies methods into three buckets:
   *   - read-only (chainId, eth_call, balances, etc.) → relay
   *   - signing (eth_sendTransaction, personal_sign, ...) → require
   *     `opts.approve` callback to resolve true; reject 4001 otherwise
   *   - unknown → default-deny with code 4200
   *
   * Read `src/eip1193-policy.ts` SAFE/SIGNING method sets for the
   * exact classification.
   *
   * Returns `false` if no Service Worker bridge is active (e.g.
   * server-resident container, or SW init failed). In that case
   * the guest's `ethereum` shim isn't installed either, so
   * dapps in the guest will see `window.ethereum === undefined`.
   */
  connectEthereumProvider(opts: {
    provider: { request(args: { method: string; params?: unknown[] }): Promise<unknown> };
    approve?: (req: { reqId: number; method: string; params: unknown[] }) => Promise<boolean>;
    exposeRealAccount?: boolean;
    previewAccount?: string;
  }): boolean {
    if (!this.swBridge) return false;
    // Lazy-imported to avoid pulling the policy module into bundles
    // that never call this method.
    this.swBridge.onEthRequest(createSafeEthHandler(opts));
    // Forward provider events (accountsChanged, chainChanged) into
    // the guest if the upstream provider supports the EIP-1193
    // event API.
    const p = opts.provider as { on?: (ev: string, fn: (...a: unknown[]) => void) => void };
    if (typeof p.on === 'function' && this.swBridge) {
      const bridge = this.swBridge;
      for (const event of ['accountsChanged', 'chainChanged', 'disconnect', 'connect']) {
        p.on(event, (...args: unknown[]) => bridge.emitEth({ event, args }));
      }
    }
    return true;
  }

  /**
   * Mount a file system tree into the container.
   */
  async mount(
    tree: FileSystemTree | Uint8Array | ArrayBuffer,
    options?: MountOptions
  ): Promise<void> {
    this.assertNotTornDown();

    let treeJson: string;
    if (tree instanceof Uint8Array || tree instanceof ArrayBuffer) {
      // Binary snapshot input: decode StackBlitz's @webcontainer/snapshot
      // wire format (msgpack {d,f,c}; see snapshot-format.ts) into a
      // FileSystemTree, then mount it through the normal path. decodeSnapshot
      // throws on structurally-invalid input.
      const bytes = tree instanceof ArrayBuffer ? new Uint8Array(tree) : tree;
      treeJson = JSON.stringify(normalizeTreeForMount(decodeSnapshot(bytes)));
    } else {
      // Upstream FileNode.contents is `string | Uint8Array`. JSON.stringify
      // mangles a Uint8Array into an index-keyed object the kernel rejects
      // ("Unsupported contents type"), so binary contents are base64-encoded
      // (with an `encoding` marker the kernel decodes) before serializing.
      treeJson = JSON.stringify(normalizeTreeForMount(tree));
    }

    // mountPoint is rooted at the workdir, like the fs API (upstream parity).
    this.kernel.mount(
      treeJson,
      options?.mountPoint === undefined ? undefined : resolveFsPath(this.kernel.workdir, options.mountPoint),
    );
  }

  /**
   * Spawn a new process in the container.
   */
  async spawn(
    command: string,
    args: string[],
    options?: SpawnOptions
  ): Promise<WebContainerProcess>;
  async spawn(
    command: string,
    options?: SpawnOptions
  ): Promise<WebContainerProcess>;
  async spawn(
    command: string,
    argsOrOptions?: string[] | SpawnOptions,
    options?: SpawnOptions
  ): Promise<WebContainerProcess> {
    this.assertNotTornDown();

    if (typeof command !== 'string' || command.length === 0) {
      throw new TypeError('spawn: command must be a non-empty string');
    }

    let args: string[];
    let opts: SpawnOptions | undefined;
    if (Array.isArray(argsOrOptions)) {
      args = argsOrOptions;
      opts = options;
    } else {
      args = [];
      opts = argsOrOptions;
    }

    // Coerce args to strings (matches Node's behavior). Reject non-array
    // or args containing nullish so kernel side doesn't get confused
    // tokens that look like flags.
    for (let i = 0; i < args.length; i++) {
      if (args[i] === null || args[i] === undefined) {
        throw new TypeError(`spawn: args[${i}] is ${args[i]}; must be string-coercible`);
      }
      if (typeof args[i] !== 'string') args[i] = String(args[i]);
    }

    // SpawnOptions.cwd is relative to the workdir, as upstream documents.
    // Passed through unresolved, `{ cwd: 'sub' }` made pwd print "sub"
    // while every file operation looked in /sub.
    const cwd = opts?.cwd ? resolveAgainstWorkdir(this.kernel.workdir, opts.cwd) : this.kernel.workdir;
    const env = opts?.env
      ? Object.fromEntries(
          Object.entries(opts.env).map(([k, v]) => [k, String(v)])
        )
      : undefined;

    const process = this.workerManager.spawn(command, args, cwd, env, {
      output: opts?.output,
      terminal: opts?.terminal,
    });
    attachSpawnLifecycle(process, opts);
    return process;
  }

  /**
   * EXTENSION: run a command and resolve with what happened, as plain data:
   * exit code (or signal), stdout and stderr apart, duration, the files it
   * created / modified / deleted, the ports it opened, and the errors in its
   * output (see `parseErrors`).
   *
   * With `args` the program is started directly, as {@link spawn} does.
   * Without, `command` is a shell command line (`sh -c`), as Node's
   * `child_process.exec`. `waitForPort` returns once a port opens and
   * leaves the process running, with a handle on `result.process`.
   */
  async exec(command: string, options?: ExecOptions): Promise<ExecResult>;
  async exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  async exec(
    command: string,
    argsOrOptions?: string[] | ExecOptions,
    options?: ExecOptions
  ): Promise<ExecResult> {
    this.assertNotTornDown();
    const args = Array.isArray(argsOrOptions) ? argsOrOptions : undefined;
    const opts = Array.isArray(argsOrOptions) ? options : (argsOrOptions ?? options);
    return runExec(
      {
        workdir: this.kernel.workdir,
        kernel: this.kernel,
        spawn: (cmd, argv, cwd, env, onStream) =>
          this.workerManager.spawn(cmd, argv, cwd, env, { output: false, onStream }),
        onPort: (listener) => this.events.on('port', listener as (...a: unknown[]) => void),
      },
      command,
      args,
      opts,
    );
  }

  /**
   * Export the file system as a FileSystemTree or binary.
   */
  async export(
    path?: string,
    options?: ExportOptions
  ): Promise<FileSystemTree | Uint8Array> {
    this.assertNotTornDown();

    // Upstream takes a path relative to the workdir (its own example is
    // `export('dist', …)`); the kernel resolves from '/'. Resolve here so the
    // same call works in both boot modes (the isolated guest runs this too).
    const json = this.kernel.export(path === undefined ? undefined : resolveFsPath(this.kernel.workdir, path));

    let tree: FileSystemTree = JSON.parse(json);
    if (options?.includes || options?.excludes) {
      tree = this.filterTree(tree, options.includes, options.excludes);
    }

    if (options?.format === 'zip') {
      return encodeZip(tree);
    }

    if (options?.format === 'binary') {
      // Emit StackBlitz's real @webcontainer/snapshot wire format (msgpack
      // {d,f,c}; see snapshot-format.ts). Round-trips with mount(Uint8Array)
      // and cross-decodes with the upstream @msgpack/msgpack decoder
      // (tests/snapshot-interchange.test.ts).
      return encodeSnapshot(tree);
    }

    return tree;
  }

  // -- Checkpoints and forks (extension) --

  /**
   * Snapshot the whole filesystem, installed `node_modules` included.
   * Copy-on-write in the kernel: O(1) to take, and it costs memory only for
   * what changes afterwards. Running processes are not part of it.
   */
  async snapshot(options?: SnapshotOptions): Promise<SnapshotInfo> {
    this.assertNotTornDown();
    const kernel = checkpointKernel(this.kernel);
    const n = kernel.fs_snapshot(options?.label);
    const info = listSnapshots(kernel).find((s) => s.id === formatSnapshotId(n));
    return info ?? { id: formatSnapshotId(n), createdAt: Date.now(), inodes: 0 };
  }

  /**
   * Roll the filesystem back to a snapshot, which stays available. O(1)
   * plus the number of paths it changes.
   *
   * Running processes keep running and see the restored tree from their
   * next filesystem call, as they would a `git checkout` under them:
   * `fs.watch` listeners (here and in processes, so a dev server's file
   * watcher) get an event for every path the restore changed. What a
   * process holds in memory is not rolled back: open file descriptors keep
   * their buffered bytes (and write them to the restored path when they
   * flush), and module caches keep modules already loaded. Stop processes
   * first when that matters.
   */
  async restore(id: SnapshotId | number): Promise<RestoreResult> {
    this.assertNotTornDown();
    const kernel = checkpointKernel(this.kernel);
    const n = parseSnapshotId(id);
    const changes = JSON.parse(withSnapshot(n, () => kernel.fs_snapshot_restore(n))) as FsDiff;
    this.workerManager.invalidateFsCaches();
    (this.fs as FileSystem).notifyChanges(changes);
    return {
      id: formatSnapshotId(n),
      added: changes.added.length,
      modified: changes.modified.length,
      deleted: changes.deleted.length,
    };
  }

  /** Every snapshot this container holds, oldest first. */
  async listSnapshots(): Promise<SnapshotInfo[]> {
    this.assertNotTornDown();
    return listSnapshots(checkpointKernel(this.kernel));
  }

  /**
   * Forget a snapshot and release the memory only it was holding. Resolves
   * false when there was no such snapshot.
   */
  async deleteSnapshot(id: SnapshotId | number): Promise<boolean> {
    this.assertNotTornDown();
    return checkpointKernel(this.kernel).fs_snapshot_delete(parseSnapshotId(id));
  }

  /**
   * What changed in the workdir since a snapshot: added, modified and
   * deleted paths, relative to the workdir. Costs O(changes), not O(files).
   */
  async diff(id: SnapshotId | number, options?: DiffOptions): Promise<FsDiff> {
    this.assertNotTornDown();
    const kernel = checkpointKernel(this.kernel);
    const n = parseSnapshotId(id);
    const workdir = this.kernel.workdir;
    const scope = options?.path === undefined ? workdir : resolveFsPath(workdir, options.path);
    const raw = JSON.parse(withSnapshot(n, () => kernel.fs_snapshot_diff(n, scope))) as FsDiff;
    return relativeToWorkdir(raw, workdir);
  }

  /**
   * A new, independent container whose filesystem starts as a copy of this
   * one's (or of snapshot `from`). O(1): the two share the tree
   * copy-on-write and diverge as either writes.
   *
   * Only the filesystem is copied. The fork starts with no processes, no
   * open ports and no snapshots; its servers have their own port space.
   * It has no Service Worker of its own, so in a browser its servers are
   * not reachable through preview URLs (on Node, point a preview server at
   * it). Tearing it down leaves this container alone.
   */
  async fork(options?: ForkOptions): Promise<WebContainer> {
    this.assertNotTornDown();
    const kernel = checkpointKernel(this.kernel);
    const n = options?.from === undefined ? undefined : parseSnapshotId(options.from);
    const forked = n === undefined ? kernel.fork() : withSnapshot(n, () => kernel.fork(n));
    const child = new WebContainer(forked, { fork: true });
    child.previewUrlFormat = this.previewUrlFormat;
    child.previewScripts = [...this.previewScripts];
    return child;
  }

  /**
   * Install a host-side relay for OUTBOUND requests to external origins
   * (extension beyond the StackBlitz surface, like `bootIsolated` /
   * `getPersistence`).
   *
   * Why this exists: guest code runs in a browser realm, so an in-container
   * request to a third-party API is a real cross-origin browser fetch and
   * dies unless that API sends CORS headers — a constraint StackBlitz's
   * runtime shares. What a container CAN offer is a seam: the embedder
   * takes the request and satisfies it however it can (its own
   * same-origin proxy, a server-side fetch, a signed relay). Without one,
   * integrators have had to patch `globalThis.fetch` from inside the guest
   * and still lose requests that our builtins issue directly.
   *
   * `handler` receives the method/url/headers/body and returns the
   * response. Pass `null` to remove it and go back to direct fetch.
   * Loopback traffic (localhost + a bound container port) never reaches
   * the relay — it stays on the in-container network bridge.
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
    this.assertNotTornDown();
    const g = globalThis as { __wc_outboundFetch?: unknown };
    if (handler) g.__wc_outboundFetch = handler;
    else delete g.__wc_outboundFetch;
  }

  /**
   * Register an event listener.
   * Returns an unsubscribe function.
   */
  on(event: 'server-ready', listener: ServerReadyListener): () => void;
  on(event: 'port', listener: PortListener): () => void;
  on(event: 'error', listener: ErrorListener): () => void;
  on(
    event: 'preview-message',
    listener: PreviewMessageListener
  ): () => void;
  on(event: 'xdg-open', listener: XdgOpenListener): () => void;
  on(event: 'code', listener: CodeListener): () => void;
  /** EXTENSION: one record of a preview page (see {@link previewLogs}). */
  on(event: 'preview-log', listener: PreviewLogListener): () => void;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(event: string, listener: (...args: any[]) => void): () => void {
    return this.events.on(event, listener);
  }

  /**
   * Set a script to be injected into all preview HTML responses served
   * via the Service Worker. Mirrors @webcontainer/api's
   * `setPreviewScript` — `options` controls the rendered `<script>`
   * tag's `type`, `defer`, and `async` attributes.
   *
   * Scripts are appended just before `</body>` (or at the end of the
   * document if no body tag exists). Every reload after this call sees
   * the new script.
   */
  async setPreviewScript(
    scriptSrc: string,
    options?: PreviewScriptOptions
  ): Promise<void> {
    this.assertNotTornDown();
    this.previewScripts.push({
      src: scriptSrc,
      type: options?.type,
      defer: options?.defer,
      async: options?.async,
    });
  }

  /** @internal — invoked from the incoming-request handler. */
  _applyPreviewScripts(_url: string, html: string): string {
    if (this.previewScripts.length === 0) return html;
    const tags = this.previewScripts.map((e) => {
      const attrs: string[] = [];
      if (e.type) attrs.push(`type="${e.type}"`);
      if (e.defer) attrs.push('defer');
      if (e.async) attrs.push('async');
      const attrStr = attrs.length ? ' ' + attrs.join(' ') : '';
      return `<script${attrStr}>${e.src}</script>`;
    }).join('\n');
    const closingBody = html.lastIndexOf('</body>');
    if (closingBody === -1) return html + tags;
    return html.slice(0, closingBody) + tags + html.slice(closingBody);
  }

  /**
   * Tear down the WebContainer instance.
   */
  teardown(): void {
    this.tornDown = true;

    // Kill all running processes
    this.workerManager.terminateAll();

    // Tear down Service Worker bridge
    this.swBridge?.teardown();
    this.swBridge = null;

    // Remove event listeners
    this.events.removeAllListeners();

    // Detach fs from the cross-realm watch bridge so this container's
    // watchers stop firing on a successor container's guest writes.
    (this.fs as { dispose?: () => void }).dispose?.();

    // Drop any outbound relay — it belongs to this container's embedder.
    // A fork never installed it (the relay is realm-wide and stays with
    // the container that set it).
    if (!this.isFork) delete (globalThis as { __wc_outboundFetch?: unknown }).__wc_outboundFetch;

    // Drop the open-port set so a re-bound bridge doesn't see ghost
    // ports from the prior container.
    this.openPorts.clear();

    // Detach the forwardPreviewErrors host-side listener.
    if (this.previewMessageDetach) {
      this.previewMessageDetach();
      this.previewMessageDetach = null;
    }

    // Stop observing previews: hidden pages and any browser go away.
    this._observer?.dispose();
    this._observer = null;

    // Reset this container's NetworkBridge so its port handlers and
    // onPortReady listeners don't leak into a successor container.
    // On the browser this is the realm singleton — exactly what the
    // SW hand-off path expects to be cleared. On Node this is the
    // container's private bridge — only this tenant's state is wiped.
    this._bridge.reset();

    // Clear the instance slot only if WE owned it. With multi-tenant
    // Node boot, the slot may already point at a different live
    // container — leaving it alone avoids a use-after-teardown when
    // the still-running peer reaches for `WebContainer.instance`.
    releasePageSlot(this);
    if (WebContainer.instance === this) {
      WebContainer.instance = null;
    }
  }

  /** Full path to the working directory. */
  get workdir(): string {
    return this.kernel.workdir;
  }

  /**
   * The default value of the `PATH` environment variable for processes
   * started through {@link spawn}. Mirrors @webcontainer/api semantics
   * — this is `$PATH`, NOT `$workdir`.
   */
  get path(): string {
    // Mirrors what npm/node-on-Linux usually has plus our project's local
    // bin (so `npm run dev` finds vite without an absolute path).
    const local = `${this.kernel.workdir}/node_modules/.bin`;
    return `${local}:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`;
  }

  /**
   * Get the persistence manager for saving/restoring VFS state.
   * The manager is created lazily on first access.
   */
  /**
   * Full-VFS state as the kernel's export JSON. Internal: consumed by the
   * isolation runtime-host so host-side persistence can snapshot a guest
   * container without reaching into the private kernel field.
   * @internal
   */
  exportVfsState(): string {
    return this.kernel.export();
  }

  /**
   * Restore full-VFS state from a kernel export JSON string.
   * @internal
   */
  importVfsState(json: string): void {
    this.kernel.mount(json);
  }

  getPersistence(options?: PersistenceOptions): PersistenceManager {
    if (!this.persistenceManager) {
      this.persistenceManager = new PersistenceManager(this.kernel, options);
    }
    return this.persistenceManager;
  }

  /**
   * Notify the container that a server is listening on a port.
   * This is called by the process runtime when a server binds.
   */
  notifyServerReady(port: number, pid: number): void {
    const url = this.previewUrl(port);

    // Register in kernel
    try {
      this.kernel.net_listen(port, pid);
    } catch {
      // May already be registered
    }

    // Notify Service Worker
    this.swBridge?.notifyPortOpen(port);

    // Track and emit events
    if (!this.openPorts.has(port)) {
      this.openPorts.add(port);
      this.events.emit('server-ready', port, url);
      this.events.emit('port', port, 'open', url);
    }
  }

  /**
   * Notify the container that a server stopped listening.
   */
  notifyServerStopped(port: number): void {
    this.kernel.net_unlisten(port);
    this.swBridge?.notifyPortClose(port);

    if (this.openPorts.has(port)) {
      this.openPorts.delete(port);
      this.events.emit('port', port, 'close', this.previewUrl(port));
    }
  }

  /**
   * Fire an `xdg-open` event. Called by the dispatcher when a guest
   * runs `xdg-open <url>`. Mirrors @webcontainer/api event.
   */
  notifyXdgOpen(text: string): void {
    this.events.emit('xdg-open', text);
  }

  /**
   * EXTENSION: register a host-side handler for shell commands that
   * fall through the kernel dispatcher (commands that aren't git/npm/
   * node/forge/anvil/cast and don't resolve to a Node shebang script
   * in PATH). Needed by a guest agent's shell tool — without this hook
   * the kernel's minimal shell returns "command not found" for
   * commands like `ls -la`, `git diff`, `grep`, etc.
   *
   * The executor receives the original command + args + cwd + env and
   * returns `{ stdout, stderr, exitCode }`. The host can implement
   * this by running the command in a sandboxed VM, by streaming it to
   * a remote service, by mocking it, or by refusing it (exitCode 1).
   *
   * Only one executor can be registered at a time — call with `null`
   * to clear it.
   */
  private shellExecutor: import('./types.js').ShellExecutor | null = null;
  setShellExecutor(executor: import('./types.js').ShellExecutor | null): void {
    this.shellExecutor = executor;
  }
  /** Internal — used by WorkerManager. Not part of the public API. */
  getShellExecutor(): import('./types.js').ShellExecutor | null {
    return this.shellExecutor;
  }

  /**
   * Fire a `code` event. Called by the dispatcher when a guest runs
   * `code <file>` or `code --diff <a> <b>`. Mirrors @webcontainer/api.
   */
  notifyCode(type: 'open' | 'diff', event: { files: { filepath: string; line?: number; column?: number }[] }): void {
    this.events.emit('code', type, event);
  }

  /**
   * Fire a `preview-message` event. Called by the SW bridge when a
   * preview iframe posts a `PreviewMessage`-shaped object. Mirrors
   * @webcontainer/api event.
   */
  notifyPreviewMessage(message: unknown): void {
    this.events.emit('preview-message', message);
  }

  /**
   * Fire an `error` event. Mirrors @webcontainer/api event shape:
   * `{ message: string }`.
   */
  notifyError(error: { message: string }): void {
    this.events.emit('error', error);
  }

  /**
   * Initialize the Service Worker for HTTP request interception.
   */
  private async initServiceWorker(): Promise<void> {
    // Only init in browser environments with SW support
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) {
      return;
    }
    // Inside the isolated runtime (opaque-origin sandbox) SW registration
    // is impossible AND unnecessary — the HOST page owns the Service Worker
    // and pumps requests in over RPC (IsolatedWebContainer.initServiceWorker).
    // Attempting it here throws on the about:srcdoc base URL.
    if ((globalThis as { __wcInsideIsolatedRuntime?: boolean }).__wcInsideIsolatedRuntime) {
      return;
    }

    const bridge = new ServiceWorkerBridge();
    const ok = await bridge.init();
    if (!ok) {
      if (bridge.initError) this.notifyError({ message: serviceWorkerErrorMessage(bridge.initError) });
      return;
    }

    this.swBridge = bridge;

    // The observer script is added here, on the host, and not in
    // createIncomingRequestHandler: the isolated guest uses that one too,
    // and its host adds the script itself.
    bridge.onRequest(withObserverInjection(createIncomingRequestHandler(this.kernel, this), () => this._observer));

    // Wire iframe-side `new WebSocket(...)` (shimmed by the SW
    // prelude) into the in-container upgrade handler. Routes through
    // THIS container's bridge instead of the realm singleton — on a
    // multi-realm host that's still the same instance; the explicit
    // reference makes the dependency obvious.
    bridge.onUpgrade((req) => {
      const parsed = new URL(req.url);
      return this._bridge.dispatchUpgrade({
        id: req.wsId,
        method: 'GET',
        url: parsed.pathname + parsed.search,
        headers: upgradeRequestHeaders(req),
        port: req.port,
      });
    });

    // Replay every port that was already open when the SW finished
    // initializing. In browsers the SW registration completes async
    // and Vite's dev-server startup is fast enough to beat it —
    // without this, `_container/5173` requests miss the SW's
    // containerPorts set and fall through to the SPA fallback
    // ("inception" bug where the iframe loads the host page).
    for (const port of this.openPorts) {
      bridge.notifyPortOpen(port);
    }

    // Same replay after the SW is idle-killed and re-handshakes: the
    // restarted SW has an empty port table and no routing memory.
    bridge.onReconnected = () => {
      for (const port of this.openPorts) {
        bridge.notifyPortOpen(port);
      }
    };
  }

  /**
   * Filter a FileSystemTree by `includes` / `excludes` glob patterns, matched
   * against each entry's full relative path. Supports real glob semantics:
   * `**` crosses path separators, `*` matches within a segment, `?` one char.
   * A directory survives if it is on the path to an included file (or matches
   * includes directly); an excluded directory drops its whole subtree.
   */
  private filterTree(
    tree: FileSystemTree,
    includes?: string[],
    excludes?: string[],
    prefix = ''
  ): FileSystemTree {
    const hasIncludes = !!includes && includes.length > 0;
    const filtered: FileSystemTree = {};
    for (const [name, node] of Object.entries(tree)) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (excludes && excludes.some((pat) => globMatch(rel, pat))) {
        continue; // excluded path (subtree, for a directory) is dropped
      }
      if ('directory' in node) {
        const origCount = Object.keys(node.directory).length;
        const child = this.filterTree(node.directory, includes, excludes, rel);
        const childCount = Object.keys(child).length;
        const keep = hasIncludes
          ? childCount > 0 || includes!.some((pat) => globMatch(rel, pat))
          // No includes: keep the directory unless excludes emptied it (a
          // fully-excluded subtree like `node_modules/**` prunes the dir too);
          // an originally-empty directory is preserved.
          : childCount > 0 || origCount === 0;
        if (keep) filtered[name] = { directory: child };
      } else {
        if (hasIncludes && !includes!.some((pat) => globMatch(rel, pat))) {
          continue;
        }
        filtered[name] = node;
      }
    }
    return filtered;
  }

  private assertNotTornDown(): void {
    if (this.tornDown) {
      throw new Error(
        'This WebContainer instance has been torn down. Boot a new instance.'
      );
    }
  }
}

/**
 * Describes an incoming HTTP request forwarded from the Service Worker.
 */
export interface IncomingRequest {
  requestId: number;
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: string | null;
  port: number;
}

/**
 * Describes the response sent back to the Service Worker.
 */
export interface OutgoingResponse {
  status: number;
  headers: Record<string, string>;
  body: string | null;
}

/**
 * Build the incoming-request handler that the Service Worker bridge calls
 * for every intercepted fetch.
 *
 * Resolution order:
 *   1. JS NetworkBridge — an in-container `http.createServer()` listener
 *      registered by a node script via worker/builtins/http.ts.
 *   2. Kernel TCP stack — reserved for future native listeners.
 *
 * Exported so tests can exercise the resolution logic without standing up
 * a real Service Worker.
 */
export function createIncomingRequestHandler(
  kernel: KernelWasm,
  container?: WebContainer
): (request: IncomingRequest) => Promise<OutgoingResponse> {
  return async (request) => {
    // Prefer the container's bridge when we have one — it's the only
    // way to dispatch correctly under multi-tenant Node hosts. Falls
    // back to the realm singleton for tests that instantiate the
    // handler without a container.
    const networkBridge = container?.bridge ?? getNetworkBridge();

    if (networkBridge.has(request.port)) {
      // Pass the STRIPPED path as the URL so Vite's http handler
      // sees `/src/main.jsx` instead of `/_container/5173/src/main
      // .jsx`. Without this Vite's SPA-fallback middleware treats
      // the prefixed path as a missing route and returns the
      // template's index.html for every module import — the iframe
      // then tries to execute HTML as JS and silently fails.
      const bridgeUrl = request.path || request.url;
      const resp = await networkBridge.dispatch({
        id: request.requestId,
        method: request.method,
        url: bridgeUrl,
        headers: request.headers,
        body: request.body
          ? new TextEncoder().encode(request.body)
          : undefined,
        port: request.port,
      });
      let body = new TextDecoder().decode(resp.body);
      const contentType = (resp.headers['content-type'] ?? resp.headers['Content-Type'] ?? '').toLowerCase();
      if (container && contentType.includes('text/html')) {
        body = container._applyPreviewScripts(request.url, body);
      }
      return {
        status: resp.status,
        headers: resp.headers,
        body,
      };
    }

    // Fallback: ask the Rust kernel. Currently only returns immediate
    // 502s since no native listeners exist, but leaves the door open
    // for future WASM-side services.
    const resultJson = kernel.net_route_request(
      JSON.stringify({
        method: request.method,
        url: request.url,
        path: request.path,
        headers: request.headers,
        body: request.body,
        port: request.port,
      })
    );
    const result = JSON.parse(resultJson) as {
      status?: number;
      headers?: Record<string, string>;
      body?: string;
    };

    return {
      status: result.status || 502,
      headers: result.headers || { 'content-type': 'text/plain' },
      body: result.body || 'Bad Gateway',
    };
  };
}

// ---------------------------------------------------------------------------
//   ZIP encoder — method 0 (stored), no compression
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    t[n] = c >>> 0;
  }
  return t;
})();

const GLOB_CACHE = new Map<string, RegExp>();

/** Convert a glob pattern to a RegExp: `**` crosses `/`, `*` stays in-segment. */
function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?'; // `**/` — zero or more leading path segments
        } else {
          re += '.*'; // bare `**` — anything, including `/`
        }
      } else {
        re += '[^/]*'; // `*` — within a single path segment
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('\\^$+.()|{}[]'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  return new RegExp('^' + re + '$');
}

function globMatch(path: string, pattern: string): boolean {
  let re = GLOB_CACHE.get(pattern);
  if (!re) {
    re = globToRegExp(pattern);
    GLOB_CACHE.set(pattern, re);
  }
  return re.test(path);
}

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    c = CRC32_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

interface ZipEntry {
  path: string;
  data: Uint8Array;
}

function flattenTree(tree: FileSystemTree, prefix: string, out: ZipEntry[]): void {
  for (const [name, node] of Object.entries(tree)) {
    const full = prefix ? `${prefix}/${name}` : name;
    if ('directory' in node) {
      flattenTree(node.directory, full, out);
    } else {
      // Symlinks are flattened as empty files — ZIP has no portable
      // symlink representation, so we keep the path as a 0-byte entry.
      const file = (node as { file: { contents?: string | Uint8Array; symlink?: string } }).file;
      const contents = file.contents ?? '';
      const bytes =
        contents instanceof Uint8Array
          ? contents
          : new TextEncoder().encode(contents);
      out.push({ path: full, data: bytes });
    }
  }
}

function writeU32(view: DataView, offset: number, value: number): void {
  view.setUint32(offset, value, true);
}
function writeU16(view: DataView, offset: number, value: number): void {
  view.setUint16(offset, value, true);
}

function encodeZip(tree: FileSystemTree): Uint8Array {
  const entries: ZipEntry[] = [];
  flattenTree(tree, '', entries);

  type Record = {
    entry: ZipEntry;
    nameBytes: Uint8Array;
    crc: number;
    localHeaderOffset: number;
  };
  const records: Record[] = [];

  // Pass 1: size calculation
  let localSize = 0;
  for (const entry of entries) {
    const nameBytes = new TextEncoder().encode(entry.path);
    localSize += 30 + nameBytes.length + entry.data.length;
    records.push({ entry, nameBytes, crc: crc32(entry.data), localHeaderOffset: 0 });
  }
  let centralSize = 0;
  for (const r of records) {
    centralSize += 46 + r.nameBytes.length;
  }
  const total = localSize + centralSize + 22;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);

  // Pass 2: local headers + file data
  let offset = 0;
  for (const r of records) {
    r.localHeaderOffset = offset;
    writeU32(view, offset, 0x04034b50);            // local header signature
    writeU16(view, offset + 4, 20);                 // version needed
    writeU16(view, offset + 6, 0);                  // flags
    writeU16(view, offset + 8, 0);                  // method: stored
    writeU16(view, offset + 10, 0);                 // mod time
    writeU16(view, offset + 12, 0x21);              // mod date (fake 1980-01-01+)
    writeU32(view, offset + 14, r.crc);
    writeU32(view, offset + 18, r.entry.data.length); // compressed size
    writeU32(view, offset + 22, r.entry.data.length); // uncompressed size
    writeU16(view, offset + 26, r.nameBytes.length);
    writeU16(view, offset + 28, 0);                 // extra len
    offset += 30;
    buf.set(r.nameBytes, offset);
    offset += r.nameBytes.length;
    buf.set(r.entry.data, offset);
    offset += r.entry.data.length;
  }

  // Pass 3: central directory
  const centralStart = offset;
  for (const r of records) {
    writeU32(view, offset, 0x02014b50);            // central header signature
    writeU16(view, offset + 4, 20);                 // version made by
    writeU16(view, offset + 6, 20);                 // version needed
    writeU16(view, offset + 8, 0);                  // flags
    writeU16(view, offset + 10, 0);                 // method
    writeU16(view, offset + 12, 0);                 // mod time
    writeU16(view, offset + 14, 0x21);              // mod date
    writeU32(view, offset + 16, r.crc);
    writeU32(view, offset + 20, r.entry.data.length);
    writeU32(view, offset + 24, r.entry.data.length);
    writeU16(view, offset + 28, r.nameBytes.length);
    writeU16(view, offset + 30, 0);                 // extra len
    writeU16(view, offset + 32, 0);                 // comment len
    writeU16(view, offset + 34, 0);                 // disk number
    writeU16(view, offset + 36, 0);                 // internal attrs
    writeU32(view, offset + 38, 0);                 // external attrs
    writeU32(view, offset + 42, r.localHeaderOffset);
    offset += 46;
    buf.set(r.nameBytes, offset);
    offset += r.nameBytes.length;
  }

  // End of central directory record
  writeU32(view, offset, 0x06054b50);
  writeU16(view, offset + 4, 0);
  writeU16(view, offset + 6, 0);
  writeU16(view, offset + 8, records.length);
  writeU16(view, offset + 10, records.length);
  writeU32(view, offset + 12, centralSize);
  writeU32(view, offset + 16, centralStart);
  writeU16(view, offset + 20, 0);

  return buf;
}


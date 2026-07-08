import type {
  BootOptions,
  CodeListener,
  ErrorListener,
  ExportOptions,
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
import { createSafeEthHandler } from './eip1193-policy.js';
import { PersistenceManager, type PersistenceOptions } from './persistence.js';
import { NetworkBridge, getNetworkBridge } from '../worker/builtins/http.js';
import { buildForwarderScript, attachHostMessageListener } from './preview-forwarder.js';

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
  /**
   * Per-container NetworkBridge. In the browser this aliases the realm
   * singleton (one container per page); on Node it's a private instance
   * so N containers in one process don't trample each other's guest
   * `http.createServer().listen()` registrations.
   */
  private readonly _bridge: NetworkBridge;

  private constructor(kernel: KernelWasm) {
    this.kernel = kernel;
    this.fs = new FileSystem(kernel);
    // Decide whether this container owns a private bridge or shares the
    // realm singleton. The SW path expects one bridge per page — the
    // SW MessagePort hand-off is global — so the browser keeps using
    // the singleton. On Node there's no SW, so each container gets its
    // own bridge to keep guest port spaces isolated across tenants.
    this._bridge = isBrowserRealm()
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
   * With `isolation: 'none'` (default), runs in the same JS realm as
   * the host page — fast but no security boundary. For untrusted code,
   * pass `isolation: 'iframe'` along with a runtime bundle source and
   * the resolved instance is an {@link IsolatedWebContainer} proxy
   * talking to a sandboxed iframe. See README "Security".
   *
   * Only one instance is allowed per page.
   */
  static async boot(options?: BootOptions): Promise<WebContainer> {
    if (options?.isolation === 'iframe') {
      throw new Error(
        'For isolation: "iframe", call WebContainer.bootIsolated(options) ' +
        'directly — it returns an IsolatedWebContainer, whose type differs ' +
        'from the in-realm WebContainer.'
      );
    }
    // Singleton check is browser-only: the SW MessagePort hand-off
    // is per-page, so two containers in one tab would fight over the
    // SW registration. On Node there's no SW and each container gets
    // its own NetworkBridge (see constructor) — N containers in one
    // process is the supported configuration.
    if (WebContainer.instance && isBrowserRealm()) {
      throw new Error(
        'Only one WebContainer instance can be booted per page. ' +
          'Call teardown() on the existing instance first.'
      );
    }

    const kernel = await loadKernel(options?.workdirName);
    const container = new WebContainer(kernel);
    container.previewUrlFormat = options?.previewUrlFormat ?? 'path';
    // Track the first instance for browser back-compat. On Node we
    // still set it (so a single-tenant Node consumer's behaviour is
    // unchanged) but multiple boots no longer throw.
    WebContainer.instance ??= container;

    // Initialize Service Worker for HTTP intercept (non-blocking)
    container.initServiceWorker().catch(() => {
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
   * Required arg: `runtimeSource` is the text of the built `runtime-host`
   * bundle — the host hands it to the iframe at boot so the iframe never
   * fetches code from a URL. See examples/isolation-boot for a build
   * recipe.
   */
  static async bootIsolated(
    options: BootOptions & {
      runtimeSource: string;
      /**
       * CSP `connect-src` allowlist for the iframe. Defaults to `'none'`
       * — blocks all outbound fetch/WebSocket, preventing side-channel
       * exfiltration. Pass e.g. `['https://registry.npmjs.org']` to let
       * the guest install npm packages, or `'*'` to drop the restriction
       * entirely. See docs/isolation.md.
       */
      connectSrc?: string | string[];
    }
  ) {
    const { bootIsolatedIframe } = await import('./isolation/iframe-host.js');
    const { IsolatedWebContainer } = await import('./isolation/isolated-container.js');
    const handle = await bootIsolatedIframe({
      runtimeSource: options.runtimeSource,
      connectSrc: options.connectSrc,
    });
    return new IsolatedWebContainer(handle);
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
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RangeError(`previewUrl: port must be an integer in [1, 65535], got ${port}`);
    }
    if (format === 'localhost' || typeof globalThis.location === 'undefined') {
      return `http://localhost:${port}`;
    }
    const loc = globalThis.location;
    if (format === 'subdomain') {
      return `${loc.protocol}//${port}.${loc.hostname}${loc.port ? ':' + loc.port : ''}`;
    }
    // 'path' format — stable, no DNS requirement. Trailing slash so that
    // relative paths resolve under the per-port root.
    return `${loc.origin}/_container/${port}/`;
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
      // Binary snapshot input is not supported: we cannot consume
      // StackBlitz's opaque @webcontainer/snapshot format, and we no
      // longer accept JSON bytes disguised as a snapshot (see
      // export({ format: 'binary' })). Pass a FileSystemTree object, or
      // restore VFS state via getPersistence().
      throw new Error(
        'mount(): binary snapshot input is not supported. Pass a ' +
        "FileSystemTree object (e.g. from export({ format: 'json' })), " +
        'or restore VFS state via getPersistence().'
      );
    } else {
      treeJson = JSON.stringify(tree);
    }

    this.kernel.mount(treeJson, options?.mountPoint);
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

    const cwd = opts?.cwd ?? this.kernel.workdir;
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
   * Export the file system as a FileSystemTree or binary.
   */
  async export(
    path?: string,
    options?: ExportOptions
  ): Promise<FileSystemTree | Uint8Array> {
    this.assertNotTornDown();

    const json = this.kernel.export(path);

    let tree: FileSystemTree = JSON.parse(json);
    if (options?.includes || options?.excludes) {
      tree = this.filterTree(tree, options.includes, options.excludes);
    }

    if (options?.format === 'zip') {
      return encodeZip(tree);
    }

    if (options?.format === 'binary') {
      // This runtime does not implement StackBlitz's opaque
      // `@webcontainer/snapshot` binary wire format. Previously this
      // returned `JSON.stringify(tree)` bytes masquerading as a binary
      // snapshot — a false parity signal. Fail loudly instead; use
      // 'json' or 'zip' for an interoperable export, or getPersistence()
      // to save/restore VFS state.
      throw new Error(
        "export({ format: 'binary' }) is not supported: this runtime does not " +
        'implement the StackBlitz @webcontainer/snapshot binary format. ' +
        "Use format: 'json' or 'zip', or getPersistence()."
      );
    }

    return tree;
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

    // Drop the open-port set so a re-bound bridge doesn't see ghost
    // ports from the prior container.
    this.openPorts.clear();

    // Detach the forwardPreviewErrors host-side listener.
    if (this.previewMessageDetach) {
      this.previewMessageDetach();
      this.previewMessageDetach = null;
    }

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
   * in PATH). Required by cc-wasm's `Bash` tool — without this hook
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

    const bridge = new ServiceWorkerBridge();
    const ok = await bridge.init();
    if (!ok) return;

    this.swBridge = bridge;

    bridge.onRequest(createIncomingRequestHandler(this.kernel, this));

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
        headers: req.headers,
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
  }

  private filterTree(
    tree: FileSystemTree,
    includes?: string[],
    excludes?: string[]
  ): FileSystemTree {
    const filtered: FileSystemTree = {};
    for (const [name, node] of Object.entries(tree)) {
      if (excludes && excludes.some((pat) => this.matchPattern(name, pat))) {
        continue;
      }
      if (includes && includes.length > 0 && !includes.some((pat) => this.matchPattern(name, pat))) {
        continue;
      }
      // Recurse into directories
      if ('directory' in node) {
        filtered[name] = {
          directory: this.filterTree(node.directory, includes, excludes),
        };
      } else {
        filtered[name] = node;
      }
    }
    return filtered;
  }

  private matchPattern(name: string, pattern: string): boolean {
    if (pattern === '*') return true;
    if (pattern.startsWith('*')) return name.endsWith(pattern.slice(1));
    if (pattern.endsWith('*')) return name.startsWith(pattern.slice(0, -1));
    return name === pattern;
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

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
import { PersistenceManager, type PersistenceOptions } from './persistence.js';

/**
 * WebContainer - the main entry point for the runtime.
 * Drop-in compatible with @webcontainer/api.
 */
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

  private constructor(kernel: KernelWasm) {
    this.kernel = kernel;
    this.fs = new FileSystem(kernel);
    this.workerManager = new WorkerManager(kernel);
    this.workerManager.setContainer(this);
  }

  /**
   * Boot a new WebContainer instance.
   * Only one instance is allowed per page.
   */
  static async boot(options?: BootOptions): Promise<WebContainer> {
    if (WebContainer.instance) {
      throw new Error(
        'Only one WebContainer instance can be booted per page. ' +
          'Call teardown() on the existing instance first.'
      );
    }

    const kernel = await loadKernel(options?.workdirName);
    const container = new WebContainer(kernel);
    WebContainer.instance = container;

    // Initialize Service Worker for HTTP intercept (non-blocking)
    container.initServiceWorker().catch(() => {
      // SW init failure is non-fatal
    });

    return container;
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
      const bytes = tree instanceof ArrayBuffer ? new Uint8Array(tree) : tree;
      treeJson = new TextDecoder().decode(bytes);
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

    let args: string[];
    let opts: SpawnOptions | undefined;
    if (Array.isArray(argsOrOptions)) {
      args = argsOrOptions;
      opts = options;
    } else {
      args = [];
      opts = argsOrOptions;
    }

    const cwd = opts?.cwd ?? this.kernel.workdir;
    const env = opts?.env
      ? Object.fromEntries(
          Object.entries(opts.env).map(([k, v]) => [k, String(v)])
        )
      : undefined;

    return this.workerManager.spawn(command, args, cwd, env);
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

    if (options?.format === 'zip') {
      throw new Error(
        'ZIP export is not yet implemented. Use the default JSON format instead.'
      );
    }

    if (options?.format === 'binary') {
      return new TextEncoder().encode(json);
    }

    let tree: FileSystemTree = JSON.parse(json);

    if (options?.includes || options?.excludes) {
      tree = this.filterTree(tree, options.includes, options.excludes);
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
   * Set a script to inject into previews.
   * Currently a no-op for StackBlitz API compatibility.
   */
  async setPreviewScript(
    _scriptSrc: string,
    _options?: PreviewScriptOptions
  ): Promise<void> {
    // No-op: preview script injection is not yet implemented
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

    // Allow new instance
    WebContainer.instance = null;
  }

  /** Get the working directory path */
  get workdir(): string {
    return this.kernel.workdir;
  }

  /** Get the working directory path (alias for workdir, StackBlitz compat) */
  get path(): string {
    return this.kernel.workdir;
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
    const url = `http://localhost:${port}`;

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
      this.events.emit('port', port, 'close', `http://localhost:${port}`);
    }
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

    // Handle incoming HTTP requests from the Service Worker
    bridge.onRequest(async (request) => {
      // Route through the WASM kernel
      const resultJson = this.kernel.net_route_request(
        JSON.stringify({
          method: request.method,
          url: request.url,
          path: request.path,
          headers: request.headers,
          body: request.body,
          port: request.port,
        })
      );

      const result = JSON.parse(resultJson);

      if (result.immediate) {
        // No listener on this port — return error directly
        return {
          status: result.status || 502,
          headers: result.headers || { 'content-type': 'text/plain' },
          body: result.body || 'Bad Gateway',
        };
      }

      // For now, return a placeholder.
      // Phase 4 will have the Node.js http server actually handle requests.
      return {
        status: 200,
        headers: { 'content-type': 'text/plain' },
        body: `Request received: ${request.method} ${request.path} (port ${request.port})`,
      };
    });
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

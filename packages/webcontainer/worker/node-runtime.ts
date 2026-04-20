/**
 * Node.js runtime for WebContainer.
 *
 * Provides require(), process, __dirname, __filename, and Node.js
 * built-in module polyfills. Runs inside a Web Worker or on the main thread.
 *
 * The runtime communicates with the WASM kernel via KernelRpc to:
 * - Resolve module specifiers (require paths)
 * - Read source files from the VFS
 * - Access the filesystem (for the `fs` built-in)
 */

import { createBuiltins } from './builtins/index.js';
import pathModule from './builtins/path.js';
import { Readable } from './builtins/stream.js';
import { EventEmitter } from './builtins/events.js';
import { looksLikeESM, transformESMtoCJS } from './esm-transform.js';
import { createProcessObject, createConsoleObject, ProcessExitError } from './process-object.js';
import { transformBundleImports } from './esm-bundle-transform.js';
import { transformESMtoCJSViaAst } from './esm-ast-transform.js';
import { createEsbuildModule } from './builtins/esbuild-stub.js';

// Capture the real Node process at module load, before anyone can replace
// globalThis.process with our guest-facing polyfill. The WC_STDERR_TEE
// diagnostic in writeStderr uses this to echo guest output to the real
// host stderr, which would otherwise be unreachable in browser context.
// In a browser the `process` global is undefined; that's fine — the tee
// is a Node-only diagnostic and stays a no-op elsewhere.
if (typeof (globalThis as { process?: unknown }).process !== 'undefined'
  && (globalThis as { __wc_host_process?: unknown }).__wc_host_process === undefined) {
  (globalThis as { __wc_host_process?: unknown }).__wc_host_process =
    (globalThis as { process?: unknown }).process;
}

/** RPC interface to the WASM kernel. */
export interface KernelRpc {
  // Module resolution
  nodeResolve(specifier: string, fromDir: string): { type: 'builtin' | 'file' | 'notFound'; path: string; error?: string };

  // File operations
  fsReadFile(path: string): Uint8Array;
  fsReadFileUtf8(path: string): string;
  fsWriteFile(path: string, data: Uint8Array): void;
  fsWriteFileStr(path: string, data: string): void;
  fsExists(path: string): boolean;
  fsMkdir(path: string, recursive: boolean): void;
  fsReaddir(path: string): string;
  // JSON string of [{name, isFile, isDirectory}, …]. Optional to stay
  // back-compat with RPC adapters that predate typed readdir.
  fsReaddirWithTypes?(path: string): string;
  fsRm(path: string, recursive: boolean): void;
  fsRename(oldPath: string, newPath: string): void;
  // Symlink APIs are optional because older RPC adapters predate them.
  // fs.ts falls back to a file-copy / EINVAL-on-readlink when absent.
  fsSymlink?(target: string, linkPath: string): void;
  fsReadlink?(path: string): string;
}

/**
 * Runtime controls exposed to the host so it can push stdin data,
 * close stdin, and emit signal events into a running script.
 */
export interface RuntimeControls {
  pushStdin(data: string | Uint8Array): void;
  endStdin(): void;
  emitProcessEvent(event: string, ...args: unknown[]): void;
  forceExit(code: number): void;
}

/** Options for executing a Node.js script. */
export interface ExecOptions {
  cwd: string;
  env: Record<string, string>;
  argv: string[];
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
  /**
   * Called once with a control handle as soon as the runtime is ready
   * (but before user code runs). Lets the host feed stdin, send signals,
   * or force-exit a running script.
   */
  onRuntime?: (controls: RuntimeControls) => void;
}

/** Result of executing a Node.js script. */
export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Execute a Node.js script file using the runtime.
 *
 * Returns a promise that resolves when the script completes AND all
 * async handles (servers, active timers, watchers) have been released.
 * This matches Node.js behavior where `http.createServer().listen()`
 * keeps the process alive until `server.close()` is called.
 */
export async function executeScript(
  rpc: KernelRpc,
  scriptPath: string,
  options: ExecOptions
): Promise<ExecResult> {
  const runtime = new NodeRuntime(rpc, options);
  options.onRuntime?.(runtime.getControls());

  // For .mjs files or scripts with top-level await, the async IIFE
  // fires during require() but doesn't complete until later. Register
  // a temporary handle to prevent waitForExit() from resolving before
  // the first async tick. Release after a short delay to give the
  // script time to register its own handles (stdin, http server, etc.).
  // Detect scripts that will use async IIFE (.mjs files, or .js files
  // with top-level await). These need a handle to keep the runtime alive
  // until the async code completes.
  let scriptSource: string | null = null;
  try { scriptSource = rpc.fsReadFileUtf8(scriptPath); } catch {}
  const isAsync = scriptPath.endsWith('.mjs') || (scriptSource && /\bawait\s/.test(scriptSource));
  const asyncHandle = isAsync ? { __kind: 'asyncBootstrap' } : null;
  if (asyncHandle) runtime.addHandle(asyncHandle);

  try {
    const result = runtime.require(scriptPath, pathModule.dirname(scriptPath));
    // For .mjs files loaded via blob URL, require() returns a thenable.
    // Await it so the ESM module finishes executing before we check exit.
    if (result && typeof (result as Record<string, unknown>).then === 'function') {
      await (result as Promise<unknown>);
    }
  } catch (err) {
    if (asyncHandle) runtime.removeHandle(asyncHandle);
    if (err instanceof ProcessExitError) {
      return { exitCode: err.exitCode, stdout: runtime.stdoutBuf, stderr: runtime.stderrBuf };
    }
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    runtime.writeStderr(msg + '\n');
    return {
      exitCode: 1,
      stdout: runtime.stdoutBuf,
      stderr: runtime.stderrBuf,
    };
  }

  // Async-script keep-alive floor. The asyncHandle guarantees that
  // waitForExit() doesn't resolve immediately while downstream async
  // chains are still spinning up.
  //
  // Why not "release as soon as __asyncResult resolves"? Because the
  // TLA wrap is `(async () => { …sync body… })()`. That IIFE's promise
  // resolves the moment the sync body finishes — for bin scripts like
  // Vite's (which end in `start()` → `import('../cli.js')` without an
  // await), that's a single microtask. By the time `cli.parse()` fires
  // its command's async action, the action itself is still awaiting
  // `createServer()`, which involves dozens of nested awaits before
  // anything registers a real I/O handle (http.listen, chokidar).
  //
  // The fix: keep asyncHandle alive for a floor period (60 s). Real
  // servers register their own handles during boot; once that happens
  // the runtime is kept alive by those handles even after we release
  // asyncHandle. If the script genuinely finishes faster (e.g. a small
  // CLI), the test harness usually imposes its own timeout before
  // 60 s elapses.
  if (asyncHandle) {
    // Still attach a catch to the IIFE promise so unhandled rejections
    // inside the synchronous body get swallowed here rather than
    // bubbling out as unhandledRejection events.
    const result = runtime.require(scriptPath, pathModule.dirname(scriptPath));
    const asyncResult = (result as Record<string, unknown>)?.__asyncResult;
    if (asyncResult && typeof (asyncResult as Promise<unknown>).then === 'function') {
      (asyncResult as Promise<unknown>).catch(() => {});
    }
    setTimeout(() => runtime.removeHandle(asyncHandle), 60000);
  }

  await runtime.waitForExit();
  return {
    exitCode: runtime.exitCode,
    stdout: runtime.stdoutBuf,
    stderr: runtime.stderrBuf,
  };
}

/**
 * Execute inline JavaScript code.
 *
 * Same async semantics as executeScript — waits for active handles to drain.
 */
export async function executeCode(
  rpc: KernelRpc,
  code: string,
  options: ExecOptions
): Promise<ExecResult> {
  const runtime = new NodeRuntime(rpc, options);
  const filename = pathModule.join(options.cwd, '<eval>');
  options.onRuntime?.(runtime.getControls());

  try {
    runtime.evalModule(code, filename, options.cwd);
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    runtime.writeStderr(msg + '\n');
    return {
      exitCode: 1,
      stdout: runtime.stdoutBuf,
      stderr: runtime.stderrBuf,
    };
  }

  await runtime.waitForExit();
  return {
    exitCode: runtime.exitCode,
    stdout: runtime.stdoutBuf,
    stderr: runtime.stderrBuf,
  };
}

/**
 * The Node.js runtime engine. Implements require() with module caching,
 * provides process and other Node.js globals.
 */
/**
 * Runtime context exposed to builtins so they can:
 *  - register/release async handles that keep the runtime alive
 *  - read the current working directory (kept in sync with process.chdir)
 */
export interface HandleTracker {
  addHandle(h: object): void;
  removeHandle(h: object): void;
  getCwd(): string;
}

class NodeRuntime implements HandleTracker {
  private rpc: KernelRpc;
  private options: ExecOptions;
  private moduleCache = new Map<string, unknown>();
  private builtins: Record<string, unknown>;
  private activeHandles = new Set<object>();
  private exitResolver: (() => void) | null = null;
  /**
   * When handles drop to 0 we schedule a deferred resolve on a small
   * grace timer instead of resolving immediately. Real dev-server boots
   * thread many async chains: dynamic import promises settle, then a
   * microtask later the resolved module body calls http.listen which
   * registers a new handle. Without a grace window, the runtime exits
   * in the gap between the last import settling and http.listen
   * registering. Any addHandle during the grace window cancels the
   * pending resolve.
   */
  private exitGraceTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Readable stream that scripts see as process.stdin.
   *
   * Tracked as an active handle once a listener is attached (matching
   * Node's behavior where process.stdin keeps the event loop alive
   * after `.resume()` or `.on('data')`). The handle is released when
   * the stream ends or is destroyed.
   */
  readonly stdin: Readable;

  /** Internal handle object used to track stdin in the active set. */
  private stdinHandle = { __kind: 'stdin' };

  /** Real EventEmitter backing process.on / process.emit / signal handlers. */
  private processEvents = new EventEmitter();

  stdoutBuf = '';
  stderrBuf = '';
  exitCode = 0;

  /** The `process` object exposed to scripts. */
  readonly processObj: Record<string, unknown>;

  constructor(rpc: KernelRpc, options: ExecOptions) {
    this.rpc = rpc;
    this.options = options;
    this.builtins = createBuiltins(rpc, this);

    // Expose builtins on globalThis so import-map blob URLs can access them.
    (globalThis as Record<string, unknown>).__wc_builtins = this.builtins;

    // Provide a global `require` so that ESM bundles with CJS factory wrappers
    // (e.g. esbuild/Bun `gt()` shim: `typeof require<"u"?require:...`) can
    // resolve Node.js builtins. Without this, `gt("stream")` throws
    // "Dynamic require not supported" or returns undefined in native ESM context.
    const builtinsRef = this.builtins;
    (globalThis as Record<string, unknown>).require = function wcRequire(id: string) {
      const clean = id.startsWith('node:') ? id.slice(5) : id;
      if (builtinsRef[clean]) return builtinsRef[clean];
      // Check npm externals exposed via __wc_require
      const wcReq = (globalThis as Record<string, unknown>).__wc_require as ((id: string) => unknown) | undefined;
      if (wcReq) {
        try { return wcReq(id); } catch {}
      }
      throw new Error(`Cannot find module '${id}'`);
    };

    // Set up a global ESM import function that resolves VFS paths to blob URLs.
    // When bootstrap does `import('./webcontainers.js')`, this function reads
    // the file from the VFS, creates a blob URL, and calls native import().
    const runtime = this;
    (globalThis as Record<string, unknown>).__wc_importESM = (specifier: string, fromDir?: string) => {
      // Every dynamic import pins the runtime alive until it settles.
      // Without this, a bin shim like `.bin/vite` (pure `require(x)` with
      // no top-level await) exits the moment require returns — even when
      // the required module called `import('./deep-async.js')` without
      // awaiting it. The ESM chain has to be allowed to drain so that
      // whatever it does register (http.listen, chokidar.watch) gets to
      // run before waitForExit resolves.
      const importHandle = { __kind: 'dynamicImport', spec: specifier };
      runtime.addHandle(importHandle);
      const release = () => runtime.removeHandle(importHandle);

      const pipe = <T>(p: Promise<T>): Promise<T> =>
        p.then(
          (v) => { release(); return v; },
          (e) => { release(); throw e; },
        );

      try {
        // HTTP URLs (served by Vite/dev server) should use native import() directly
        if (specifier.startsWith('http://') || specifier.startsWith('https://') || specifier.startsWith('/cc-wasm-bundle/')) {
          return pipe(import(/* @vite-ignore */ specifier));
        }
        // file:// URLs — Vite's config loader writes a temp file and does
        // await import(pathToFileURL(tempFileName).href). Strip the
        // prefix and route through the VFS.
        if (specifier.startsWith('file://')) {
          try { specifier = new URL(specifier).pathname; } catch { /* keep original */ }
        }
        fromDir = fromDir || runtime.options.cwd;

        // For relative specifiers, resolve to absolute path and try reading directly
        let filePath: string | null = null;
        if (specifier.startsWith('./') || specifier.startsWith('../') || specifier.startsWith('/')) {
          const resolved = specifier.startsWith('/')
            ? specifier
            : pathModule.resolve(fromDir, specifier);
          try {
            runtime.rpc.fsReadFileUtf8(resolved); // test if it exists
            filePath = resolved;
          } catch (e: any) {
            // Fall through to nodeResolve
          }
        }

        if (!filePath) {
          const resolution = runtime.rpc.nodeResolve(specifier.replace(/^\.\//, ''), fromDir);
          if (resolution.type === 'notFound') {
            // Fallback to sync require for builtins
            return pipe(Promise.resolve(runtime.require(specifier, fromDir)));
          }
          filePath = resolution.path;
        }
        const source = runtime.rpc.fsReadFileUtf8(filePath!);

        // For large ESM files, use native import() via blob URL with bare specifier rewriting.
        if (source.length > 500_000 && looksLikeESM(source)) {
          const patched = runtime.rewriteBareSpecifiers(source);
          const blob = new Blob([patched], { type: 'application/javascript' });
          const blobUrl = URL.createObjectURL(blob);
          return pipe(import(/* @vite-ignore */ blobUrl).then((mod) => {
            URL.revokeObjectURL(blobUrl);
            return mod;
          }).catch((err) => {
            URL.revokeObjectURL(blobUrl);
            throw err;
          }));
        }

        // For small files, use our normal require
        return pipe(Promise.resolve(runtime.require(specifier, fromDir)));
      } catch (err: any) {
        // Fallback: try builtins
        const cleanSpec = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
        if (runtime.builtins[cleanSpec]) {
          return pipe(Promise.resolve(runtime.builtins[cleanSpec]));
        }
        // Log once per spec+dir so we can trace which import failed.
        const key = `${specifier}@${fromDir}`;
        const seen = (globalThis as { __wc_import_fails?: Set<string> }).__wc_import_fails
          ?? ((globalThis as { __wc_import_fails?: Set<string> }).__wc_import_fails = new Set<string>());
        if (!seen.has(key)) {
          seen.add(key);
          // eslint-disable-next-line no-console
          console.error(`[diag] __wc_importESM failed: ${specifier} from ${fromDir} — ${err?.message ?? err}`);
        }
        return pipe(Promise.reject(new Error(`Cannot find module '${specifier}'`)));
      }
    };

    // Build a Readable and wrap its `on` so the first 'data'/'readable'
    // subscription pins the runtime alive until stdin closes.
    this.stdin = new Readable();
    const originalOn = this.stdin.on.bind(this.stdin);
    let registered = false;
    this.stdin.on = (event: string, listener: (...args: unknown[]) => void) => {
      originalOn(event, listener);
      if (!registered && (event === 'data' || event === 'readable')) {
        registered = true;
        this.addHandle(this.stdinHandle);
        // Release when the stream ends or errors
        originalOn('end', () => this.removeHandle(this.stdinHandle));
        originalOn('close', () => this.removeHandle(this.stdinHandle));
        originalOn('error', () => this.removeHandle(this.stdinHandle));
      }
      return this.stdin;
    };

    // Create the process object
    this.processObj = this.createProcess();
    this.builtins['process'] = this.processObj;

    // Expose key globals for ESM modules loaded via native import().
    // console gets overridden so guest code reading globalThis.console
    // (Vite's logger does this) writes through our pipes instead of the
    // host's stdout/stderr — otherwise error messages are invisible to
    // the test harness.
    (globalThis as Record<string, unknown>).process = this.processObj;
    (globalThis as Record<string, unknown>).Buffer = (this.builtins['buffer'] as Record<string, unknown>)?.Buffer;
    (globalThis as Record<string, unknown>).console = createConsoleObject(
      (data) => this.writeStdout(data),
      (data) => this.writeStderr(data)
    );
    // Permanently tolerate WeakSet.add of a non-object. Real-world code
    // paths (Vite's logger, some instrumentation libraries) pass arbitrary
    // values; a strict WeakSet throws and that TypeError then masks the
    // real underlying error we're trying to surface. No-op on invalid
    // inputs matches what `Set.add` does for primitives anyway.
    const originalWsAdd = WeakSet.prototype.add;
    WeakSet.prototype.add = function(v: object) {
      if (v === null || (typeof v !== 'object' && typeof v !== 'function')) {
        return this; // silently skip
      }
      return originalWsAdd.call(this, v);
    };

    // Update the builtins reference for the import map blobs
    if ((globalThis as Record<string, unknown>).__wc_builtins) {
      ((globalThis as Record<string, unknown>).__wc_builtins as Record<string, unknown>)['process'] = this.processObj;
    }
  }

  /**
   * Push data into process.stdin from outside the runtime. WorkerManager
   * calls this when terminal input arrives for a running node script.
   */
  pushStdin(data: string | Uint8Array): void {
    this.stdin.push(data);
  }

  /** Close process.stdin (no more input will arrive). */
  endStdin(): void {
    this.stdin.push(null);
  }

  /**
   * Emit a signal or arbitrary process event. Used for SIGINT/SIGTERM
   * and for process.on('exit', ...) callbacks.
   */
  emitProcessEvent(event: string, ...args: unknown[]): void {
    this.processEvents.emit(event, ...args);
  }

  /**
   * Return a RuntimeControls handle the host uses to drive this
   * runtime from outside (stdin, signals, force-exit).
   */
  getControls(): RuntimeControls {
    return {
      pushStdin: (data) => this.pushStdin(data),
      endStdin: () => this.endStdin(),
      emitProcessEvent: (event, ...args) => this.emitProcessEvent(event, ...args),
      forceExit: (code) => this.forceExit(code),
    };
  }

  /**
   * Register an async handle. The runtime will not resolve waitForExit
   * until all handles are released.
   */
  addHandle(h: object): void {
    this.activeHandles.add(h);
    // Cancel a pending exit — new async work just started.
    if (this.exitGraceTimer !== null) {
      clearTimeout(this.exitGraceTimer);
      this.exitGraceTimer = null;
    }
    const hp = (globalThis as { __wc_host_process?: { env?: Record<string, string | undefined>; stderr?: { write: (s: string) => void } } }).__wc_host_process;
    if (hp?.env?.WC_HANDLE_TRACE) {
      hp.stderr?.write(`[hdl] add  size=${this.activeHandles.size} kind=${(h as { __kind?: string }).__kind}\n`);
    }
  }

  /**
   * Release an async handle. When the last handle is released, any
   * pending waitForExit promise resolves (after a short grace period).
   */
  removeHandle(h: object): void {
    this.activeHandles.delete(h);
    const hp = (globalThis as { __wc_host_process?: { env?: Record<string, string | undefined>; stderr?: { write: (s: string) => void } } }).__wc_host_process;
    if (hp?.env?.WC_HANDLE_TRACE) {
      hp.stderr?.write(`[hdl] drop size=${this.activeHandles.size} kind=${(h as { __kind?: string }).__kind}\n`);
    }
    if (this.activeHandles.size === 0 && this.exitResolver && this.exitGraceTimer === null) {
      // Grace window: give pending microtask chains a chance to register
      // their own handles (net.listen, chokidar.watch) before we commit
      // to exiting. addHandle cancels this timer.
      this.exitGraceTimer = setTimeout(() => {
        this.exitGraceTimer = null;
        if (this.activeHandles.size === 0 && this.exitResolver) {
          const resolve = this.exitResolver;
          this.exitResolver = null;
          resolve();
        }
      }, 250);
    }
  }

  /**
   * Returns a promise that resolves once the top-level script has
   * finished AND all active handles have been released. Also disposes
   * builtins that hold background timers (fs.watchFile pollers) so a
   * long-lived script's watchers don't outlive the runtime.
   */
  waitForExit(): Promise<void> {
    const cleanup = () => this.disposeBuiltins();
    if (this.activeHandles.size === 0) {
      cleanup();
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.exitResolver = () => { cleanup(); resolve(); };
    });
  }

  /**
   * Release per-module resources that hold onto the main-thread event
   * loop (setInterval timers, cached file descriptors). Safe to call
   * multiple times.
   */
  private disposeBuiltins(): void {
    const fs = this.builtins['fs'] as { __dispose?: () => void } | undefined;
    try { fs?.__dispose?.(); } catch { /* best-effort cleanup */ }
  }

  /** Return the current working directory tracked by the runtime. */
  getCwd(): string {
    return this.options.cwd;
  }

  /**
   * Force the runtime to exit, dropping any pending handles.
   * Used by process.exit() and kill signals.
   */
  forceExit(code: number): void {
    this.exitCode = code;
    this.activeHandles.clear();
    if (this.exitResolver) {
      const resolve = this.exitResolver;
      this.exitResolver = null;
      queueMicrotask(resolve);
    } else {
      // No one was awaiting waitForExit() — still need to release timers
      // held by the fs module so force-killed scripts don't leak.
      this.disposeBuiltins();
    }
  }

  writeStdout(data: string): void {
    this.stdoutBuf += data;
    this.options.onStdout?.(data);
  }

  writeStderr(data: string): void {
    this.stderrBuf += data;
    const hostProcess = (globalThis as { __wc_host_process?: { stderr?: { write: (s: string) => void }; env?: Record<string, string | undefined> } }).__wc_host_process;
    if (hostProcess?.env?.WC_STDERR_TEE) hostProcess.stderr?.write('[tee] ' + data);
    this.options.onStderr?.(data);
  }

  /**
   * Resolve #subpath imports by walking up to find package.json with
   * Virtual packages that ship as platform-specific native binaries we
   * cannot install in a browser container. Returns a pre-built shim
   * module object when the specifier matches, or null to fall through.
   *
   * Currently covers `@rollup/rollup-<platform>-<arch>[-<libc>]` —
   * Rollup's native.js tries to require one of those on boot. Without
   * a shim, Vite's dev server can't even load its CLI, because
   * vite/dist/node/chunks/config.js eagerly pulls in rollup/parseAst,
   * which pulls in the native binding.
   *
   * The shim provides:
   *   - parse / parseAsync : throw a clear error with `code`
   *     ERR_WEBCONTAINER_NO_NATIVE_ROLLUP so callers can catch and
   *     fall back if they want, rather than crashing with a cryptic
   *     "Cannot find module" during require().
   *   - xxhashBase64Url / xxhashBase36 / xxhashBase16 : FNV-1a based
   *     content hash. Not xxhash-compatible, but returns a stable
   *     string per input — good enough for Vite's cache-key use case.
   */
  private resolveVirtualPackage(specifier: string): unknown | null {
    if (/^@rollup\/rollup-[\w-]+$/.test(specifier)) {
      return createRollupNativeStub();
    }
    // esbuild + @esbuild/*: native binary can't load here. Return a
    // virtual esbuild that lazy-initialises esbuild-wasm (or a
    // passthrough fallback) so Vite's dev server can boot.
    if (specifier === 'esbuild' || /^@esbuild\/[\w-]+$/.test(specifier)) {
      const existing = (globalThis as { __wc_esbuild?: unknown }).__wc_esbuild;
      if (existing) return existing;
      // Pass a VFS reader so stub.build can return the real entry-file
      // contents (vite passes container-absolute paths).
      const mod = createEsbuildModule((p: string) => this.rpc.fsReadFileUtf8(p));
      (globalThis as { __wc_esbuild?: unknown }).__wc_esbuild = mod;
      return mod;
    }
    return null;
  }

  /**
   * Walk parent directories looking for a package.json that declares the
   * "imports" field. Used by ESM packages like chalk.
   */
  private resolveSubpathImport(specifier: string, fromDir: string): string | null {
    let dir = fromDir;
    while (dir && dir !== '/') {
      try {
        const pkgStr = this.rpc.fsReadFileUtf8(dir + '/package.json');
        const pkg = JSON.parse(pkgStr);
        if (pkg.imports && pkg.imports[specifier]) {
          const entry = pkg.imports[specifier];
          // String entry
          if (typeof entry === 'string') return dir + '/' + entry;
          // Conditional entry: prefer node, then default
          if (typeof entry === 'object') {
            for (const key of ['node', 'require', 'default']) {
              if (entry[key]) return dir + '/' + entry[key];
            }
          }
        }
      } catch { /* no package.json here */ }
      const parent = pathModule.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    return null;
  }

  /**
   * Require a module by specifier, from a given directory context.
   */
  require(specifier: string, fromDir: string): unknown {
    // Handle # subpath imports (package.json "imports" field)
    if (specifier.startsWith('#')) {
      const resolved = this.resolveSubpathImport(specifier, fromDir);
      if (resolved) {
        return this.require(resolved, fromDir);
      }
    }

    // Strip node: prefix — our builtins are registered without it
    const cleanSpecifier = specifier.startsWith('node:')
      ? specifier.slice(5)
      : specifier;

    // Check builtins first (handles both 'fs' and 'node:fs')
    if (this.builtins[cleanSpecifier] !== undefined) {
      return this.builtins[cleanSpecifier];
    }

    // Virtual package intercept. Before consulting the VFS resolver, check
    // whether the specifier maps to a built-in shim. Used for packages
    // that ship platform-specific native binaries we can't install in a
    // browser (currently: @rollup/rollup-* — serves a pure-JS stub with
    // just enough surface to keep Vite's dev server progressing).
    const virtualMod = this.resolveVirtualPackage(cleanSpecifier);
    if (virtualMod !== null) return virtualMod;

    // Resolve the specifier
    const resolution = this.rpc.nodeResolve(cleanSpecifier, fromDir);

    if (resolution.type === 'builtin') {
      return this.builtins[resolution.path] ?? {};
    }

    if (resolution.type === 'notFound') {
      throw this.createRequireError(specifier, fromDir, resolution.error || '');
    }

    // Debug: log resolved path for external packages
    if (specifier.includes('lru-cache') || (resolution.path && resolution.path.includes('lru-cache'))) {
      this.writeStderr(`[resolve] ${specifier} → ${resolution.path}\n`);
    }

    const filePath = resolution.path;

    // Check cache
    if (this.moduleCache.has(filePath)) {
      return this.moduleCache.get(filePath);
    }

    // Read source
    let source: string;
    try {
      source = this.rpc.fsReadFileUtf8(filePath);
    } catch {
      throw this.createRequireError(specifier, fromDir, `Cannot read '${filePath}'`);
    }

    // Handle JSON files
    if (filePath.endsWith('.json')) {
      const json = JSON.parse(source);
      this.moduleCache.set(filePath, json);
      return json;
    }

    // Strip shebang early — before ESM transform or async IIFE wrapping,
    // which would move it away from position 0 where evalModule looks for it.
    if (source.startsWith('#!')) {
      const nl = source.indexOf('\n');
      source = nl === -1 ? '' : '\n' + source.slice(nl + 1);
    }

    // Determine if this file should be loaded as ESM.
    // ESM files use native browser import() via Blob URLs to get
    // proper static initialization semantics (class hoisting, etc.)
    // For large ESM bundles in browser context, use native import()
    // via Blob URL. The page's import map handles bare specifier resolution.
    const inBrowser = typeof window !== 'undefined' || typeof importScripts === 'function';
    if (looksLikeESM(source) && source.length > 500_000 && inBrowser) {
      return this.loadESMViaBlobUrl(source, filePath, pathModule.dirname(filePath));
    }

    // For small ESM files, prefer the AST transform so that import.meta,
    // dynamic import(), and mixed default+named imports are all rewritten
    // correctly — the line-by-line regex transform handles only simple
    // shapes. Fall back to the regex pipeline only if acorn can't parse
    // (proposal-stage syntax, malformed sources).
    if (looksLikeESM(source) && source.length < 100_000) {
      try {
        source = transformESMtoCJSViaAst(source);
      } catch {
        source = transformESMtoCJS(source);
      }
    }

    // For sources that actually use top-level await, wrap them in an
    // async IIFE so `await` is valid inside the CJS function wrapper.
    // We detect TLA by scanning the source (small files only to keep
    // the check cheap). Unwrapping preserves the module's real exports:
    // without this an `.mjs` file that doesn't use await would end up
    // with ONLY `{ __asyncResult }` on exports, losing every named /
    // default export. Vite's loadConfigFromBundledFile is the primary
    // victim of the old always-wrap behaviour.
    const hasTLA = source.length < 100_000 && /^\s*(?:await\s|\S.*[^;,)\s]\s*await\s)/m.test(source);
    if (hasTLA) {
      source = `module.exports.__asyncResult = (async () => {\n${source}\n})();`;
    }

    // Execute as CommonJS module
    const result = this.evalModule(source, filePath, pathModule.dirname(filePath));

    // If the TLA wrap attached an __asyncResult promise, pin it as an
    // active handle until it settles. Without this, a caller that
    // ignores the return (e.g. a bin shim doing `require(x)` where x is
    // a TLA-wrapped ESM file) can let waitForExit resolve before the
    // IIFE's async body has finished registering its own handles.
    const asyncResult = (result as Record<string, unknown> | null)?.__asyncResult;
    if (asyncResult && typeof (asyncResult as Promise<unknown>)?.then === 'function') {
      const handle = { __kind: 'tlaResult', path: filePath };
      this.addHandle(handle);
      (asyncResult as Promise<unknown>).then(
        () => this.removeHandle(handle),
        () => this.removeHandle(handle),
      );
    }

    return result;
  }


  /**
   * Evaluate source code as a CommonJS module.
   */
  evalModule(source: string, filename: string, dirname: string): unknown {
    // Create module object
    const moduleObj: {
      exports: unknown;
      id: string;
      filename: string;
      loaded: boolean;
      require?: unknown;
    } = { exports: {} as unknown, id: filename, filename, loaded: false };

    // Cache early to handle circular requires
    this.moduleCache.set(filename, moduleObj.exports);

    // Create require function scoped to this module's directory
    const requireFn = (spec: string) => this.require(spec, dirname);
    requireFn.resolve = (spec: string) => {
      const res = this.rpc.nodeResolve(spec, dirname);
      if (res.type === 'notFound') throw new Error(`Cannot find module '${spec}'`);
      return res.path;
    };
    requireFn.cache = Object.fromEntries(this.moduleCache);
    requireFn.main = moduleObj;

    // module.require — some packages access this instead of the free require
    moduleObj.require = requireFn;

    // Create console that captures output
    const runtimeConsole = this.createConsole();

    // Strip shebang line (Node.js does this automatically). Replace with
    // a blank line so stack trace line numbers stay correct.
    let cleanSource = source;
    if (cleanSource.startsWith('#!')) {
      const nl = cleanSource.indexOf('\n');
      cleanSource = nl === -1 ? '' : cleanSource.slice(nl);
    }

    // Rewrite dynamic import() to use our VFS-aware resolver.
    // In browser context, native import() resolves relative to the Vite server URL,
    // not the VFS. Route through __wc_importESM which reads from VFS and handles
    // bare specifier rewriting for large ESM bundles.
    cleanSource = cleanSource.replace(
      /\bimport\s*\(\s*(['"`])(.*?)\1\s*\)/g,
      `(globalThis.__wc_importESM ? globalThis.__wc_importESM($1$2$1, __dirname) : Promise.resolve().then(() => require($1$2$1)))`
    );

    // Replace import.meta.url with a CJS equivalent
    cleanSource = cleanSource.replace(/\bimport\.meta\.url\b/g, `'file://' + __filename`);

    // Transform ESM import statements to CJS require() for large bundles.
    // Only run if the source actually has ESM import statements at
    // statement boundaries (not just 'import' inside strings).
    // Skip for pre-processed CJS bundles that already use require().
    let astRan = false;
    if (cleanSource.length > 50000) {
      const esmCheck = /(?:^|[;{})\]\n])\s*import\s*[\{*\w]/m;
      const hasESM = esmCheck.test(cleanSource.slice(0, 5000))
        || /\bimport\.meta\b/.test(cleanSource.slice(0, 5000))
        || /\bexport\s+(?:default|\{|const|let|var|function|class|\*)/.test(cleanSource.slice(0, 5000));
      if (hasESM) {
        // Prefer the AST-based transform — it correctly handles regex
        // char classes, nested templates, identifiers with $, and the
        // full import.meta surface. Fall back to the regex-based bundle
        // transform ONLY if acorn fails (should be rare for valid ESM).
        try {
          cleanSource = transformESMtoCJSViaAst(cleanSource);
          astRan = true;
        } catch (err) {
          this.writeStderr(
            `[node-runtime] AST transform failed (${(err as Error).message}), falling back to regex bundle transform\n`
          );
          cleanSource = transformBundleImports(cleanSource);
        }
      }
    }

    // Handle export statements BEFORE building the wrapper
    // (must run before wrappedSource captures cleanSource)
    // Legacy regex-based export handling. Runs ONLY if the AST transform
    // didn't — otherwise these regexes corrupt string content in large
    // bundles (e.g. Vite's code generator emitting `\`export default ${…}\``
    // gets its $-sign interpolation mangled into `$;{…}`).
    if (!astRan) {
      if (/\bexport\s+(let|const|var|default|class|function)\b/.test(cleanSource) || /\bexport\s*\{/.test(cleanSource)) {
        const exportMatches = cleanSource.match(/\bexport\b/g);
        this.writeStderr(`[node-runtime] ${filename}: ${exportMatches?.length || 0} export keywords, size ${cleanSource.length}\n`);
        const idx = cleanSource.indexOf('export');
        if (idx >= 0) {
          this.writeStderr(`[node-runtime] first export: ...${cleanSource.slice(Math.max(0, idx-10), idx+40)}...\n`);
        }
      }
      cleanSource = cleanSource.replace(
        /\bexport\s*\{([^}]+)\}\s*;?/g,
        (_m, named: string) => {
          const parts = named.split(',').map((n: string) => {
            const kv = n.trim().split(/\s+as\s+/);
            return kv.length === 2
              ? `${kv[1].trim()}:${kv[0].trim()}`
              : `${kv[0].trim()}:${kv[0].trim()}`;
          });
          return `Object.assign(module.exports,{${parts.join(',')}});`;
        }
      );
      cleanSource = cleanSource.replace(
        /\bexport\s+default\s+([\w$]+)\s*;?/g,
        'module.exports=$1;'
      );
    }

    // NOW build the module wrapper (after all transforms)
    // Note: URL, URLSearchParams, TextEncoder, TextDecoder are NOT included
    // as wrapper parameters because they conflict with const redeclarations
    // in ESM-transformed modules (e.g. uuid's `const { URL } = require(...)`).
    // They're already available as globals via globalThis.
    const wrappedSource = `(function(exports, require, module, __filename, __dirname, process, console, global, globalThis, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate) {\n${cleanSource}\n})`;

    // Debug: for large files, log info to stderr
    if (cleanSource.length > 100000) {
      const importCount = (cleanSource.match(/\bimport\s*[\{\w\*]/g) || []).length;
      this.writeStderr(`[node-runtime] Loaded ${filename} (${(cleanSource.length/1024/1024).toFixed(1)}MB), ${importCount} import keywords remaining\n`);
      this.writeStderr(`[node-runtime] First 200: ${cleanSource.slice(0, 200)}\n`);
    }

    // Final safety: check for remaining export statements and log
    if (/\bexport\s+(let|const|var|default|class|function)\b/.test(cleanSource)) {
      const idx = cleanSource.search(/\bexport\s+(let|const|var|default|class|function)\b/);
      this.writeStderr(`[node-runtime] EXPORT SURVIVED in ${filename}: ${cleanSource.slice(idx, idx+60)}\n`);
    }

    try {
      // eslint-disable-next-line no-eval
      const fn = (0, eval)(wrappedSource);

      const bufferMod = this.builtins['buffer'] as Record<string, unknown>;
      const timersMod = this.builtins['timers'] as Record<string, Function>;

      const result = fn(
        moduleObj.exports,
        requireFn,
        moduleObj,
        filename,
        dirname,
        this.processObj,
        runtimeConsole,
        globalThis,
        globalThis,
        bufferMod?.Buffer,
        timersMod?.setTimeout ?? globalThis.setTimeout,
        timersMod?.clearTimeout ?? globalThis.clearTimeout,
        timersMod?.setInterval ?? globalThis.setInterval,
        timersMod?.clearInterval ?? globalThis.clearInterval,
        timersMod?.setImmediate ?? ((fn: Function) => setTimeout(fn, 0)),
        timersMod?.clearImmediate ?? globalThis.clearTimeout,
      );

      moduleObj.loaded = true;
    } catch (err) {
      // Remove from cache on error
      this.moduleCache.delete(filename);
      // Attach diagnostic context so Phase 0 work can identify which
      // source file is failing even when the error originates deep
      // inside evaluated code. DIAG_MODULE_EVAL=1 opts into the verbose
      // stderr trail we use to root-cause Vite-style boot failures.
      if (err instanceof Error) {
        const e = err as Error & { __wc_filename?: string; __wc_sourcePrefix?: string };
        if (!e.__wc_filename) {
          e.__wc_filename = filename;
          e.__wc_sourcePrefix = cleanSource.slice(0, 400);
        }
        const diag = (globalThis as { __wc_diag?: Set<string> }).__wc_diag
          ?? ((globalThis as { __wc_diag?: Set<string> }).__wc_diag = new Set<string>());
        if (!diag.has(filename)) {
          diag.add(filename);
          // On a SyntaxError, dump the wrapped source to a file so we can
          // parse-bisect it offline. Include an assert that the transform
          // output parses locally — if it does, the mismatch is a runtime
          // wrapper issue, not a transform bug.
          if (err.name === 'SyntaxError' && typeof (globalThis as { process?: { versions?: { node?: string } } }).process?.versions?.node === 'string') {
            try {
              const nodeFs = (globalThis as { require?: (m: string) => { writeFileSync: (p: string, d: string) => void } })
                .require?.('node:fs');
              if (nodeFs) {
                const base = filename.replace(/[^\w.-]/g, '_');
                const outPath = `/tmp/wc-fail-${base}`;
                nodeFs.writeFileSync(outPath, wrappedSource);
                console.error(`[diag] wrapped source dumped to ${outPath} (${wrappedSource.length} bytes)`);
              }
            } catch { /* ignore */ }
          }
          // eslint-disable-next-line no-console
          console.error(
            `[diag] evalModule failed in ${filename}: ${err.name}: ${err.message}\n` +
            `[diag]   stack: ${(err.stack || '').split('\n').slice(0, 6).join(' | ')}\n` +
            `[diag]   source[0..300]: ${cleanSource.slice(0, 300).replace(/\n/g, '\\n')}\n`
          );
        }
      }
      throw err;
    }

    // Update cache with final exports (in case module.exports was reassigned)
    this.moduleCache.set(filename, moduleObj.exports);
    return moduleObj.exports;
  }

  private createProcess(): Record<string, unknown> {
    return createProcessObject({
      env: this.options.env,
      argv: this.options.argv,
      getCwd: () => this.options.cwd,
      setCwd: (dir) => { this.options.cwd = dir; },
      stdin: this.stdin,
      writeStdout: (data) => this.writeStdout(data),
      writeStderr: (data) => this.writeStderr(data),
      onExit: (code) => { this.exitCode = code; },
      events: this.processEvents,
      getSelf: () => this.processObj,
    });
  }

  private createConsole(): Record<string, unknown> {
    return createConsoleObject(
      (data) => this.writeStdout(data),
      (data) => this.writeStderr(data)
    );
  }

  /**
   * Load a large ESM module using the browser's native import() with a Blob URL.
   * The page's import map resolves bare specifiers to our polyfill blobs.
   * V8 handles ESM initialization natively — no lazy init issues.
   */
  /**
   * Rewrite bare Node.js specifiers in ESM source to blob URLs so the browser
   * can resolve them via native import(). Returns the patched source.
   */
  private rewriteBareSpecifiers(source: string): string {
    // Ensure builtins accessible to blob modules
    if (!(globalThis as any).__wc_builtins) {
      (globalThis as any).__wc_builtins = {};
    }
    const builtinBlobUrls: Record<string, string> = {};
    for (const name of Object.keys(this.builtins)) {
      try { (globalThis as any).__wc_builtins[name] = this.builtins[name]; } catch {
        // Skip getter-only properties like fs/promises
      }
      const mod = this.builtins[name];
      const keys = typeof mod === 'object' && mod !== null ? Object.keys(mod) : [];
      const exportLines = keys
        .filter(k => /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k))
        .map(k => `export const ${k}=__m.${k};`)
        .join('');
      const code = `const __m=globalThis.__wc_builtins['${name}']??{};export default __m;${exportLines}`;
      builtinBlobUrls[name] = URL.createObjectURL(new Blob([code], { type: 'application/javascript' }));
    }
    let patched = source;
    for (const name of Object.keys(builtinBlobUrls)) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
      const bUrl = builtinBlobUrls[name];
      patched = patched.replace(new RegExp(`(from\\s*["'])(?:node:)?${escaped}(["'])`, 'g'), `$1${bUrl}$2`);
      patched = patched.replace(new RegExp(`(import\\s*\\(\\s*["'])(?:node:)?${escaped}(["']\\s*\\))`, 'g'), `$1${bUrl}$2`);
    }
    // Stub npm externals that won't exist
    patched = patched.replace(
      /(from\s*["'])(lru-cache|xterm|cacache|cli-highlight|highlight\.js)(["'])/g,
      '$1data:application/javascript,export default {};$3'
    );
    return patched;
  }

  private loadESMViaBlobUrl(source: string, filename: string, dirname: string): unknown {
    // Make require() available as a global for the bundle's internal use
    const requireFn = (spec: string) => this.require(spec, dirname);
    (globalThis as Record<string, unknown>).__wc_require = requireFn;

    // Set up process and other globals the bundle expects
    (globalThis as Record<string, unknown>).__wc_process = this.processObj;

    // Rewrite bare Node.js specifiers so native import() can resolve them
    const patched = this.rewriteBareSpecifiers(source);
    const blob = new Blob([patched], { type: 'application/javascript' });
    const blobUrl = URL.createObjectURL(blob);

    // Create module object for exports
    const moduleExports: Record<string, unknown> = {};
    this.moduleCache.set(filename, moduleExports);

    // Register a handle to keep the runtime alive
    const handle = { __kind: 'esmBlobImport', path: filename };
    this.addHandle(handle);

    // Import the blob — V8 handles ESM parsing and initialization natively
    const importPromise = import(/* @vite-ignore */ blobUrl).then((esm) => {
      // Merge ESM exports into our module cache entry
      if (esm) {
        for (const key of Object.keys(esm)) {
          moduleExports[key] = esm[key];
        }
        if (esm.default !== undefined) {
          moduleExports['default'] = esm.default;
        }
      }
      URL.revokeObjectURL(blobUrl);
      return moduleExports;
    }).catch((err) => {
      URL.revokeObjectURL(blobUrl);
      this.writeStderr(`[node-runtime] ESM blob import failed for ${filename}: ${err.message}\n`);
      if (err.stack) this.writeStderr(`${err.stack}\n`);
      return moduleExports;
    }).finally(() => {
      this.removeHandle(handle);
    });

    // Make the exports object thenable so `await require('./x.js')` works.
    // IMPORTANT: delete `then` after first resolution to avoid infinite
    // thenable recursion (await calls .then(), which resolves to the
    // same object, which has .then(), ad infinitum).
    (moduleExports as Record<string, unknown>).then = (resolve: (v: unknown) => void, reject: (e: unknown) => void) => {
      return importPromise.then(() => {
        delete (moduleExports as Record<string, unknown>).then;
        resolve(moduleExports);
      }).catch(reject);
    };

    return moduleExports;
  }

  /**
   * (Legacy) Load an ESM module using the browser's native import() with a Blob URL.
   * This gives us real ESM semantics — proper static initialization,
   * class hoisting, import/export, top-level await — all handled by V8.
   *
   * The module's `import X from 'node:fs'` statements are rewritten to
   * access a global `__wc_require` function that routes through our
   * CJS require(). This bridges ESM imports → our builtin registry.
   */
  private loadESMModule(source: string, filename: string, dirname: string): unknown {
    // Set up a global require bridge that ESM modules can access
    const requireFn = (spec: string) => this.require(spec, dirname);
    const selfRef = `__wc_esm_${Date.now()}_${Math.random().toString(36).slice(2)}`;

    // Store the require function and module on a global so the blob can access it
    (globalThis as Record<string, unknown>)[selfRef] = {
      require: requireFn,
      module: { exports: {} as unknown },
      process: this.processObj,
      console: this.createConsole(),
      Buffer: (this.builtins['buffer'] as Record<string, unknown>)?.Buffer,
      __filename: filename,
      __dirname: dirname,
    };

    // Rewrite bare module specifiers to use our require bridge.
    // import X from 'fs' → const X = globalThis[ref].require('fs')
    // But we keep the ESM structure so V8 handles init ordering.
    // We only need to rewrite the `from 'specifier'` part to point
    // to blob URLs for each dependency, OR we use a simpler approach:
    // rewrite imports of Node builtins to use globalThis require.
    //
    // For the cc-wasm bundle, all imports use `require()` (CJS)
    // internally because of the createRequire shim. So we just need
    // to make `require` available and handle the export at the end.

    // The ESM bundle starts with:
    //   import { createRequire as __cr } from 'module';
    //   const require = __cr(import.meta.url);
    // We need to provide `module` as a real ESM module and make
    // import.meta.url work.

    // Inject a preamble that makes require() available as a global
    const preamble = `
const __wc = globalThis['${selfRef}'];
const require = __wc.require;
const process = __wc.process;
const console = __wc.console;
const Buffer = __wc.Buffer;
const __filename = __wc.__filename;
const __dirname = __wc.__dirname;
const module = __wc.module;
const exports = module.exports;
`;

    // For the cc-wasm bundle specifically, the first line is:
    //   import { createRequire as __cr } from 'module';
    // We replace it with a direct require since import from 'module'
    // won't work in a blob URL context.
    let processedSource = source.replace(
      /import\s*\{[^}]*createRequire[^}]*\}\s*from\s*['"]module['"]\s*;?\s*const\s+require\s*=\s*[\w$]+\([^)]*\)\s*;?/g,
      '// createRequire replaced by preamble'
    );

    // Create the blob with our preamble + the ESM source
    const fullSource = preamble + processedSource;
    const blob = new Blob([fullSource], { type: 'application/javascript' });
    const blobUrl = URL.createObjectURL(blob);

    // Use a synchronous approach: create the module object, start the
    // async import, and return a proxy that blocks until ready.
    // For the initial require() call, we need sync behavior.
    // Use the module.exports pattern: the ESM module assigns to
    // module.exports via the injected `module` object.

    const moduleObj = (globalThis as Record<string, unknown>)[selfRef] as {
      module: { exports: unknown };
    };

    // Start the async import. The ESM module runs and populates module.exports.
    const importPromise = import(/* @vite-ignore */ blobUrl).then((esm) => {
      // If the ESM module has named exports, merge them into module.exports
      if (esm && typeof esm === 'object') {
        const exports = moduleObj.module.exports as Record<string, unknown>;
        for (const key of Object.keys(esm)) {
          if (key !== 'default') {
            exports[key] = esm[key];
          }
        }
        // If there's a default export and module.exports is still empty, use it
        if (esm.default !== undefined && Object.keys(exports).length === 0) {
          moduleObj.module.exports = esm.default;
        }
      }
      // Clean up
      URL.revokeObjectURL(blobUrl);
      delete (globalThis as Record<string, unknown>)[selfRef];
    }).catch((err) => {
      URL.revokeObjectURL(blobUrl);
      delete (globalThis as Record<string, unknown>)[selfRef];
      this.writeStderr(`[node-runtime] ESM import failed for ${filename}: ${err.message}\n`);
      throw err;
    });

    // Register a handle to keep the runtime alive while the import runs
    const handle = { __kind: 'esmImport', path: filename };
    this.addHandle(handle);
    importPromise.finally(() => this.removeHandle(handle));

    // Cache the module exports (they'll be populated async)
    this.moduleCache.set(filename, moduleObj.module.exports);

    // Return the exports object. For sync require(), this returns the
    // initial empty exports. The ESM module populates it async.
    // For the cc-wasm bundle, boot() is accessed after the import completes
    // because the bootstrap uses `await import('./webcontainers.js')`.
    return moduleObj.module.exports;
  }

  private createRequireError(specifier: string, fromDir: string, detail: string): Error {
    const err = new Error(
      `Cannot find module '${specifier}'\n` +
      `Require stack:\n- ${fromDir}\n${detail}`
    );
    (err as Error & { code?: string }).code = 'MODULE_NOT_FOUND';
    return err;
  }
}

// ProcessExitError is now imported from ./process-object.ts
export { ProcessExitError } from './process-object.js';

/**
 * JS stub that stands in for @rollup/rollup-<platform>-<arch> packages.
 *
 * Native bindings can't be installed inside a browser-hosted WASM kernel;
 * Rollup ships a pure-JS/WASM fallback at `@rollup/wasm-node` but that
 * isn't listed in typical project package.json files. This stub is the
 * minimal surface rollup's `dist/native.js` requires:
 *
 *   parse(code, allowReturnOutsideFunction, jsx) → ArrayBuffer
 *   parseAsync(code, ...)                         → Promise<ArrayBuffer>
 *   xxhashBase64Url(bytes)                        → 22-char URL-safe string
 *   xxhashBase36(bytes)                           → base36 string
 *   xxhashBase16(bytes)                           → hex string
 *
 * parse/parseAsync throw with code ERR_WEBCONTAINER_NO_NATIVE_ROLLUP
 * so callers that catch it can degrade; Vite's dev-server code path
 * (in particular the module graph and HMR bits) doesn't exercise
 * parse() for every dep, only for files it actually needs to transform.
 *
 * The xxhash funcs use FNV-1a — not xxhash-compatible, but deterministic
 * per input, which is all rollup uses them for (cache keys).
 */
function createRollupNativeStub(): Record<string, unknown> {
  const fnv1a = (input: string | Uint8Array): bigint => {
    const bytes = typeof input === 'string' ? new TextEncoder().encode(input) : input;
    let h = 0xcbf29ce484222325n; // FNV offset basis (64-bit)
    const prime = 0x100000001b3n;
    for (let i = 0; i < bytes.length; i++) {
      h ^= BigInt(bytes[i]);
      h = (h * prime) & 0xffffffffffffffffn;
    }
    return h;
  };
  const hashBuf = (input: string | Uint8Array): bigint => fnv1a(input);
  const notSupported = () => {
    const err = new Error(
      '[webcontainer] Native rollup AST parsing is not available in a browser ' +
      'WebContainer. Install @rollup/wasm-node in your project, or use a dev ' +
      'command that doesn\'t exercise rollup.parse (e.g. vite without the build step).'
    ) as Error & { code?: string };
    err.code = 'ERR_WEBCONTAINER_NO_NATIVE_ROLLUP';
    throw err;
  };
  return {
    parse: notSupported,
    parseAsync: () => Promise.reject(((): Error => {
      try { notSupported(); return new Error('unreachable'); } catch (e) { return e as Error; }
    })()),
    xxhashBase64Url: (data: string | Uint8Array) => {
      // 64-bit FNV → 11 bytes → base64url trimmed to 22 chars to look the
      // part. Not xxhash; deterministic enough for cache keys.
      const h = hashBuf(data);
      const buf = new Uint8Array(16);
      let v = h;
      for (let i = 15; i >= 0; i--) { buf[i] = Number(v & 0xffn); v >>= 8n; }
      const b64 = btoa(String.fromCharCode(...buf))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return b64.slice(0, 22);
    },
    xxhashBase36: (data: string | Uint8Array) => hashBuf(data).toString(36),
    xxhashBase16: (data: string | Uint8Array) => hashBuf(data).toString(16).padStart(16, '0'),
  };
}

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
import { looksLikeESM } from './esm-transform.js';
import { createProcessObject, createConsoleObject, ProcessExitError } from './process-object.js';
import { transformESMtoCJSViaAst, containsTopLevelAwait } from './esm-ast-transform.js';
import { registerWorkerFileHook } from './builtins/worker_threads.js';
import { createEsbuildModule } from './builtins/esbuild-stub.js';
import * as acorn from 'acorn';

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

// Upper bound on the per-runtime stdout/stderr accumulator buffers.
// Long-running dev servers stream tens of MB over their lifetime; the
// final-result buffer is only meaningful for short-lived scripts (where
// 8 MB is overkill) and a hard cap prevents the V8 "Invalid string
// length" RangeError that would otherwise crash the runtime mid-stream.
const MAX_STDIO_BUF = 8 * 1024 * 1024;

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
  /**
   * Drop a module from the require cache so the next `require()` call
   * re-reads it from the VFS. Used by HMR: invalidate a source file's
   * entry after a write, then the importing module (also invalidated)
   * sees the new contents on next require. No listener-notification
   * yet — that's wired separately through the dev-server's ws peer.
   */
  invalidateModule(filePath: string): void;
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
  // WC_USE_QUICKJS=1 routes through the new runtime. Reads the
  // script from the VFS and hands it to executeCodeQuickJS, which
  // runs it as guest code with a real require() + stdlib built on
  // the kernel.
  const useQuickJS =
    options.env?.WC_USE_QUICKJS === '1'
    || (globalThis as Record<string, unknown>).WC_USE_QUICKJS === true;
  if (useQuickJS) {
    const source = rpc.fsReadFileUtf8(scriptPath);
    if (source === null || source === undefined) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Cannot find script '${scriptPath}'\n`,
      };
    }
    const { executeCodeQuickJS } = await import('./js-engine/execute-quickjs.js');
    return executeCodeQuickJS(rpc, source, {
      ...options,
      cwd: options.cwd || pathModule.dirname(scriptPath),
    });
  }

  const runtime = new NodeRuntime(rpc, options);
  options.onRuntime?.(runtime.getControls());

  // Real Node default (--preserve-symlinks=false) resolves the entry
  // script through symlinks before computing __dirname. That matters
  // for npm .bin shims: `node node_modules/.bin/astro` should run
  // with __dirname = node_modules/astro/, not .bin/. Without this,
  // every relative dynamic import inside the shim's target script
  // fails ('./dist/cli/index.js' resolves from .bin/ → not found).
  let entryPath = scriptPath;
  let entryDir = pathModule.dirname(scriptPath);
  if (typeof rpc.fsReadlink === 'function') {
    // Walk one symlink level (most .bin/X shims are 1-hop).
    try {
      const target = rpc.fsReadlink(entryPath);
      if (target) {
        const absTarget = target.startsWith('/')
          ? target
          : pathModule.join(pathModule.dirname(entryPath), target);
        entryPath = absTarget;
        entryDir = pathModule.dirname(absTarget);
      }
    } catch { /* not a symlink, fine */ }
  }

  // Keep-alive comes from per-resource handles: every __wc_importESM
  // call, every TLA-wrapped module's __asyncResult, every listening
  // socket. The script's own body runs below; if it kicks off async
  // work those handles pin the runtime; if it doesn't, waitForExit
  // resolves on the next drain tick.
  try {
    const result = runtime.require(entryPath, entryDir);
    // For .mjs files loaded via blob URL, require() returns a thenable.
    // Await it so the ESM module finishes executing before we check exit.
    if (result && typeof (result as Record<string, unknown>).then === 'function') {
      await (result as Promise<unknown>);
    }
    // If the module was TLA-wrapped, attach a catch to swallow
    // unhandled rejections inside its async IIFE body — the
    // tlaResult handle registered in require() already keeps the
    // runtime alive until __asyncResult settles.
    const asyncResult = (result as Record<string, unknown> | null)?.__asyncResult;
    if (asyncResult && typeof (asyncResult as Promise<unknown>).then === 'function') {
      // Surface unhandled rejections inside TLA bodies via stderr — the
      // tlaResult handle keeps the runtime alive long enough that we'd
      // otherwise lose the diagnostic silently. ProcessExitError is the
      // normal-exit signal; suppress it.
      (asyncResult as Promise<unknown>).catch((err) => {
        if (err instanceof ProcessExitError) return;
        const msg = err instanceof Error ? (err.stack || err.message) : String(err);
        runtime.writeStderr('[uncaught async] ' + msg + '\n');
      });
    }
  } catch (err) {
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
  // WC_USE_QUICKJS=1 (via env or globalThis flag) routes guest
  // code through the new QuickJS runtime. Coexists with the
  // legacy AST-transform path so we can A/B both on real code.
  const useQuickJS =
    options.env?.WC_USE_QUICKJS === '1'
    || (globalThis as Record<string, unknown>).WC_USE_QUICKJS === true;
  if (useQuickJS) {
    const { executeCodeQuickJS } = await import('./js-engine/execute-quickjs.js');
    return executeCodeQuickJS(rpc, code, options);
  }

  const runtime = new NodeRuntime(rpc, options);
  const filename = pathModule.join(options.cwd, '<eval>');
  options.onRuntime?.(runtime.getControls());

  try {
    runtime.evalModule(code, filename, options.cwd);
  } catch (err) {
    // process.exit(N) unwinds via ProcessExitError — propagate the
    // explicit N as the exit code, not 1. Without this, every
    // `node -e 'process.exit(0)'` returned 1, breaking any caller
    // that branches on exit code.
    if (err instanceof ProcessExitError) {
      return {
        exitCode: err.exitCode,
        stdout: runtime.stdoutBuf,
        stderr: runtime.stderrBuf,
      };
    }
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

    // Register the filename-based Worker hook. Resolving the file through
    // the runtime lets guest workers `require()` their own relative
    // helpers and share the VFS view of the main thread. The hook swaps
    // `builtins.worker_threads` for the worker's synchronous top-level
    // eval so the guest's destructured parentPort / workerData / etc.
    // see this worker's view, not the main thread's.
    registerWorkerFileHook((filename, opts) => {
      const resolved = filename.startsWith('file://')
        ? new URL(filename).pathname
        : filename;
      const source = this.rpc.fsReadFileUtf8(resolved);
      if (source === null) {
        throw new Error(`worker_threads: Cannot find file '${resolved}'`);
      }
      const wtBuiltin = this.builtins['worker_threads'] as Record<string, unknown>;
      const saved = {
        isMainThread: wtBuiltin.isMainThread,
        parentPort: wtBuiltin.parentPort,
        workerData: wtBuiltin.workerData,
        threadId: wtBuiltin.threadId,
      };
      wtBuiltin.isMainThread = false;
      wtBuiltin.parentPort = opts.port;
      wtBuiltin.workerData = opts.workerData;
      wtBuiltin.threadId = opts.threadId;
      try {
        this.evalModule(source, resolved, pathModule.dirname(resolved));
      } finally {
        // Restore AFTER the synchronous eval returns. Guest async
        // callbacks that captured parentPort/workerData at module-top
        // time keep working via their closures; lazy accesses of
        // wtBuiltin.isMainThread in post-eval callbacks correctly see
        // the main-thread view again.
        wtBuiltin.isMainThread = saved.isMainThread;
        wtBuiltin.parentPort = saved.parentPort;
        wtBuiltin.workerData = saved.workerData;
        wtBuiltin.threadId = saved.threadId;
      }
    });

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

    // Swallow unhandled promise rejections from guest code so one
    // bad dep-optimizer failure doesn't leave the runtime alive as
    // a "ghost process". The handler delegates to the CURRENTLY
    // active runtime (tracked on globalThis) so each runtime gets
    // its own stderr + forceExit path. Without forceExit the
    // runtime would keep every registered http.Server alive on the
    // shared NetworkBridge, and the next boot's Vite would thrash
    // across ports trying to find a free slot.
    const runtime = this;
    (globalThis as { __wc_current_runtime?: NodeRuntime }).__wc_current_runtime = this;
    if (!(globalThis as { __wc_unhandled_installed?: boolean }).__wc_unhandled_installed) {
      (globalThis as { __wc_unhandled_installed?: boolean }).__wc_unhandled_installed = true;
      const g = globalThis as unknown as {
        addEventListener?: (t: string, fn: (e: unknown) => void) => void;
        process?: { on?: (e: string, fn: (...a: unknown[]) => void) => void };
      };
      const handle = (reason: unknown) => {
        const current = (globalThis as { __wc_current_runtime?: NodeRuntime }).__wc_current_runtime;
        const msg = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason);
        try { current?.writeStderr(`[runtime] Unhandled rejection: ${msg}\n`); } catch { /* isolated */ }
        // Force-exit the current runtime so its disposeBuiltins runs
        // and http.Servers unregister from the shared bridge.
        try { current?.forceExit(1); } catch { /* already gone */ }
      };
      g.addEventListener?.('unhandledrejection', (event: unknown) => {
        handle((event as { reason?: unknown }).reason);
        const e = event as { preventDefault?: () => void };
        e.preventDefault?.();
      });
      g.process?.on?.('unhandledRejection', handle);
    }

    // Set up a global ESM import function that resolves VFS paths to blob URLs.
    // When bootstrap does `import('./webcontainers.js')`, this function reads
    // the file from the VFS, creates a blob URL, and calls native import().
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
        // All files route through runtime.require() — it runs the AST /
        // regex ESM→CJS pipeline and resolves relative specifiers via
        // the VFS. The old "blob URL for >500KB" shortcut doesn't work
        // in the browser because `blob:` URLs aren't hierarchical, so a
        // module like Vite's config.js that does `import './chunk.js'`
        // fails with "Invalid relative url or base scheme isn't
        // hierarchical". Unifying on require() keeps Node and browser
        // on the same code path.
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
        // Preserve the ORIGINAL error when it carries one —
        // evalModule attaches __wc_filename and raises real
        // SyntaxError / ReferenceError / etc. Swallowing them
        // as "Cannot find module" masks every CJS wrapper-eval
        // failure behind a bogus missing-file message. Only fall
        // back to "Cannot find module" when the resolver itself
        // said the file wasn't found; propagate everything else.
        const origMsg = typeof err?.message === 'string' ? err.message : String(err);
        const isMissing = /^Cannot (?:find|read) module|Cannot read '/.test(origMsg);
        if (isMissing) {
          return pipe(Promise.reject(new Error(`Cannot find module '${specifier}'`)));
        }
        // Surface the real error with the specifier annotated.
        const wrapped = new Error(`${origMsg} (while importing '${specifier}' from '${fromDir}')`);
        (wrapped as Error & { cause?: unknown }).cause = err;
        if (err?.stack) (wrapped as Error & { stack?: string }).stack = err.stack;
        return pipe(Promise.reject(wrapped));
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
      invalidateModule: (filePath) => { this.moduleCache.delete(filePath); },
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
      // Initial drain: the script's sync body may have started
      // work that only registers handles on the next microtask
      // chain (e.g. Readable.from's async IIFE, or a Promise that
      // resolves into a setTimeout). Wait the same 250 ms grace
      // window the in-flight drain path uses before declaring
      // "nothing to wait for."
      return new Promise<void>((resolve) => {
        this.exitResolver = () => { cleanup(); resolve(); };
        this.exitGraceTimer = setTimeout(() => {
          this.exitGraceTimer = null;
          if (this.activeHandles.size === 0 && this.exitResolver) {
            const r = this.exitResolver;
            this.exitResolver = null;
            r();
          }
        }, 250);
      });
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
    // Release every http.Server this runtime registered on the
    // shared NetworkBridge. Without this, a crashed or forced-exit
    // runtime leaves ghost port entries that cause the NEXT
    // runtime's http.Server.listen() to get EADDRINUSE — Vite's
    // boot then thrashes across port numbers trying to find a free
    // slot.
    const http = this.builtins['http'] as { __disposeServers?: () => void } | undefined;
    try { http?.__disposeServers?.(); } catch { /* best-effort */ }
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
    // Cap the per-runtime buffer so long-running dev servers (which
    // stream MB of output over their lifetime) don't push the string
    // past V8's max-length and throw RangeError mid-log. Real callers
    // either consume via onStdout streaming (dev servers) or read the
    // final buffer (short-lived scripts where MAX_BUF is irrelevant).
    if (this.stdoutBuf.length < MAX_STDIO_BUF) {
      this.stdoutBuf += data;
      if (this.stdoutBuf.length > MAX_STDIO_BUF) {
        this.stdoutBuf = this.stdoutBuf.slice(-MAX_STDIO_BUF);
      }
    }
    this.options.onStdout?.(data);
  }

  writeStderr(data: string): void {
    if (this.stderrBuf.length < MAX_STDIO_BUF) {
      this.stderrBuf += data;
      if (this.stderrBuf.length > MAX_STDIO_BUF) {
        this.stderrBuf = this.stderrBuf.slice(-MAX_STDIO_BUF);
      }
    }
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
    // `rollup/parseAst` (subpath) — bypass rollup's buffer→ESTree
    // converter entirely. The real implementation does
    // `convertProgram(native.parse(code))`, which assumes the native
    // binding returns a proprietary binary AST. Our acorn-backed
    // native stub can't satisfy that shape, so Vite's
    // transformCjsImport blows up with "Unknown node type: undefined".
    // Replace the whole parseAst module with a direct acorn call that
    // returns an ESTree Program straight away.
    if (specifier === 'rollup/parseAst' || specifier === 'rollup/parseAstAsync') {
      const parseAst = (code: string, options: { allowReturnOutsideFunction?: boolean; jsx?: boolean } = {}) => {
        return acorn.parse(code, {
          ecmaVersion: 'latest',
          sourceType: 'module',
          allowHashBang: true,
          allowAwaitOutsideFunction: true,
          allowImportExportEverywhere: true,
          allowReturnOutsideFunction: options.allowReturnOutsideFunction ?? true,
          locations: true,
        }) as unknown;
      };
      const parseAstAsync = (code: string, opts?: { allowReturnOutsideFunction?: boolean; jsx?: boolean }) =>
        Promise.resolve(parseAst(code, opts));
      return { parseAst, parseAstAsync, default: parseAst };
    }
    // esbuild + @esbuild/*: native binary can't load here. Return a
    // virtual esbuild that lazy-initialises esbuild-wasm (or a
    // passthrough fallback) so Vite's dev server can boot.
    if (specifier === 'esbuild' || /^@esbuild\/[\w-]+$/.test(specifier)) {
      const existing = (globalThis as { __wc_esbuild?: unknown }).__wc_esbuild;
      if (existing) return existing;
      // Pass a VFS reader so stub.build can return the real entry-file
      // contents (vite passes container-absolute paths).
      const rpc = this.rpc;
      const mod = createEsbuildModule({
        read: (p: string) => rpc.fsReadFileUtf8(p),
        write: (p: string, data: string) => rpc.fsWriteFileStr(p, data),
        resolve: (spec: string, from: string) => rpc.nodeResolve(spec, from),
        mkdir: (p: string) => { try { rpc.fsMkdir(p, true); } catch { /* exists */ } },
      });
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

    // Historically we routed large ESM files through a Blob URL so V8
    // would parse them natively. That path is unusable in a real browser
    // because blob: URLs aren't hierarchical: a module served from
    // `blob:...abc` that does `import './chunk.js'` fails with "Invalid
    // relative url or base scheme isn't hierarchical." Vite's config.js
    // bundle does exactly that. The AST/regex transform path below runs
    // the module through our own require() instead, so relative
    // specifiers resolve via the VFS — which is what works for both
    // Node and the browser. Intentionally NO blob-URL fast path here.

    // Run the AST transform on every ESM-shaped file. If acorn can't
    // parse it the error surfaces rather than silently falling back
    // to the regex pipeline — Phase 1's exit criterion is "zero
    // regex-based transformation paths remain" and the regex
    // transform was hiding real parse bugs (template-literal
    // corruption, char-class ambiguity) without ever bubbling up.
    // Size cap was 100KB, bumped to 5MB after benchmarking: acorn
    // parses 300KB files in ~35ms, a 2MB Vite dep bundle in ~170ms.
    // The old cap was orders of magnitude too conservative and left
    // large ESM bundles (Vite dep chunks, Nuxt's compiled
    // dist/index.mjs) with untransformed import/export statements
    // that the CJS wrapper then rejected with "'import' and
    // 'export' may only appear at the top level".
    if (looksLikeESM(source) && source.length < 5_000_000) {
      source = transformESMtoCJSViaAst(source);
      // Mark explicitly that AST has been applied — even for sources
      // where the AST found nothing to rewrite (UMD bundles with bare
      // `export {` mentions inside template literals). Without this
      // marker, evalModule's later legacy-regex pass treats the
      // unmodified source as still ESM-shaped and runs its naive
      // `\bexport\s*\{...\}` regex, which devours `export {...}`
      // FROM INSIDE template literals — corrupting svelte/compiler's
      // CJS-emit machinery and any other bundle that generates ESM
      // syntax at runtime.
      if (!/__wc_ast_marker/.test(source)) {
        source = '/*__wc_ast_marker__*/\n' + source;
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
    //
    // Regex must ONLY match await at module scope (column 0 — no
    // leading whitespace). The previous version matched any line
    // containing `= await` which fired for EVERY `await x.y()` call
    // inside async-function bodies, triggering the IIFE wrap on
    // modules that don't use TLA at all. Astro's
    // `cli/throw-and-exit.js` did nothing but define an async
    // function, yet still matched and ended up wrapped — which
    // delayed Object.defineProperty(exports, 'throwAndExit', ...)
    // past the caller's microtask and surfaced as "throwAndExit is
    // not a function" when astro's CLI dynamically imported it.
    // Fast-path regex test first (catches most cases without paying
    // a parse), then full AST confirmation. The regex alone misses
    // TLA nested inside top-level `if`/`try`/block statements —
    // SvelteKit's cli.js has `if (command === 'sync') { try { const
    // config = await load_config(); ... } }` where the await is
    // neither column-0 nor inside an async function.
    const tlaRegex = /\bawait\s/.test(source);
    const hasTLA = tlaRegex
      && source.length < 5_000_000
      && containsTopLevelAwait(source);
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

    // Detect whether the AST pass has already rewritten this source —
    // either upstream (in `require()` / executeScript at line 867) or
    // about to run below. The AST handles ImportExpressions correctly
    // (string-aware), so we must not run the dynamic-import regex on
    // AST-touched code: it would corrupt `import(` inside template
    // literals — Vite's HMR / glob-import rewriters synthesize
    // `\`import(${JSON.stringify(path)})\`` strings that get sent to
    // the BROWSER as code; mangling them to `__wc_dynimp(...)` makes
    // the synthesized client code reference an undefined identifier
    // and the page breaks.
    //
    // Markers the AST leaves: __wcimp_ (import variable prefix from
    // ImportDeclaration patches) and globalThis.__wc_importESM (from
    // ImportExpression patches).
    const astAlreadyRan = /\b__wcimp_\d/.test(cleanSource)
      || /\bglobalThis\.__wc_importESM\b/.test(cleanSource)
      || /__wc_ast_marker__/.test(cleanSource);
    let astRan = astAlreadyRan;
    if (!astRan && cleanSource.length > 50000) {
      const esmCheck = /(?:^|[;{})\]\n])\s*import\s*[\{*\w]/m;
      const hasESM = esmCheck.test(cleanSource.slice(0, 5000))
        || /\bimport\.meta\b/.test(cleanSource.slice(0, 5000))
        || /\bexport\s+(?:default|\{|const|let|var|function|class|\*)/.test(cleanSource.slice(0, 5000));
      if (hasESM) {
        // AST transform only — no regex fallback. If acorn can't
        // parse the bundle, the error bubbles up rather than getting
        // hidden behind `transformBundleImports`, which has silently
        // mangled template literals and char-class expressions in
        // the past.
        cleanSource = transformESMtoCJSViaAst(cleanSource);
        astRan = true;
      }
    }

    // Rewrite dynamic import() to use our VFS-aware resolver — but
    // only for sources the AST didn't already cover. The AST has an
    // ImportExpression handler that does the same rewrite while
    // respecting string/template-literal boundaries. Running these
    // regexes after the AST would corrupt the synthesized client-side
    // code that the AST output preserves verbatim.
    //
    // Two patterns:
    //  (1) `import('literal')` — keep the explicit literal rewrite so
    //      the spec still ends up quoted and we avoid adding a prelude
    //      for simple cases (the overwhelming majority).
    //  (2) `import(<any expression>)` — Vite's
    //      loadConfigFromBundledFile does
    //        await import(pathToFileURL(fileName).href)
    //      which the literal-only regex missed entirely. Fall back to a
    //      helper that closes over `__dirname` so we can hand the spec
    //      off without trying to regex-parse balanced parens.
    //
    // NOTE: We used to regex-replace `import.meta.url` here. That
    // mangled source that contained `import.meta.url` inside a
    // string literal — same kind of bug. The MetaProperty handler in
    // esm-ast-transform handles it correctly and ignores strings.
    if (!astRan) {
      // Stricter regex than `(.*?)`: module specifiers are simple
      // paths, never contain unescaped quotes or `)`. The lazy `.*?`
      // would greedy-match across string-literal-stored mentions of
      // `import("...")` in the bundle itself (svelte's compiler does
      // `t.write("import(")` for error messages; the regex devoured
      // 70KB of subsequent code, producing invalid JS that failed
      // eval with "Unexpected token ':'" deep in the body).
      cleanSource = cleanSource.replace(
        /\bimport\s*\(\s*(['"`])([^'"`)]*?)\1\s*\)/g,
        `(globalThis.__wc_importESM ? globalThis.__wc_importESM($1$2$1, __dirname) : Promise.resolve().then(() => require($1$2$1)))`
      );
      if (/\bimport\s*\(/.test(cleanSource)) {
        // Inject a per-module helper bound to __dirname and rename any
        // remaining `import(` calls to it. The helper's fallback used
        // to be a bare `import(s)`, but `(0, eval)` parses in sloppy
        // / script mode where dynamic import is sometimes rejected at
        // parse time (V8 in worker contexts; vitest's test runner is
        // one such case — the parser threw "Unexpected token ':'" on
        // the ternary's `:` because it never accepted the `import(s)`
        // that followed). __wc_importESM is always defined in real
        // WebContainer runs, so the fallback is dead code; replace
        // with a Promise.reject that explains the situation.
        cleanSource =
          'const __wc_dynimp = (s) => globalThis.__wc_importESM ? globalThis.__wc_importESM(s, __dirname) : Promise.reject(new Error("__wc_importESM not initialized"));\n' +
          cleanSource.replace(/\bimport\s*\(/g, '__wc_dynimp(');
      }
    }

    // Handle export statements BEFORE building the wrapper
    // (must run before wrappedSource captures cleanSource)
    // Legacy regex-based export handling. Runs ONLY if neither
    // evalModule's AST pass NOR runtime.require()'s AST pass
    // transformed this source — otherwise the regex corrupts
    // string / template content. SvelteKit's core/env.js ships
    // strings like `\`export { public_env as env } from '${base}'\``
    // and the naive regex rewrote them into
    //   `\`Object.assign(module.exports,{${name:${name});...\``
    // which the parser trips over as an unterminated template
    // interpolation. Look for the "Object.defineProperty(exports,"
    // marker that our hoisted-binding emitter produces in the
    // post-AST source — if present, the AST already did its job
    // and the legacy regex can only do harm.
    const alreadyTransformed = astRan
      || /\bObject\.defineProperty\(\s*exports\s*,/.test(cleanSource);
    if (!alreadyTransformed) {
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

    // Belt-and-suspenders redeclaration stripper for wrapper-param
    // collisions. The AST pass in esm-ast-transform.ts handles this
    // for ESM sources, but pure-CJS bundles bypass the AST path
    // entirely (looksLikeESM returns false). A CJS dep like
    //   var module = require('module');
    //   const { createRequire } = require('module');
    // at top level collides with our wrapper's formal `module` and
    // eval fails with "Identifier 'module' has already been
    // declared". Rename the declaration to `__wc_redecl_<name>` so
    // it doesn't collide with the wrapper parameter.
    //
    // CRITICAL: this is a REGEX over text, so it can't distinguish
    // top-level from nested scope. Restrict matches to column 0
    // (no leading whitespace after the newline/semicolon boundary).
    // Function-body declarations are always indented by bundlers, so
    // this keeps the rename confined to genuine top-level shadows.
    //
    // An earlier version allowed `[ \t]*` leading whitespace — that
    // silently broke Vite by renaming `let module = …` inside
    // doTransform, while later references to `module` (on the same
    // function scope) kept pointing at the wrapper's CJS module
    // parameter, causing every transform to treat Vite's own chunk
    // as the importer and fire 504s on every `/main.js` request.
    cleanSource = cleanSource.replace(
      /(^|[\n;])(const|let|var)(\s+)(module|require|exports|__filename|__dirname)(\s*=)/g,
      (_m, boundary, kw, sp, name, eq) => `${boundary}${kw}${sp}__wc_redecl_${name}${eq}`
    );

    // Destructuring redecl stripper for the timer wrapper params. Real
    // CJS packages (undici, node-fetch, others that target both Node
    // and bundlers) do
    //   const { setTimeout, clearTimeout } = require('node:timers');
    // at the very top of a file. Those names are formal parameters of
    // our wrapper IIFE (lines below), so eval throws "Identifier
    // 'setTimeout' has already been declared". The wrapper params are
    // already bound to the timers module's exports (with ref/unref
    // wrappers), so the destructure is a redundant no-op. Strip the
    // whole statement.
    //
    // Column-0 anchored for the same reason as the rename above — avoid
    // touching indented function-body declarations.
    cleanSource = cleanSource.replace(
      /(^|[\n;])(const|let|var)\s*\{\s*([^}]+)\}\s*=\s*require\(\s*['"]node:timers['"]\s*\)\s*;?/g,
      (m, boundary, _kw, names: string) => {
        // Only strip when EVERY destructured name is a wrapper param.
        const parts = names.split(',').map((n) => n.trim().split(':')[0].trim());
        const allWrapper = parts.every((n) =>
          ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate'].includes(n)
        );
        return allWrapper ? `${boundary}/* wc:redecl-destructure stripped */` : m;
      }
    );

    // NOW build the module wrapper (after all transforms)
    // Note: URL, URLSearchParams, TextEncoder, TextDecoder are NOT included
    // as wrapper parameters because they conflict with const redeclarations
    // in ESM-transformed modules (e.g. uuid's `const { URL } = require(...)`).
    // Buffer is also kept out — Babel's @vitejs/plugin-react emits
    // `const Buffer = ...` at module scope for some transforms, which
    // collides with a formal parameter named Buffer under strict mode.
    // Same reasoning for `process` / `console` / `global` / `globalThis`:
    // real-world CJS modules ship `const process = require('process')`,
    // `const console = require('console')`, etc. at top level. Under
    // strict mode (ESM-transformed code is implicitly strict) these
    // collide with identically-named formal parameters and throw
    // "Identifier 'process' has already been declared". Astro's CLI
    // path triggers this via one of its transitive deps. All four
    // identifiers are available via globalThis, so dropping them from
    // the param list leaves guest code unaffected.
    const wrappedSource = `(function(exports, require, module, __filename, __dirname, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate) {\n${cleanSource}\n})`;

    // Diagnostic noise is gated behind WC_RUNTIME_DEBUG — per-file
    // megabyte dumps and heuristic "EXPORT SURVIVED" warnings (which
    // false-positive on template literals like
    //   `export default${magic}${code};`
    // inside minified bundles) were cluttering stderr on every Vite
    // boot. When a real leftover `export` reaches the CJS wrapper,
    // acorn throws below with an unambiguous error anyway.
    if ((globalThis as Record<string, unknown>).__WC_RUNTIME_DEBUG || this.options.env?.WC_RUNTIME_DEBUG) {
      if (cleanSource.length > 100000) {
        const importCount = (cleanSource.match(/\bimport\s*[\{\w\*]/g) || []).length;
        this.writeStderr(`[node-runtime] Loaded ${filename} (${(cleanSource.length/1024/1024).toFixed(1)}MB), ${importCount} import keywords remaining\n`);
      }
    }

    try {
      // eslint-disable-next-line no-eval
      const fn = (0, eval)(wrappedSource);

      const bufferMod = this.builtins['buffer'] as Record<string, unknown>;
      const timersMod = this.builtins['timers'] as Record<string, Function>;
      // Hoist Buffer onto globalThis so modules that expect `Buffer`
      // as a free variable still resolve. Done here (not once at
      // boot) because globalThis is shared across runtimes and we
      // want the current runtime's buffer impl to win.
      if (bufferMod?.Buffer && !(globalThis as Record<string, unknown>).Buffer) {
        (globalThis as Record<string, unknown>).Buffer = bufferMod.Buffer;
      }

      // Ensure process / console / global / globalThis are available
      // as ambient globals for the wrapper scope, since we no longer
      // pass them as formal parameters (avoids "already been declared"
      // collisions from guest `const process = …`).
      const gg = globalThis as Record<string, unknown>;
      if (gg.process !== this.processObj) gg.process = this.processObj;
      if (gg.console !== runtimeConsole) gg.console = runtimeConsole;
      if (!gg.global) gg.global = globalThis;
      // Modern Web/Node 18+ globals that bundled packages (Next.js
      // ships its own @edge-runtime/primitives bundle containing
      // undici, which does `class File extends Blob` at top level)
      // assume are global. Hoist the host's implementations so the
      // bundled scope sees them.
      for (const name of ['Blob', 'File', 'FormData', 'Headers', 'Request', 'Response', 'AbortController', 'AbortSignal', 'crypto', 'fetch', 'TextEncoder', 'TextDecoder', 'URL', 'URLSearchParams', 'ReadableStream', 'WritableStream', 'TransformStream', 'WeakRef']) {
        if (gg[name] === undefined && (globalThis as Record<string, unknown>)[name] !== undefined) {
          gg[name] = (globalThis as Record<string, unknown>)[name];
        }
      }
      const result = fn(
        moduleObj.exports,
        requireFn,
        moduleObj,
        filename,
        dirname,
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
                const outPath = `/data4/ex-cc/webcontainer-oss/.wc-fail/${base}`;
                // Use Node's actual fs (not our VFS polyfill) — under
                // vitest/test the runtime is real Node, so we can
                // write to host disk for offline parse-bisection.
                let hostFs: { writeFileSync: (p: string, d: string) => void; mkdirSync: (p: string, o: { recursive: boolean }) => void } | null = null;
                try {
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                  const g = globalThis as Record<string, any>;
                  if (typeof g.require === 'function') hostFs = g.require('node:fs');
                } catch {
                  // Not under a CJS host — fall back to the polyfill.
                }
                try {
                  if (hostFs) {
                    hostFs.mkdirSync('/data4/ex-cc/webcontainer-oss/.wc-fail', { recursive: true });
                    hostFs.writeFileSync(outPath, wrappedSource);
                  } else {
                    nodeFs.writeFileSync(`/tmp/wc-fail-${base}`, wrappedSource);
                  }
                } catch (writeErr) {
                  console.error(`[diag] dump-write failed: ${(writeErr as Error)?.message}`);
                }
                const lines = wrappedSource.split('\n');
                const head = lines.slice(0, 10).map((l: string, i: number) => `${i+1}: ${l.slice(0, 240)}`).join('\n');
                console.error(`[diag] wrapped source dumped to ${outPath} (${wrappedSource.length} bytes). Lines 1-10:\n${head}`);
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
    const proc = createProcessObject({
      env: this.options.env,
      argv: this.options.argv,
      getCwd: () => this.options.cwd,
      setCwd: (dir) => { this.options.cwd = dir; },
      stdin: this.stdin,
      writeStdout: (data) => this.writeStdout(data),
      writeStderr: (data) => this.writeStderr(data),
      onExit: (code) => { this.forceExit(code); },
      events: this.processEvents,
      getSelf: () => this.processObj,
    });
    // Non-Node-standard hook exposed for HMR primitives. Dev servers
    // call `process._wcInvalidate(path)` after a VFS change so the
    // next require() re-reads the source. This is namespaced with
    // the `_wc` prefix so it can't collide with anything Node ever
    // ships.
    proc._wcInvalidate = (p: string) => { this.moduleCache.delete(p); };
    return proc;
  }

  private createConsole(): Record<string, unknown> {
    return createConsoleObject(
      (data) => this.writeStdout(data),
      (data) => this.writeStderr(data)
    );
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
  // acorn-backed parse: Vite's transformCjsImport / interopNamedImports
  // paths call rollup.parse() to inspect module-level import/export
  // shape. The native binary ships a rollup-flavoured AST buffer, but
  // for the in-container use we can return an ESTree-compatible tree
  // from acorn. Callers that only walk ESTree nodes (Vite's imports) are
  // happy; callers that need the exact rollup buffer shape would still
  // need the native binary.
  const parseWithAcorn = (code: string): unknown => {
    try {
      return acorn.parse(code, {
        ecmaVersion: 'latest',
        sourceType: 'module',
        allowHashBang: true,
        allowAwaitOutsideFunction: true,
        allowImportExportEverywhere: true,
        allowReturnOutsideFunction: true,
        locations: true,
      });
    } catch (err) {
      const wrapped = new Error(
        '[webcontainer] rollup.parse fallback (acorn) failed: ' +
        ((err as Error).message ?? String(err))
      ) as Error & { code?: string };
      wrapped.code = 'ERR_WEBCONTAINER_ROLLUP_PARSE_FAILED';
      throw wrapped;
    }
  };
  return {
    parse: (code: string) => parseWithAcorn(code),
    parseAsync: (code: string) => Promise.resolve(parseWithAcorn(code)),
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

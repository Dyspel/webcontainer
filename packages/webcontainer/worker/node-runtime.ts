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

import { atBoundary } from './tick-queue.js';
import { createExtensionsTable, guestHookFor, type ExtensionHook, type HookModule } from './require-extensions.js';
import { createBuiltins } from './builtins/index.js';
import { completeConsole } from './builtins/node-surface.js';
import pathModule from './builtins/path.js';
import { feed, Readable } from './builtins/stream.js';
import { EventEmitter } from './builtins/events.js';
import { createProcessObject, createConsoleObject, ProcessExitError, ProcessExitDuringRequireError, TTY_RESIZE } from './process-object.js';
import { preprocessModuleSource } from './module-preprocess.js';
import { reportModuleEvalFailure } from './module-eval-diagnostics.js';
import { prepareModuleSource, maybeInstrumentAwaitsForAls } from './module-source-prep.js';
import { DomScope, DOM_ABSENT, DOM_DEFINED } from './dom-scope.js';
import { applyPackagePatches, registerWasiAsyncEntry } from './package-patches.js';
import { applyRuntimeAmbients } from './runtime-globals.js';
import { createImportEsm } from './import-esm-bridge.js';
import { installUnhandledRejectionHandler } from './unhandled-rejection.js';
import { createWorkerFileHook } from './worker-file-hook.js';
import { registerWorkerFileHook, registerRealWorkerSpawner, registerRealFileWorkerSpawner, refableMessageChannel } from './builtins/worker_threads.js';
import { createNodeRealWorkerSpawner } from './real-worker-node.js';
import { createBrowserRealWorkerSpawner } from './real-worker-browser.js';
import { createBrowserFileWorkerSpawner } from './real-file-worker-browser.js';
import { createEsbuildModule } from './builtins/esbuild-stub.js';
import { resolveNativeStub } from './builtins/native-stubs.js';
import { WcXMLHttpRequest } from './builtins/xhr.js';
import { precompileWasm, wasmTrace, candidateWasmRoots, SYNC_COMPILE_LIMIT } from './builtins/wasm-precompile.js';
import { resolveSubpathImports, resolveBareSubpathViaExports } from './builtins/resolve-exports.js';
import * as acorn from 'acorn';

type ModuleObject = {
  exports: unknown;
  id: string;
  filename: string;
  loaded: boolean;
  children: unknown[];
  parent: unknown;
  require?: unknown;
};
import { bindToAsyncContext } from './builtins/async_hooks.js';
import { installGuestGlobals, runAsGuest, beginGlobalCapture, adoptGuestGlobals, type GuestGlobals, type GlobalCapture } from './host-realm.js';
import { renderTraceOn } from './render-trace.js';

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

/**
 * Stub for `require.addon()` — the Bare/Pear runtime extension that
 * loads native .bare binaries (the Pear/Holepunch equivalent of
 * Node's `process.dlopen` / node-gyp's `.node` files). Used by the
 * bare-* family: bare-abort, bare-dns, bare-env, bare-http1,
 * bare-https, bare-inspect, bare-os, bare-pipe, bare-stylize,
 * bare-subprocess, bare-tcp, bare-ws (and more) — typically via a
 * one-line `binding.js`: `module.exports = require.addon()`.
 *
 * We can't ship Bare native code into a JS-only sandbox. Instead we
 * return a permissive Proxy:
 *   - Property reads return `undefined` (so top-level expressions
 *     like `binding.platform === 'win32'` evaluate fine, just falsy).
 *   - Property reads of common method names return a no-op function
 *     (so `exports.foo = binding.bar` followed by `binding.bar()`
 *     elsewhere doesn't throw an "is not a function" at require time).
 *   - `in` checks return false so `if ('foo' in binding)` paths skip
 *     past native-only branches gracefully.
 *
 * This unblocks `require('bare-*')` so the mega-matrix entries don't
 * fail at module-load time. Guest code that genuinely needs the
 * native addon will see undefined returns and can decide how to
 * recover — which matches how these packages already behave when
 * loaded outside the Bare runtime.
 */
function createBareAddonStub(..._args: unknown[]): unknown {
  const noop = () => undefined;
  return new Proxy(Object.create(null) as Record<string, unknown>, {
    get(_target, _prop, _receiver) {
      // Returning a function works for both `binding.fn()` (no-op
      // call) and `binding.fn` truthy reads. It doesn't pass strict
      // identity checks like `=== 'string'`, but no bare-* package
      // top-level we've seen relies on those.
      return noop;
    },
    has() { return false; },
    set() { return true; },
  });
}

/**
 * Phase 6 explicit opt-OUT gate. Real OS-thread `worker_threads` is the
 * DEFAULT path now — when the host can construct a real Worker
 * (`hostSupportsRealWorkers()` in the browser, `tryLoadNodeWorkerThreads()`
 * in Node), the spawner registers automatically. The cooperative
 * emulation stays as the fallback for headerless browser deploys
 * (no COOP/COEP, no SharedArrayBuffer) and for explicit opt-out via
 * `WC_REAL_THREADS=0`.
 *
 * The returned boolean is "real threads should be DISABLED" — true means
 * stay cooperative. We check `process.env` (Node/vitest), the captured
 * `__wc_host_process.env`, and `globalThis` (browser harnesses set the
 * flag via window beforehand). A value of "0", "false", or "off"
 * (case-insensitive) forces cooperative; anything else (unset or truthy)
 * leaves real threads on.
 */
function realThreadsExplicitlyDisabled(): boolean {
  const falsy = (v: unknown) =>
    v === '0' || v === 'false' || v === 'off' || v === false
    || (typeof v === 'string' && /^(0|false|off)$/i.test(v));
  const g = globalThis as { WC_REAL_THREADS?: unknown };
  if (g.WC_REAL_THREADS !== undefined && falsy(g.WC_REAL_THREADS)) return true;
  const hp = (globalThis as { __wc_host_process?: { env?: Record<string, string | undefined> } }).__wc_host_process;
  if (hp?.env?.WC_REAL_THREADS !== undefined && falsy(hp.env.WC_REAL_THREADS)) return true;
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  if (proc?.env?.WC_REAL_THREADS !== undefined && falsy(proc.env.WC_REAL_THREADS)) return true;
  return false;
}

// Upper bound on the per-runtime stdout/stderr accumulator buffers.
// Long-running dev servers stream tens of MB over their lifetime; the
// final-result buffer is only meaningful for short-lived scripts (where
// 8 MB is overkill) and a hard cap prevents the V8 "Invalid string
// length" RangeError that would otherwise crash the runtime mid-stream.
/** The guest's queueMicrotask: the callback keeps the async context it was queued in. */
const guestQueueMicrotask = (fn: () => void): void => globalThis.queueMicrotask(bindToAsyncContext(fn));

const MAX_STDIO_BUF = 8 * 1024 * 1024;

/**
 * Signals whose default action is "terminate the process" in POSIX.
 * Mapped to their conventional exit code (128 + signo). When the
 * runtime emits one of these and no `process.on(name, …)` listener is
 * registered, we force-exit with this code — matching real Node.
 *
 * Listener-registered signals override the default (`process.on` is
 * the documented escape hatch), so this table is consulted only after
 * the emit returns zero subscribers.
 *
 * SIGKILL is intentionally absent: it can never be caught or have a
 * listener, and is handled by ChildProcess.kill() taking the
 * immediate-termination branch (containerProcess.kill()) instead of
 * dispatching through emitProcessEvent.
 */
const TERMINATING_SIGNAL_EXIT_CODES: Record<string, number> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGQUIT: 131,
  SIGABRT: 134,
  SIGTERM: 143,
  SIGUSR1: 138,
  SIGUSR2: 140,
};

/**
 * Is this handle a server (http, https or net)? By what it does, not by its
 * class name: a bundler renames one of two classes both called Server, and
 * a killed process's server then kept its port open.
 */
function isListeningServer(h: unknown): boolean {
  const s = h as { listen?: unknown; close?: unknown; address?: unknown } | null;
  return !!s && typeof s.listen === 'function' && typeof s.close === 'function' && typeof s.address === 'function';
}

/** RPC interface to the WASM kernel. */
/**
 * Does this platform-binding specifier get the pure-JS parser substituted?
 *
 * The intercept exists for bindings that ship a `.node` binary we can never
 * load in a browser (`@rollup/rollup-linux-x64-gnu`, `@rolldown/binding-
 * darwin-arm64`, ...): the guest gets @rollup/wasm-node, or an acorn stub.
 *
 * The `-wasm32-wasi` flavor is the exception and MUST fall through to the
 * real package. It is a wasm build — the one variant that actually runs
 * here — and rolldown's napi loader treats whatever comes back as its
 * binding. Substituting rollup's parser for it handed vite 8 an object with
 * no `TsconfigCache`, so rolldown died on `class extends undefined` with no
 * error of its own: the napi loader collects candidate failures into
 * `loadErrors`, and there had been no failure to collect. Named from
 * demo/reference/vite8-dev-server-browser.html; see docs/repros/P33b-rolldown-wasi-
 * intercept.md.
 */
export function shouldSubstituteNativeParser(specifier: string): boolean {
  if (/-wasm32-wasi$/.test(specifier)) return false;
  return /^@rollup\/rollup-[\w-]+$/.test(specifier)
    || /^@rolldown\/binding-[\w-]+$/.test(specifier);
}

/**
 * Node's `Cannot find module` error, with the `code` callers branch on.
 *
 * `require()` set `MODULE_NOT_FOUND` but `require.resolve()` threw a bare
 * Error, and napi-rs loaders read that code to tell "this optional binding
 * isn't installed" (try the next candidate) from "resolution blew up"
 * (rethrow). A codeless error takes the rethrow path out of every candidate
 * probe.
 */
function moduleNotFound(specifier: string): Error {
  const err = new Error(`Cannot find module '${specifier}'`);
  (err as Error & { code?: string }).code = 'MODULE_NOT_FOUND';
  return err;
}

export interface KernelRpc {
  /** The container this rpc belongs to (its kernel); scopes fs.watch events. */
  watchScope?: object;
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
  /**
   * Stop the runtime from outside, as a kill does: close every server it
   * is listening with (releasing their ports), then exit. Without the
   * close, a killed process's server kept answering on its port.
   */
  terminate(): void;
  /** The terminal was resized: process.stdout.columns/rows, 'resize', SIGWINCH. */
  resize(cols: number, rows: number): void;
}

/** Options for executing a Node.js script. */
export interface ExecOptions {
  cwd: string;
  env: Record<string, string>;
  /** process.argv after argv[0]: `[script, …args]` for a script, `[…args]` under `-e`. */
  argv: string[];
  /** process.execArgv: the options node itself consumed, `-e CODE` included. */
  execArgv?: string[];
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
  /**
   * Called once with a control handle as soon as the runtime is ready
   * (but before user code runs). Lets the host feed stdin, send signals,
   * or force-exit a running script.
   */
  onRuntime?: (controls: RuntimeControls) => void;
  /**
   * The NetworkBridge this runtime's guest `http`/`net` builtins should
   * register listeners on. When omitted the builtins fall back to the
   * realm singleton — fine for a one-container-per-realm browser host,
   * wrong on a Node host with multiple concurrent containers.
   */
  bridge?: import('./builtins/http.js').NetworkBridge;
  /** Terminal size from spawn(…, { terminal }). */
  terminal?: { cols: number; rows: number };
  /**
   * Set when this runtime IS a worker thread (worker/thread-runtime.ts):
   * its worker_threads builtin reports isMainThread false and exposes this
   * parentPort, workerData and threadId from the start, as Node's does.
   */
  thread?: {
    parentPort: unknown;
    workerData: unknown;
    threadId: number;
    /** Receives the runtime's handle tracker, so the port can keep the thread alive. */
    onHandles?: (handles: { add(h: object): void; remove(h: object): void }) => void;
  };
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
/**
 * The exit code a natural termination should report.
 *
 * Node semantics: `process.exitCode = N` followed by the process ending on its
 * own exits with N. Our runtime tracked the two independently — the CAC and
 * dev-server suppress paths in `process-object.ts` set `process.exitCode` and
 * return, but spawn reported `runtime.exitCode`, which stayed 0.
 *
 * That silently converted real failures into successes. Measured 2026-07-31:
 * `npx astro build`, `npx remix vite:build` and `npx vite build` (qwik) all
 * exited 0 having produced NO artifacts, because each died through CAC — qwik's
 * log names the underlying throw (`initTraceSubscriber is not a function`)
 * immediately before `process.exit(1) suppressed`. Three "builds succeed"
 * readings that were nothing of the kind.
 *
 * The suppression itself stays: it exists so a dev server survives an exit()
 * during init and keeps serving. Only the reporting is corrected.
 */
function finalExitCode(runtime: NodeRuntime): number {
  if (runtime.exitCode !== 0) return runtime.exitCode;
  const pending = (runtime.processObj as { exitCode?: unknown }).exitCode;
  const code = typeof pending === 'string' ? Number(pending) : pending;
  return typeof code === 'number' && code !== 0 ? code : runtime.exitCode;
}

export async function executeScript(
  rpc: KernelRpc,
  scriptPath: string,
  options: ExecOptions
): Promise<ExecResult> {
  // Phase 11 — pre-walk the import graph and prewarm TS/JSX
  // transforms before the sync require chain starts. Fast inline
  // skip: if the entry path isn't TS and we can quickly determine
  // the entry source has no TS specifier, skip the dynamic-import
  // overhead entirely. Critical for stdin/IPC tests whose timing
  // is sensitive to extra microtasks.
  {
    const lastDot = scriptPath.lastIndexOf('.');
    const ext = lastDot >= 0 ? scriptPath.slice(lastDot + 1) : '';
    const entryIsTs = ext === 'ts' || ext === 'tsx' || ext === 'jsx';
    let mayHaveTs = entryIsTs;
    if (!entryIsTs) {
      try {
        const probe = rpc.fsReadFileUtf8(scriptPath);
        mayHaveTs = /\.(?:ts|tsx|jsx)\b/.test(probe);
      } catch { mayHaveTs = false; }
    }
    if (mayHaveTs) {
      try {
        const { prewalkTsImports } = await import('./phase11-prewalk.js');
        await prewalkTsImports(rpc, scriptPath, null);
      } catch { /* prewalk failures are non-fatal */ }
    }
  }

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
  return settleGuestGlobals(runtime, runAsGuest(runtime.guestGlobals, () => runEntryFile(runtime, rpc, scriptPath, options)));
}

/** Node host: globals the guest added while it ran become its own (host-realm.ts). */
function settleGuestGlobals<T>(runtime: NodeRuntime, run: Promise<T>): Promise<T> {
  return run.finally(() => adoptGuestGlobals(runtime.guestGlobals, runtime.runGlobalCapture));
}

async function runEntryFile(runtime: NodeRuntime, rpc: KernelRpc, scriptPath: string, options: ExecOptions): Promise<ExecResult> {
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
  const entryTrace = (options.env as Record<string, string> | undefined)?.WC_DEBUG_ENTRY === '1';
  const entryState = { settled: 'no-async-result' };
  try {
    runtime.mainPending = true;
    let result: unknown;
    try { result = atBoundary(() => runtime.require(entryPath, entryDir)); }
    finally { runtime.mainPending = false; }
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
    // P13c instrument (WC_DEBUG_ENTRY=1). astro and remix both load their CLI
    // module graph and then stop silently, exit 0, no artifacts and no error —
    // and none of the three process.exit suppress paths fires. A TLA-wrapped
    // entry whose keep-alive handle is missing would produce exactly that: the
    // body is a pending promise, waitForExit resolves on the next drain tick,
    // and the process reports success having done nothing.
    //
    // Reports BOTH sides in one readout — what the entry returned, and whether
    // it had settled when the runtime decided to exit — because observing
    // either alone is what made this look like two unrelated framework bugs.
    if (entryTrace) {
      const hasThenable = !!(result && typeof (result as Record<string, unknown>).then === 'function');
      const hasAsync = !!(asyncResult && typeof (asyncResult as Promise<unknown>).then === 'function');
      if (hasAsync) {
        entryState.settled = 'pending';
        (asyncResult as Promise<unknown>).then(
          () => { entryState.settled = 'fulfilled'; },
          () => { entryState.settled = 'rejected'; },
        );
      }
      const handles = (runtime as unknown as { activeHandles?: { size?: number } }).activeHandles?.size ?? -1;
      runtime.writeStderr(
        `[wc-entry] file=${entryPath} thenable=${hasThenable} asyncResult=${hasAsync}`
        + ` settled=${entryState.settled} handles=${handles}\n`,
      );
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
  if (entryTrace) {
    const handles = (runtime as unknown as { activeHandles?: { size?: number } }).activeHandles?.size ?? -1;
    runtime.writeStderr(
      `[wc-entry-exit] settled=${entryState.settled} handles=${handles}`
      + ` runtimeExit=${runtime.exitCode} finalExit=${finalExitCode(runtime)}\n`,
    );
  }
  return {
    exitCode: finalExitCode(runtime),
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
  // Phase 11 — pre-walk imports from the inline code. Inline
  // fast-path mirrors the executeScript hook above.
  {
    // Trigger prewalk when the inline code either (a) literally
    // mentions a TS specifier, or (b) require()/import()s ANY
    // specifier — the required package may resolve to a .ts/.tsx/.jsx
    // entry (or relatively re-export one) even though the probe text
    // itself has no TS token. Gating only on a literal `.ts` token
    // (the prior behavior) left `node -e "require('pkg')"` probes
    // with an empty transform cache, so the sync require threw
    // `[wc:phase11] No esbuild transform cached`.
    if (/\.(?:ts|tsx|jsx)\b/.test(code) || /\b(?:require|import)\b\s*[(]?\s*['"`]/.test(code)) {
      try {
        const { prewalkTsImports } = await import('./phase11-prewalk.js');
        const syntheticEntry = options.cwd + '/<eval>';
        await prewalkTsImports(rpc, syntheticEntry, code);
      } catch { /* prewalk failures are non-fatal */ }
    }
  }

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
  return settleGuestGlobals(runtime, runAsGuest(runtime.guestGlobals, () => runEvalCode(runtime, code, filename, options.cwd)));
}

async function runEvalCode(runtime: NodeRuntime, code: string, filename: string, cwd: string): Promise<ExecResult> {
  try {
    // An -e program is an entry script too (see prepareModuleSource).
    atBoundary(() => runtime.evalModule(maybeInstrumentAwaitsForAls(code, true), filename, cwd));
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
    exitCode: finalExitCode(runtime),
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
  /** This runtime's env. Builtins consult it for runtime-scoped
   *  config like WC_TLS_RELAY_URL — passing env at construction
   *  would freeze the snapshot at boot time and miss the
   *  runtime-passed env that ExecOptions carries through.
   *  Optional for back-compat with older test-side tracker shapes;
   *  callers (createBuiltins) fall back to {} when missing. */
  getEnv?(): Record<string, string>;
  /** PG-2 fix: lets a port-handler closure detect whether its
   *  owning runtime has been torn down (forceExit + disposeBuiltins
   *  ran). The closure stays in the bridge's handler map after the
   *  runtime dies — without this flag, dispatch would hang waiting
   *  on dead-runtime state (e.g. moduleCache) that's been GC'd.
   *  Optional for back-compat with older test-side tracker shapes
   *  that don't expose it (those bridges treat handlers as always
   *  alive, matching pre-PG-2 behaviour). */
  isDisposed?(): boolean;
  /** Per-runtime NetworkBridge override. The http builtin reads this
   *  to scope `http.createServer().listen()` registrations to the
   *  owning container. Optional: builtins fall back to the realm
   *  singleton when undefined. */
  getBridge?(): import('./builtins/http.js').NetworkBridge | undefined;
}

class NodeRuntime implements HandleTracker {
  // Set after the first Phase-6 real-Worker spawner registration so
  // every later NodeRuntime construction doesn't re-probe the host's
  // crossOriginIsolated capability — it doesn't change post-load.
  private static realSpawnerRegistered = false;
  /** This process's `process`, `console` and `Buffer` globals. */
  guestGlobals!: GuestGlobals;
  private rpc: KernelRpc;
  private options: ExecOptions;
  private moduleCache = new Map<string, unknown>();

  /*
   * P29d — async-module propagation, the part only the LOADER can do.
   *
   * A module that statically imports a TLA-wrapped (`__asyncResult`) dependency
   * must await it, or it reads the dependency's exports as undefined. P28a
   * tried to decide that inside the transform and could not: a per-module
   * marker cannot tell a dependency that is merely DEFERRED (must be awaited)
   * from a cycle among already-deferred modules (must NOT be, or both stall) —
   * both peers have finished their prologues by then.
   *
   * The loader can, because it owns the registry: `waitGraph` records who is
   * waiting on whom, so before adding an edge we ask whether the dependency
   * can already reach US. If it can, awaiting it closes a cycle, and we hand
   * back the partial namespace exactly as the ESM spec does.
   *
   * `exportsToId` maps a module's exports object back to its filename, since
   * the transform can only pass us the objects it required.
   */
  private waitGraph = new Map<string, Set<string>>();

  private exportsToId = new WeakMap<object, string>();

  private traceAwaitDeps(msg: string): void {
    try {
      const env = (this.processObj as { env?: Record<string, string | undefined> })?.env;
      if (env?.WC_DEBUG_ASYNCDEPS !== '1') return;
      this.writeStderr(`[wc-awaitdeps] ${msg}\n`);
    } catch { /* diagnostics must never break a load */ }
  }

  /*
   * P30a — the arc P29d could not see. `waitGraph` held only edges awaitDeps
   * creates, so a cycle running through a module's own top-level `await` was
   * invisible (WAIT=53, SKIP-CYCLE=0, frozen build —
   * docs/repros/P29d-loader-graph-blind-spot.md). The TLA wrap now reports:
   * __wcTlaStart tags the module's __asyncResult with its id, and __wcTlaAwait
   * is called with every top-level awaited value. When that value is a promise
   * attributable to a module (a tagged __asyncResult or a dynamic-import
   * promise), the edge joins the SAME graph awaitDeps consults — so its
   * reachability check finally sees through the await.
   *
   * A TLA module and a restructured (awaitDeps) module are disjoint by
   * construction — the restructure is skipped for TLA sources — so the two
   * edge writers never share a selfId and cannot clobber each other's cleanup.
   */
  private tlaPromiseToId = new WeakMap<object, string>();

  tlaStart(selfId: string, p: unknown): unknown {
    if (p && typeof p === 'object' && selfId) {
      this.tlaPromiseToId.set(p as object, selfId);
      this.traceAwaitDeps(`TLA-START ${selfId}`);
      /*
       * Settle-trace the MODULE promise too. The sk4 dump showed both
       * top-level awaits settling while 53 waiters stayed frozen — so the
       * broken link is between "await settled" and "waiters released", i.e.
       * either the IIFE never completes after its await, or the waiters' own
       * Promise.all never fires. TLA-DONE/TLA-FAIL nails the first half.
       */
      Promise.resolve(p).then(
        () => this.traceAwaitDeps(`TLA-DONE ${selfId}`),
        (e: unknown) => this.traceAwaitDeps(`TLA-FAIL ${selfId} ${String((e as { message?: string })?.message ?? e).slice(0, 90)}`),
      );
    }
    return p;
  }

  tlaAwait(selfId: string, v: unknown): unknown {
    if (!selfId || !v || (typeof v !== 'object' && typeof v !== 'function')) return v;
    const thenable = typeof (v as { then?: unknown }).then === 'function';
    if (!thenable) return v;
    const depId = this.tlaPromiseToId.get(v as object);
    this.traceAwaitDeps(`TLA-AWAIT ${selfId} dep=${depId ?? 'untagged'}`);
    if (depId && depId !== selfId) {
      let edges = this.waitGraph.get(selfId);
      if (!edges) { edges = new Set(); this.waitGraph.set(selfId, edges); }
      edges.add(depId);
    }
    /*
     * Settle-trace EVERY await, tagged or not. The first frozen-build dump
     * could not distinguish "untagged await resumed fine" from "untagged await
     * stuck forever" — RESUME only logged for tagged ones, so the absence of a
     * resume line proved nothing. then(fn, fn), not finally: a finally-derived
     * promise re-throws the rejection unhandled.
     */
    Promise.resolve(v).then(
      () => {
        if (depId) this.waitGraph.get(selfId)?.delete(depId);
        this.traceAwaitDeps(`TLA-RESUME ${selfId}`);
      },
      (e: unknown) => {
        if (depId) this.waitGraph.get(selfId)?.delete(depId);
        this.traceAwaitDeps(`TLA-REJECT ${selfId} ${String((e as { message?: string })?.message ?? e).slice(0, 90)}`);
      },
    );
    return v;
  }

  /** Can `from` reach `to` by following wait edges? (cycle check) */
  private waitReaches(from: string, to: string): boolean {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const cur = stack.pop() as string;
      if (cur === to) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      const next = this.waitGraph.get(cur);
      if (next) for (const n of next) stack.push(n);
    }
    return false;
  }

  /**
   * Called from transformed module scope. Returns a promise for the async
   * dependencies this module must wait on, or null when there is nothing to
   * wait for (the overwhelmingly common case, which must stay synchronous).
   */
  awaitDeps(selfId: string, deps: unknown[]): Promise<unknown[]> | null {
    const pending: Array<Promise<unknown>> = [];
    for (const dep of deps) {
      if (!dep || typeof dep !== 'object') continue;
      const ar = (dep as Record<string, unknown>).__asyncResult;
      if (!ar || typeof (ar as Promise<unknown>).then !== 'function') continue;
      const depId = this.exportsToId.get(dep as object);
      // Unknown id: we cannot reason about cycles, so do NOT wait. Stalling
      // forever is worse than the undefined read we are trying to fix.
      // Traced, because "did not wait" and "waited and it never settled" both
      // surface downstream as an undefined read — WC_DEBUG_ASYNCDEPS=1 makes
      // this row able to say WHICH.
      if (!depId) { this.traceAwaitDeps(`SKIP-NO-ID self=${selfId}`); continue; }
      if (this.waitReaches(depId, selfId)) {
        this.traceAwaitDeps(`SKIP-CYCLE self=${selfId} dep=${depId}`);
        continue; // cycle — take the partial namespace
      }
      this.traceAwaitDeps(`WAIT self=${selfId} dep=${depId}`);
      let edges = this.waitGraph.get(selfId);
      if (!edges) { edges = new Set(); this.waitGraph.set(selfId, edges); }
      edges.add(depId);
      pending.push(ar as Promise<unknown>);
    }
    if (pending.length === 0) return null;
    const all = Promise.all(pending);
    // ...and ALLDEPS nails the second half: did this waiter's gate ever open?
    all.then(
      () => this.traceAwaitDeps(`ALLDEPS-OK ${selfId}`),
      (e: unknown) => this.traceAwaitDeps(`ALLDEPS-REJ ${selfId} ${String((e as { message?: string })?.message ?? e).slice(0, 90)}`),
    );
    return all.finally(() => { this.waitGraph.delete(selfId); });
  }
  /**
   * In-progress module objects keyed by absolute file path. Tracks
   * modules whose body is currently executing — a circular require
   * mid-evaluation should resolve to the LATEST `module.exports`
   * value, not the empty placeholder that was cached at body start.
   *
   * protobufjs's src/object.js and src/oneof.js are the canonical
   * trigger: object.js does `module.exports = ReflectionObject`
   * then `require('./oneof')`, and oneof.js does
   * `Object.create(ReflectionObject.prototype)` against what
   * `require('./object')` returns. Without this map, the second
   * require gets the initial `{}` and Object.create explodes with
   * "Object prototype may only be an Object or null: undefined".
   */
  private moduleObjects = new Map<string, { exports: unknown }>();
  /** `require.extensions` and `Module._extensions`: the same object, as in Node. */
  readonly extensions: Record<string, ExtensionHook> = createExtensionsTable({
    readUtf8: (filename) => this.rpc.fsReadFileUtf8(filename),
  });
  /** The module whose require() call is in progress: the parent of whatever that call loads. */
  private requirer: { children: unknown[] } | null = null;
  /**
   * Answers a Node-way module's `typeof window` as Node does, unless the guest
   * defined the global itself (worker/dom-scope.ts).
   */
  private domScope = new DomScope((path) => this.rpc.fsReadFileUtf8(path));
  /** Set by executeScript around loading the entry: the first module evaluated then is the main one. */
  mainPending = false;
  /** The entry script's module object: `require.main` and `process.mainModule`. */
  mainModule: object | undefined;
  /**
   * Node-Module-shaped wrappers handed out through `require.cache`.
   * Persistent per filename so `parent.children` splices (Next.js's
   * NextJsRequireCacheHotReloader evicts recompiled server bundles
   * this way) see a stable object identity between reads.
   */
  private requireCacheWrappers = new Map<string, { exports: unknown }>();
  private requireCacheProxy: Record<string, unknown> | undefined;

  /**
   * Live `require.cache` view over moduleCache. Node's require.cache
   * is a mutable registry: webpack dev servers delete entries after
   * every incremental emit (assetEmitted → deleteCache(targetPath))
   * to force re-evaluation of recompiled output. A per-wrap snapshot
   * (the previous Object.fromEntries implementation) silently no-ops
   * those deletes, so every post-boot compile keeps serving the
   * boot-time module graph — "__webpack_modules__[moduleId] is not a
   * function" on first-hit Next.js API-route compile and a persistent
   * 500 after HMR rebuilds.
   */
  get requireCache(): Record<string, unknown> {
    if (this.requireCacheProxy) return this.requireCacheProxy;
    const wrapperFor = (key: string): { exports: unknown } => {
      let w = this.requireCacheWrappers.get(key);
      if (!w) {
        const cache = this.moduleCache;
        w = {
          id: key,
          filename: key,
          loaded: true,
          children: [] as unknown[],
          parent: null as unknown,
          paths: [] as string[],
          get exports(): unknown { return cache.get(key); },
          set exports(v: unknown) { cache.set(key, v); },
        } as unknown as { exports: unknown };
        this.requireCacheWrappers.set(key, w);
      }
      return w;
    };
    this.requireCacheProxy = new Proxy(Object.create(null) as Record<string, unknown>, {
      get: (_t, key) =>
        (typeof key === 'string' && this.moduleCache.has(key)) ? wrapperFor(key) : undefined,
      has: (_t, key) => typeof key === 'string' && this.moduleCache.has(key),
      deleteProperty: (_t, key) => {
        if (typeof key === 'string') {
          /*
           * P32b: MATERIALIZE the wrapper's exports before deleting.
           *
           * Node's require.cache entries are stable Module objects — after
           * `delete require.cache[k]`, a previously-saved reference still
           * holds its .exports. Ours were live views (an exports GETTER
           * reading moduleCache at access time), so stealthy-require's
           * snapshot→wipe→re-seed dance — which request-promise uses to give
           * `request` a fresh copy while KEEPING the shared tough-cookie —
           * read its saved wrapper AFTER the wipe and seeded `undefined`:
           * `require('tough-cookie')` then returned undefined inside
           * request/lib/cookies.js and every request-promise dependent
           * (geartrack, corpus) died on `tough.Cookie`.
           */
          const w = this.requireCacheWrappers.get(key) as { exports?: unknown } | undefined;
          if (w) {
            const v = this.moduleCache.get(key);
            Object.defineProperty(w, 'exports', { value: v, writable: true, configurable: true, enumerable: true });
          }
          this.moduleCache.delete(key);
          this.moduleObjects.delete(key);
          this.requireCacheWrappers.delete(key);
        }
        return true;
      },
      set: (_t, key, value) => {
        if (typeof key === 'string') {
          const asModule = value as { exports?: unknown } | null;
          this.moduleCache.set(
            key,
            (asModule && typeof asModule === 'object' && 'exports' in asModule)
              ? asModule.exports
              : value,
          );
          this.requireCacheWrappers.delete(key);
        }
        return true;
      },
      ownKeys: () => Array.from(this.moduleCache.keys()),
      getOwnPropertyDescriptor: (_t, key) =>
        (typeof key === 'string' && this.moduleCache.has(key))
          ? { configurable: true, enumerable: true, writable: true, value: wrapperFor(key) }
          : undefined,
    });
    return this.requireCacheProxy;
  }
  private builtins: Record<string, unknown>;
  private activeHandles = new Set<object>();
  private guestMessageChannel: typeof globalThis.MessageChannel | null = null;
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

  /**
   * Depth of in-flight require() module-body evaluations. >0 means we
   * are currently evaluating a module loaded via require() (not the
   * top-level `node -e`/script body). Read by process-object.ts's
   * exit() to decide whether process.exit(N) during a require should
   * halt only that module body (CLI entrypoint parsing OUR probe argv)
   * instead of tearing down the whole runtime.
   */
  requireDepth = 0;

  /**
   * PG-2 flag: flipped to true inside disposeBuiltins so any port
   * handler closure that survives runtime tear-down (because we no
   * longer close listening servers on error-exit) can detect "owning
   * runtime is gone" and return 503 immediately instead of hanging
   * dispatch on torn-down state.
   */
  private disposed = false;
  isDisposed(): boolean { return this.disposed; }

  /** HandleTracker.getBridge — returns the per-container bridge the
   *  WorkerManager threaded into ExecOptions (or undefined, in which
   *  case the http builtin falls back to the realm singleton). */
  getBridge(): import('./builtins/http.js').NetworkBridge | undefined {
    return this.options.bridge;
  }

  /**
   * PG-2: report whether any active handle is a Server-class object
   * (http.Server / net.Server). The unhandled-rejection handler uses
   * this to decide whether to forceExit. Matching Node's behaviour:
   * unhandled rejections do NOT kill the process if there's pending
   * async work (a listening server qualifies).
   */
  hasLiveServers(): boolean {
    const names: string[] = [];
    for (const h of this.activeHandles) {
      const ctor = (h as { constructor?: { name?: string } }).constructor?.name ?? '?';
      const kind = (h as { __kind?: string }).__kind;
      names.push(kind ? `${kind}:${ctor}` : ctor);
      if (isListeningServer(h)) return true;
    }
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1') {
      try { proc.stderr?.write(`[wc-listen] hasLiveServers=false handles=[${names.join(',')}]\n`); } catch { /* ignore */ }
    }
    return false;
  }

  /** The `process` object exposed to scripts. */
  readonly processObj: Record<string, unknown>;

  constructor(rpc: KernelRpc, options: ExecOptions) {
    // Node host: what this constructor puts on globalThis is the guest's,
    // not the host's (host-realm.ts).
    const globalCapture = beginGlobalCapture();
    this.rpc = rpc;
    this.options = options;
    this.builtins = createBuiltins(rpc, this);
    if (options.thread) {
      const wt = this.builtins['worker_threads'] as Record<string, unknown>;
      wt.isMainThread = false;
      wt.parentPort = options.thread.parentPort;
      wt.workerData = options.thread.workerData;
      wt.threadId = options.thread.threadId;
      options.thread.onHandles?.({ add: (h) => this.addHandle(h), remove: (h) => this.removeHandle(h) });
    }

    // Register the file-hook so worker_threads `new Worker(filename)`
    // can drive the source through this runtime's module pipeline,
    // sharing the VFS view and swapping in the worker-side
    // parentPort/workerData while the synchronous module body runs.
    // See worker/worker-file-hook.ts.
    registerWorkerFileHook(createWorkerFileHook({
      readSource: (path) => this.rpc.fsReadFileUtf8(path),
      workerThreadsBuiltin: this.builtins['worker_threads'] as Record<string, unknown>,
      // A worker file is a module like any other: it gets the same
      // preparation require() gives one (ESM rewrite and, above all, the
      // top-level-await wrap). Skipping it compiled a worker that awaits at
      // module scope as a plain function, which throws "await is only valid
      // in async functions" -- rolldown 1.5's wasi-worker.mjs, so no vite 8
      // build could start its worker pool.
      evalAsModule: (src, filename, dirname) => {
        const result = this.evalModule(prepareModuleSource(src).source, filename, dirname);
        const asyncResult = (result as Record<string, unknown> | null)?.__asyncResult;
        // Pinned exactly as require() pins it (see loadModule).
        if (asyncResult && typeof (asyncResult as Promise<unknown>).then === 'function') {
          const handle = { __kind: 'tlaResult', path: filename };
          this.addHandle(handle);
          (asyncResult as Promise<unknown>).then(
            () => this.removeHandle(handle),
            () => this.removeHandle(handle),
          );
        }
        return result;
      },
      applyPatches: (filePath, src) => applyPackagePatches(filePath, src),
    }));

    // Phase 6: register a real OS-thread spawner if the host can
    // provide one. Browser is preferred (this is the production path);
    // Node fallback exists so the Phase 6 contract is gate-testable
    // under vitest. Both back-ends produce real OS threads with
    // working cross-thread Atomics — they only differ in how the
    // worker realm is constructed.
    //
    // DEFAULT-ON: this used to be `WC_REAL_THREADS=1` opt-in. As of
    // the Phase 6 completion gate (see docs/ROADMAP.md R10), the
    // real-thread spawner registers unconditionally whenever a back-
    // end is available. `WC_REAL_THREADS=0` (or "false" / "off") is
    // the explicit opt-OUT for hosts that need to force cooperative
    // (headerless browser deploys without COOP/COEP, or specific
    // tests that exercise the cooperative-fallback path).
    // File-mode Workers on real threads (worker/real-file-workers.md).
    // Per runtime, like the file hook above: the thread's kernel calls and
    // stdio are served by THIS runtime. Which workers: realFileWorkerWanted.
    if (!options.thread && !realThreadsExplicitlyDisabled()) {
      registerRealFileWorkerSpawner(createBrowserFileWorkerSpawner({
        rpc: this.rpc,
        stdout: (t) => this.writeStdout(t),
        stderr: (t) => this.writeStderr(t),
      }), (path) => this.rpc.fsReadFileUtf8(path));
    }

    if (!NodeRuntime.realSpawnerRegistered) {
      if (!realThreadsExplicitlyDisabled()) {
        const spawner = createBrowserRealWorkerSpawner() ?? createNodeRealWorkerSpawner();
        if (spawner) registerRealWorkerSpawner(spawner);
      }
      // Mark as registered (or attempted) so we don't pay the
      // capability-detection cost on every NodeRuntime construction.
      // Sticking with the first answer is correct: the host's
      // crossOriginIsolated state doesn't change after document load.
      NodeRuntime.realSpawnerRegistered = true;
    }

    // Expose builtins on globalThis so import-map blob URLs can access them.
    (globalThis as Record<string, unknown>).__wc_builtins = this.builtins;

    // Provide a global `require` so that ESM bundles with CJS factory wrappers
    // (e.g. esbuild/Bun `gt()` shim: `typeof require<"u"?require:...`) can
    // resolve Node.js builtins. Without this, `gt("stream")` throws
    // "Dynamic require not supported" or returns undefined in native ESM context.
    const builtinsRef = this.builtins;
    const wcGlobalRequire = function wcRequire(id: string) {
      const clean = id.startsWith('node:') ? id.slice(5) : id;
      if (builtinsRef[clean]) return builtinsRef[clean];
      // Check npm externals exposed via __wc_require
      const wcReq = (globalThis as Record<string, unknown>).__wc_require as ((id: string) => unknown) | undefined;
      if (wcReq) {
        try { return wcReq(id); } catch {}
      }
      // P23a diagnostic (remove with the nuxt cell): a RELATIVE specifier
      // arriving here can never resolve — this shim has no base directory.
      // Name the site so "Cannot find module '../x'" stops being ambiguous
      // across three throw sites.
      if (id.includes('routes/renderer')) { try { (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process?.stderr?.write(`[wc-resolve] MISS site=global-shim id=${id} (no base dir)\n`); } catch { /* isolated */ } }
      throw moduleNotFound(id);
    } as ((id: string) => unknown) & { addon?: (...args: unknown[]) => unknown };
    // Mirror the per-module `require.addon` stub on the realm-wide
    // require shim so bare-* style `module.exports = require.addon()`
    // still resolves when invoked through the globalThis.require fallback
    // (e.g. esbuild bundles that emit `typeof require<"u"?require:...`).
    wcGlobalRequire.addon = createBareAddonStub;
    (globalThis as Record<string, unknown>).require = wcGlobalRequire;

    // Expose the real `module.createRequire` on globalThis so that
    // esbuild-bundled guest code (which gets its `node:module` from the
    // string-template stub in builtins/esbuild-stub.ts) can delegate to
    // our actual implementation. Without this, Vite's pre-bundled
    // plugins (e.g. @vitejs/plugin-vue) end up with a `_require` that
    // throws "require not available in browser" — which silently breaks
    // their tryRequire('vue/compiler-sfc') resolution.
    const moduleBuiltin = builtinsRef['module'] as { createRequire?: (url: string | URL) => unknown } | undefined;
    if (moduleBuiltin?.createRequire) {
      (globalThis as Record<string, unknown>).__wc_node_createRequire = moduleBuiltin.createRequire;
    }

    // Mark this runtime as the realm's current target for the
    // realm-wide unhandled-rejection handler installed below. Each
    // construction overwrites the pointer so the latest live runtime
    // owns rejections.
    const runtime = this;
    (globalThis as { __wc_current_runtime?: NodeRuntime }).__wc_current_runtime = this;
    installUnhandledRejectionHandler();

    // Expose package-patches so fs.readFileSync (used by Vite's SSR
    // module-runner) can apply them too. require's prepareModuleSource
    // pre-patch + this fs-layer pre-patch are both needed because
    // Vite reads source files via fs.promises.readFile, bypassing
    // runtime.require's patch integration.
    (globalThis as { __wc_apply_package_patches?: (path: string, src: string) => string }).__wc_apply_package_patches = applyPackagePatches;

    // PG-3 framework-200s L8s: define Vite SSR build-time globals on
    // globalThis at runtime construction time. Vite's
    // ESModulesEvaluator.runInlinedModule path (used for SSR module
    // eval) reads source files raw — BEFORE Vite's transform applies
    // — and runs them in an AsyncFunction whose `[[GlobalObject]]`
    // sees globalThis. Without these defines, identifiers like
    // `__SVELTEKIT_PATHS_BASE__` throw ReferenceError at line 1 of
    // SvelteKit's @sveltejs/kit/src/runtime/app/paths/internal/server.js.
    // Captured trace (/tmp/pg-sveltekit-fail.json bodyHead):
    //   ReferenceError: __SVELTEKIT_PATHS_BASE__ is not defined
    //   at /home/project/node_modules/@sveltejs/kit/src/runtime/app/paths/internal/server.js:1:19
    // Frameworks that benefit: SvelteKit (primary), and any Vite-based
    // SSR framework using `config.define` for build-time substitutions
    // (Astro / Qwik / Remix also use Vite's define mechanism for their
    // own build-time globals — values default to safe SSR equivalents).
    const gg = globalThis as Record<string, unknown>;
    const ssrDefines: Record<string, unknown> = {
      // SvelteKit
      __SVELTEKIT_PATHS_BASE__: '',
      __SVELTEKIT_PATHS_ASSETS__: '',
      __SVELTEKIT_PATHS_RELATIVE__: true,
      __SVELTEKIT_APP_DIR__: '_app',
      __SVELTEKIT_DEV__: true,
      __SVELTEKIT_ADAPTER_NAME__: '',
      __SVELTEKIT_EMBEDDED__: false,
      // Vite common
      __DEV__: true,
      __PROD__: false,
      __SSR__: true,
      __VITE_IS_MODERN__: true,
    };
    for (const [name, value] of Object.entries(ssrDefines)) {
      if (gg[name] === undefined) gg[name] = value;
    }

    // Minimal DOM global stubs — many npm packages (47+ in mega-matrix)
    // do `typeof window !== 'undefined'` or access `document.createElement`
    // at module load time. These stubs prevent ReferenceError crashes
    // without pretending to be a real browser.
    // Attach DOM-style helpers onto globalThis so window=globalThis preserves
    // both `this === globalThis` builtins identity and exposes the helpers
    // browser-targeting code expects. A Proxy on globalThis breaks identity
    // checks in URL/Headers/AbortController and was rolled back.
    const gThis = globalThis as Record<string, unknown>;
    const noopVoid = () => undefined;
    if (typeof gThis.addEventListener !== 'function') gThis.addEventListener = noopVoid;
    if (typeof gThis.removeEventListener !== 'function') gThis.removeEventListener = noopVoid;
    if (typeof gThis.dispatchEvent !== 'function') gThis.dispatchEvent = () => true;
    if (typeof gThis.matchMedia !== 'function') gThis.matchMedia = () => ({ matches: false, media: '', addEventListener: noopVoid, removeEventListener: noopVoid, addListener: noopVoid, removeListener: noopVoid, dispatchEvent: () => false, onchange: null });
    if (typeof gThis.requestAnimationFrame !== 'function') gThis.requestAnimationFrame = (cb: (t: number) => void) => Number(setTimeout(() => cb(performance.now()), 16));
    if (typeof gThis.cancelAnimationFrame !== 'function') gThis.cancelAnimationFrame = (id: number) => clearTimeout(id);
    if (typeof gThis.getComputedStyle !== 'function') gThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
    if (typeof gThis.location === 'undefined') {
      gThis.location = { href: 'about:blank', origin: 'null', protocol: 'about:', host: '', hostname: '', port: '', pathname: 'blank', search: '', hash: '' };
    }
    if (typeof globalThis.window === 'undefined') {
      // Keep window === globalThis: many packages do
      //   if (typeof window !== 'undefined') {…}
      // and rely on `this === window === globalThis` identity.
      gThis.window = globalThis;
    }
    if (typeof globalThis.self === 'undefined') {
      gThis.self = globalThis;
    }
    if (typeof globalThis.navigator === 'undefined') {
      gThis.navigator = { userAgent: 'webcontainer', platform: 'linux', language: 'en-US', languages: ['en-US'], onLine: true, hardwareConcurrency: 4 };
    }
    if (typeof gThis.screen === 'undefined') {
      // window.screen — chart/responsive libs read screen.width at load
      // ("screen is not defined"). Inert fixed-size viewport.
      gThis.screen = { width: 1920, height: 1080, availWidth: 1920, availHeight: 1080, colorDepth: 24, pixelDepth: 24, orientation: { type: 'landscape-primary', angle: 0 } };
    }
    // localStorage: undefined in Node, but in an opaque-origin (isolated
    // sandbox) realm the getter THROWS SecurityError on access — so even
    // `typeof gThis.localStorage` throws. Probe defensively and install a
    // stub via defineProperty (plain assignment no-ops on Window's
    // read-only accessor).
    let needsStorageStub: boolean;
    try {
      needsStorageStub = typeof gThis.localStorage === 'undefined' || gThis.localStorage === null;
    } catch {
      needsStorageStub = true;
    }
    if (needsStorageStub) {
      const createStorageStub = () => {
        const data = new Map<string, string>();
        return {
          getItem: (k: string) => data.get(k) ?? null,
          setItem: (k: string, v: unknown) => { data.set(k, String(v)); },
          removeItem: (k: string) => { data.delete(k); },
          clear: () => { data.clear(); },
          key: (i: number) => Array.from(data.keys())[i] ?? null,
          get length() { return data.size; },
        };
      };
      const defineStorage = (name: string) => {
        const stub = createStorageStub();
        try {
          gThis[name] = stub;
          let ok = false;
          try { ok = gThis[name] === stub; } catch { ok = false; }
          if (!ok) Object.defineProperty(globalThis, name, { value: stub, configurable: true, writable: true });
        } catch {
          try { Object.defineProperty(globalThis, name, { value: stub, configurable: true, writable: true }); } catch { /* opaque realm forbids it; guest code touching storage will still throw */ }
        }
      };
      defineStorage('localStorage');
      defineStorage('sessionStorage');
    }
    if (typeof globalThis.document === 'undefined') {
      const noop = () => undefined;
      // v7 mega-matrix surfaced 472 failures from null-document
      // chains (setAttribute/style/setting 'type'). Return a chainable
      // stub so common DOM-fluent patterns don't crash on load.
      const makeStyle = (): Record<string, unknown> => {
        const style: Record<string, unknown> = {};
        // CSSOM surface: setProperty/getPropertyValue/removeProperty/item/length
        // live on the same object that carries string-keyed properties, so both
        // `el.style.setProperty('color','red')` and `el.style.color='red'` work.
        // Camel/kebab tracked verbatim — callers read back whatever key they set.
        const reserved = new Set(['setProperty', 'getPropertyValue', 'removeProperty', 'item', 'length', 'cssText']);
        Object.defineProperty(style, 'setProperty', { value: (p: string, v: unknown) => { style[p] = String(v); }, enumerable: false });
        Object.defineProperty(style, 'getPropertyValue', { value: (p: string) => String(style[p] ?? ''), enumerable: false });
        Object.defineProperty(style, 'removeProperty', { value: (p: string) => { const prev = String(style[p] ?? ''); delete style[p]; return prev; }, enumerable: false });
        Object.defineProperty(style, 'item', { value: (i: number) => Object.keys(style).filter((k) => !reserved.has(k))[i] ?? '', enumerable: false });
        Object.defineProperty(style, 'length', { get: () => Object.keys(style).filter((k) => !reserved.has(k)).length, enumerable: false });
        return style;
      };
      const makeElem = (tag = 'div') => {
        const el: Record<string, unknown> = {
          tagName: tag.toUpperCase(),
          nodeType: 1,
          nodeName: tag.toUpperCase(),
          style: makeStyle(),
          dataset: {},
          classList: { add: noop, remove: noop, toggle: noop, contains: () => false, replace: noop, item: noop, length: 0 },
          attributes: [],
          children: [],
          childNodes: [],
          parentNode: null,
          ownerDocument: undefined,
          setAttribute: noop, getAttribute: () => null, removeAttribute: noop, hasAttribute: () => false,
          setAttributeNS: noop, getAttributeNS: () => null, removeAttributeNS: noop,
          appendChild: (c: unknown) => c, removeChild: (c: unknown) => c, insertBefore: (c: unknown) => c,
          replaceChild: (c: unknown) => c, cloneNode: () => makeElem(tag),
          // Modern ChildNode/ParentNode manipulators — style-loader/insert-css
          // and polyfills call head.prepend(styleEl) / el.append(...); spec
          // returns void, so a noop is the correct inert behaviour.
          prepend: noop, append: noop, before: noop, after: noop,
          remove: noop, replaceWith: noop, replaceChildren: noop,
          insertAdjacentElement: (_pos: unknown, c: unknown) => c, insertAdjacentHTML: noop, insertAdjacentText: noop,
          getRootNode: () => undefined, contains: () => false, normalize: noop,
          addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true,
          getElementsByTagName: () => [], getElementsByClassName: () => [],
          querySelector: () => null, querySelectorAll: () => [],
          focus: noop, blur: noop, click: noop,
          getBoundingClientRect: () => ({ x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }),
          innerHTML: '', outerHTML: '', textContent: '', innerText: '',
          src: '', href: '', value: '', type: '', id: '', className: '',
          // HTMLAnchorElement / URLUtils components. axios isURLSameOrigin
          // (document.createElement('a') -> urlParsingNode.pathname.charAt(0))
          // and AngularJS urlResolve (hostname.indexOf(':'),
          // pathname.charAt(0)) read these off a freshly-created <a>. Default
          // to '' so .charAt/.indexOf/.replace never hit undefined; the
          // setAttribute('href', ...) override below reparses real values.
          protocol: '', host: '', hostname: '', port: '', pathname: '', search: '', hash: '', origin: '',
        };
        el.firstChild = null; el.lastChild = null; el.nextSibling = null; el.previousSibling = null;
        // Make <a> behave like a real anchor: setAttribute('href', ...)
        // reparses into the URLUtils components so axios/AngularJS
        // same-origin logic computes sane values instead of just not
        // throwing. References `el` lazily at call time (no TDZ).
        el.setAttribute = (name: string, value: unknown): void => {
          (el as Record<string, unknown>)[name] = value;
          if (name === 'href') {
            el.href = String(value);
            try {
              const u = new URL(String(value), 'http://localhost/');
              el.protocol = u.protocol; el.host = u.host; el.hostname = u.hostname;
              el.port = u.port; el.pathname = u.pathname; el.search = u.search;
              el.hash = u.hash; el.origin = u.origin; el.href = u.href;
            } catch { /* keep '' string defaults */ }
          }
        };
        return el;
      };
      const docHead = makeElem('head'); const docBody = makeElem('body');
      const docElem = makeElem('html'); docElem.style = makeStyle();
      // style-loader/insert-css resolve their mount point via
      // `document.querySelector(insert || 'head')` and throw
      // "Couldn't find a style target" when it returns null (14 mega-matrix
      // failures). Resolve the head/body/html singletons (and their #/. forms)
      // to the real stub elements so the style node has somewhere to append;
      // everything else still returns null/[] as before (blast radius = these
      // three tags only).
      const matchSingleton = (sel: unknown): Record<string, unknown> | null => {
        const s = String(sel ?? '').trim().toLowerCase().replace(/^[#.]/, '');
        if (s === 'head') return docHead;
        if (s === 'body') return docBody;
        if (s === 'html' || s === ':root' || s === 'documentelement') return docElem;
        return null;
      };
      (globalThis as Record<string, unknown>).document = {
        createElement: (tag: string) => makeElem(tag),
        createElementNS: (_ns: string, tag: string) => makeElem(tag),
        createTextNode: (text: string) => ({ nodeType: 3, textContent: text, data: text }),
        createComment: (text: string) => ({ nodeType: 8, textContent: text, data: text }),
        // lit-html's template prep walks the document with a TreeWalker
        // (document.createTreeWalker(...).nextNode()). Return an inert
        // walker so the require-time module init doesn't throw.
        createTreeWalker: () => ({ nextNode: () => null, currentNode: null }),
        createDocumentFragment: () => makeElem('#document-fragment'),
        createEvent: () => ({ initEvent: noop, initCustomEvent: noop, type: '', preventDefault: noop, stopPropagation: noop }),
        getElementById: () => null,
        getElementsByTagName: (t: string) => { const m = matchSingleton(t); return m ? [m] : []; },
        getElementsByClassName: () => [],
        getElementsByName: () => [],
        querySelector: (s: string) => matchSingleton(s), querySelectorAll: (s: string) => { const m = matchSingleton(s); return m ? [m] : []; },
        addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true,
        head: docHead, body: docBody, documentElement: docElem,
        readyState: 'complete', visibilityState: 'visible', hidden: false,
        URL: 'about:blank', location: { href: 'about:blank', origin: 'null', protocol: 'about:', host: '', pathname: 'blank', search: '', hash: '' },
        // tsup's CJS shim does `new URL(\"main.js\", document.baseURI)` —
        // without baseURI it's `new URL('main.js', undefined)` → TypeError:
        // Invalid URL. babel-dead-code-elimination is the canary; expect
        // the same path in any tsup-bundled CJS that ships an inlined
        // `import.meta.url` polyfill. wc:/// matches the kernel virtual-fs
        // scheme used elsewhere for cwd-projection.
        baseURI: 'wc:///home/project/',
        // Bundlers feature-detect `'currentScript' in document` and call
        // .src on it; null is the spec value when no script is executing.
        currentScript: null,
        cookie: '',
        title: '',
        defaultView: globalThis,
        // DOMImplementation — @azure/core-xml's browser entry calls
        // `document.implementation.createDocument(...)` at top-level.
        // Return an empty document stub so the require() finishes;
        // the package doesn't actually parse anything until a real
        // network call lands.
        implementation: {
          createDocument: (_ns: unknown, _qname: unknown, _doctype: unknown) => makeElem('#document'),
          createHTMLDocument: (_title: unknown) => makeElem('#document'),
          createDocumentType: () => ({ name: '', publicId: '', systemId: '' }),
          hasFeature: () => true,
        },
      };
    }
    if (typeof globalThis.HTMLElement === 'undefined') {
      (globalThis as Record<string, unknown>).HTMLElement = class HTMLElement {};
    }
    if (typeof (globalThis as Record<string, unknown>).Element === 'undefined') {
      (globalThis as Record<string, unknown>).Element = class Element {};
    }
    if (typeof (globalThis as Record<string, unknown>).Node === 'undefined') {
      (globalThis as Record<string, unknown>).Node = class Node {};
    }
    if (typeof (globalThis as Record<string, unknown>).Event === 'undefined') {
      (globalThis as Record<string, unknown>).Event = class Event {
        type: string;
        constructor(type: string) { this.type = type; }
      };
    }
    if (typeof (globalThis as Record<string, unknown>).CustomEvent === 'undefined') {
      (globalThis as Record<string, unknown>).CustomEvent = class CustomEvent {
        type: string; detail: unknown;
        constructor(type: string, init?: { detail?: unknown }) { this.type = type; this.detail = init?.detail; }
      };
    }
    // Additional DOM/Web-API class globals — same inert-stub pattern as
    // HTMLElement/Element/Node above. Packages that subclass or feature-detect
    // these at module load (web-component bases, chart libs, observer users)
    // crash with "<X> is not defined". Counts from the v17 8k run surfaced by
    // the customElements/style-target fixes: Image 4, HTMLInputElement /
    // HTMLAnchorElement 3 each, CSSStyleSheet / CharacterData / ResizeObserver /
    // IntersectionObserver 2 each, MutationObserver 1.
    const defineGlobalClass = (name: string, ctor: unknown): void => {
      if (typeof (globalThis as Record<string, unknown>)[name] === 'undefined') {
        (globalThis as Record<string, unknown>)[name] = ctor;
      }
    };
    defineGlobalClass('HTMLInputElement', class HTMLInputElement {});
    defineGlobalClass('HTMLAnchorElement', class HTMLAnchorElement {});
    defineGlobalClass('HTMLImageElement', class HTMLImageElement {});
    defineGlobalClass('HTMLCanvasElement', class HTMLCanvasElement {});
    defineGlobalClass('HTMLDivElement', class HTMLDivElement {});
    defineGlobalClass('HTMLButtonElement', class HTMLButtonElement {});
    defineGlobalClass('CharacterData', class CharacterData {});
    defineGlobalClass('ShadowRoot', class ShadowRoot {});
    // Document / node-interface constructors (capital-D) — distinct from the
    // `document` instance stubbed above. Polyfills & web-component bases do
    // `extends Document` / `x instanceof DocumentType` at load and crashed with
    // "Document is not defined" (~11 in v17, surfaced by fixes 1-3).
    defineGlobalClass('Document', class Document {});
    defineGlobalClass('HTMLDocument', class HTMLDocument {});
    defineGlobalClass('DocumentType', class DocumentType {});
    defineGlobalClass('DocumentFragment', class DocumentFragment {});
    defineGlobalClass('Text', class Text {});
    defineGlobalClass('Comment', class Comment {});
    defineGlobalClass('DOMTokenList', class DOMTokenList {});
    defineGlobalClass('NodeList', class NodeList {});
    defineGlobalClass('HTMLCollection', class HTMLCollection {});
    defineGlobalClass('CSSStyleSheet', class CSSStyleSheet {
      cssRules: unknown[] = [];
      insertRule(): number { return 0; }
      deleteRule(): void { /* noop */ }
      replaceSync(): void { /* noop */ }
      replace(): Promise<unknown> { return Promise.resolve(this); }
    });
    // `new Image(w, h)` — HTMLImageElement constructor alias; inert, never loads.
    defineGlobalClass('Image', class Image {
      src = ''; width = 0; height = 0; complete = false;
      onload: unknown = null; onerror: unknown = null;
      setAttribute(): void { /* noop */ }
      addEventListener(): void { /* noop */ }
      removeEventListener(): void { /* noop */ }
    });
    // Observers — observe/unobserve/disconnect no-ops; callbacks never fire in
    // a no-DOM runtime, which is the correct "nothing changed" behaviour.
    defineGlobalClass('ResizeObserver', class ResizeObserver {
      observe(): void { /* noop */ } unobserve(): void { /* noop */ }
      disconnect(): void { /* noop */ } takeRecords(): unknown[] { return []; }
    });
    defineGlobalClass('IntersectionObserver', class IntersectionObserver {
      readonly root = null; readonly rootMargin = ''; readonly thresholds: number[] = [];
      observe(): void { /* noop */ } unobserve(): void { /* noop */ }
      disconnect(): void { /* noop */ } takeRecords(): unknown[] { return []; }
    });
    defineGlobalClass('MutationObserver', class MutationObserver {
      observe(): void { /* noop */ } disconnect(): void { /* noop */ }
      takeRecords(): unknown[] { return []; }
    });
    // Long-tail HTMLElement subclasses — all inert. Packages subclass or
    // feature-detect specific element interfaces at load (HTMLTextAreaElement
    // recurred 3x after the fixes above). Named via a computed key so
    // ctor.name is correct for code that reads it. Enumerated as a set to stop
    // one-at-a-time whack-a-mole across future runs.
    // NB: HTMLTemplateElement is deliberately EXCLUDED. Merely defining it flips
    // React-DOM / @storybook/components onto their `<template>`-based HTML path,
    // which then reads `document.createElement('template').content` — a
    // DocumentFragment our element stub doesn't carry — and crashes at load
    // (regressed storybook-dark-mode + storybook-design-token, bisected). It was
    // never trace-surfaced as needed, so omitting it reverts that one global to
    // its pre-stub (undefined) state — zero regression risk vs baseline.
    for (const name of [
      'HTMLTextAreaElement', 'HTMLSelectElement', 'HTMLOptionElement', 'HTMLFormElement',
      'HTMLLabelElement', 'HTMLSpanElement', 'HTMLParagraphElement', 'HTMLHeadingElement',
      'HTMLUListElement', 'HTMLOListElement', 'HTMLLIElement', 'HTMLTableElement',
      'HTMLTableRowElement', 'HTMLTableCellElement', 'HTMLTableSectionElement',
      'HTMLScriptElement', 'HTMLStyleElement', 'HTMLLinkElement', 'HTMLMetaElement',
      'HTMLIFrameElement', 'HTMLMediaElement', 'HTMLVideoElement', 'HTMLAudioElement',
      'HTMLSourceElement', 'HTMLPictureElement', 'HTMLSlotElement',
      'HTMLFieldSetElement', 'HTMLLegendElement', 'HTMLDataListElement', 'HTMLOutputElement',
      'HTMLProgressElement', 'HTMLMeterElement', 'HTMLPreElement', 'HTMLBRElement',
      'HTMLHRElement', 'HTMLUnknownElement', 'HTMLOptGroupElement', 'HTMLObjectElement',
      'SVGElement', 'SVGSVGElement',
    ]) {
      defineGlobalClass(name, ({ [name]: class {} } as Record<string, unknown>)[name]);
    }
    // Web Components registry — packages that define custom elements at module
    // load (lit, stencil output, @webcomponents/*) touch `customElements.define`
    // and crash with "customElements is not defined" (11 mega-matrix failures).
    // An inert registry lets define/get/whenDefined resolve without a real DOM.
    if (typeof (globalThis as Record<string, unknown>).customElements === 'undefined') {
      const ceRegistry = new Map<string, unknown>();
      (globalThis as Record<string, unknown>).customElements = {
        define: (name: string, ctor: unknown) => { ceRegistry.set(String(name), ctor); },
        get: (name: string) => ceRegistry.get(String(name)),
        getName: (ctor: unknown) => { for (const [n, c] of ceRegistry) if (c === ctor) return n; return null; },
        whenDefined: () => Promise.resolve(),
        upgrade: () => undefined,
      };
    }
    // A WORKING XMLHttpRequest, not a stub. The previous no-op class let
    // modules that touch XHR at import time load, but any library that
    // actually sent a request through it hung forever with no error — worse
    // than XHR being absent, since a feature-detecting client would have
    // fallen back to fetch. axios's default adapter order is
    // ["xhr", "http", "fetch"], so it picked the stub and never settled.
    // WcXMLHttpRequest runs over global fetch and therefore over the P4a
    // outbound relay.
    // Installed unconditionally, unlike the DOM stubs above which only fill a
    // gap. A browser Worker DOES ship a native XMLHttpRequest, and that one
    // makes the request from the guest's own (opaque) origin — the exact call
    // the relay exists to perform on the guest's behalf. Leaving native XHR in
    // place would mean fetch honours the relay and XHR quietly does not.
    (globalThis as Record<string, unknown>).XMLHttpRequest = WcXMLHttpRequest;
    // DOMParser — @azure/core-xml's browser entry top-level-news this.
    // Return a stub doc whose surface is enough for "parse, look for
    // an element by tagName, read textContent". Anything beyond that
    // returns null/empty just like our other DOM stubs.
    if (typeof (globalThis as Record<string, unknown>).DOMParser === 'undefined') {
      (globalThis as Record<string, unknown>).DOMParser = class DOMParser {
        parseFromString(input: string, _mime: string): unknown {
          const docEl = {
            tagName: '#document', nodeName: '#document', nodeType: 9,
            textContent: input, innerHTML: input, outerHTML: input,
            childNodes: [], children: [],
            firstChild: null, lastChild: null,
            getElementsByTagName: (_: string) => [],
            getElementsByTagNameNS: (_n: string, _t: string) => [],
            querySelector: (_: string) => null,
            querySelectorAll: (_: string) => [],
            getElementById: (_: string) => null,
            documentElement: null as unknown,
          };
          docEl.documentElement = docEl;
          return docEl;
        }
      };
    }
    // XMLSerializer — pairs with DOMParser; same packages reach for it
    // to round-trip back to a string. Minimal toString implementation.
    if (typeof (globalThis as Record<string, unknown>).XMLSerializer === 'undefined') {
      (globalThis as Record<string, unknown>).XMLSerializer = class XMLSerializer {
        serializeToString(node: unknown): string {
          const n = node as { outerHTML?: string; textContent?: string } | null;
          return n?.outerHTML ?? n?.textContent ?? '';
        }
      };
    }
    // Some packages (brotli, robotic.js) check `typeof Browser !== 'undefined'`
    // for environment detection. Add minimal stub that fails on use.
    if (typeof (globalThis as Record<string, unknown>).Browser === 'undefined') {
      (globalThis as Record<string, unknown>).Browser = undefined;
    }

    // P35: the DOM globals as the runtime provides them, before any guest
    // code runs. A name whose value has moved since is the guest's own.
    this.domScope.start();

    // PG-2 L8x: pre-create framework-expected directories at runtime
    // construction time. After L8u/L8v shipped, Nuxt's handler still
    // throws bare-ENOENT for /home/project/server (origin un-traced
    // after L8w's @napi-rs/wasm-runtime/dist/fs.js patch showed
    // NO-MATCH — the file isn't in nuxt's load path). Pre-creating
    // the dir as empty prevents ANY stat(server) from throwing ENOENT.
    // Captured trace motivating this (/tmp/pg2-nuxt-fail.json devLogTail):
    //   [wc-render] handler-invoke port=5173 id=697722 GET /
    //   ENOENT: no such file or directory, stat '/home/project/server'
    //   [runtime] process.exit(1) suppressed
    // Real-Node nuxt boots fine with the dir present (typical Nuxt
    // project has server/ for SSR routes); creating it empty matches
    // the no-server-routes case which real-Node nuxt handles.
    // Cross-framework benefit: other frameworks with similar
    // expected-but-optional dirs benefit from the same allowlist
    // (Astro: src/, Remix: app/, Next.js: pages/).
    // P12a/P12c: this workaround exists ONLY because of the error-shape defect
    // P12a fixed. Its own captured trace is
    //   ENOENT: no such file or directory, stat '/home/project/server'
    //   [runtime] process.exit(1) suppressed
    // i.e. nitro's scanner tolerates a missing dir with the standard
    // `catch (e) { if (e.code !== 'ENOENT') throw e }` guard, and our bare-string
    // throw defeated it — the same failure that killed `next start` (P11b).
    // With ENOENT now correctly shaped, the dirs should not need to exist.
    //
    // The cost of keeping it is not zero: these 16 Nuxt-convention directories
    // are created in EVERY project regardless of framework, so a Remix tree
    // gets phantom pages/, composables/, layouts/… and Vite's chokidar dutifully
    // watches all of them (observed: 20 watched dirs in a Remix fixture that
    // has 3).
    //
    // Set WC_L8X_PRECREATE=1 to restore the old behaviour while comparing.
    const l8xEnabled = (globalThis as { process?: { env?: Record<string, string | undefined> } })
      .process?.env?.WC_L8X_PRECREATE === '1';
    const preCreateDirs = !l8xEnabled ? [] : [
      '/home/project/server',
      '/home/project/server/api',
      '/home/project/server/middleware',
      '/home/project/server/plugins',
      '/home/project/server/routes',
      '/home/project/server/utils',
      // PG-2 L8z: post-L8y devLogTail captured the next pinned ENOENT
      // within handler-invoke (after L8y let the handler run past
      // L8v idle-bailout):
      //   [wc-render] handler-invoke port=5173 id=702108 GET /
      //   ENOENT: no such file or directory, stat '/home/project/server/modules'
      //   [wc-render] handler-return port=5173 id=488732 status=503 after=501ms
      // Nuxt's nitro server-modules scanner stats /server/modules at
      // request time. Pre-creating it (and analogous nuxt-app dirs)
      // closes the next failure mode in the chain.
      '/home/project/server/modules',
      '/home/project/modules',
      '/home/project/composables',
      '/home/project/components',
      '/home/project/pages',
      '/home/project/layouts',
      '/home/project/middleware',
      '/home/project/plugins',
      '/home/project/public',
      '/home/project/assets',
    ];
    let l8xApplied = 0;
    for (const dir of preCreateDirs) {
      try {
        if (!rpc.fsExists(dir)) {
          rpc.fsMkdir(dir, true);
          l8xApplied++;
        }
      } catch { /* isolated — best-effort pre-create */ }
    }
    try {
      const status = l8xApplied > 0 ? `APPLIED count=${l8xApplied}` : 'NO-OP (all dirs existed)';
      const msg = `[wc-render] wc-patches L8x=${status} dirs=${preCreateDirs.length}`;
      if (this.options.env?.WC_DEBUG_RENDER === '1') {
        (gg as { process?: { stderr?: { write: (s: string) => void } } }).process?.stderr?.write?.(msg + '\n');
      }
      const log = (gg as { __wc_trace_log?: string[] }).__wc_trace_log;
      if (Array.isArray(log)) log.push(msg);
    } catch { /* isolated */ }

    // Bridge that AST-rewritten guest code (`globalThis.__wc_importESM`)
    // calls instead of native `import()`. See worker/import-esm-bridge.ts
    // for the URL-routing rules and error semantics.
    (globalThis as Record<string, unknown>).__wc_importESM = createImportEsm({
      // P30a: a dynamic-import promise is attributable to the module it will
      // resolve with; the tag turns a top-level `await import(...)` into a
      // wait-graph edge the cycle check can see.
      tagModulePromise: (p, exp) => {
        const id = exp && typeof exp === 'object' ? this.exportsToId.get(exp as object) : undefined;
        if (id) this.tlaPromiseToId.set(p, id);
      },
      require: (spec: string, fromDir: string) => runtime.require(spec, fromDir),
      addHandle: (h) => runtime.addHandle(h),
      removeHandle: (h) => runtime.removeHandle(h),
      builtins: runtime.builtins,
      defaultFromDir: () => runtime.options.cwd,
      prewarmWasm: (spec: string, dir: string) => runtime.prewarmWasmForSpecifier(spec, dir),
      // P33b: fires on EVERY dynamic import (self-dedupes) — the wasi-binding
      // sweep must not sit behind WASM_HINT; see import-esm-bridge.
      prewarmWasiBindings: () => runtime.sweepWasiOnce(),
    });

    // Build a Readable and wrap its `on` so the first 'data'/'readable'
    // subscription pins the runtime alive until stdin closes.
    this.stdin = new Readable({ read() { /* pushStdin() delivers */ } });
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
    // process.mainModule — deprecated in Node, still there, still read.
    try {
      Object.defineProperty(this.processObj, 'mainModule', {
        configurable: true, enumerable: true,
        get: () => this.mainModule,
        set: (value: unknown) => { Object.defineProperty(this.processObj, 'mainModule', { value, writable: true, configurable: true, enumerable: true }); },
      });
    } catch { /* a frozen or exotic process object keeps what it has */ }

    // Expose key globals for ESM modules loaded via native import().
    // console gets overridden so guest code reading globalThis.console
    // (Vite's logger does this) writes through our pipes instead of the
    // host's stdout/stderr — otherwise error messages are invisible to
    // the test harness.
    // In a realm shared with a Node.js host they are dispatchers that leave
    // the host's own globals alone (see host-realm.ts).
    this.guestGlobals = {
      process: this.processObj as object,
      Buffer: (this.builtins['buffer'] as Record<string, unknown>)?.Buffer,
      console: createConsoleObject(
        (data) => this.writeStdout(data),
        (data) => this.writeStderr(data)
      ),
    };
    installGuestGlobals(this.guestGlobals);
    // require('console') is that same console. It used to be whatever
    // `globalThis.console` was when the builtins were created — the HOST's.
    this.builtins['console'] = this.guestGlobals.console;
    completeConsole(this.guestGlobals.console as unknown as Record<string, unknown>);
    // Permanently tolerate WeakSet.add of a non-object. Real-world code
    // paths (Vite's logger, some instrumentation libraries) pass arbitrary
    // values; a strict WeakSet throws and that TypeError then masks the
    // real underlying error we're trying to surface. No-op on invalid
    // inputs matches what `Set.add` does for primitives anyway.
    //
    // Guarded so successive NodeRuntime constructions don't stack
    // wrappers (the previous version wrapped on EVERY construct,
    // chaining `patch1(patch2(patch3(original)))` — slow and a closure
    // leak of every prior `originalWsAdd`).
    const wsAdd = WeakSet.prototype.add as ((v: object) => WeakSet<object>) & { __wcPatched?: true };
    if (!wsAdd.__wcPatched) {
      const originalWsAdd = WeakSet.prototype.add;
      const patched = function (this: WeakSet<object>, v: object) {
        if (v === null || (typeof v !== 'object' && typeof v !== 'function')) {
          return this; // silently skip
        }
        return originalWsAdd.call(this, v);
      } as typeof WeakSet.prototype.add & { __wcPatched: true };
      patched.__wcPatched = true;
      WeakSet.prototype.add = patched;
    }

    // Update the builtins reference for the import map blobs
    if ((globalThis as Record<string, unknown>).__wc_builtins) {
      ((globalThis as Record<string, unknown>).__wc_builtins as Record<string, unknown>)['process'] = this.processObj;
    }
    adoptGuestGlobals(this.guestGlobals, globalCapture);
    // Baseline for what guest code itself adds while it runs.
    this.runGlobalCapture = beginGlobalCapture(false);
  }

  /** See adoptGuestGlobals: taken once the constructor's own globals are adopted. */
  runGlobalCapture: GlobalCapture | null = null;

  /**
   * Push data into process.stdin from outside the runtime. WorkerManager
   * calls this when terminal input arrives for a running node script.
   */
  pushStdin(data: string | Uint8Array): void {
    feed(this.stdin, data);
  }

  /** Close process.stdin (no more input will arrive). */
  endStdin(): void {
    feed(this.stdin, null);
  }

  /**
   * Emit a signal or arbitrary process event. Used for SIGINT/SIGTERM
   * and for process.on('exit', ...) callbacks.
   *
   * Matches Node's "default action" semantics for the terminating
   * signals: when no listener is registered, the process exits.
   * Listener-registered signals never trigger the default action —
   * that's the override contract real Node honors too (otherwise
   * SIGUSR1 / SIGUSR2 handlers couldn't be used for live debugging).
   *
   * The exit code follows the POSIX convention `128 + signo`:
   *   SIGHUP=1, SIGINT=2, SIGQUIT=3, SIGTERM=15 → 129, 130, 131, 143.
   */
  emitProcessEvent(event: string, ...args: unknown[]): void {
    const listenerCount = this.processEvents.listenerCount(event);
    this.processEvents.emit(event, ...args);
    if (listenerCount === 0 && TERMINATING_SIGNAL_EXIT_CODES[event] !== undefined) {
      this.forceExit(TERMINATING_SIGNAL_EXIT_CODES[event]);
    }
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
      terminate: () => this.terminate(),
      resize: (cols, rows) => {
        const hook = (this.processObj as Record<PropertyKey, unknown>)[TTY_RESIZE];
        // Called from host code: the listeners run as this guest's code.
        if (typeof hook === 'function') runAsGuest(this.guestGlobals, () => (hook as (c: number, r: number) => void)(cols, rows));
      },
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
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1') {
      try { proc.stderr?.write(`[wc-listen] addHandle kind=${(h as { __kind?: string; constructor?: { name?: string } }).__kind ?? (h as { constructor?: { name?: string } }).constructor?.name} size=${this.activeHandles.size}\n`); } catch { /* ignore */ }
    }
  }

  /**
   * Release an async handle. When the last handle is released, any
   * pending waitForExit promise resolves (after a short grace period).
   */
  removeHandle(h: object): void {
    const had = this.activeHandles.has(h);
    this.activeHandles.delete(h);
    const hp = (globalThis as { __wc_host_process?: { env?: Record<string, string | undefined>; stderr?: { write: (s: string) => void } } }).__wc_host_process;
    if (hp?.env?.WC_HANDLE_TRACE) {
      hp.stderr?.write(`[hdl] drop size=${this.activeHandles.size} kind=${(h as { __kind?: string }).__kind}\n`);
    }
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1' && had) {
      try { proc.stderr?.write(`[wc-listen] removeHandle kind=${(h as { __kind?: string; constructor?: { name?: string } }).__kind ?? (h as { constructor?: { name?: string } }).constructor?.name} size=${this.activeHandles.size} stack=${new Error().stack?.split('\n').slice(1, 4).join(' | ')}\n`); } catch { /* ignore */ }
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
    const hp = (globalThis as { __wc_host_process?: { env?: Record<string, string | undefined>; stderr?: { write: (s: string) => void } } }).__wc_host_process;
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1' || hp?.env?.WC_DEBUG_LISTEN === '1') {
      try {
        const writeFn = (proc?.stderr?.write ?? hp?.stderr?.write)?.bind(proc?.stderr ?? hp?.stderr);
        writeFn?.(`[wc-listen] disposeBuiltins called (handles=${this.activeHandles.size}, exitCode=${this.exitCode}) stack=${new Error().stack?.split('\n').slice(1, 6).join(' | ')}\n`);
      } catch { /* ignore */ }
    }
    const fs = this.builtins['fs'] as { __dispose?: () => void } | undefined;
    try { fs?.__dispose?.(); } catch { /* best-effort cleanup */ }
    // Release every http.Server this runtime registered on the
    // shared NetworkBridge. Without this, a crashed or forced-exit
    // runtime leaves ghost port entries that cause the NEXT
    // runtime's http.Server.listen() to get EADDRINUSE.
    //
    // PG-2 fix: listening http.Server instances OUTLIVE their
    // spawning runtime. Previously this called __disposeServers
    // which closed every server and unregistered its port — that
    // killed Nuxt/Nitro/Next dev servers the moment their post-
    // listen init threw (forceExit → handles cleared → waitForExit
    // → dispose → close → unregister). The page polled bridge.ports()
    // and saw [].
    //
    // Mark the runtime as disposed so port handler closures (which
    // are still in the bridge's handler map) can detect this and
    // return 503 immediately rather than hang dispatch on torn-down
    // state. The handler-wrapper that checks isDisposed() lives in
    // worker/builtins/http.ts:Server.listen.
    //
    // EADDRINUSE on subsequent spawns is now possible if they try
    // the same port. Real frameworks (Vite, listhen, get-port-please)
    // already retry on collision. WebContainer.teardown() still
    // clears the bridge fully via getNetworkBridge().reset().
    this.disposed = true;
  }

  /** Return the current working directory tracked by the runtime. */
  getCwd(): string {
    return this.options.cwd;
  }

  getEnv(): Record<string, string> {
    return this.options.env ?? {};
  }

  /** See {@link RuntimeControls.terminate}. */
  terminate(): void {
    for (const h of [...this.activeHandles]) {
      if (!isListeningServer(h)) continue;
      try { (h as { close?: () => void }).close?.(); } catch { /* already closed */ }
    }
    this.forceExit(TERMINATING_SIGNAL_EXIT_CODES.SIGTERM);
  }

  /**
   * Force the runtime to exit, dropping any pending handles.
   * Used by process.exit() and kill signals.
   */
  forceExit(code: number): void {
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (proc?.env?.WC_DEBUG_LISTEN === '1') {
      try { proc.stderr?.write(`[wc-listen] forceExit(${code}) handles=${this.activeHandles.size} stack=${new Error().stack?.split('\n').slice(1, 6).join(' | ')}\n`); } catch { /* ignore */ }
    }
    // PG-2: if a Server is currently listening, treat forceExit as
    // "Node-style exit when no async work pinning the loop" → DON'T
    // actually clear handles. The server keeps serving; the script's
    // top-level body has merely returned. Real Node would keep the
    // event loop alive on the same condition.
    let hasServer = false;
    for (const h of this.activeHandles) {
      if (isListeningServer(h)) { hasServer = true; break; }
    }
    if (hasServer && code !== 0) {
      if (proc?.env?.WC_DEBUG_LISTEN === '1') {
        try { proc.stderr?.write(`[wc-listen] forceExit suppressed — Server still listening, runtime stays alive\n`); } catch { /* ignore */ }
      }
      this.exitCode = code;
      // Don't clear handles, don't resolve exitResolver. Let the
      // server keep serving until WebContainer.teardown clears the
      // bridge.
      return;
    }
    this.exitCode = code;
    // Handles that hold something open on behalf of this process (a client
    // WebSocket) release it, as the OS does when a Node process exits.
    for (const h of [...this.activeHandles]) {
      const onExit = (h as { __wcOnExit?: () => void }).__wcOnExit;
      if (typeof onExit === 'function') { try { onExit(); } catch { /* best effort */ } }
    }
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
    // PG-2 L8 diagnostic infra: when a bare `ENOENT: no such file or
    // directory, stat 'PATH'` pattern hits stderr WITHOUT being routed
    // through one of our instrumented fs throw paths, capture a stack
    // here so we can attribute the call site. The pattern is specific
    // enough to avoid false positives on normal noise. Only the FIRST
    // occurrence per path is recorded (deduped via
    // __wc_stderr_enoent_seen) — globby/fast-glob spew dozens of
    // identical lines per request.
    try {
      const trace = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
      if (renderTraceOn() && Array.isArray(trace)) {
        const m = /ENOENT: no such file or directory, (?:stat|open|access|lstat|readdir|realpath|unlink|rename) '([^']+)'/.exec(data);
        if (m) {
          const seen = ((globalThis as { __wc_stderr_enoent_seen?: Set<string> }).__wc_stderr_enoent_seen
            ??= new Set<string>());
          if (!seen.has(m[1])) {
            seen.add(m[1]);
            const cap = new Error('stderr-enoent-interceptor').stack ?? '';
            const top = cap.split('\n').slice(0, 18).join(' | ');
            const g = globalThis as { __wc_uncaught_count?: number };
            const ord = (g.__wc_uncaught_count = (g.__wc_uncaught_count ?? 0) + 1);
            trace.push(
              `[wc-render] uncaught[${ord}] kind=stderr.enoent-interceptor path='${m[1]}' bare-msg='${data.trim().slice(0, 240)}' interceptor-stack=${top}`,
            );
          }
        }
      }
    } catch { /* isolated */ }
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
  /**
   * Try to load the guest's `@rollup/wasm-node` parser as rollup's native
   * binding. Its `parse`/`parseAsync` return the real rollup binary AST
   * buffer (unlike the acorn ESTree stub), so `vite build` / rollup
   * PRODUCTION builds work. The wasm is ~1.5MB (< the 8MB main-thread sync
   * WebAssembly.Module limit) and loads via fs.readFileSync from the VFS.
   * Returns null when @rollup/wasm-node is not installed in the guest —
   * callers then fall back to the acorn stub (dev-server path).
   */
  private tryRequireRollupWasmNode(fromDir: string): unknown | null {
    try {
      const mod = this.require('@rollup/wasm-node/dist/native.js', fromDir) as
        { parse?: unknown; parseAsync?: unknown } | undefined;
      if (mod && typeof mod.parse === 'function' && typeof mod.parseAsync === 'function') {
        return mod;
      }
    } catch { /* not installed / failed to load — fall back to acorn stub */ }
    return null;
  }

  /** Package dirs already scanned for oversized wasm — one readdir each, ever. */
  private readonly wasmPrewarmedDirs = new Set<string>();

  /**
   * B9: compile a package's oversized `.wasm` before its module body runs.
   *
   * `@next/swc-wasm-nodejs` is wasm-bindgen's nodejs target: its body ends in
   * a synchronous `new WebAssembly.Module(readFileSync(...))` over 55.7MB,
   * and Chromium refuses a sync compile above 8MB on a main thread — which is
   * the only kind of thread our guest has (isolated mode is an iframe, and
   * iframes share the renderer main thread). Async compile has no such
   * ceiling (measured: tests/p11a-wasm-sync-compile-physics.test.ts), so
   * compiling here — inside the `await import()` that loads the package —
   * lets the synchronous constructor be answered from cache a moment later.
   *
   * Best-effort by design: every failure path simply leaves the sync call to
   * behave as it did before, including its RangeError.
   */
  /** One napi-rs wasi-binding sweep per runtime — see sweepWasiBindings. */
  private wasiBindingsSwept = false;

  /*
   * P33b: B9's pre-warm hooks dynamic imports and scans the IMPORTED package's
   * dir — but napi-rs wasi bindings load via plain require() from a loader
   * chunk (rolldown's binding-*.mjs), so the 10.4MB
   * @rolldown/binding-wasm32-wasi wasm hit the sync-compile ceiling verbatim:
   * "WebAssembly.Compile is disallowed on the main thread, if the buffer size
   * is larger than 8MB". A require has no async window; the FIRST dynamic
   * import in the process does (vite/bin/vite.js imports its cli before
   * anything touches rolldown). So on that first import, sweep the cwd's
   * node_modules for the napi-rs naming convention — `<pkg>-wasm32-wasi` and
   * `@scope/<pkg>-wasm32-wasi` — and pre-compile any oversized wasm found.
   * Bounded: one readdir of node_modules plus one per matching @scope, once
   * per runtime.
   */
  private async sweepWasiBindings(fs: {
    readdirSync: (p: string) => string[];
    statSync: (p: string) => { size?: number } | undefined;
    readFileSync: (p: string) => Uint8Array;
  }): Promise<void> {
    if (this.wasiBindingsSwept) return;
    this.wasiBindingsSwept = true;
    const base = `${this.getCwd().replace(/\/$/, '')}/node_modules`;
    let top: string[];
    try { top = fs.readdirSync(base); } catch { return; }
    const roots: string[] = [];
    for (const e of top) {
      if (e.endsWith('-wasm32-wasi')) roots.push(`${base}/${e}`);
      else if (e.startsWith('@')) {
        try {
          for (const sub of fs.readdirSync(`${base}/${e}`)) {
            if (sub.endsWith('-wasm32-wasi')) roots.push(`${base}/${e}/${sub}`);
          }
        } catch { /* unreadable scope */ }
      }
    }
    wasmTrace().attempted.push({ spec: '<wasi-sweep>', root: base, found: roots.length });
    for (const root of roots) {
      if (this.wasmPrewarmedDirs.has(root)) continue;
      this.wasmPrewarmedDirs.add(root);
      let entries: string[];
      try { entries = fs.readdirSync(root); } catch { continue; }
      wasmTrace().attempted.push({ spec: '<wasi-sweep>', root, found: entries.filter((n) => n.endsWith('.wasm')).length });
      let oversized = false;
      for (const name of entries.filter((n) => n.endsWith('.wasm'))) {
        const p = `${root}/${name}`;
        try {
          const size = Number(fs.statSync(p)?.size ?? 0);
          if (size <= SYNC_COMPILE_LIMIT) continue;
          oversized = true;
          await precompileWasm(fs.readFileSync(p), p);
        } catch { /* unreadable — the sync path will report it */ }
      }
      if (oversized) await this.preloadWasiBinding(root, fs);
    }
  }

  /**
   * Load an oversized napi-rs wasi binding here, inside the sweep's async
   * window, and leave the finished exports in the module cache.
   *
   * Pre-compiling the wasm is not enough on its own. napi-rs instantiates
   * synchronously (`instantiateNapiModuleSync`), and `new
   * WebAssembly.Instance` refuses a >8MB module on a main thread just as
   * compilation does — vite 8 got past the compile only to report
   * "WebAssembly.Instance is disallowed on the main thread". Unlike the
   * compile, that call cannot be answered from a cache: its `imports` are
   * built inside the binding from its own closures.
   *
   * So the binding is rewritten to instantiate asynchronously (the
   * P33b-wasi-async-instantiate patch) and loaded HERE, where there is
   * something to await. Whoever requires it later — rolldown's napi loader
   * does, synchronously, with no async window of its own — gets a module
   * cache hit whose exports are already populated.
   *
   * Best-effort: on any failure the cache entry is dropped and the later
   * require behaves exactly as it would have without this.
   */
  private async preloadWasiBinding(
    root: string,
    fs: { readFileSync: (p: string) => Uint8Array },
  ): Promise<void> {
    let main: string;
    try {
      const pkg = JSON.parse(new TextDecoder().decode(fs.readFileSync(`${root}/package.json`))) as { main?: string };
      main = pkg.main ?? 'index.js';
    } catch { return; }
    const entry = `${root}/${main.replace(/^\.\//, '')}`;
    registerWasiAsyncEntry(entry);
    // The pool workers instantiate the same oversized module themselves, and
    // filename-mode workers run cooperatively on this very thread, so they
    // need the same async rewrite. Registering the path is what enables it;
    // the file is loaded later by the worker spawner, not from here.
    registerWasiAsyncEntry(`${root}/wasi-worker.mjs`);
    try {
      const exp = this.require(entry, root) as Record<string, unknown> | null;
      const pending = exp?.__asyncResult;
      if (pending && typeof (pending as Promise<unknown>).then === 'function') {
        await pending;
      }
      wasmTrace().attempted.push({ spec: '<wasi-preload>', root: entry, found: Object.keys(exp ?? {}).length });
    } catch (err) {
      wasmTrace().attempted.push({
        spec: `<wasi-preload-failed> ${(err as Error)?.message ?? String(err)}`.slice(0, 200),
        root: entry,
        found: 0,
      });
    }
  }

  /** Public entry for the bridge: grab fs and run the one-time sweep. */
  async sweepWasiOnce(): Promise<void> {
    const fs = (this.builtins as Record<string, unknown>).fs as {
      readdirSync?: (p: string) => string[];
      statSync?: (p: string) => { size?: number } | undefined;
      readFileSync?: (p: string) => Uint8Array;
    } | undefined;
    if (!fs?.readdirSync || !fs.statSync || !fs.readFileSync) return;
    await this.sweepWasiBindings(fs as Parameters<NodeRuntime['sweepWasiBindings']>[0]);
  }

  private async prewarmWasmForSpecifier(specifier: string, fromDir: string): Promise<void> {
    const fs = (this.builtins as Record<string, unknown>).fs as {
      readdirSync?: (p: string) => string[];
      statSync?: (p: string) => { size?: number } | undefined;
      readFileSync?: (p: string) => Uint8Array;
    } | undefined;
    if (!fs?.readdirSync || !fs.statSync || !fs.readFileSync) return;

    // Shape handling lives in candidateWasmRoots so it can be locked without
    // a 15-minute browser run — see its comment for the bug that motivated it.
    for (const root of candidateWasmRoots(specifier, fromDir)) {
      if (this.wasmPrewarmedDirs.has(root)) continue;
      let entries: string[];
      try {
        entries = fs.readdirSync(root);
      } catch {
        continue; // not a directory / doesn't exist at this level
      }
      this.wasmPrewarmedDirs.add(root);
      const wasmFiles = entries.filter((n) => n.endsWith('.wasm'));
      wasmTrace().attempted.push({ spec: specifier, root, found: wasmFiles.length });
      let compiledAny = false;
      for (const name of wasmFiles) {
        const p = `${root}/${name}`;
        try {
          const size = Number(fs.statSync(p)?.size ?? 0);
          if (size <= SYNC_COMPILE_LIMIT) continue;
          if (await precompileWasm(fs.readFileSync(p), p)) compiledAny = true;
        } catch { /* unreadable — the sync path will report it */ }
      }
      // Only stop once something was actually pre-warmed; an empty but
      // readable directory must not shadow the real package dir.
      if (compiledAny) return;
    }
  }

  private resolveVirtualPackage(specifier: string, fromDir?: string): unknown | null {
    // Built-in Babel runtime helpers — 115 mega-matrix packages require
    // these but don't ship @babel/runtime as a dependency. Provide
    // inline implementations so require() doesn't crash.
    //
    // CRITICAL SHAPE: the real @babel/runtime helper files set
    //   module.exports = fn; module.exports.__esModule = true;
    //   module.exports.default = module.exports;
    // i.e. the require() result IS the callable function (with a
    // self-referencing .default). Babel-transpiled CJS consumers call
    // it directly — `var h = require('.../interopRequireDefault'); h(x)`
    // — so returning a plain `{ __esModule, default }` object throws
    // "_interopRequireDefault is not a function". babelHelper() wraps a
    // function into that Babel module shape. We always wrap in a FRESH
    // arrow before decorating so we never mutate shared globals like
    // Object.assign / Object.getPrototypeOf (which we'd otherwise tag
    // with .__esModule/.default).
    const babelHelper = (fn: (...args: any[]) => unknown): unknown => {
      const wrapped = (...args: any[]): unknown => fn(...args);
      try {
        (wrapped as { __esModule?: boolean }).__esModule = true;
        (wrapped as { default?: unknown }).default = wrapped;
      } catch { /* frozen fn — still callable, which is what matters */ }
      return wrapped;
    };
    if (specifier === '@babel/runtime/helpers/interopRequireDefault' || specifier === '@babel/runtime/helpers/esm/interopRequireDefault') {
      return babelHelper((obj: Record<string, unknown>) => obj && obj.__esModule ? obj : { default: obj });
    }
    if (specifier === '@babel/runtime/helpers/interopRequireWildcard' || specifier === '@babel/runtime/helpers/esm/interopRequireWildcard') {
      return babelHelper((obj: Record<string, unknown>) => {
        if (obj && obj.__esModule) return obj;
        const newObj: Record<string, unknown> = {};
        if (obj != null) for (const key in obj) if (Object.prototype.hasOwnProperty.call(obj, key)) newObj[key] = obj[key];
        newObj.default = obj;
        return newObj;
      });
    }
    if (specifier === '@babel/runtime/helpers/objectSpread2' || specifier === '@babel/runtime/helpers/esm/objectSpread2' || specifier === '@babel/runtime/helpers/objectSpread') {
      return babelHelper((target: Record<string, unknown>, ...sources: Record<string, unknown>[]) => Object.assign({}, target, ...sources));
    }
    if (specifier === '@babel/runtime/helpers/extends' || specifier === '@babel/runtime/helpers/esm/extends') {
      return babelHelper((...args: Record<string, unknown>[]) => Object.assign(...args as [Record<string, unknown>, ...Record<string, unknown>[]]));
    }
    if (specifier === '@babel/runtime/helpers/defineProperty' || specifier === '@babel/runtime/helpers/esm/defineProperty') {
      return babelHelper((obj: Record<string, unknown>, key: string, value: unknown) => { Object.defineProperty(obj, key, { value, enumerable: true, configurable: true, writable: true }); return obj; });
    }
    if (specifier === '@babel/runtime/helpers/objectWithoutProperties' || specifier === '@babel/runtime/helpers/esm/objectWithoutProperties' || specifier === '@babel/runtime/helpers/objectWithoutPropertiesLoose') {
      return babelHelper((source: Record<string, unknown>, excluded: string[]) => { const target: Record<string, unknown> = {}; for (const key in source) if (Object.prototype.hasOwnProperty.call(source, key) && !excluded.includes(key)) target[key] = source[key]; return target; });
    }
    if (specifier === '@babel/runtime/helpers/typeof' || specifier === '@babel/runtime/helpers/esm/typeof') {
      return babelHelper((obj: unknown) => typeof obj);
    }
    if (specifier === '@babel/runtime/helpers/createSuper' || specifier === '@babel/runtime/helpers/esm/createSuper') {
      /*
       * Babel's subclass emit is:
       *     var _super = _createSuper(Sub);
       *     function Sub(v) { _classCallCheck(this, Sub); return _super.call(this, v); }
       * `createSuper` returns a function that invokes the SUPERCLASS with the
       * right `new.target`, via Reflect.construct where available.
       *
       * We stubbed every piece of this pattern — getPrototypeOf, inherits,
       * possibleConstructorReturn, classCallCheck — but not createSuper itself,
       * so it alone fell through to the real @babel/runtime. The mix recursed:
       * `_super.call(this, …)` re-entered `Sub` instead of reaching `Base`,
       * giving `RangeError: Maximum call stack size exceeded`. Measured against
       * @rc-component/color-picker (via @21epub/antd-resource-lib), which loads
       * fine in real Node.
       */
      return babelHelper((Derived: Function) => function createSuperInner(this: unknown) {
        const Super = Object.getPrototypeOf(Derived) as Function;
        // eslint-disable-next-line prefer-rest-params
        const args = Array.prototype.slice.call(arguments);
        let result: unknown;
        if (typeof Reflect !== 'undefined' && Reflect.construct) {
          // new.target must be the DERIVED constructor, not the superclass —
          // that is the whole point of the helper, and getting it wrong is what
          // makes the call loop back into the subclass.
          const NewTarget = (this as { constructor?: Function })?.constructor ?? Derived;
          result = Reflect.construct(Super, args, NewTarget);
        } else {
          result = Super.apply(this, args);
        }
        // possibleConstructorReturn semantics: an object/function return from
        // the super call wins; otherwise `this`.
        return (result && (typeof result === 'object' || typeof result === 'function')) ? result : this;
      });
    }
    if (specifier === '@babel/runtime/helpers/classCallCheck' || specifier === '@babel/runtime/helpers/esm/classCallCheck') {
      return babelHelper((instance: unknown, Constructor: Function) => { if (!(instance instanceof Constructor)) throw new TypeError('Cannot call a class as a function'); });
    }
    if (specifier === '@babel/runtime/helpers/createClass' || specifier === '@babel/runtime/helpers/esm/createClass') {
      return babelHelper((Constructor: Function, protoProps?: PropertyDescriptor[], staticProps?: PropertyDescriptor[]) => {
        if (protoProps) for (const d of protoProps) Object.defineProperty(Constructor.prototype, (d as unknown as { key: string }).key, d);
        if (staticProps) for (const d of staticProps) Object.defineProperty(Constructor, (d as unknown as { key: string }).key, d);
        return Constructor;
      });
    }
    if (specifier === '@babel/runtime/helpers/inherits' || specifier === '@babel/runtime/helpers/esm/inherits') {
      return babelHelper((subClass: Function, superClass: Function) => {
        subClass.prototype = Object.create(superClass?.prototype, { constructor: { value: subClass, writable: true, configurable: true } });
        if (superClass) Object.setPrototypeOf(subClass, superClass);
      });
    }
    if (specifier === '@babel/runtime/helpers/possibleConstructorReturn' || specifier === '@babel/runtime/helpers/esm/possibleConstructorReturn') {
      return babelHelper((self: unknown, call: unknown) => call && (typeof call === 'object' || typeof call === 'function') ? call : self);
    }
    if (specifier === '@babel/runtime/helpers/getPrototypeOf' || specifier === '@babel/runtime/helpers/esm/getPrototypeOf') {
      return babelHelper((o: object) => Object.getPrototypeOf(o));
    }
    if (specifier === '@babel/runtime/helpers/slicedToArray' || specifier === '@babel/runtime/helpers/esm/slicedToArray') {
      return babelHelper((arr: unknown[], i: number) => arr.slice(0, i));
    }
    if (specifier === '@babel/runtime/helpers/toConsumableArray' || specifier === '@babel/runtime/helpers/esm/toConsumableArray') {
      return babelHelper((arr: unknown[]) => Array.isArray(arr) ? [...arr] : Array.from(arr as Iterable<unknown>));
    }
    if (specifier === '@babel/runtime/helpers/asyncToGenerator' || specifier === '@babel/runtime/helpers/esm/asyncToGenerator') {
      return babelHelper((fn: () => Generator) => function(this: unknown, ...args: unknown[]) { return new Promise((resolve, reject) => { const gen = fn.apply(this, args as []); function step(key: string, arg?: unknown) { try { const info = (gen as unknown as Record<string, Function>)[key](arg); if (info.done) resolve(info.value); else Promise.resolve(info.value).then(v => step('next', v), e => step('throw', e)); } catch (e) { reject(e); } } step('next'); }); });
    }
    // Catch-all for other @babel/runtime/helpers/* — but ONLY when the real
    // helper is not installed. This used to intercept unconditionally, which
    // SHADOWED real files on disk: @babel/runtime/helpers/regeneratorRuntime
    // resolved to identity, identity() with no args is undefined, and every
    // regenerator-compiled function died with "Cannot read properties of
    // undefined (reading 'mark')" (measured against rc-upload via
    // @21epub/antd-resource-lib, P22d — real Node loads the same files fine).
    // Returning null here lets normal resolution load the real file; the
    // identity stub remains only for packages that call helpers without
    // shipping @babel/runtime at all.
    if (/^@babel\/runtime\/helpers\//.test(specifier)) {
      if (fromDir) {
        const rel = `node_modules/${specifier}${specifier.endsWith('.js') ? '' : '.js'}`;
        let dir = fromDir;
        for (let i = 0; i < 40; i++) {
          try { if (this.rpc.fsExists(`${dir}/${rel}`)) return null; } catch { /* keep walking */ }
          const parent = dir.slice(0, dir.lastIndexOf('/'));
          if (!parent || parent === dir) break;
          dir = parent;
        }
      }
      return babelHelper((...args: unknown[]) => args[0]);
    }

    // @rollup/rollup-<platform>-<arch> and @rolldown/binding-<platform>-<arch>
    // — arch-suffixed optionalDependencies shipping a `.node` binary. The
    // rollup stub returns the parser/transform/walk surface vite expects.
    //
    // shouldSubstituteNativeParser() holds the `-wasm32-wasi` carve-out. This
    // is the SECOND site keyed on that pattern (require() has its own, above);
    // fixing only that one left the substitution fully in place, because a
    // specifier that reaches here has already passed the first test.
    if (shouldSubstituteNativeParser(specifier)) {
      return createRollupNativeStub();
    }
    // Native-module aliases: sharp / canvas / better-sqlite3 / bcrypt /
    // fsevents / node-gyp-build. These ship prebuilt .node binaries
    // that can't load in a browser-side runtime. The stubs prefer a
    // pure-JS or WASM alternative if installed (sharp-wasm, bcryptjs,
    // sql.js, …) and fall back to a Proxy that throws actionable
    // errors on actual use. See worker/builtins/native-stubs.ts.
    // Build a require-with-.resolve so native stubs that need to
    // locate auxiliary files (sql.js's .wasm, sharp's binding
    // directory) can call requireFn.resolve('pkg/asset') the same
    // way guest code would. The kernel resolve runs from the
    // runtime's cwd; native stubs are constructed at require time
    // so cwd is the correct anchor.
    const requireFn = ((spec: string): unknown => this.require(spec, this.options.cwd)) as ((spec: string) => unknown) & { resolve: (spec: string) => string };
    requireFn.resolve = (spec: string): string => {
      const res = this.rpc.nodeResolve(spec, this.options.cwd);
      if (res.type === 'notFound' && spec.includes('routes/renderer')) { try { (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process?.stderr?.write(`[wc-resolve] MISS site=native-stub-resolve base=${this.options.cwd} spec=${spec}\n`); } catch { /* isolated */ } }
      if (res.type === 'notFound') throw moduleNotFound(spec);
      return res.path;
    };
    const nativeStub = resolveNativeStub(specifier, requireFn);
    if (nativeStub !== null) return nativeStub;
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
      }, this.options.env as Record<string, string> | undefined);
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
        // P29a: exact keys AND pattern keys. This matched only exact keys,
        // so `{"#src/*": "./dist/*"}` never resolved and @wisemen/nestjs-nats
        // died on `Cannot find module '#src/cloud-event/cloud-event.js'`.
        // resolveSubpathImports reuses the same pattern/conditional logic the
        // exports resolver already uses, so the two cannot drift apart.
        const target = resolveSubpathImports(specifier, pkg.imports);
        if (target) return pathModule.join(dir, target);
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
    // PG-3 L8ai diagnostic: WC_TRACE_FS_READS=1 records every require()
    // entry alongside the fs.readFileSync hook in worker/builtins/fs.ts.
    // Output: trace_log entries [wc-render] runtime-require spec=<s> fromDir=<d>
    try {
      const procEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
      if (procEnv?.WC_TRACE_FS_READS === '1') {
        const stack = (new Error('require-trace').stack ?? '').split('\n').slice(2, 8).join(' | ');
        const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
        if (Array.isArray(log)) log.push(`[wc-render] runtime-require spec=${specifier} fromDir=${fromDir} caller=${stack}`);
      }
    } catch { /* isolated */ }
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
    // Rollup/rolldown native parser: PREFER the guest's @rollup/wasm-node
    // (a wasm build of rollup that returns the real binary AST buffer
    // rollup's convertProgram consumes). The acorn stub below only emits an
    // ESTree object, which works for Vite DEV's import-shape scans but makes
    // PRODUCTION `vite build` fail with "Unknown node type: undefined". If
    // @rollup/wasm-node is resolvable from here, use it; else fall back.
    if (shouldSubstituteNativeParser(cleanSpecifier)) {
      // rolldown next to its own wasm build (a node_modules installed on
      // Linux has both): its loader takes the wasm one only when the native
      // one is missing, and rollup's parser is no stand-in for rolldown.
      if (cleanSpecifier.startsWith('@rolldown/')
        && this.rpc.nodeResolve('@rolldown/binding-wasm32-wasi', fromDir).type !== 'notFound') {
        throw moduleNotFound(cleanSpecifier);
      }
      const wasmParser = this.tryRequireRollupWasmNode(fromDir);
      if (wasmParser !== null) return wasmParser;
    }

    const virtualMod = this.resolveVirtualPackage(cleanSpecifier, fromDir);
    if (virtualMod !== null) return virtualMod;

    // Normalize `require('.')` and `require('..')` to relative-dir
    // forms the Rust resolver expects. Real Node resolves `'.'` to
    // `<fromDir>/index.js` (or the local package.json `main`), and
    // mongodb's `mongo_client.js` does exactly `require('.')` to
    // pull its own index. Without this, the resolver sees a literal
    // `.` as a non-relative bare specifier and reports notFound.
    let resolveSpec = cleanSpecifier;
    if (resolveSpec === '.') resolveSpec = './';
    else if (resolveSpec === '..') resolveSpec = '../';

    // Bare-subpath override: for specifiers like `vue/compiler-sfc`
    // consult the importee's package.json `exports` map FIRST. The
    // Rust resolver picks the `require` / CJS condition which for
    // vue/compiler-sfc pulls in Node-only postcss/magic-string
    // chains that fail to evaluate in our runtime. The browser ESM
    // build (`./compiler-sfc/index.browser.mjs`) is the one Vite's
    // dep-optimizer wants. The helper returns null for relative,
    // absolute, `#`, and bare-no-subpath specifiers so the existing
    // resolution path stays unchanged for everything else.
    const exportsOverride = resolveBareSubpathViaExports(
      cleanSpecifier,
      fromDir,
      (p) => this.rpc.fsReadFileUtf8(p),
    );
    if (exportsOverride) {
      return this.require(exportsOverride, fromDir);
    }

    // Resolve the specifier
    let resolution = this.rpc.nodeResolve(resolveSpec, fromDir);

    if (resolution.type === 'builtin') {
      return this.builtins[resolution.path] ?? {};
    }

    if (resolution.type === 'notFound') {
      // Extensionless TS relative-import fallback. The Rust resolver only
      // probes JS/CJS/MJS extensions, so `require('./src/components')`
      // where the real file is `./src/components/index.ts` (or
      // `./src/components.ts`) comes back notFound. For RELATIVE specifiers
      // only, retry by appending TS/TSX/JSX suffixes to the resolved base
      // path and checking existence via the same kernel fs the resolver
      // uses. A hit is rewritten to a `file` resolution so the source flows
      // through the existing read + esbuild-transform path below.
      if (resolveSpec.startsWith('./') || resolveSpec.startsWith('../')) {
        const base = pathModule.resolve(fromDir, resolveSpec);
        const candidates = ['.ts', '.tsx', '.jsx', '/index.ts', '/index.tsx', '/index.jsx'];
        let hit: string | null = null;
        for (const suffix of candidates) {
          const candidate = base + suffix;
          try {
            if (this.rpc.fsExists(candidate)) { hit = candidate; break; }
          } catch { /* fsExists may throw on malformed paths — keep probing */ }
        }
        if (hit) {
          resolution = { type: 'file', path: hit };
        }
      }
    }

    if (resolution.type === 'notFound') {
      throw this.createRequireError(specifier, fromDir, resolution.error || '');
    }

    const filePath = resolution.path;

    // Check cache
    if (this.moduleCache.has(filePath)) {
      return this.moduleCache.get(filePath);
    }
    // Circular-require fast path: if a module is currently mid-eval,
    // return its module.exports as it stands right now. This is how
    // real Node breaks circular dependencies — caller sees the
    // partial state (often empty `{}` followed by an assignment that
    // happens BEFORE the caller's own require lands). protobufjs's
    // object↔oneof pair needs this; without it, oneof.js's
    // Object.create(ReflectionObject.prototype) throws because the
    // initial empty `{}` had no `.prototype`. Real Node hands back
    // the ReflectionObject function that object.js already assigned.
    if (this.moduleObjects.has(filePath)) {
      return this.moduleObjects.get(filePath)!.exports;
    }

    // A loader hook the guest put in require.extensions (pirates, ts-node,
    // esbuild-register, Next's config loader) loads the file instead.
    const guestHook = guestHookFor(this.extensions, filePath);
    if (guestHook) return this.loadThroughHook(guestHook, filePath);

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

    // Phase 11 — TS/TSX/JSX bytes need esbuild-wasm transformation
    // before reaching V8. esbuild-stub.ts maintains a content-addressed
    // cache (clause 2) populated by async prewarm calls. Here we
    // consult that cache synchronously; miss → throw with an
    // actionable message. Silent passthrough is forbidden — letting
    // invalid TS reach V8 would surface as a confusing kernel bug
    // rather than a clear "no transform cached" signal.
    {
      const dotIdx = filePath.lastIndexOf('.');
      const ext = dotIdx >= 0 ? filePath.slice(dotIdx + 1) : '';
      if (ext === 'ts' || ext === 'tsx' || ext === 'jsx') {
        const cache = (globalThis as { __wc_esbuild_sync?: {
          lookup: (s: string, l: 'ts' | 'tsx' | 'jsx') => { code: string; map: string } | null;
        } }).__wc_esbuild_sync;
        const hit = cache?.lookup(source, ext as 'ts' | 'tsx' | 'jsx') ?? null;
        if (!hit) {
          throw new Error(
            `[wc:phase11] No esbuild transform cached for ${filePath} (loader=${ext}). ` +
            `Pre-warm via esbuild.transform(source, { loader: '${ext}' }) ` +
            `or globalThis.__wc_esbuild_sync.prewarm(source, '${ext}') ` +
            `during import-graph walk.`
          );
        }
        source = hit.code;
        // Phase 11 — register source map for stack-trace remapping.
        // Lazy-import the registry so the hot path stays sync.
        try {
          const reg = (globalThis as { __wc_phase11_register_map?: (p: string, m: string) => void }).__wc_phase11_register_map;
          if (reg) reg(filePath, hit.map);
          else {
            void (async () => {
              const m = await import('./phase11-stack-mapper.js');
              m.registerSourceMap(filePath, hit.map);
            })();
          }
        } catch { /* non-fatal — stacks just won't remap */ }
      }
    }

    // PG-2 L8m: package-specific source patches for upstream bugs the
    // kernel can't fix any other way. Each patch targets one
    // identified function in one identified package. Failure modes are
    // captured as `uncaught[N]` traces and the patch is wrapped in
    // a comment naming the bug it works around.
    source = applyPackagePatches(filePath, source);

    // Per-file source preparation: shebang strip + AST ESM→CJS rewrite
    // + TLA wrap. See worker/module-source-prep.ts for what each stage
    // does and the bug history each one defends against.
    const rawSource = source;
    const prepared = prepareModuleSource(source, false, this.mainPending);
    source = prepared.source;

    // Layer-4 diagnostic: if `import.meta` survived the AST transform
    // for a .vite-temp bundle, dump both input and output so the test
    // page can read them via fs.readFile. The bundle is unlinked by
    // vite within ms of await-import; intercepting at require() is the
    // only reliable capture point. Path-scoped to .vite-temp so it
    // doesn't fire for the host's own modules.
    if (
      /\bimport\.meta\b/.test(source)
      && /\.vite-temp\//.test(filePath)
    ) {
      const ctr = ((globalThis as { __wc_im_ctr?: number }).__wc_im_ctr ?? 0) + 1;
      (globalThis as { __wc_im_ctr?: number }).__wc_im_ctr = ctr;
      try {
        this.rpc.fsWriteFileStr(`/tmp/wc-im-${ctr}-in.mjs`, rawSource);
        this.rpc.fsWriteFileStr(`/tmp/wc-im-${ctr}-out.mjs`, source);
        this.rpc.fsWriteFileStr(`/tmp/wc-im-${ctr}-meta.json`, JSON.stringify({
          filePath,
          rawSize: rawSource.length,
          preparedSize: source.length,
          rawHasImportMeta: /\bimport\.meta\b/.test(rawSource),
          preparedHasImportMeta: /\bimport\.meta\b/.test(source),
          rawImportMetaCount: (rawSource.match(/\bimport\.meta\b/g) ?? []).length,
          preparedImportMetaCount: (source.match(/\bimport\.meta\b/g) ?? []).length,
          hasAstMarker: /__wc_ast_marker__/.test(source),
        }));
      } catch { /* ignore capture failures */ }
    }

    // A browser build's own chunks are browser builds too (dom-scope.ts).
    if (resolveSpec.startsWith('./') || resolveSpec.startsWith('../')) {
      const parentFile = (this.requirer as { filename?: unknown } | null)?.filename;
      if (typeof parentFile === 'string') this.domScope.builds.inherit(parentFile, filePath);
    }

    // Execute as CommonJS module
    this.requireDepth++;
    let result: unknown;
    try {
      result = this.evalModule(source, filePath, pathModule.dirname(filePath));
    } finally {
      this.requireDepth--;
    }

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
  /**
   * Load `filename` through a guest's require.extensions hook: it gets a
   * fresh module and usually calls `module._compile(code, filename)`.
   */
  private loadThroughHook(hook: ExtensionHook, filename: string): unknown {
    const moduleObj = this.createModuleObject(filename);
    this.moduleObjects.set(filename, moduleObj);
    this.requireDepth++;
    try {
      hook(moduleObj as unknown as HookModule, filename);
    } catch (err) {
      this.moduleCache.delete(filename);
      this.moduleObjects.delete(filename);
      throw err;
    } finally {
      this.requireDepth--;
    }
    moduleObj.loaded = true;
    this.moduleCache.set(filename, moduleObj.exports);
    if (moduleObj.exports && typeof moduleObj.exports === 'object') this.exportsToId.set(moduleObj.exports as object, filename);
    this.moduleObjects.delete(filename);
    return moduleObj.exports;
  }

  /**
   * `module._compile(content, filename)`: run `content` as the body of
   * `moduleObj`, through the same preparation as a file the runtime loads.
   */
  compileModule(moduleObj: object, content: string, filename: string): unknown {
    const source = prepareModuleSource(applyPackagePatches(filename, String(content)), false, false).source;
    // Node's _compile never touches require.cache. evalModule caches what it
    // runs, which is right for a module the loader is loading through a hook;
    // a module the guest made itself (jiti: `new Module(f)._compile(code, f)`)
    // must leave the real file's entry as it was.
    const viaLoader = this.moduleObjects.get(filename) === moduleObj;
    const hadCached = this.moduleCache.has(filename);
    const cached = this.moduleCache.get(filename);
    const inFlight = this.moduleObjects.get(filename);
    try {
      return this.evalModule(source, filename, pathModule.dirname(filename), moduleObj as ModuleObject);
    } finally {
      if (!viaLoader) {
        if (hadCached) this.moduleCache.set(filename, cached); else this.moduleCache.delete(filename);
        if (inFlight) this.moduleObjects.set(filename, inFlight); else this.moduleObjects.delete(filename);
      }
    }
  }

  /** A Module instance linked into the graph: the requiring module is its parent. */
  private createModuleObject(filename: string): ModuleObject {
    const parentObj = this.requirer;
    const moduleProto = (this.builtins['module'] as { prototype?: object } | undefined)?.prototype ?? Object.prototype;
    const moduleObj = Object.assign(Object.create(moduleProto) as object, {
      exports: {} as unknown, id: filename, filename, loaded: false,
      children: [] as unknown[], parent: parentObj as unknown,
    }) as ModuleObject;
    if (parentObj) parentObj.children.push(moduleObj);
    // The entry script — and only it — is require.main. An `-e` program has
    // none, as in Node.
    if (this.mainPending) {
      this.mainPending = false;
      this.mainModule = moduleObj;
    }
    return moduleObj;
  }

  evalModule(source: string, filename: string, dirname: string, into?: ModuleObject): unknown {
    // P13c instrument (WC_TRACE_MODULES=1). astro's build stalls on a promise
    // that never settles while holding no handle, so the runtime exits 0
    // mid-build. The last module it manages to load names where it got stuck —
    // the handle trace cannot, because the stuck work registers nothing.
    // Deliberately logs on ENTRY, not on completion: a module that never
    // finishes evaluating is exactly what we are looking for, and an
    // on-completion log would be silent for it.
    {
      const p0 = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
      // P23c: this runtime's own env first — globalThis.process is
      // last-writer-wins across runtimes (P16a) and silently disarmed this
      // trace under the isolated boot.
      const envRec = this.options.env as Record<string, string> | undefined;
      if (envRec?.WC_TRACE_MODULES === '1' || p0?.env?.WC_TRACE_MODULES === '1') {
        try { p0?.stderr?.write(`[wc-mod] eval ${filename}\n`); } catch { /* isolated */ }
      }
    }
    // WC_DEBUG_RENDER trace: every module evaluation surfaces the
    // exact file path being loaded. During Nuxt/Nitro's first
    // GET / this exposes the request-time module-loading chain
    // (which often recurses through Vite's dep-optimizer and
    // is the suspected source of the renderer deadlock).
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (renderTraceOn()) {
      const sizeKb = (source.length / 1024).toFixed(1);
      const m = `[wc-render] evalModule ${filename} (${sizeKb}KB) dir=${dirname}`;
      try { proc?.stderr?.write(m + '\n'); } catch { /* ignore */ }
      try { ((globalThis as { __wc_trace_log?: string[] }).__wc_trace_log ??= []).push(m); } catch { /* ignore */ }
    }
    // PG-2 L8k: maintain a rolling counter + recent-filename ring so
    // http.ts handler-tick / DEADLINE diagnostic can answer "is the
    // runtime doing anything?" without re-scanning the full trace log.
    try {
      const g = globalThis as { __wc_eval_count?: number; __wc_recent_evals?: string[] };
      g.__wc_eval_count = (g.__wc_eval_count ?? 0) + 1;
      const ring = g.__wc_recent_evals ??= [];
      // Trim path to last 2 path segments for compact tracing.
      const short = filename.split('/').slice(-2).join('/');
      ring.push(short);
      if (ring.length > 40) ring.splice(0, ring.length - 40);
    } catch { /* ignore */ }
    // Create module object
    // A Module instance (so `module instanceof Module`, `module.constructor`,
    // and the inherited `paths` / `path` work), linked into the graph: the
    // module whose require() loaded this one is its parent. (Not "whichever
    // module body is on the stack": a require() made from a callback or after
    // an await still belongs to the module that owns that require function.)
    // (`into`: the module a require.extensions hook is compiling.)
    const moduleObj = into ?? this.createModuleObject(filename);

    // Register the moduleObj BEFORE running the body so circular
    // requires can observe in-progress mutations to module.exports.
    // The completed-modules cache (moduleCache) is updated at the
    // end with the final exports value.
    this.moduleObjects.set(filename, moduleObj as { exports: unknown });

    // Create require function scoped to this module's directory
    const requireFn = (spec: string) => {
      const outer = this.requirer;
      this.requirer = moduleObj;
      try {
        try { return this.require(spec, dirname); }
        catch (err) {
          // Node looks a bare specifier up in each directory of module.paths.
          // The resolver walks the standard node_modules chain; a module that
          // has changed its own list (`module.paths.push(dir)`,
          // `module.paths = module.paths.concat(dirs)`) gets those searched too.
          const viaPaths = this.resolveViaModulePaths(spec, moduleObj, err);
          if (viaPaths === undefined) throw err;
          return this.require(viaPaths, dirname);
        }
      }
      finally { this.requirer = outer; }
    };
    requireFn.resolve = (spec: string) => {
      const res = this.rpc.nodeResolve(spec, dirname);
      if (res.type === 'notFound' && spec.includes('routes/renderer')) { try { (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process?.stderr?.write(`[wc-resolve] MISS site=module-resolve base=${dirname} spec=${spec}\n`); } catch { /* isolated */ } }
      if (res.type === 'notFound') throw moduleNotFound(spec);
      return res.path;
    };
    requireFn.cache = this.requireCache;
    (requireFn as { extensions?: unknown }).extensions = this.extensions;
    // One main for the whole program. This used to be `moduleObj` — every
    // module was its own require.main, so `if (require.main === module) cli()`
    // ran inside libraries that were only being require()d.
    Object.defineProperty(requireFn, 'main', {
      configurable: true, enumerable: true,
      get: () => this.mainModule,
      set: (value: unknown) => { Object.defineProperty(requireFn, 'main', { value, writable: true, configurable: true, enumerable: true }); },
    });
    // `require.addon` — Bare/Pear runtime extension used by bare-os,
    // bare-abort, bare-dns, bare-env, bare-http1, bare-https,
    // bare-inspect, bare-pipe, bare-stylize, bare-subprocess, bare-tcp,
    // bare-ws (and friends) to load native .bare binaries. Their
    // `binding.js` is one line: `module.exports = require.addon()` —
    // and most reference the result as `binding.<prop>` at module
    // top level (no try/catch), so an "undefined is not a function"
    // throw would abort require() outright. We hand back a permissive
    // Proxy stub (undefined reads, no-op function calls) so guest
    // require() completes and packages can fall back to JS paths or
    // surface real errors later when they actually try to use the
    // native binding. See
    // packages/webcontainer/tests/require-addon-stub.test.ts.
    (requireFn as { addon?: (...args: unknown[]) => unknown }).addon = createBareAddonStub;

    // module.require — some packages access this instead of the free require
    moduleObj.require = requireFn;

    // Create console that captures output
    const runtimeConsole = this.createConsole();

    // Run the textual preprocessing pipeline (shebang strip → AST →
    // dynamic-import rewrites → legacy export regex → wrapper-param
    // shadow rename → node:timers destructure strip). See
    // worker/module-preprocess.ts for what each stage does and why.
    const pre = preprocessModuleSource(source);
    let cleanSource = pre.source;
    const astRan = pre.astRan;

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
    //
    // EXCEPT for fork+IPC: when child_process.fork() launches a child
    // NodeRuntime in the same JS realm as the parent, the child's
    // constructor reassigns globalThis.process to its own process
    // object. Any later access in the PARENT to `process.stdout` /
    // `process.send` would route through the child's globals — breaking
    // both stdout isolation and IPC. Pre-binding `process` as a var at
    // module-body top captures THIS runtime's process at eval time, and
    // closures (event listeners, microtasks) see the same value forever.
    // Done only when the source doesn't already declare `process` as a
    // const/let — otherwise we'd trigger "Identifier 'process' has
    // already been declared". `var process` re-declaration is legal in
    // sloppy mode (the default for our wrapper IIFE), and shadows a
    // later `var process = ...` re-assignment without error.
    // Also detect destructured `process` bindings:
    //   const { ..., process } = ...
    //   const { process: alias } = ...   (NOT a problem — different binding name)
    //   const [process, ...] = ...
    // Real example: zod's `to-json-schema.js` exports a function called
    // `process`, and `index.js` does `const { extractDefs, ..., process } =
    // require('./to-json-schema.js')`. Without detecting this, our
    // `var process = ...` prefix collides at parse time.
    // …or as a function: `function process(strings) { … }` is hoisted, and
    // the `var process = …` prefix then overwrote it when the body ran, so
    // the module's own helper became the process object ("process is not a
    // function" — string-dedent). The module's declaration wins, as it
    // does in Node.
    const hasBlockProcessDecl =
      /\b(?:const|let|class)\s+process\b/.test(cleanSource)
      || /\bfunction\s*\*?\s*process\s*\(/.test(cleanSource)
      || /\b(?:const|let)\s*\{[^}]*\bprocess(?:\s*[,}])/.test(cleanSource)
      || /\b(?:const|let)\s*\[[^\]]*\bprocess\b[^\]]*\]/.test(cleanSource);
    // Also skip the prefix when the source itself declares
    // globalThis as a function- or block-scoped variable. Our
    // `var process = globalThis.process` reads the binding at
    // module-body top. const/let TDZ against a later declaration;
    // `var globalThis = require(...)` is hoisted to the top of the
    // wrapper IIFE as `undefined`, so reading `.process` on it
    // throws "Cannot read properties of undefined (reading
    // 'process')". core-js-pure does this in every internals/*
    // module: `var globalThis = require('../internals/global-this');`.
    // es-toolkit and others use `let globalThis = ...` for the same
    // realm-isolated globalThis shim purpose.
    const hasBlockGlobalThisDecl = /\b(?:var|const|let|class)\s+globalThis\b/.test(cleanSource);
    // `process` is a wrapper parameter (not a `var process = …` statement in
    // the body), so nothing comes before the module's own first statement:
    // a 'use strict' directive stays a directive. Behind the binding statement
    // it was an ordinary expression, and strict modules ran sloppy.
    const bindProcess = !(hasBlockProcessDecl || hasBlockGlobalThisDecl);

    // Same conditional-param trick for the timer identifiers. They
    // are wrapper PARAMETERS (so we can hand the runtime-tracked
    // variants to user code), but mongoose / pg / a long tail of
    // bundled deps do
    //     const setTimeout = require('timers').setTimeout;
    //     const { setTimeout } = require('node:timers');
    // which collides with the formal parameter in strict mode
    // ("Identifier 'setTimeout' has already been declared").
    // When we detect such a declaration in the source we drop the
    // offending name from the wrapper signature. We do NOT add a
    // var-fallback either — that would re-collide with the user's
    // `const` — and instead trust the user's own declaration to
    // bind the name. Unqualified `setTimeout(…)` calls in the body
    // before the const-declaration would TDZ-throw the same way
    // they do under real Node, which is correct.
    const timerNames = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'queueMicrotask'] as const;
    const keptTimers: string[] = [];
    for (const name of timerNames) {
      const collides = new RegExp(`\\b(?:const|let|class)\\s+(?:\\{[^}]*\\b${name}\\b[^}]*\\}|${name}\\b)`).test(cleanSource);
      if (!collides) keptTimers.push(name);
    }
    const paramList = ['exports', 'require', 'module', '__filename', '__dirname', '__wcAwaitDeps', '__wcTlaStart', '__wcTlaAwait', ...keptTimers, ...(bindProcess ? ['process'] : [])].join(', ');
    // PG-2 L8j: append //# sourceURL so V8 attaches the real filename
    // to stack frames for code inside this eval. Without it, every
    // frame shows "<anonymous>:L:C" — useless for pinning the actual
    // caller inside node_modules/<pkg>/<file>.js. With it,
    // Error().stack shows `at funcName (wc:///home/project/.../file.js:L:C)`.
    // The `wc://` scheme avoids collision with any real source map.
    const sourceUrlComment = `\n//# sourceURL=wc://${filename}`;
    // P35: a Node-way module that asks whether a browser-only global exists
    // (`typeof window`) gets Node's answer. Only the question is rewritten,
    // per module and by scope; a browser build is left as it is. See
    // worker/dom-scope.ts for the rule and for what it does not reach.
    // WC_DOM_GLOBALS=legacy restores the previous behaviour (every module is
    // told the DOM globals exist).
    const domScoped = this.options.env?.WC_DOM_GLOBALS !== 'legacy';
    const scopedSource = domScoped ? this.domScope.prepare(filename, cleanSource) : cleanSource;
    // The two helpers are parameters only of a module that was rewritten.
    const domParams = scopedSource === cleanSource ? '' : `, ${DOM_ABSENT}, ${DOM_DEFINED}`;
    // MessageChannel comes from an enclosing function rather than a parameter,
    // so a module that declares its own name does not collide with it.
    const usesChannel = scopedSource.includes('MessageChannel') && typeof globalThis.MessageChannel === 'function';
    // The header shares the module's first line, as Node's wrapper does, so
    // line numbers in stack traces are the file's own. With a newline after
    // `{` and another after the process binding, every frame of an uncaught
    // error pointed two lines below the real one.
    const inner = `(function(${paramList}${domParams}) {${scopedSource}\n})`;
    const wrappedSource = (usesChannel ? `(function(MessageChannel) { return ${inner}; })` : inner) + sourceUrlComment;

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
      const evaluated = (0, eval)(wrappedSource);
      const fn = usesChannel
        ? evaluated(this.guestMessageChannel ??= refableMessageChannel(globalThis.MessageChannel, this))
        : evaluated;

      const bufferMod = this.builtins['buffer'] as Record<string, unknown>;
      const timersMod = this.builtins['timers'] as Record<string, Function>;
      // Hoist this runtime's process/console/Buffer + Web globals onto
      // globalThis so the wrapper IIFE body sees them. See
      // worker/runtime-globals.ts for the full motivation.
      applyRuntimeAmbients({
        process: this.processObj,
        console: runtimeConsole,
        buffer: bufferMod as { Buffer?: unknown },
      });
      // angular-global: AngularJS-1.x plugins reference a FREE GLOBAL
      // `angular` (e.g. `angular.module('x',[]).directive(...)`) and never
      // require('angular') — they assume a <script src=angular.js> already
      // published window.angular. require(<plugin>) alone never loads the
      // peer, so the free identifier throws `ReferenceError: angular is not
      // defined`. window===globalThis here, so we publish globalThis.angular
      // before the IIFE runs. We gate on a free `angular.` member access that
      // the module does NOT itself declare (so modern @angular ESM, member
      // access like `.angular`, and `var angular = require('angular')` are
      // all skipped). Try the real peer first (its angular.js sets
      // window.angular); fall back to a minimal chainable module stub so the
      // 253/307 fixtures missing the peer still require()-without-throwing.
      try {
        const gA = globalThis as { angular?: unknown };
        const freeAngular = /(^|[^.\w$])angular\s*\./.test(cleanSource);
        const declaresAngular =
          /\b(?:var|let|const|function|class)\s+angular\b/.test(cleanSource)
          || /\b(?:var|let|const)\s*\{[^}]*\bangular\b[^}]*\}/.test(cleanSource);
        if (freeAngular && !declaresAngular && typeof gA.angular === 'undefined') {
          try {
            // Real peer present? Loading it runs angular.js which does
            // `window.angular = ...` — populating globalThis.angular.
            this.require('angular', dirname);
          } catch { /* peer absent — fall through to stub */ }
          if (typeof gA.angular === 'undefined') {
            const chainable = (): Record<string, unknown> => {
              const mod: Record<string, unknown> = {};
              for (const m of ['provider','factory','service','value','constant','decorator','animation','filter','controller','directive','component','config','run','register']) {
                mod[m] = () => mod;
              }
              mod.name = ''; mod.requires = [];
              return mod;
            };
            const registry: Record<string, Record<string, unknown>> = {};
            const noop = () => undefined;
            const el = (): Record<string, unknown> => ({ on: () => el(), off: () => el(), bind: () => el(), ready: (f?: () => void) => { if (f) f(); return el(); }, prepend: () => el(), append: () => el(), find: () => el(), attr: () => el(), css: () => el(), addClass: () => el(), removeClass: () => el(), length: 0 });
            gA.angular = {
              module: (name: string, deps?: unknown) => {
                if (deps === undefined && registry[name]) return registry[name];
                const m = chainable(); m.name = name; m.requires = deps || [];
                registry[name] = m; return m;
              },
              element: () => el(),
              forEach: (obj: unknown, fn: (v: unknown, k: unknown) => void) => { if (Array.isArray(obj)) obj.forEach(fn); else if (obj && typeof obj === 'object') for (const k of Object.keys(obj as object)) fn((obj as Record<string, unknown>)[k], k); },
              extend: Object.assign,
              merge: Object.assign,
              copy: (x: unknown) => (x === undefined ? x : (typeof x === 'object' && x !== null ? JSON.parse(JSON.stringify(x)) : x)),
              equals: (a: unknown, b: unknown) => a === b,
              isDefined: (v: unknown) => v !== undefined,
              isUndefined: (v: unknown) => v === undefined,
              isString: (v: unknown) => typeof v === 'string',
              isNumber: (v: unknown) => typeof v === 'number',
              isObject: (v: unknown) => v !== null && typeof v === 'object',
              isFunction: (v: unknown) => typeof v === 'function',
              isArray: Array.isArray,
              isElement: () => false,
              isDate: (v: unknown) => v instanceof Date,
              noop,
              identity: (x: unknown) => x,
              bind: (self: unknown, fn: (...a: unknown[]) => unknown) => fn.bind(self),
              toJson: (v: unknown) => JSON.stringify(v),
              fromJson: (s: string) => JSON.parse(s),
              lowercase: (s: string) => String(s).toLowerCase(),
              uppercase: (s: string) => String(s).toUpperCase(),
              injector: () => ({ get: () => ({}), invoke: noop, has: () => false, instantiate: () => ({}) }),
              bootstrap: () => ({}),
              version: { full: '1.x-wc-stub', major: 1, minor: 0, dot: 0, codeName: 'webcontainer-stub' },
            };
            const winRef = (globalThis as Record<string, unknown>).window as Record<string, unknown> | undefined;
            if (winRef) winRef.angular = gA.angular;
          }
        }
      } catch { /* isolated — never block module eval on the angular guard */ }
      // Map each kept timer name to its actual fn so the args line
      // up with the dynamically-built param list (some names may
      // have been dropped due to redeclaration collisions; see the
      // timerNames loop above).
      const timerArg = (n: string): unknown => {
        switch (n) {
          case 'setTimeout': return timersMod?.setTimeout ?? globalThis.setTimeout;
          case 'clearTimeout': return timersMod?.clearTimeout ?? globalThis.clearTimeout;
          case 'setInterval': return timersMod?.setInterval ?? globalThis.setInterval;
          case 'clearInterval': return timersMod?.clearInterval ?? globalThis.clearInterval;
          case 'setImmediate': return timersMod?.setImmediate ?? ((fn: Function) => setTimeout(fn, 0));
          case 'clearImmediate': return timersMod?.clearImmediate ?? globalThis.clearTimeout;
          // The callback keeps the async context it was queued in, as in
          // Node; the realm's own queueMicrotask runs it in whatever store
          // is current when microtasks drain.
          case 'queueMicrotask': return guestQueueMicrotask;
          default: return undefined;
        }
      };
      // `this` at the top level of a CommonJS module IS module.exports in
      // Node. A bare call left it as globalThis (the wrapper is sloppy-mode),
      // so `this.x = …` exports and `(function (root) { … })(this)` UMD
      // wrappers wrote onto the global object and require() returned `{}` —
      // or threw on the first read-back (`Object.keys(this.mapping)`).
      fn.call(
        moduleObj.exports,
        moduleObj.exports,
        requireFn,
        moduleObj,
        filename,
        dirname,
        // P29d: transformed modules call this to decide which async deps to
        // await. Bound here so the loader's wait-graph does the cycle check.
        (selfId: string, deps: unknown[]) => this.awaitDeps(selfId, deps),
        (selfId: string, p: unknown) => this.tlaStart(selfId, p),
        (selfId: string, v: unknown) => this.tlaAwait(selfId, v),
        ...keptTimers.map(timerArg),
        ...(bindProcess ? [globalThis.process] : []),
        // Bound only when the wrapper declares them (domParams above).
        this.domScope.absent, this.domScope.defined,
      );

      moduleObj.loaded = true;
    } catch (err) {
      // A package's CLI entrypoint called process.exit(N) while being
      // pulled in via require() (commander/yargs parsing the host's
      // `node -e` argv, an env/cwd guard, etc.). Real Node would halt
      // the process; in a lenient require() probe that is a false
      // negative — module.exports was already built. Halt THIS module
      // body (mirroring exit's halting semantics) but return the
      // exports so require() yields a non-null value and the kernel
      // keeps running. process-object.ts only throws this marker when
      // runtime.requireDepth>0, so a top-level script's process.exit
      // still terminates normally.
      if (err instanceof ProcessExitDuringRequireError) {
        try { this.writeStderr(`[runtime] process.exit(${err.exitCode}) during require('${filename}') treated as module-body halt; returning exports\n`); } catch { /* isolated */ }
        moduleObj.loaded = true;
        this.moduleCache.set(filename, moduleObj.exports);
        if (moduleObj.exports && typeof moduleObj.exports === 'object') this.exportsToId.set(moduleObj.exports as object, filename);
        this.moduleObjects.delete(filename);
        return moduleObj.exports;
      }
      this.moduleCache.delete(filename);
      this.moduleObjects.delete(filename);
      reportModuleEvalFailure({ err, filename, cleanSource, wrappedSource });
      // Stash the in-flight error on a global slot so process-object.ts's
      // exit-suppress paths (CAC.eval and similar) can surface file:line
      // evidence of what the runtime was actually carrying when a catch-
      // and-exit pattern was about to terminate the runtime.
      try {
        (globalThis as { __wc_last_eval_throw?: { err: unknown; filename: string; at: number } })
          .__wc_last_eval_throw = { err, filename, at: Date.now() };
      } catch { /* ignore */ }
      // PG-3 L8ak-investigation: surface SyntaxError eval failures with
      // the exact file + first 200 chars of source. Helps identify
      // Vite-loaded ESM that wasn't transformed by prepareModuleSource.
      try {
        if (err instanceof SyntaxError) {
          const lastViteLoad = (globalThis as { __wc_last_vite_external_load?: string }).__wc_last_vite_external_load;
          const head = cleanSource.slice(0, 400).replace(/\n/g, '\\n');
          const tail = cleanSource.slice(-400).replace(/\n/g, '\\n');
          const m = `[wc-render] uncaught[L8ak-investigation] kind=evalModule-SyntaxError filename=${filename} sourceLen=${cleanSource.length} lastViteLoad=${lastViteLoad ?? '(none)'} sourceHead='${head}' sourceTail='${tail}' errMsg=${(err as Error).message}`;
          const proc2 = (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process;
          proc2?.stderr?.write?.(m + '\n');
          const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
          if (Array.isArray(log)) log.push(m);
          // PG-3 L8ao-investigation: locate the first top-level `import`
          // or `export` keyword the regex transform missed and dump 240
          // chars around it. The error 'Cannot use import statement
          // outside a module' fires when V8 sees one of those keywords
          // at statement position, so this points straight at the bad
          // shape the per-line regex transform failed to rewrite.
          try {
            const m2 = /(^|\n)\s*(import\s|export\s)/.exec(cleanSource);
            if (m2) {
              const idx = m2.index + (m2[1] ? m2[1].length : 0);
              const start = Math.max(0, idx - 60);
              const end = Math.min(cleanSource.length, idx + 240);
              const snip = cleanSource.slice(start, end).replace(/\n/g, '\\n');
              const m3 = `[wc-render] uncaught[L8ao-investigation] kind=remaining-import-snippet filename=${filename} idx=${idx} snippet='${snip}'`;
              proc2?.stderr?.write?.(m3 + '\n');
              if (Array.isArray(log)) log.push(m3);
            }
          } catch { /* isolated */ }
        }
      } catch { /* isolated */ }

      // ESM retry: if the error is "Cannot use import statement outside
      // a module", the source has ESM syntax that looksLikeESM missed.
      // Re-run through the full ESM→CJS transform and retry eval once.
      if (err instanceof SyntaxError && /Cannot use import statement/.test((err as Error).message)) {
        try {
          const retryPrepped = prepareModuleSource(cleanSource, true);
          if (retryPrepped.source !== cleanSource) {
            const retryClean = retryPrepped.source.replace(/^\/\/#.*$/gm, '');
            // P29d: this retry wrapper must expose __wcAwaitDeps too. It did
            // not, and ESM build outputs take exactly this path (the first eval
            // throws on the import statement), so adapter-node's index.js saw
            // an undefined helper, skipped waiting for its TLA dependency and
            // handed polka an undefined handler — the original P27d failure,
            // reproduced by a wrapper the fix had missed.
            const retryScoped = domScoped ? this.domScope.prepare(filename, retryClean) : retryClean;
            const retryWrapped = `(function(exports, require, module, __filename, __dirname, __wcAwaitDeps, __wcTlaStart, __wcTlaAwait, ${DOM_ABSENT}, ${DOM_DEFINED}) {\n${retryScoped}\n})`;
            const retryFn = (0, eval)(retryWrapped + sourceUrlComment) as Function;
            retryFn(
              moduleObj.exports, requireFn, moduleObj, filename, dirname,
              (selfId: string, deps: unknown[]) => this.awaitDeps(selfId, deps),
              (selfId: string, p: unknown) => this.tlaStart(selfId, p),
              (selfId: string, v: unknown) => this.tlaAwait(selfId, v),
              this.domScope.absent, this.domScope.defined,
            );
            this.moduleCache.set(filename, moduleObj.exports);
            if (moduleObj.exports && typeof moduleObj.exports === 'object') this.exportsToId.set(moduleObj.exports as object, filename);
            this.moduleObjects.delete(filename);
            return moduleObj.exports;
          }
        } catch { /* retry failed — fall through to original throw */ }
      }

      throw err;
    }

    // Promote the in-progress entry to the completed cache (in case
    // module.exports was reassigned during the body) and remove the
    // mid-eval pointer.
    this.moduleCache.set(filename, moduleObj.exports);
    // P29d: map exports back to their module id so awaitDeps() can reason
    // about cycles. This site was missed on the first pass and it is the one
    // the common path uses.
    if (moduleObj.exports && typeof moduleObj.exports === 'object') this.exportsToId.set(moduleObj.exports as object, filename);
    this.moduleObjects.delete(filename);
    return moduleObj.exports;
  }

  private createProcess(): Record<string, unknown> {
    const proc = createProcessObject({
      env: this.options.env,
      argv: this.options.argv,
      execArgv: this.options.execArgv ?? [],
      getCwd: () => this.options.cwd,
      setCwd: (dir) => { this.options.cwd = dir; },
      stdin: this.stdin,
      writeStdout: (data) => this.writeStdout(data),
      writeStderr: (data) => this.writeStderr(data),
      onExit: (code) => { this.forceExit(code); },
      getRequireDepth: () => this.requireDepth,
      events: this.processEvents,
      terminal: this.options.terminal,
      getSelf: () => this.processObj,
      getActiveHandles: () => [...this.activeHandles],
      // Same registry require() dispatches to, so the two can't diverge.
      getBuiltinModule: (id: string) => {
        const clean = id.startsWith('node:') ? id.slice(5) : id;
        return this.builtins[clean];
      },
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

  /**
   * The file a bare `specifier` names under one of `moduleObj.paths`, when the
   * ordinary lookup has just failed with MODULE_NOT_FOUND and the module has a
   * `paths` list of its own (it read or replaced it). undefined otherwise.
   */
  private resolveViaModulePaths(specifier: string, moduleObj: object, err: unknown): string | undefined {
    if ((err as { code?: string } | null)?.code !== 'MODULE_NOT_FOUND') return undefined;
    if (typeof specifier !== 'string' || specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return undefined;
    if (!Object.prototype.hasOwnProperty.call(moduleObj, 'paths')) return undefined;
    const paths = (moduleObj as { paths?: unknown }).paths;
    if (!Array.isArray(paths)) return undefined;
    for (const dir of paths) {
      if (typeof dir !== 'string' || !dir) continue;
      try {
        const res = this.rpc.nodeResolve(`${dir.replace(/\/+$/, '')}/${specifier}`, '/');
        if (res.type === 'file' && res.path) return res.path;
      } catch { /* not under this directory */ }
    }
    return undefined;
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

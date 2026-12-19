/**
 * Factory for the `process` global object exposed to Node.js scripts.
 *
 * Extracted from NodeRuntime to keep process-related logic in one place.
 * Takes runtime dependencies as explicit arguments rather than coupling
 * to the NodeRuntime class internals.
 */

import { queueTick } from './tick-queue.js';
import { EventEmitter } from './builtins/events.js';
import { Writable, type Readable } from './builtins/stream.js';
import { StringDecoder } from './builtins/string-decoder.js';
import { createBufferModule } from './builtins/buffer.js';

const { Buffer } = createBufferModule();
import { format, inspect } from './builtins/util.js';
import { createConsoleClass } from './builtins/node-surface.js';
import { lookupChannel, structuredCloneSafe } from './builtins/ipc-channel.js';
import { bindToAsyncContext } from './builtins/async_hooks.js';

/** The Node.js version the runtime reports (`process.version`, `node -v`). */
export const NODE_VERSION = '22.12.0';
/** The npm version `npm -v` reports: the one Node.js 22.12.0 ships. */
export const NPM_VERSION = '10.9.0';

/** Error thrown by process.exit() to unwind the call stack. */
export class ProcessExitError extends Error {
  readonly exitCode: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.exitCode = code;
    this.name = 'ProcessExitError';
  }
}

/**
 * Thrown by process.exit() when it fires while a module is being loaded
 * via require() (runtime.requireDepth > 0). Caught by evalModule, which
 * halts the offending module body and returns its module.exports so a
 * CLI-entrypoint package required as a library does not kill the kernel.
 */
export class ProcessExitDuringRequireError extends Error {
  readonly exitCode: number;
  constructor(code: number) {
    super(`process.exit(${code}) during require`);
    this.exitCode = code;
    this.name = 'ProcessExitDuringRequireError';
  }
}

/** Dependencies the process object needs from the runtime. */
export interface ProcessDeps {
  /** How deep this runtime is in require(). Another runtime's depth is no business of its exit(). */
  getRequireDepth?: () => number;
  env: Record<string, string>;
  argv: string[];
  /** Options node itself consumed (`-e CODE`, `--flag`); becomes process.execArgv. */
  execArgv?: string[];
  getCwd: () => string;
  setCwd: (dir: string) => void;
  stdin: Readable;
  writeStdout: (data: string) => void;
  writeStderr: (data: string) => void;
  onExit: (code: number) => void;
  events: EventEmitter;
  /** Reference to the returned object — needed for chaining on/once. */
  getSelf: () => Record<string, unknown>;
  /**
   * Resolve a builtin for `process.getBuiltinModule(id)` (Node 22.3+).
   * Supplied by the runtime so this reads the SAME registry require() uses —
   * a second hardcoded list here would drift out of sync silently.
   */
  getBuiltinModule?: (id: string) => unknown;
  /** The resources currently keeping the runtime alive (process._getActiveHandles()). */
  getActiveHandles?: () => object[];
  /** Terminal size from spawn(…, { terminal }); 120 × 40 when none was given. */
  terminal?: { cols: number; rows: number };
}

/**
 * The size stdout/stderr report, and the 'resize' listeners on each. Node
 * emits 'resize' on both tty streams and SIGWINCH on process when the
 * terminal changes size.
 */
interface TtyState {
  cols: number;
  rows: number;
}

/**
 * process.stdout / process.stderr: Writable streams, as in Node, with the
 * tty.WriteStream members (columns, cursorTo, …) that CLIs reach for.
 *
 * Two differences from a plain Writable, both Node's own: ending or
 * destroying the stream leaves it usable (Node never closes fds 1 and 2), and
 * `pipe()` into it never ends it.
 */
function createTtyWriteStream(fd: number, write: (text: string) => void, tty: TtyState): Writable {
  const decoder = new StringDecoder('utf8');
  const stream = new Writable({
    decodeStrings: false,
    write(chunk: unknown, encoding: string, done: (err?: Error | null) => void) {
      let text: string;
      if (typeof chunk === 'string') text = encoding === 'utf8' || encoding === 'utf-8' || encoding === 'buffer' ? chunk : decoder.write((Buffer as unknown as { from(s: string, e: string): Uint8Array }).from(chunk, encoding));
      else text = decoder.write(chunk as Uint8Array);
      if (text) write(text);
      done();
    },
  });
  const members: Record<string, unknown> = {
    fd,
    isTTY: true,
    _isStdio: true,
    // Node's: the chunk is written, the stream stays open.
    end(this: Writable, chunk?: unknown, encoding?: unknown, callback?: () => void) {
      const cb = [chunk, encoding, callback].find((a) => typeof a === 'function') as (() => void) | undefined;
      if (chunk !== undefined && chunk !== null && typeof chunk !== 'function') this.write(chunk as string, typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8');
      if (cb) queueMicrotask(cb);
      return this;
    },
    destroy(this: Writable) { return this; },
    destroySoon(this: Writable) { return this; },
    getColorDepth: () => 8,
    hasColors: (count?: number) => (count ?? 2) <= 256,
    getWindowSize: () => [tty.cols, tty.rows],
    // tty.WriteStream's readline helpers. npm's progress spinner calls them
    // on process.stderr from a timer.
    cursorTo: (_x: number, _y?: number | (() => void), cb?: () => void) => { const f = typeof _y === 'function' ? _y : cb; if (f) queueMicrotask(f); return true; },
    moveCursor: (_dx: number, _dy: number, cb?: () => void) => { if (cb) queueMicrotask(cb); return true; },
    clearLine: (_dir: number, cb?: () => void) => { if (cb) queueMicrotask(cb); return true; },
    clearScreenDown: (cb?: () => void) => { if (cb) queueMicrotask(cb); return true; },
  };
  for (const [key, value] of Object.entries(members)) Object.defineProperty(stream, key, { value, writable: true, configurable: true, enumerable: false });
  Object.defineProperty(stream, 'columns', { get: () => tty.cols, enumerable: true, configurable: true });
  Object.defineProperty(stream, 'rows', { get: () => tty.rows, enumerable: true, configurable: true });
  return stream;
}

/** Resize hook stored on the process object for the runtime (not public API). */
export const TTY_RESIZE = Symbol.for('wc.ttyResize');

/**
 * Build the `process` object. This is called once per NodeRuntime
 * instance and the result is injected into every module eval scope.
 */
function heapBytes(): { used: number; total: number } {
  const m = (performance as { memory?: { usedJSHeapSize: number; totalJSHeapSize: number } }).memory;
  if (m) return { used: m.usedJSHeapSize, total: m.totalJSHeapSize };
  const host = (globalThis as { process?: { memoryUsage?: () => { heapUsed: number; heapTotal: number } } }).process;
  try { const u = host?.memoryUsage?.(); if (u && u.heapTotal) return { used: u.heapUsed, total: u.heapTotal }; } catch { /* not the host's */ }
  return { used: 0, total: 0 };
}

export function createProcessObject(deps: ProcessDeps): Record<string, unknown> {
  const tty: TtyState = {
    cols: deps.terminal?.cols ?? 120,
    rows: deps.terminal?.rows ?? 40,
  };
  const proc: Record<string, unknown> = {
    env: { ...deps.env },
    argv: ['node', ...deps.argv],
    argv0: 'node',
    cwd: () => deps.getCwd(),
    chdir: (dir: string) => deps.setCwd(dir),
    exit: (code?: number) => {
      // No code: process.exitCode's, as in Node.
      if (code === undefined || code === null) code = Number(proc.exitCode ?? 0);
      const hp = (globalThis as { __wc_host_process?: { env?: Record<string, string | undefined>; stderr?: { write: (s: string) => void } } }).__wc_host_process;
      if (hp?.env?.WC_STDERR_TEE) {
        const stack = new Error('exit').stack?.split('\n').slice(1, 8).join(' | ') ?? '';
        hp.stderr?.write(`[tee] process.exit(${code})\n[tee]   stack=${stack}\n`);
      }
      // PG-2 fix (Node-parity): real Node's process.exit IS synchronous
      // and halting, but third-party tooling (Nitro/Nuxt/citty) calls
      // process.exit(1) from sanity-check paths that fire AFTER an
      // http server has already been registered. In real Node that's
      // a programmer error (the server gets ungracefully torn down);
      // in our kernel it leaves the request handler hanging (mid-
      // handler throw unwinds past res.end). We treat process.exit(N!=0)
      // as a non-throw warning when ANY runtime in the realm has a
      // server registered on the shared bridge — fork+IPC spawns child
      // runtimes that don't own the Server themselves, but their
      // exit(1) still tears down the parent's listener via the same
      // ProcessExitError unwind. Checking the bridge directly catches
      // both cases (parent-exit and child-exit during request).
      // Exit code 0 still throws (clean shutdown signal) and
      // forceExit(N) from signal handlers is unaffected.
      const runtime = (globalThis as { __wc_current_runtime?: { writeStderr?: (s: string) => void } }).__wc_current_runtime;
      const bridge = (globalThis as { __webcontainerNetworkBridge?: { ports?: () => number[] } }).__webcontainerNetworkBridge;
      const bridgeHasPorts = (bridge?.ports?.() ?? []).length > 0;
      if ((code ?? 0) !== 0 && bridgeHasPorts) {
        try { runtime?.writeStderr?.(`[runtime] process.exit(${code}) suppressed — bridge has live ports [${bridge?.ports?.().join(',')}], treating as exitCode set\n`); } catch { /* isolated */ }
        // PG-2 L8l: capture WHO called process.exit. Stack has the
        // call site; the immediate caller is usually a framework's
        // uncaughtException handler or init-failure path. Without
        // this we only see "exit suppressed" with no clue who.
        try {
          const callStack = new Error('exit-call-site').stack ?? '';
          const top = callStack.split('\n').slice(1, 16).join(' | ');
          const lastErr = (globalThis as { __wc_last_eval_throw?: { err: unknown; filename: string; at: number } }).__wc_last_eval_throw;
          const m1 = `[wc-render] exit-suppress[${code}] call-site=${top}`;
          let m2 = '';
          if (lastErr && Date.now() - lastErr.at < 30_000) {
            const e = lastErr.err as { message?: string; stack?: string } | undefined;
            const errStack = (e?.stack ?? '').split('\n').slice(0, 12).join(' | ');
            m2 = `[wc-render] exit-suppress[${code}] last-eval-throw filename=${lastErr.filename} message=${e?.message ?? String(lastErr.err)} stack=${errStack}`;
          }
          runtime?.writeStderr?.(m1 + '\n' + (m2 ? m2 + '\n' : ''));
          const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
          if (Array.isArray(log)) {
            log.push(m1);
            if (m2) log.push(m2);
          }
        } catch { /* isolated */ }
        // PG-2 L8i: if any HTTP requests were in-flight when this
        // exit fired, the handler closures will never call res.end
        // (the throw unwound past the user's response code). Iterate
        // the set populated by http.ts portHandler and force-resolve
        // each with 500 so the bridge dispatch unblocks immediately
        // instead of hanging for the full 120s DEADLINE.
        const pending = (globalThis as { __wc_pending_http_resolvers?: Set<() => void> }).__wc_pending_http_resolvers;
        if (pending && pending.size > 0) {
          try { runtime?.writeStderr?.(`[runtime]   flushing ${pending.size} in-flight HTTP handler(s) with 500\n`); } catch { /* isolated */ }
          const snapshot = Array.from(pending);
          pending.clear();
          for (const fn of snapshot) {
            try { fn(); } catch { /* isolated */ }
          }
        }
        // PG-2 L8k: mark the HTTP server as dead. Subsequent handler-
        // invokes see this flag and respond 503 immediately instead
        // of awaiting forever. Reasoning: when process.exit fires
        // mid-init (nitro's first-request scan throws), the framework's
        // internal Promise chain (e.g. nuxt's cached firstRequestInit
        // promise) is abandoned in a pending state. Any subsequent
        // request awaits the same cached promise — which never
        // resolves because its origin closure was force-aborted.
        // Without this flag, the second request hangs the full 120s.
        // The 503 response includes the suppressed exit code so the
        // caller can tell init-failed from gateway-timeout.
        try {
          (globalThis as { __wc_http_server_dead?: number }).__wc_http_server_dead = code ?? 1;
        } catch { /* isolated */ }
        proc.exitCode = code;
        return;
      }
      // Second suppress: CAC (the argv parser shared by Vite + every
      // framework that wraps Vite — sveltekit, qwik, realapp) calls
      // process.exit(1) from inside its command-handler eval when a
      // sync throw bubbles out of the handler. This fires DURING
      // dev-server init, BEFORE listen() runs, so the bridge-has-
      // ports gate above doesn't trip. The success path through CAC
      // never calls exit() at all, so suppressing exit(N≠0) whenever
      // `CAC.eval` is on the call stack is safe for the green
      // frameworks (vite, vite-react-ts, vite-vue-ts, vite-solid-ts,
      // vite-preact-ts) — verified by the framework matrix.
      // Documented in tests/FRAMEWORK-MATRIX-2026-05-19.md.
      const stack = new Error().stack ?? '';
      if ((code ?? 0) !== 0 && /\bCAC\.eval\b/.test(stack)) {
        // Surface the in-flight throw CAC was about to convert to an
        // exit. The kernel's evalModule catch stashes the most recent
        // error on `globalThis.__wc_last_eval_throw` — if it fired in
        // the last 5 s, log its filename + first 8 stack lines so the
        // failing-module file:line is visible in dev.output.
        const slot = (globalThis as { __wc_last_eval_throw?: { err: unknown; filename: string; at: number } }).__wc_last_eval_throw;
        if (slot && Date.now() - slot.at < 5000) {
          const e = slot.err as { message?: string; stack?: string } | undefined;
          const headStack = (e?.stack ?? '').split('\n').slice(0, 8).join('\n');
          const msg =
            `[wc-cac-throw] CAC was about to exit(${code}); underlying throw from ${slot.filename}:\n`
            + `  message: ${e?.message ?? String(slot.err)}\n`
            + `  stack-head:\n${headStack}\n`;
          // Write to BOTH the inner runtime (visible to guests
          // capturing stderr) and the host process stderr (visible
          // in vitest output even when the inner runtime's stderr
          // stream isn't being read by the test page). Without the
          // host write, the suppress fires invisibly during dev-
          // server init.
          try { runtime?.writeStderr?.(msg); } catch { /* isolated */ }
          try { hp?.stderr?.write(msg); } catch { /* isolated */ }
        }
        if (hp?.env?.WC_DEBUG_EXIT) {
          try { hp.stderr?.write(`[wc-exit] suppressed exit(${code}) via CAC.eval stack frame\n`); } catch { /* ignore */ }
        }
        try { runtime?.writeStderr?.(`[runtime] process.exit(${code}) suppressed — CAC argv-parser exit path, dev-server init continuing\n`); } catch { /* isolated */ }
        proc.exitCode = code;
        return;
      }
      // process.exit(N) fired while a module is mid-require (a CLI
      // entrypoint package pulled in as a library reacts to the host's
      // argv/env/cwd by calling exit). Don't tear down the runtime:
      // throw a marker evalModule converts into a halt of the offending
      // module body + a return of its already-built exports. Same
      // intent as the PG-2/CAC suppress paths above, generalized to the
      // require path.
      const rtForReq = (globalThis as { __wc_current_runtime?: { requireDepth?: number; writeStderr?: (s: string) => void } }).__wc_current_runtime;
      if ((deps.getRequireDepth ? deps.getRequireDepth() : rtForReq?.requireDepth ?? 0) > 0) {
        try { rtForReq?.writeStderr?.(`[runtime] process.exit(${code ?? 0}) during require — halting module body, runtime stays alive\n`); } catch { /* isolated */ }
        proc.exitCode = code ?? 0;
        throw new ProcessExitDuringRequireError(code ?? 0);
      }
      deps.onExit(code ?? 0);
      throw new ProcessExitError(code ?? 0);
    },
    // No domain is active (node:domain is not provided); Node reports null.
    domain: null,
    // process.ref/unref(obj): call the object's own ref/unref, if it has one.
    ref: (obj: unknown) => {
      const o = obj as { ref?: () => void; [k: symbol]: unknown } | null | undefined;
      const fn = o?.[Symbol.for('nodejs.ref')] ?? o?.ref;
      if (typeof fn === 'function') fn.call(o);
    },
    unref: (obj: unknown) => {
      const o = obj as { unref?: () => void; [k: symbol]: unknown } | null | undefined;
      const fn = o?.[Symbol.for('nodejs.unref')] ?? o?.unref;
      if (typeof fn === 'function') fn.call(o);
    },
    pid: 1,
    ppid: 0,
    kill: (_pid?: number, _signal?: string | number) => { /* no-op in WebContainer */ },
    platform: 'linux',
    arch: 'x64',
    // Report Node 22 LTS. Modern tooling (Vite 7+, Next 15+, TS 5.5+)
    // refuses to start on anything older than Node 20.19 / 22.12.
    // We don't actually implement Node 22 semantics; this is a
    // compatibility identifier, not a runtime promise. If a package
    // branches on process.versions.node to pick code paths, it gets
    // the new-Node branch — which is usually fewer polyfills, more
    // native-feature use, which is what we want anyway.
    version: `v${NODE_VERSION}`,
    // `webcontainer` is the signal Next.js's SWC loader checks to decide
    // whether to skip native-binding probes and load the WASM build
    // first (next/dist/build/swc/index.js: isWebContainer →
    // shouldLoadWasmFallbackFirst). StackBlitz sets this; we match.
    versions: { node: NODE_VERSION, v8: '12.4.254', modules: '127', webcontainer: '1.0.0' },
    release: { name: 'node' },
    // process.features — compile-time Node feature flags. Mocha
    // (cypress-multi-reporters → mocha/lib/nodejs/esm-utils.js:133)
    // checks `process.features.require_module` to choose between
    // require(esm) fast-path and import()+fallback. process.versions.node
    // claims 22.12 LTS; in 22.12, require_module defaults true.
    features: {
      inspector: false,
      debug: false,
      uv: true,
      ipv6: true,
      tls_alpn: true,
      tls_sni: true,
      tls_ocsp: true,
      tls: true,
      cached_builtins: true,
      require_module: true,
      typescript: false,
    },
    title: 'node',
    execPath: '/usr/local/bin/node',
    execArgv: [...(deps.execArgv ?? [])],

    stdin: Object.assign(deps.stdin, {
      isTTY: true,
      isRaw: false,
      setRawMode(mode: boolean) { (this as { isRaw: boolean }).isRaw = mode; return this; },
    }),
    stdout: createTtyWriteStream(1, deps.writeStdout, tty),
    stderr: createTtyWriteStream(2, deps.writeStderr, tty),

    nextTick: (fn: Function, ...args: unknown[]) => {
      const bound = bindToAsyncContext(fn as (...a: never[]) => unknown) as Function;
      queueTick(() => bound(...args));
    },
    // Real Node's process.hrtime is dual-shaped:
    //   - hrtime() / hrtime(prev) — function form, returns [s, ns]
    //   - hrtime.bigint() — returns bigint nanoseconds since epoch
    // semver, npm pre-v7, npm-script-runner, and older test runners
    // all call the array form. A bare object with just .bigint
    // throws 'hrtime is not a function' on them.
    hrtime: Object.assign(
      function hrtime(prev?: [number, number]): [number, number] {
        const ns = BigInt(Math.floor(performance.now() * 1e6));
        let s = Number(ns / 1_000_000_000n);
        let r = Number(ns % 1_000_000_000n);
        if (prev) {
          s -= prev[0];
          r -= prev[1];
          if (r < 0) { s -= 1; r += 1_000_000_000; }
        }
        return [s, r];
      },
      {
        bigint: () => BigInt(Math.floor(performance.now() * 1e6)),
      }
    ),
    // The JS heap is all the platform reports; rss stands in as its size.
    memoryUsage: Object.assign(() => {
      const heap = heapBytes();
      return { rss: heap.total, heapTotal: heap.total, heapUsed: heap.used, external: 0, arrayBuffers: 0 };
    }, { rss: () => heapBytes().total }),
    cpuUsage: () => ({ user: 0, system: 0 }),
    uptime: () => performance.now() / 1000,

    // `process.umask([mask])` — POSIX-only API. Older npm packages
    // (bin-build, decompress, fstream, tar, …) call this at module
    // load time or inside file-extraction paths to mask file modes.
    // In a sandbox we have no real umask; return 0 (the most common
    // CI/container default) and silently accept any set-mask call.
    // Unblocks the mega-matrix entries for bin-build, decompress,
    // fstream that otherwise throw "process.umask is not a function".
    umask: (_mask?: number) => 0,

    /**
     * `process.getBuiltinModule(id)` — Node 22.3+. Returns a builtin without
     * going through require(), which is why packages reach for it: bundlers
     * can't rewrite it. @mikro-orm/core probes
     * `process.getBuiltinModule?.('node:async_hooks')` and throws
     * "AsyncLocalStorage not available" when it comes back undefined — the
     * async_hooks polyfill was present and correct all along, merely
     * unreachable by this route.
     *
     * Returns undefined for a non-builtin, matching Node (it does not throw).
     */
    getBuiltinModule: (id: string) => {
      try { return deps.getBuiltinModule?.(id); } catch { return undefined; }
    },

    // `process.binding(name)` — deprecated internal Node API still used by
    // some packages (e.g. detect-libc, node-ipc). Return empty objects so
    // callers that probe for bindings don't crash.
    binding: (name: string) => {
      if (name === 'natives') {
        // Node maps each built-in id to its JS source. The sources do not
        // exist here; the ids do, and "is this a core module?" is what the
        // callers (`cli`, old graceful-fs shims) ask of it.
        const ids = ((deps.getBuiltinModule?.('module') as { builtinModules?: string[] } | undefined)?.builtinModules) ?? [];
        return Object.fromEntries(ids.filter((id) => !id.includes('/')).map((id) => [id, '']));
      }
      if (name === 'constants') {
        // Node's shape: NESTED per subsystem (the flat view is the `constants`
        // module). Served from the live builtins so the tables cannot drift;
        // this was `{ os: { signals: {} }, fs: {}, crypto: {} }`, which made
        // `process.binding('constants').os.errno.EBADF` throw.
        const sub = (id: string): Record<string, unknown> => {
          try { return ((deps.getBuiltinModule?.(id) as { constants?: Record<string, unknown> } | undefined)?.constants) ?? {}; }
          catch { return {}; }
        };
        return { os: sub('os'), fs: sub('fs'), crypto: sub('crypto'), zlib: sub('zlib'), trace: {} };
      }
      if (name === 'timer_wrap') return { TIMERWRAP: function TIMERWRAP() {} };
      // process.binding('async_wrap') — async-hook-jl reads
      // `binding('async_wrap').Providers.TIMERWRAP` at module-init.
      // Same shape as Node's legacy enum (frozen since v8.x); the
      // hook callbacks are no-ops because the kernel doesn't fire
      // async-hook events. Numeric values are unique-but-arbitrary —
      // consumers iterate the enum keys or read named members; none
      // checks the actual numeric.
      if (name === 'async_wrap') return {
        Providers: {
          NONE: 0, TIMERWRAP: 1, TCPWRAP: 2, TCPCONNECTWRAP: 3, TCPSERVERWRAP: 4,
          UDPWRAP: 5, UDPSENDWRAP: 6, PIPEWRAP: 7, PIPECONNECTWRAP: 8, PIPESERVERWRAP: 9,
          TTYWRAP: 10, FSEVENTWRAP: 11, FSREQWRAP: 12, GETADDRINFOREQWRAP: 13,
          GETNAMEINFOREQWRAP: 14, HTTPPARSER: 15, JSSTREAM: 16, QUERYWRAP: 17,
          SHUTDOWNWRAP: 18, SIGNALWRAP: 19, STATWATCHER: 20, TIMERWRAP_LEGACY: 21,
          WRITEWRAP: 22, ZLIB: 23, SSLCONNECTION: 24, PBKDF2REQUEST: 25,
          RANDOMBYTESREQUEST: 26, TLSWRAP: 27, Microtask: 28, Timeout: 29,
          Immediate: 30, TickObject: 31, PROMISE: 32,
        },
        setupHooks: () => { /* no-op: kernel never fires async-hook events */ },
        enable: () => { /* no-op */ },
        disable: () => { /* no-op */ },
        async_hook_fields: new Uint32Array(4),
        async_id_fields: new Float64Array(2),
        pushAsyncIds: () => { /* no-op */ },
        popAsyncIds: () => true,
        clearAsyncIdStack: () => { /* no-op */ },
      };
      if (name === 'tcp_wrap') return { TCP: function TCP() {}, TCPConnectWrap: function TCPConnectWrap() {}, constants: { SOCKET: 0, SERVER: 1 } };
      if (name === 'pipe_wrap') return { Pipe: function Pipe() {}, PipeConnectWrap: function PipeConnectWrap() {}, constants: { SOCKET: 0, SERVER: 1, IPC: 2 } };
      if (name === 'util') return { getHiddenValue: () => undefined, setHiddenValue: () => undefined, kPending: 0, kFulfilled: 1, kRejected: 2 };
      if (name === 'uv') return { errname: (_e: number) => 'UNKNOWN' };
      if (name === 'config') return { hasIntl: true, hasTracing: false };
      return {};
    },
    _linkedBinding: () => ({}),
    dlopen: () => { throw new Error('process.dlopen: native modules not available in WebContainer'); },

    // Node 20+ / tool-chain glue. Not meaningful in WebContainer but tools
    // like Vite 7 call these unconditionally during boot.
    setSourceMapsEnabled: (_v: boolean) => { /* no-op */ },
    getSourceMapsEnabled: () => false,
    setUncaughtExceptionCaptureCallback: () => { /* no-op */ },
    hasUncaughtExceptionCaptureCallback: () => false,
    // Minimal report API. Must return a Node-shaped object: rollup's
    // dist/native.js computes libc via
    // `!process.report.getReport().header.glibcVersionRuntime` to pick its
    // platform binding — an empty string here made `.header` undefined and
    // threw before rollup could even load (blocking `vite build`). Report
    // glibc (truthy glibcVersionRuntime) so rollup resolves the -gnu binding,
    // which the runtime then routes to @rollup/wasm-node.
    report: {
      getReport: () => ({
        header: {
          glibcVersionRuntime: '2.31',
          glibcVersion: '2.31',
          arch: 'x64',
          platform: 'linux',
        },
      }),
      writeReport: () => '',
    },

    // Event system — delegates to the runtime's EventEmitter
    on: (event: string, listener: (...args: unknown[]) => void) => {
      deps.events.on(event, listener);
      return deps.getSelf();
    },
    once: (event: string, listener: (...args: unknown[]) => void) => {
      deps.events.once(event, listener);
      return deps.getSelf();
    },
    off: (event: string, listener: (...args: unknown[]) => void) => {
      deps.events.off(event, listener);
      return deps.getSelf();
    },
    // EventEmitter aliases: addListener / prependListener / prependOnceListener.
    // Next.js's dev-server boot path calls `process.addListener('uncaughtException', …)`
    // before any of its banners print. Real Node's process inherits from
    // EventEmitter so all of these work — we have to expose them manually.
    addListener: (event: string, listener: (...args: unknown[]) => void) => {
      deps.events.on(event, listener);
      return deps.getSelf();
    },
    prependListener: (event: string, listener: (...args: unknown[]) => void) => {
      // EventEmitter.prependListener inserts at index 0 — our emitter
      // doesn't distinguish ordering for our use cases, so a regular
      // `on` is observationally equivalent for guest code that just
      // wants the handler attached.
      deps.events.on(event, listener);
      return deps.getSelf();
    },
    prependOnceListener: (event: string, listener: (...args: unknown[]) => void) => {
      deps.events.once(event, listener);
      return deps.getSelf();
    },
    removeListener: (event: string, listener: (...args: unknown[]) => void) => {
      deps.events.off(event, listener);
      return deps.getSelf();
    },
    removeAllListeners: (event?: string) => {
      deps.events.removeAllListeners(event);
      return deps.getSelf();
    },
    emit: (event: string, ...args: unknown[]) => {
      deps.events.emit(event, ...args);
      return true;
    },
    listeners: (event: string) => deps.events.listeners(event),
    listenerCount: (event: string) => deps.events.listenerCount(event),
    rawListeners: (event: string) => deps.events.listeners(event),
    eventNames: () => deps.events.eventNames(),
    setMaxListeners: (_n: number) => deps.getSelf(),
    getMaxListeners: () => deps.events.getMaxListeners(),
    emitWarning: (warning: unknown, typeOrOptions?: unknown, code?: unknown, _ctor?: unknown) => {
      let type = 'Warning';
      let detail: string | undefined;
      if (typeOrOptions !== null && typeof typeOrOptions === 'object') {
        const o = typeOrOptions as { type?: string; code?: string; detail?: string };
        type = o.type ?? type; code = o.code; detail = o.detail;
      } else if (typeof typeOrOptions === 'string') type = typeOrOptions;
      let w: Error & { code?: unknown; detail?: string };
      if (warning instanceof Error) w = warning;
      else if (typeof warning === 'string') {
        w = new Error(warning);
        w.name = type;
        if (code !== undefined) w.code = code;
        if (detail !== undefined) w.detail = detail;
      } else {
        throw Object.assign(new TypeError(`The "warning" argument must be of type string or an instance of Error. Received ${warning === null || warning === undefined ? warning : `type ${typeof warning}`}`), { code: 'ERR_INVALID_ARG_TYPE' });
      }
      queueMicrotask(() => {
        try { deps.events.emit('warning', w); } catch { /* a listener threw */ }
        // Node's own handler: printed whether or not anyone listens.
        const prefix = typeof w.code === 'string' ? `[${w.code}] ` : '';
        let text = `(node:${proc.pid}) ${prefix}${w.name}: ${w.message}\n`;
        if (w.detail) text += `${w.detail}\n`;
        if (!warned) { warned = true; text += '(Use `node --trace-warnings ...` to show where the warning was created)\n'; }
        deps.writeStderr(text);
      });
    },
  };

  let warned = false;
  // process.exitCode takes integers (or their strings), null and undefined.
  let exitCode: number | string | undefined;
  Object.defineProperty(proc, 'exitCode', {
    get: () => exitCode,
    set: (value: unknown) => {
      if (value === null || value === undefined) { exitCode = undefined; return; }
      const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof n !== 'number' || Number.isNaN(n)) {
        const shown = typeof value === 'string' ? `type string ('${value}')` : `type ${typeof value} (${String(value)})`;
        throw Object.assign(new TypeError(`The "code" argument must be of type number. Received ${shown}`), { code: 'ERR_INVALID_ARG_TYPE' });
      }
      if (!Number.isInteger(n)) throw Object.assign(new RangeError(`The value of "code" is out of range. It must be an integer. Received ${n}`), { code: 'ERR_OUT_OF_RANGE' });
      exitCode = value as number | string;
    },
    enumerable: true,
    configurable: true,
  });

  // IPC wiring (child side). When this process was launched by a
  // child_process.fork() in another runtime, the env contains
  // NODE_CHANNEL_FD pointing at a realm-shared IpcChannel. We wire
  // `process.send` / `process.on('message')` / `process.connected` /
  // `process.disconnect()` against that channel.
  //
  // Real Node uses libuv pipes between separate OS processes; we use
  // EventEmitters within one JS realm. The user-observable contract
  // is the same.
  const channelFd = deps.env.NODE_CHANNEL_FD;
  if (channelFd) {
    const channelId = parseInt(channelFd, 10);
    const channel = Number.isFinite(channelId) ? lookupChannel(channelId) : undefined;
    if (channel) {
      proc.connected = true;
      proc.send = (msg: unknown, _sendHandleOrCb?: unknown, _optionsOrCb?: unknown, cb?: (err: Error | null) => void) => {
        if (!channel.childConnected) {
          if (cb) queueMicrotask(() => cb(new Error('channel closed')));
          return false;
        }
        const cloned = structuredCloneSafe(msg);
        // Fire on the parent's emitter (parent listens here). Wrap in
        // try/catch so a ProcessExitError thrown by a peer listener
        // (e.g. parent calls `process.exit(0)` from its on('message'))
        // doesn't escape to the host realm as an uncaught exception.
        // The peer runtime's own exit handler tears down its state.
        queueMicrotask(() => {
          try { channel.parentEmitter.emit('message', cloned); }
          catch (e) { if (!(e instanceof ProcessExitError)) throw e; }
        });
        if (cb) queueMicrotask(() => cb(null));
        return true;
      };
      proc.disconnect = () => {
        if (!channel.childConnected) return;
        channel.parentConnected = false;
        channel.childConnected = false;
        proc.connected = false;
        queueMicrotask(() => {
          try { channel.parentEmitter.emit('disconnect'); }
          catch (e) { if (!(e instanceof ProcessExitError)) throw e; }
        });
        queueMicrotask(() => {
          try { channel.childEmitter.emit('disconnect'); }
          catch (e) { if (!(e instanceof ProcessExitError)) throw e; }
        });
      };
      // Forward message/disconnect events through the child runtime's
      // process events object so existing on/once/off plumbing works.
      channel.childEmitter.on('message', (m) => deps.events.emit('message', m));
      channel.childEmitter.on('disconnect', () => {
        proc.connected = false;
        deps.events.emit('disconnect');
      });
    }
  }

  completeProcess(proc, deps);

  // The runtime calls this when the host resizes the terminal.
  proc[TTY_RESIZE as unknown as string] = (cols: number, rows: number) => {
    if (!(cols > 0 && rows > 0) || (cols === tty.cols && rows === tty.rows)) return;
    tty.cols = cols;
    tty.rows = rows;
    for (const key of ['stdout', 'stderr'] as const) {
      try { (proc[key] as { emit(e: string): boolean }).emit('resize'); } catch { /* a listener threw; Node would crash the process, we keep going */ }
    }
    try { deps.events.emit('SIGWINCH', 'SIGWINCH'); } catch { /* same */ }
  };
  return proc;
}

/**
 * Members the surface census found missing from `process`. Each does what it
 * says or reports honestly that there is nothing to report (no cgroup limit,
 * no accepted NODE_OPTIONS flags); none pretends.
 */
function completeProcess(proc: Record<string, unknown>, deps: ProcessDeps): void {
  const add = (key: string, value: unknown): void => { if (proc[key] === undefined) proc[key] = value; };
  const os = (): { userInfo?: () => { uid: number; gid: number }; freemem?: () => number } =>
    (deps.getBuiltinModule?.('os') as { userInfo?: () => { uid: number; gid: number }; freemem?: () => number } | undefined) ?? {};
  // The one user the container has — the same answer os.userInfo() gives.
  const uid = (): number => os().userInfo?.().uid ?? 1000;
  const gid = (): number => os().userInfo?.().gid ?? 1000;
  add('getuid', uid);
  add('geteuid', uid);
  add('getgid', gid);
  add('getegid', gid);
  add('getgroups', () => [gid()]);
  // Changing identity needs privileges the container's one user lacks.
  // Setting the id it already has succeeds, as it does for a Node process.
  const eperm = (syscall: string): Error => Object.assign(new Error('EPERM, Operation not permitted'), { code: 'EPERM', errno: 1, syscall });
  for (const [name, current] of [['setuid', uid], ['seteuid', uid], ['setgid', gid], ['setegid', gid]] as const) {
    add(name, (id: number | string) => {
      if (typeof id !== 'number' && typeof id !== 'string') throw Object.assign(new TypeError(`The "id" argument must be one of type number or string. Received ${typeof id}`), { code: 'ERR_INVALID_ARG_TYPE' });
      if (id === current() || (typeof id === 'string' && id === (os().userInfo?.() as { username?: string } | undefined)?.username)) return;
      throw eperm(name);
    });
  }
  add('setgroups', (groups: unknown) => {
    if (!Array.isArray(groups)) throw Object.assign(new TypeError('The "groups" argument must be an instance of Array.'), { code: 'ERR_INVALID_ARG_TYPE' });
    throw eperm('setgroups');
  });
  add('initgroups', (_user: unknown, _extraGroup: unknown) => { throw eperm('initgroups'); });
  // One thread: its CPU time is the process's.
  add('threadCpuUsage', (prev?: { user: number; system: number }) => {
    const cur = (proc.cpuUsage as () => { user: number; system: number })();
    return prev ? { user: cur.user - prev.user, system: cur.system - prev.system } : cur;
  });
  add('sourceMapsEnabled', false);
  add('openStdin', () => {
    const stdin = proc.stdin as { resume?: () => unknown } | undefined;
    stdin?.resume?.();
    return stdin;
  });
  // process.finalization: callbacks run at 'exit' (or 'beforeExit') for
  // objects still alive, as in Node; unregister drops them.
  {
    type Entry = { ref: WeakRef<object>; cb: (obj: object, event: string) => void; event: string };
    const entries: Entry[] = [];
    let hooked = false;
    const hook = (): void => {
      if (hooked) return;
      hooked = true;
      const on = proc.on as ((e: string, f: () => void) => void) | undefined;
      for (const event of ['exit', 'beforeExit']) {
        on?.call(proc, event, () => {
          for (const e of entries.splice(0).filter((x) => x.event === event || (entries.push(x), false))) {
            const obj = e.ref.deref();
            if (obj) e.cb(obj, event);
          }
        });
      }
    };
    const register = (event: string) => (obj: object, cb: (obj: object, event: string) => void) => {
      if (obj === null || (typeof obj !== 'object' && typeof obj !== 'function')) throw Object.assign(new TypeError('The "obj" argument must be of type object.'), { code: 'ERR_INVALID_ARG_TYPE' });
      if (typeof cb !== 'function') throw Object.assign(new TypeError('The "callback" argument must be of type function.'), { code: 'ERR_INVALID_ARG_TYPE' });
      hook();
      entries.push({ ref: new WeakRef(obj), cb, event });
    };
    add('finalization', {
      register: register('exit'),
      registerBeforeExit: register('beforeExit'),
      unregister: (obj: object) => {
        for (let i = entries.length - 1; i >= 0; i--) if (entries[i].ref.deref() === obj) entries.splice(i, 1);
      },
    });
  }

  // abort() and reallyExit() end the process; 134 is 128 + SIGABRT.
  add('abort', () => (proc.exit as (code: number) => never)(134));
  add('reallyExit', (code?: number) => (proc.exit as (code: number) => never)(code ?? 0));
  add('_exiting', false);

  add('availableMemory', () => os().freemem?.() ?? 0);
  // 0 is Node's answer when no memory limit is imposed on the process.
  add('constrainedMemory', () => 0);
  add('resourceUsage', () => {
    const cpu = (proc.cpuUsage as () => { user: number; system: number })();
    const mem = (proc.memoryUsage as () => { rss: number })();
    return {
      userCPUTime: cpu.user, systemCPUTime: cpu.system, maxRSS: Math.round(mem.rss / 1024),
      sharedMemorySize: 0, unsharedDataSize: 0, unsharedStackSize: 0, minorPageFault: 0, majorPageFault: 0,
      swappedOut: 0, fsRead: 0, fsWrite: 0, ipcSent: 0, ipcReceived: 0, signalsCount: 0,
      voluntaryContextSwitches: 0, involuntaryContextSwitches: 0,
    };
  });
  // No NODE_OPTIONS flag is honoured here, so none is "allowed".
  add('allowedNodeEnvironmentFlags', new Set<string>());
  add('config', Object.freeze({
    target_defaults: Object.freeze({ cflags: [], default_configuration: 'Release', defines: [], include_dirs: [], libraries: [] }),
    variables: Object.freeze({ host_arch: proc.arch, target_arch: proc.arch, napi_build_version: '0', node_shared: false, node_use_openssl: false, v8_enable_i18n_support: 1 }),
  }));
  add('debugPort', 9229);

  const handles = (): object[] => { try { return deps.getActiveHandles?.() ?? []; } catch { return []; } };
  add('_getActiveHandles', handles);
  add('_getActiveRequests', () => []);
  add('getActiveResourcesInfo', () => handles().map((h) => (h as { constructor?: { name?: string } })?.constructor?.name || 'Handle'));

  add('_rawDebug', (...args: unknown[]) => deps.writeStderr(format(...args) + '\n'));

  // process.loadEnvFile(path = '.env') — variables already set win.
  add('loadEnvFile', (path: unknown = '.env') => {
    const fs = deps.getBuiltinModule?.('fs') as { readFileSync(p: unknown, enc: string): string };
    const util = deps.getBuiltinModule?.('util') as { parseEnv(text: string): Record<string, string> };
    const parsed = util.parseEnv(fs.readFileSync(path, 'utf8'));
    const env = proc.env as Record<string, string | undefined>;
    for (const [key, value] of Object.entries(parsed)) if (env[key] === undefined) env[key] = value;
  });
}

let consoleClass: unknown;
/** console.Console — one class for every console object of the realm. */
function getConsoleClass(): unknown {
  return (consoleClass ??= createConsoleClass(format, inspect));
}

/**
 * Build a `console` object that captures output through the runtime's
 * stdout/stderr writers.
 */
export function createConsoleObject(
  writeStdout: (data: string) => void,
  writeStderr: (data: string) => void
): Record<string, unknown> {
  // Use util.inspect so Errors, objects with non-enumerable props,
  // circular references, Sets/Maps, etc. render readably. The old
  // JSON.stringify path printed `console.log(error)` as '{}' because
  // Error props are non-enumerable.
  // util.format: printf-style specifiers in the first argument, the rest
  // appended. (This used to join the arguments, so
  // `console.log('port %d', 3000)` printed "port %d 3000".)
  const formatArgs = (...args: unknown[]): string => format(...args);

  // console.group() indents what follows, on both streams.
  let indent = '';
  const indented = (write: (data: string) => void) => (data: string): void =>
    write(indent ? data.replace(/^(?=[^\n])/gm, indent) : data);
  writeStdout = indented(writeStdout);
  writeStderr = indented(writeStderr);
  const group = (...args: unknown[]): void => {
    if (args.length) writeStdout(formatArgs(...args) + '\n');
    indent += '  ';
  };

  return {
    log: (...args: unknown[]) => writeStdout(formatArgs(...args) + '\n'),
    info: (...args: unknown[]) => writeStdout(formatArgs(...args) + '\n'),
    warn: (...args: unknown[]) => writeStderr(formatArgs(...args) + '\n'),
    error: (...args: unknown[]) => {
      // Dump any Error-typed args with full stack so we surface the
      // real cause of dev-server boot failures. Vite's logger passes
      // { error: e } as its second arg; format that specially.
      //
      // PG-2 L8p: also handle Error-LIKE objects that aren't
      // instanceof Error. Cross-realm Errors fail instanceof checks
      // even though they have all the Error properties; jiti-compiled
      // modules and worker thread crossings can produce such objects.
      // Real Node's util.inspect detects Error shape by duck-typing
      // (.name + .message + .stack) — we match that here so the [err]
      // prefix + trace push fire identically.
      const isErrorLike = (v: unknown): v is Error => {
        if (v instanceof Error) return true;
        if (!v || typeof v !== 'object') return false;
        const e = v as Record<string, unknown>;
        return typeof e.message === 'string'
          && typeof e.stack === 'string'
          && (typeof e.name === 'string' || typeof e.code === 'string');
      };
      // PG-2 diagnostic: dump shape of EVERY non-string arg so we
      // can see what citty's console.error(error, "\n") actually
      // receives when error isn't an Error instance. Only the first
      // arg per call to keep noise down.
      try {
        const a0 = args[0];
        const trace = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
        if (Array.isArray(trace) && a0 !== undefined) {
          const t = typeof a0;
          if (t === 'object' && a0) {
            const tag = Object.prototype.toString.call(a0);
            const keys = Object.getOwnPropertyNames(a0).slice(0, 10).join(',');
            const proto = Object.getPrototypeOf(a0);
            const protoCtor = proto?.constructor?.name ?? 'null-proto';
            const msg = (a0 as Record<string, unknown>).message ?? '(no message)';
            const msgStr = typeof msg === 'string' ? msg.slice(0, 120) : String(msg).slice(0, 120);
            trace.push(`[wc-render] console-error-arg-shape kind=object tag=${tag} proto=${protoCtor} keys=${keys} msg=${msgStr}`);
          } else if (t === 'string') {
            // Capture ALL string args (was: ENOENT-only). Routes like
            // Next's router-server.js fallback `res.end("Internal Server
            // Error")` produce string-only console.error logs in the
            // catch path, and we need those visible in the trace dump
            // to diagnose handler-return status=500 cases.
            const callStack = new Error('console-error-string-arg').stack ?? '';
            const top = callStack.split('\n').slice(0, 12).join(' | ');
            trace.push(`[wc-render] console-error-arg-shape kind=string value='${(a0 as string).slice(0, 400)}' stack=${top}`);
          } else {
            trace.push(`[wc-render] console-error-arg-shape kind=${t} value='${String(a0).slice(0, 100)}'`);
          }
        }
      } catch { /* isolated */ }
      for (const a of args) {
        if (isErrorLike(a)) {
          writeStderr(`[err] ${a.name}: ${a.message}\n${a.stack ?? ''}\n`);
          // PG-2 L8l (extended): also push to __wc_trace_log so
          // caught-error logs (citty's runMain catch does
          // `console.error(error, "\n")`) become visible in the
          // /tmp/pg2-nuxt-fail.json trace harvest. Without this, the
          // [err] line lands in stderr but the trace_log only sees
          // the framework's downstream metadata. uncaught[N] format
          // matches the unhandled-rejection.ts listener output so
          // both sources share the same trace shape.
          try {
            const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
            if (Array.isArray(log)) {
              const top = (a.stack ?? '').split('\n').slice(0, 16).join(' | ');
              const ord = ((globalThis as { __wc_console_error_count?: number }).__wc_console_error_count = ((globalThis as { __wc_console_error_count?: number }).__wc_console_error_count ?? 0) + 1);
              log.push(`[wc-render] uncaught[${ord}] kind=console.error msg=${a.message} stack=${top}`);
            }
          } catch { /* isolated */ }
        } else if (a && typeof a === 'object' && 'error' in (a as Record<string, unknown>)) {
          const inner = (a as Record<string, unknown>).error;
          if (inner instanceof Error) {
            writeStderr(`[err.nested] ${inner.name}: ${inner.message}\n${inner.stack ?? ''}\n`);
            try {
              const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
              if (Array.isArray(log)) {
                const top = (inner.stack ?? '').split('\n').slice(0, 16).join(' | ');
                const ord = ((globalThis as { __wc_console_error_count?: number }).__wc_console_error_count = ((globalThis as { __wc_console_error_count?: number }).__wc_console_error_count ?? 0) + 1);
                log.push(`[wc-render] uncaught[${ord}] kind=console.error.nested msg=${inner.message} stack=${top}`);
              }
            } catch { /* isolated */ }
          } else {
            writeStderr(`[err.nested-primitive] ${typeof inner}=${JSON.stringify(inner)}\n`);
          }
        }
      }
      writeStderr(formatArgs(...args) + '\n');
    },
    debug: (...args: unknown[]) => writeStdout(formatArgs(...args) + '\n'),
    dir: (obj: unknown) => writeStdout(JSON.stringify(obj, null, 2) + '\n'),
    trace: (...args: unknown[]) => {
      writeStderr(
        'Trace: ' + formatArgs(...args) + '\n' + new Error().stack + '\n'
      );
    },
    assert: (val: unknown, ...args: unknown[]) => {
      if (!val) writeStderr('Assertion failed: ' + formatArgs(...args) + '\n');
    },
    // Real console.time / timeEnd / timeLog with ms precision via
    // performance.now(). The stubs that came before silently dropped
    // every call, breaking any caller that assumed `console.time(label)
    // … console.timeEnd(label)` actually printed elapsed time
    // (Webpack, Vite's perf plugin, and many of our own dev scripts).
    table: (data: unknown) => writeStdout(JSON.stringify(data, null, 2) + '\n'),
    clear: () => {},
    group,
    groupCollapsed: group,
    groupEnd: () => { indent = indent.slice(0, -2); },
    dirxml: (...args: unknown[]) => writeStdout(formatArgs(...args) + '\n'),
    Console: getConsoleClass(),
    ...buildTimeAndCount(writeStdout, writeStderr),
  };
}

/**
 * Returns a fresh `time/timeLog/timeEnd/count/countReset` quintuplet.
 * Each console object owns its own label registry so concurrent
 * runtimes don't trample each other's timers / counters.
 */
function buildTimeAndCount(
  writeStdout: (s: string) => void,
  writeStderr: (s: string) => void,
): {
  time: (label?: string) => void;
  timeEnd: (label?: string) => void;
  timeLog: (label?: string, ...args: unknown[]) => void;
  count: (label?: string) => void;
  countReset: (label?: string) => void;
} {
  const timers = new Map<string, number>();
  const counts = new Map<string, number>();
  const labelOf = (label?: string) => label ?? 'default';
  const fmtMs = (ms: number) => (ms < 1 ? `${ms.toFixed(3)}ms` : `${ms.toFixed(3)}ms`);

  return {
    time(label?: string) {
      const k = labelOf(label);
      if (timers.has(k)) {
        writeStderr(`Warning: Label '${k}' already exists for console.time()\n`);
        return;
      }
      timers.set(k, performance.now());
    },
    timeEnd(label?: string) {
      const k = labelOf(label);
      const start = timers.get(k);
      if (start === undefined) {
        writeStderr(`Warning: No such label '${k}' for console.timeEnd()\n`);
        return;
      }
      timers.delete(k);
      writeStdout(`${k}: ${fmtMs(performance.now() - start)}\n`);
    },
    timeLog(label?: string, ...args: unknown[]) {
      const k = labelOf(label);
      const start = timers.get(k);
      if (start === undefined) {
        writeStderr(`Warning: No such label '${k}' for console.timeLog()\n`);
        return;
      }
      const extra = args.length ? ' ' + args.map((a) => typeof a === 'string' ? a : JSON.stringify(a)).join(' ') : '';
      writeStdout(`${k}: ${fmtMs(performance.now() - start)}${extra}\n`);
    },
    count(label?: string) {
      const k = labelOf(label);
      const next = (counts.get(k) ?? 0) + 1;
      counts.set(k, next);
      writeStdout(`${k}: ${next}\n`);
    },
    countReset(label?: string) {
      const k = labelOf(label);
      if (!counts.has(k)) {
        writeStderr(`Warning: Count for '${k}' does not exist\n`);
        return;
      }
      counts.delete(k);
    },
  };
}

/** Node.js `fs` module polyfill backed by VFS via kernel RPC. */

import type { KernelRpc } from '../node-runtime.js';
import { Readable, Writable } from './stream.js';
import { EventEmitter } from './events.js';
import { wrapAsBuffer } from './buffer.js';

/**
 * Provider for the current working directory. Passing a getter (not a
 * plain string) ensures that later calls to process.chdir() take effect
 * on relative fs paths.
 */
export type CwdGetter = () => string;

/**
 * Public surface of an FSWatcher returned by fs.watch().
 * Typed as an EventEmitter so emitted declarations don't leak private
 * members of the per-runtime FSWatcher class.
 */
export interface FSWatcherLike extends EventEmitter {
  close(): void;
  ref(): FSWatcherLike;
  unref(): FSWatcherLike;
}

/** Create the `fs` module bound to a kernel RPC interface. */
/**
 * Default `syscall` per kernel RPC method, as real Node reports it.
 *
 * Derived from Node v24 at runtime, not from memory — see
 * `tests/p12a-error-shape-differential.test.ts`, which provokes each failure
 * in both realms and compares.
 */
const RPC_SYSCALL: Record<string, string> = {
  fsReadFile: 'open',
  fsWriteFile: 'open',
  fsWriteFileStr: 'open',
  fsReaddir: 'scandir',
  fsReaddirWithTypes: 'scandir',
  fsStat: 'stat',
  fsRm: 'unlink',
  fsRename: 'rename',
  fsMkdir: 'mkdir',
  fsSymlink: 'symlink',
  fsReadlink: 'readlink',
};

/**
 * Node-shape an error coming out of the kernel RPC.
 *
 * WHY (P11b/P12a): the kernel throws a bare STRING for a missing path. Every
 * Node program branches on `err.code`:
 *
 *     catch (err) { if (err.code !== 'ENOENT') throw err }
 *
 * `'...'.code` is `undefined`, so that guard never matches and a tolerated
 * miss becomes a fatal rethrow. That is exactly how `next start` died — its
 * probe for the deprecated `<root>/static` dir rethrew, killing initialize()
 * and 503-ing every route while the build was perfectly fine.
 *
 * The differential sweep then found the same defect in 25 more APIs. The
 * message was never the problem: it already read like a real Node error. Only
 * the shape was wrong, and shape is invisible in a log.
 */
function toFsErrorShape(e: unknown, syscall: string, path: string): Error {
  if (e instanceof Error && (e as { code?: string }).code) return e;
  const raw = e instanceof Error ? e.message : String(e);
  const code = /\b(E[A-Z]{2,})\b/.exec(raw)?.[1] ?? 'ENOENT';
  const err = new Error(
    /\b(scandir|stat|lstat|open|unlink|rmdir|rename|copyfile|access|readlink|chmod|utime|mkdir|realpath|opendir|symlink)\b/.test(raw)
      ? raw
      : `${code}: ${raw}, ${syscall} '${path}'`,
  ) as Error & { code?: string; errno?: number; syscall?: string; path?: string };
  err.code = code;
  err.errno = code === 'ENOENT' ? -2 : code === 'ENOTDIR' ? -20 : code === 'EEXIST' ? -17 : -1;
  err.syscall = syscall;
  err.path = path;
  return err;
}

const ERRNO: Record<string, number> = {
  ENOENT: -2, ENOTDIR: -20, EEXIST: -17, EISDIR: -21, ENOTEMPTY: -39, EACCES: -13, EPERM: -1,
};

/**
 * Fill the fields real Node sets on an fs error. The API decides `syscall` —
 * Node reports `lstat` for `rmSync`/`realpathSync`, `open` for
 * `truncateSync`, `utime` for `utimesSync` — so it cannot be inferred from the
 * kernel RPC that failed underneath. Derived from Node v24 at runtime in
 * tests/p12a-error-shape-differential.test.ts.
 */
function tagFsError(e: unknown, syscall: string, path: string): never {
  if (e instanceof Error) {
    const x = e as Error & { code?: string; errno?: number; syscall?: string; path?: string };
    x.syscall = syscall;
    if (typeof x.errno !== 'number') x.errno = ERRNO[x.code ?? ''] ?? -1;
    if (!x.path) x.path = path;
    throw x;
  }
  throw toFsErrorShape(e, syscall, path);
}

/** Re-tag an already Node-shaped error whose syscall differs per calling API. */
function retagSyscall(e: unknown, syscall: string): never {
  if (e instanceof Error) (e as { syscall?: string }).syscall = syscall;
  throw e;
}

/**
 * Wrap every kernel RPC method so a raw throw can never escape as a bare
 * string. One choke point beats 25 call sites, and it covers RPC methods
 * added later — the P12a sweep found this defect in APIs nobody had thought
 * to check, so the fix must not depend on remembering to check.
 */
function shapeRpcErrors(raw: KernelRpc): KernelRpc {
  return new Proxy(raw as unknown as Record<string, unknown>, {
    get(target, prop: string) {
      const v = target[prop];
      if (typeof v !== 'function') return v;
      const syscall = RPC_SYSCALL[prop];
      if (!syscall) return v;
      return (...args: unknown[]) => {
        try {
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        } catch (e) {
          throw toFsErrorShape(e, syscall, typeof args[0] === 'string' ? args[0] : '');
        }
      };
    },
  }) as unknown as KernelRpc;
}

export function createFsModule(rpcRaw: KernelRpc, getCwd: CwdGetter = () => '/') {
  const rpc = shapeRpcErrors(rpcRaw);
  /**
   * Resolve a path relative to the current cwd. Absolute paths pass
   * through unchanged. Handles `.` and `..` segments.
   *
   * Accepts URL instances, Buffer/Uint8Array (bytes), and string. Vite 7
   * and other modern tooling passes URL objects from `import.meta.url`
   * straight into fs APIs; coerce them here so every fs entry point
   * doesn't have to repeat the dance.
   */
  function resolvePath(p: unknown): string {
    let s: string;
    if (typeof p === 'string') {
      s = p;
    } else if (p instanceof URL) {
      s = p.pathname;
    } else if (p && typeof (p as { href?: unknown }).href === 'string') {
      // URL-like (file: URL, WHATWG URL from another realm).
      s = new URL((p as { href: string }).href).pathname;
    } else if (p instanceof Uint8Array) {
      s = new TextDecoder().decode(p);
    } else if (p && typeof (p as { toString?: () => string }).toString === 'function') {
      s = String(p);
    } else {
      throw Object.assign(new TypeError(`Path must be a string, Buffer or URL (got ${typeof p})`), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    if (s.startsWith('file://')) s = new URL(s).pathname;
    if (s.startsWith('/')) return normalizePath(s);
    const cwd = getCwd();
    return normalizePath(cwd.endsWith('/') ? cwd + s : cwd + '/' + s);
  }

  function normalizePath(p: string): string {
    const parts = p.split('/').filter(Boolean);
    const out: string[] = [];
    for (const part of parts) {
      if (part === '.') continue;
      if (part === '..') { out.pop(); continue; }
      out.push(part);
    }
    return '/' + out.join('/');
  }

  // ---- fs.watch / fs.watchFile registries ----
  interface WatcherEntry {
    path: string;
    recursive: boolean;
    emitter: FSWatcher;
  }

  interface PollEntry {
    callbacks: Set<(curr: Record<string, unknown>, prev: Record<string, unknown>) => void>;
    timer: ReturnType<typeof setInterval> | null;
    lastStat: { size: number; mtimeMs: number; exists: boolean };
  }

  const watchers = new Set<WatcherEntry>();
  const pollWatchers = new Map<string, PollEntry>();

  /**
   * Cross-runtime change fan-out. Each runtime's fs builtin registers
   * here so a write from *another* runtime (e.g. a test spawns
   * `node -e fs.writeFileSync(...)` while a dev server elsewhere is
   * already watching) still fires the watchers. Without this, each
   * NodeRuntime's watcher list lives in its own closure, and chokidar
   * inside Vite only sees mutations from code running in the same
   * runtime — which is never, because Vite owns its own runtime.
   */
  type ChangeEvent = { path: string; eventType: 'rename' | 'change' };
  const globalBridge = (() => {
    const g = globalThis as { __wcFsWatcherBridge?: Set<(e: ChangeEvent) => void> };
    if (!g.__wcFsWatcherBridge) g.__wcFsWatcherBridge = new Set();
    return g.__wcFsWatcherBridge;
  })();
  const bridgeSubscriber = (e: ChangeEvent) => {
    // Host-side (bridge) writes never pass through this module's
    // writeFileSync, so mtimeByPath still reports the mount-epoch for
    // them. Watchpack's DirectoryWatcher stats on every change event
    // and IGNORES it when the mtime hasn't advanced — which silently
    // ate every HMR edit made via container.fs (stable-mtime work,
    // bc2e066, fixed snapshot thrash but broke bridge-write change
    // DETECTION). Bump the mtime before watchers observe the event.
    touchMtime(resolvePath(e.path));
    // P14a: publish and dispatch in ONE readout (the P12 Remix pattern).
    if ((globalThis as { process?: { env?: Record<string, string> } }).process?.env?.WC_TRACE_TIMERS === '1') try { (globalThis as { __wcRingProbe?: (m: string) => void }).__wcRingProbe?.(`[wc-tmr] t=${Date.now()} BRIDGE-IN ${e.eventType} ${e.path}`); } catch { /* isolated */ }
    // Re-enter with the suppressBridge flag so we don't rebroadcast
    // the event back out.
    notifyWatchers(e.path, e.eventType, /* fromBridge= */ true);
  };
  globalBridge.add(bridgeSubscriber);
  // P12b: record the set's identity and size from the WORKER side. The host
  // publishes with bridgeSubs=1 and skips its own subscriber, so the publish
  // reaches nobody — either this add() never ran, or the two sides are holding
  // DIFFERENT Sets. Those need telling apart, and only a size seen from here
  // can do it.
  try {
    const g = globalThis as { __wc_watch_log?: string[]; __wcFsWatcherBridge?: Set<unknown> };
    (g.__wc_watch_log ??= []);
    if (g.__wc_watch_log.length < 500) {
      g.__wc_watch_log.push(`WORKER-SUB added; bridgeSize=${globalBridge.size} sameGlobalSet=${g.__wcFsWatcherBridge === globalBridge}`);
    }
  } catch { /* isolated */ }
  /**
   * Tracks the last mutation timestamp (ms since epoch) for each path
   * touched through this fs module. Used by snapshotStat so watchFile
   * doesn't fire spuriously on every poll — statSync currently returns
   * `new Date()` on every call, which made two consecutive polls with
   * no change always differ.
   *
   * Mutations outside this fs module (npm install writing tarballs
   * through the Rust kernel, etc.) aren't tracked here; size changes
   * still catch those on the next poll.
   */
  const mtimeByPath = new Map<string, number>();

  function touchMtime(path: string): void {
    // P14a targeted probe: the raw change reaches bundled chokidar's listener
    // and dies before _emit — its stat-compare is the suspect. TOUCH/STAT
    // lines for the edited file put the mtime it sees next to the bump we
    // performed, in the same probe file as the event pipeline.
    if (path.endsWith('index.vue') && (globalThis as { process?: { env?: Record<string, string> } }).process?.env?.WC_TRACE_TIMERS === '1') {
      try { (globalThis as { __wcRingProbe?: (m: string) => void }).__wcRingProbe?.(`[wc-tmr] t=${Date.now()} TOUCH ${path}`); } catch { /* isolated */ }
    }
    mtimeByPath.set(path, Date.now());
    invalidateDirCache();
    // Liveness signal for the http idle-bailout: webpack emitting
    // assets during a compile is work, not a hang.
    const g = globalThis as { __wc_activity_count?: number };
    g.__wc_activity_count = (g.__wc_activity_count ?? 0) + 1;
  }

  /**
   * Stable mtime epoch for files never written through this module.
   * statSync previously returned `new Date()` (NOW) on every call —
   * webpack/watchpack snapshot layers compare mtimes, so every stat
   * looked like a fresh modification: nothing was cacheable and watch
   * mode saw perpetual change, driving the Next.js app-route compile
   * into a runaway rebuild loop (renderer >3.3GB, tab crash).
   */
  const MOUNT_EPOCH_MS = Date.now();

  function statTimeMs(resolved: string): number {
    return mtimeByPath.get(resolved) ?? MOUNT_EPOCH_MS;
  }

  /**
   * Short-TTL directory-listing cache over fsReaddirWithTypes. Kills
   * the resolver stat storm: enhanced-resolve stats thousands of
   * paths, and each statSync/existsSync previously probed EVERY path
   * prefix with fsExists + a full fsReadFile (content copy across the
   * WASM boundary just to learn "is this a file"). With the cache, a
   * whole burst costs one readdir RPC per distinct directory.
   * `null` entries record "directory missing/unreadable" (negative
   * cache). Cleared wholesale on any mutation through this module;
   * the TTL bounds staleness from host-side (container.fs) writes.
   */
  const DIR_CACHE_TTL_MS = 750;
  const dirCache = new Map<string, { at: number; entries: Map<string, { isFile: boolean; isDirectory: boolean }> | null }>();

  function invalidateDirCache(): void {
    dirCache.clear();
  }

  function dirListing(dir: string): Map<string, { isFile: boolean; isDirectory: boolean }> | null {
    const now = Date.now();
    const hit = dirCache.get(dir);
    if (hit && now - hit.at < DIR_CACHE_TTL_MS) return hit.entries;
    let entries: Map<string, { isFile: boolean; isDirectory: boolean }> | null = null;
    try {
      const raw: Array<{ name: string; isFile: boolean; isDirectory: boolean }> =
        JSON.parse(rpc.fsReaddirWithTypes!(dir));
      entries = new Map(raw.map((e) => [e.name, { isFile: e.isFile, isDirectory: e.isDirectory }]));
    } catch {
      entries = null;
    }
    dirCache.set(dir, { at: now, entries });
    return entries;
  }

  /**
   * Classify a resolved absolute path by walking cached parent
   * listings. Also validates navigability (an intermediate component
   * that is a FILE makes the whole path 'absent' — the kernel's raw
   * fsExists answers by key membership and would say true for
   * `/foo.mjs/package.json`). Returns 'unknown' when the kernel
   * reports an entry that is neither file nor directory (symlink
   * corner) — callers fall back to the legacy probe path.
   */
  function resolveTypeViaListings(resolved: string): 'file' | 'dir' | 'absent' | 'unknown' {
    if (resolved === '/') return 'dir';
    const parts = resolved.split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length; i++) {
      const listing = dirListing(cur || '/');
      if (!listing) return 'absent';
      const e = listing.get(parts[i]);
      if (!e) return 'absent';
      const last = i === parts.length - 1;
      if (!last) {
        if (e.isFile) return 'absent';
        if (!e.isDirectory) return 'unknown';
      } else {
        if (e.isFile) return 'file';
        if (e.isDirectory) return 'dir';
        return 'unknown';
      }
      cur += '/' + parts[i];
    }
    return 'unknown';
  }

  /** Cap on per-runtime traced fs ENOENTs — each capture builds an
   * Error stack and appends to the unbounded __wc_trace_log; at
   * resolver-storm volume the diagnostics THEMSELVES became a large
   * share of the OOM. One suppression marker is pushed at the cap. */
  const ENOENT_TRACE_MAX = 300;
  let enoentTraceCount = 0;

  function enoentTraceAllowed(): boolean {
    if (enoentTraceCount < ENOENT_TRACE_MAX) { enoentTraceCount++; return true; }
    if (enoentTraceCount === ENOENT_TRACE_MAX) {
      enoentTraceCount++;
      try {
        const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
        if (Array.isArray(log)) log.push(`[wc-render] fs.statSync-ENOENT trace SUPPRESSED after ${ENOENT_TRACE_MAX} entries`);
      } catch { /* ignore */ }
    }
    return false;
  }

  function snapshotStat(path: string): { size: number; mtimeMs: number; exists: boolean } {
    try {
      const s = statSync(path) as unknown as { size?: number };
      return {
        size: Number(s.size ?? 0),
        mtimeMs: mtimeByPath.get(path) ?? 0,
        exists: true,
      };
    } catch {
      return { size: 0, mtimeMs: 0, exists: false };
    }
  }

  function statsEqual(
    a: { size: number; mtimeMs: number; exists: boolean },
    b: { size: number; mtimeMs: number; exists: boolean }
  ): boolean {
    return a.exists === b.exists && a.size === b.size && a.mtimeMs === b.mtimeMs;
  }

  /**
   * Per-tick coalesce buffer. Many real workloads (an `npm install`
   * landing 5,000 files, a `cp -r` of node_modules) burst thousands
   * of mutations through writeFileSync in a single synchronous block.
   * Firing watcher emits synchronously for each one
   *   - made the browser unresponsive for >1 minute
   *     (stackblitz/webcontainer-core#1569 reported exactly this), and
   *   - allowed user-side handlers to recurse into writeFile and
   *     stack-overflow.
   *
   * We coalesce by `(path, eventType)` per microtask: the first
   * mutation queues a flush, subsequent same-(path,eventType)
   * mutations within the same microtask are deduped, then ALL
   * pending events fire in one batch. Real Node fires fs.watch
   * events asynchronously through libuv anyway, so this is also
   * more spec-correct.
   */
  const pendingEvents = new Map<string, 'rename' | 'change'>();
  let flushScheduled = false;

  function scheduleFlush(): void {
    if (flushScheduled) return;
    flushScheduled = true;
    queueMicrotask(() => {
      flushScheduled = false;
      const events = Array.from(pendingEvents.entries());
      pendingEvents.clear();
      // P14a: the flush microtask never completes after the HMR edit — the
      // realm logs NOTHING for 6+ minutes (unwound:false). One of these emits
      // blocks forever in synchronous code. EMIT-BEGIN without EMIT-END names
      // the exact watcher and path.
      const flTrace = (m: string): void => {
        if ((globalThis as { process?: { env?: Record<string, string> } }).process?.env?.WC_TRACE_TIMERS !== '1') return;
        try { (globalThis as { __wcRingProbe?: (x: string) => void }).__wcRingProbe?.(`[wc-tmr] t=${Date.now()} ${m}`); } catch { /* isolated */ }
      };
      for (const [path, eventType] of events) {
        const filename = path.split('/').pop() ?? path;
        let wi = 0;
        for (const entry of watchers) {
          wi++;
          if (path === entry.path) {
            flTrace(`EMIT-BEGIN ${eventType} ${path} -> w${wi}:${entry.path}`);
            entry.emitter.emit('change', eventType, filename);
            flTrace(`EMIT-END ${path} w${wi}`);
          } else if (path.startsWith(entry.path + '/')) {
            const relative = path.slice(entry.path.length + 1);
            const depth = relative.split('/').length;
            if (depth === 1 || entry.recursive) {
              flTrace(`EMIT-BEGIN ${eventType} ${path} -> w${wi}:${entry.path}`);
              entry.emitter.emit('change', eventType, relative);
              flTrace(`EMIT-END ${path} w${wi}`);
            }
          }
        }
        flTrace(`FLUSH-PATH-DONE ${path}`);
      }
      flTrace('FLUSH-DONE');
    });
  }

  /**
   * Fire watch events for every fs.watch subscriber whose path covers
   * `changedPath`, and drive any fs.watchFile poller attached to this
   * path immediately (instead of waiting for the next poll tick).
   *
   * Local fs.watch fan-out is microtask-deferred + per-(path,eventType)
   * deduplicated to fix #1569 ("becomes unresponsive after npm install"
   * — 5,000 same-tick events used to fire 5,000 sync emits).
   *
   * The cross-runtime bridge rebroadcast stays SYNCHRONOUS — peer
   * runtimes receive the event immediately and apply their own
   * coalescing. Buffering bridge fan-out broke the
   * fs.watch-cross-runtime test, which assumes the peer's listener
   * can observe within a finite poll deadline.
   */
  function notifyWatchers(changedPath: string, eventType: 'rename' | 'change', fromBridge = false): void {
    // P12b: pair every dispatch with the REG entries above, so one readout
    // answers "did anything register for this path" and "did we dispatch to
    // it" without inferring either from the other.
    try {
      const g = globalThis as { __wc_watch_log?: string[] };
      (g.__wc_watch_log ??= []);
      if (g.__wc_watch_log.length < 500) {
        g.__wc_watch_log.push(`FIRE ${eventType} ${changedPath}${fromBridge ? ' [bridge]' : ''} subs=${watchers.size}`);
      }
    } catch { /* isolated */ }
    // WC_DEBUG_RENDER trace: surfaces chokidar-callback recursion
    // (e.g. a watcher that itself triggers a write inside its
    // callback, producing N→N+1→N+2 events on the same path).
    const proc = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    const gFlag = (globalThis as { __wc_debug_render?: boolean }).__wc_debug_render === true;
    const traceArrayReady = Array.isArray((globalThis as { __wc_trace_log?: unknown }).__wc_trace_log);
    if (proc?.env?.WC_DEBUG_RENDER === '1' || gFlag || traceArrayReady) {
      // P8a: subscriber COUNT alone cannot answer "is anyone watching THIS
      // path". Three frameworks fan out to 31 subscribers and still never
      // reach Vite's handleHotUpdate, so report whether any subscriber
      // actually covers the changed path, and which ones are closest.
      let covering = 0;
      const near: string[] = [];
      for (const e of watchers) {
        const isExact = changedPath === e.path;
        const isUnder = changedPath.startsWith(e.path + '/');
        if (isExact) { covering++; continue; }
        if (isUnder) {
          const rel = changedPath.slice(e.path.length + 1);
          if (rel.split('/').length === 1 || e.recursive) covering++;
          else near.push(`${e.path}(rec=${e.recursive},depth=${rel.split('/').length})`);
        }
      }
      const m = `[wc-render] fs.notifyWatchers ${eventType} ${changedPath}${fromBridge ? ' [from-bridge]' : ''} (local-subs=${watchers.size}, bridge-subs=${globalBridge.size}, covering=${covering}${near.length ? ', near=' + JSON.stringify(near.slice(0, 4)) : ''})`;
      try { proc?.stderr?.write(m + '\n'); } catch { /* ignore */ }
      try { ((globalThis as { __wc_trace_log?: string[] }).__wc_trace_log ??= []).push(m); } catch { /* ignore */ }
    }
    // P14a probe (WC_TRACE_TIMERS=1): one HMR edit produced 2191 chokidar
    // _throttle guards — a full-tree re-watch — and zero of the traced timers
    // were dropped. The missing half is WHAT EVENT our layer delivered for the
    // edit. Ride the same probe channel so event and timer churn line up in
    // one file.
    // Gated again now the channel is proven: WC_TRACE_TIMERS reaches the guest
    // (measured), and unconditional probes on every fs event would tax every
    // gated row. The earlier failure to log was the devLog channel, not this
    // guard.
    if ((globalThis as { process?: { env?: Record<string, string> } }).process?.env?.WC_TRACE_TIMERS === '1') try {
      // subs/cov answer, per fs-module INSTANCE, whether anyone here is
      // registered for this path — bundled chokidar's watchers may live in a
      // different instance than the one logging the event.
      let cov = 0;
      for (const e of watchers) {
        if (changedPath === e.path || changedPath.startsWith(e.path + '/')) cov++;
      }
      (globalThis as { __wcRingProbe?: (m: string) => void }).__wcRingProbe?.(`[wc-tmr] t=${Date.now()} EVT ${eventType} ${changedPath} subs=${watchers.size} cov=${cov}${fromBridge ? ' [bridge]' : ''}`);
    } catch { /* isolated */ }
    // Cross-runtime: synchronous fan-out (peer's local emit will
    // coalesce on its side).
    if (!fromBridge) {
      for (const cb of globalBridge) {
        if (cb !== bridgeSubscriber) {
          try { cb({ path: changedPath, eventType }); } catch { /* isolated */ }
        }
      }
    }
    // Local: deferred + deduplicated. 'rename' wins over 'change' for
    // the same path same tick (matches Node: rename is more specific).
    const existing = pendingEvents.get(changedPath);
    if (existing !== 'rename') pendingEvents.set(changedPath, eventType);
    scheduleFlush();
    // Fast-path watchFile: same-process mutations fire immediately;
    // the poll timer is still running to catch cross-runtime changes.
    const poll = pollWatchers.get(changedPath);
    if (poll) {
      const curr = snapshotStat(changedPath);
      if (!statsEqual(curr, poll.lastStat)) {
        const prev = poll.lastStat;
        poll.lastStat = curr;
        for (const cb of poll.callbacks) cb(curr, prev);
      }
    }
  }
  function readFileSyncInner(path: string, encoding?: string | { encoding?: string }): string | Uint8Array {
    const enc = typeof encoding === 'string' ? encoding : encoding?.encoding;
    const resolved = resolvePath(path);
    // PG-3 L8ai diagnostic: WC_TRACE_FS_READS=1 records every read with
    // a stack frame so we can correlate "patch never fires" with the
    // actual Vite-internal read path. Output: trace_log entries
    // [wc-render] fs-read path=<resolved> caller=<top-6 frames>
    try {
      const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
      const flag = (globalThis as { __wc_trace_fs_reads?: boolean }).__wc_trace_fs_reads;
      // Also fire for any @sveltejs/kit/src/exports/* path so we capture
      // the C.7 investigation evidence without needing env-passing setup.
      const isC7Target = /\/@sveltejs\/kit\/src\/exports\//.test(resolved) ||
                         /\/@nuxt\/vite-builder\/dist\/vite-node\./.test(resolved) ||
                         /\/@builder\.io\/qwik-city\/lib\/vite\//.test(resolved);
      if (proc?.env?.WC_TRACE_FS_READS === '1' || flag === true || isC7Target) {
        const stack = (new Error('fs-read-trace').stack ?? '').split('\n').slice(2, 8).join(' | ');
        const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
        if (Array.isArray(log)) log.push(`[wc-render] fs-read path=${resolved} caller=${stack}`);
      }
    } catch { /* isolated */ }
    // Node-shaped error semantics: missing files throw ENOENT, dirs
    // throw EISDIR, kernel-side faults bubble unchanged. Without the
    // standard `code`, library resolvers (exsolve, enhanced-resolve,
    // resolve.exports, mlly) re-throw and report "Cannot resolve
    // module X" even when the package is present elsewhere.
    if (!rpc.fsExists(resolved)) {
      const err = new Error(`ENOENT: no such file or directory, open '${path}'`) as Error & { code?: string; path?: string };
      err.code = 'ENOENT';
      err.path = path;
      throw err;
    }
    try {
      if (enc === 'utf8' || enc === 'utf-8') {
        let content = rpc.fsReadFileUtf8(resolved);
        // PG-3 framework-200s L8s extension: apply package patches at
        // the fs.readFileSync layer too. Vite's SSR module-runner
        // reads source via fs.promises.readFile (which lands here via
        // the async wrapper) — bypassing our runtime.require's
        // applyPackagePatches integration. Without this, SvelteKit's
        // build-time identifiers (__SVELTEKIT_*__) reach Vite's
        // AsyncFunction eval intact and ReferenceError on line 1.
        // The double-application is idempotent (patches are
        // string-replace with no-op when target not present), so
        // require's prepareModuleSource pre-patch + this fs-layer
        // pre-patch don't conflict.
        try {
          const patches = (globalThis as { __wc_apply_package_patches?: (path: string, src: string) => string }).__wc_apply_package_patches;
          if (typeof patches === 'function') content = patches(resolved, content);
        } catch { /* isolated */ }
        return content;
      }
      // Return a real Node-style Buffer (Uint8Array augmented with
      // Buffer.prototype methods) so callers doing `.toString()` get the
      // UTF-8-decoded string they expect, not comma-separated byte values.
      // Cast is safe — wrapAsBuffer returns a Uint8Array with extra methods
      // attached in place; BufferLike ⊃ Uint8Array structurally.
      return wrapAsBuffer(rpc.fsReadFile(resolved)) as unknown as Uint8Array;
    } catch (rawErr) {
      // Existence was confirmed above — read failure is most likely
      // a directory (the kernel rejects readFile on dirs). Translate
      // to Node's EISDIR so callers branch correctly.
      const err = new Error(`EISDIR: illegal operation on a directory, read '${path}'`) as Error & { code?: string; path?: string };
      err.code = 'EISDIR';
      err.path = path;
      (err as Error & { cause?: unknown }).cause = rawErr;
      throw err;
    }
  }

  function writeFileSyncInner(path: string, data: string | Uint8Array): void {
    const resolved = resolvePath(path);
    if (typeof data === 'string') {
      rpc.fsWriteFileStr(resolved, data);
    } else {
      rpc.fsWriteFile(resolved, data);
    }
    touchMtime(resolved);
    notifyWatchers(resolved, 'change');
  }

  function existsSync(path: string): boolean {
    const resolved = resolvePath(path);
    // Fast path: cached parent-listing walk (one readdir RPC per
    // distinct directory per burst; validates navigability for free).
    if (rpc.fsReaddirWithTypes) {
      const t = resolveTypeViaListings(resolved);
      if (t === 'file' || t === 'dir') return true;
      if (t === 'absent') return false;
      /* 'unknown' → legacy probe below */
    }
    if (!rpc.fsExists(resolved)) return false;
    // Validate that the path is actually navigable — the kernel's
    // raw fsExists answers based on key membership, so a nonsense
    // path past a file like `/home/x/index.mjs/package.json` would
    // wrongly come back true. Walk every prefix and confirm none of
    // them is a file. (resolver libraries like pkg-types/findFile
    // hit this — they treat existsSync(file + '/package.json') as
    // "found that filename" and stop walking up.)
    const parts = resolved.split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      const prefix = '/' + parts.slice(0, i).join('/');
      if (!rpc.fsExists(prefix)) return false;
      try {
        rpc.fsReadFile(prefix);
        // prefix is a file — path is illegitimate
        return false;
      } catch { /* prefix is a dir, continue */ }
    }
    return true;
  }

  function mkdirSyncInner(path: string, opts?: { recursive?: boolean }): void {
    const resolved = resolvePath(path);
    const recursive = opts?.recursive ?? false;
    invalidateDirCache();
    try {
      rpc.fsMkdir(resolved, recursive);
    } catch (err) {
      // Node semantics: mkdir with { recursive: true } is a no-op when the
      // target already exists. The Rust kernel surfaces EEXIST even with
      // recursive=true, so swallow that here.
      //
      // For recursive=false, real Node would throw EEXIST too — but in
      // practice many frameworks pre-create their dist dirs (we pre-mkdir
      // .next in the browser harness so Next's start-server.js doesn't
      // crash on ENOENT) and then Next's own setup-dev-bundler does a
      // non-recursive mkdir without catching EEXIST. Since the directory
      // already exists, the caller's INTENT (have the dir present) is
      // satisfied — surfacing EEXIST in this case breaks requests for no
      // user benefit. So: if the path is already a directory, treat
      // mkdir as idempotent regardless of recursive flag. (We still
      // throw if the path exists as a file, where the caller's mkdir
      // can't succeed semantically.)
      const msg = String((err as { message?: unknown } | null | undefined)?.message ?? err);
      const isExist = /EEXIST|AlreadyExists|already exists/i.test(msg);
      try {
        const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
        if (Array.isArray(log)) {
          log.push(`[wc-render] mkdirSync path=${resolved} recursive=${recursive} err=${msg.slice(0, 240)} swallowed=${isExist}`);
        }
      } catch { /* ignore */ }
      if (isExist) {
        // Node: mkdir is idempotent ONLY with { recursive: true }. Without it
        // an existing directory is EEXIST, and callers branch on that. P12a
        // found we swallowed it either way.
        //
        // The old rationale was that our own browser harness pre-creates
        // `.next`, so Next's later non-recursive mkdir hit an EEXIST it would
        // never see on real Node — i.e. the deviation compensated for the
        // harness, not for Next. Tested by making this Node-correct and
        // re-driving the Next dev/build/serve rows.
        if (recursive) return;
        throw toFsErrorShape('EEXIST: file already exists', 'mkdir', path);
      }
      // Wrap the kernel's raw string error in a Node-style Error with
      // .code, so callers' mkdirp loops (`if (err.code === 'ENOENT')
      // recurse to parent`) work. Without this, webpack/next mkdirp
      // patterns see err.code===undefined and fall through to re-throw,
      // turning a recoverable nested-mkdir into a fatal handler-path
      // error that ultimately yields a bare 500 "Internal Server Error".
      const isEnoent = /ENOENT|not found|no such file/i.test(msg);
      const code = isEnoent ? 'ENOENT' : (isExist ? 'EEXIST' : 'EIO');
      const wrapped = new Error(msg) as Error & {
        code?: string;
        errno?: number;
        syscall?: string;
        path?: string;
      };
      wrapped.code = code;
      wrapped.syscall = 'mkdir';
      wrapped.path = resolved;
      if (code === 'ENOENT') wrapped.errno = -2;
      throw wrapped;
    }
    touchMtime(resolved);
    notifyWatchers(resolved, 'rename');
  }

  type Dirent = {
    name: string;
    isFile(): boolean;
    isDirectory(): boolean;
    isSymbolicLink(): boolean;
  };

  /**
   * Node-shape an error coming out of the kernel RPC.
   *
   * WHY (P11b): the kernel throws a bare STRING for a missing path, and
   * readdirSync passed it straight through. Every Node program written
   * against the fs contract branches on `err.code`:
   *
   *     catch (err) { if (err.code !== 'ENOENT') throw err }
   *
   * `'...'.code` is `undefined`, so that guard never matches and a tolerated
   * miss becomes a fatal rethrow. That is exactly how `next start` died: its
   * probe for the deprecated `<root>/static` directory
   * (next/dist/server/lib/router-utils/filesystem.js:164) rethrew, killing
   * `initialize()` → `process.exit(1)` → every route 503. The build was fine
   * the whole time.
   *
   * statSync already did this (see its ENOENT construction); readdirSync
   * never did.
   */

  function readdirSyncInner(path: string, opts?: { withFileTypes?: boolean } | string): string[] | Dirent[] {
    const withTypes = typeof opts === 'object' && opts !== null && opts.withFileTypes === true;
    const resolved = resolvePath(path);
    if (!withTypes) {
      try {
        return JSON.parse(rpc.fsReaddir(resolved));
      } catch (e) {
        throw toFsErrorShape(e, 'scandir', path);
      }
    }
    if (rpc.fsReaddirWithTypes) {
      let raw: Array<{ name: string; isFile: boolean; isDirectory: boolean }>;
      try {
        raw = JSON.parse(rpc.fsReaddirWithTypes(resolved));
      } catch (e) {
        throw toFsErrorShape(e, 'scandir', path);
      }
      return raw.map((e) => ({
        name: e.name,
        isFile: () => e.isFile,
        isDirectory: () => e.isDirectory,
        isSymbolicLink: () => false,
      }));
    }
    // Fallback: older RPC adapter — stat every entry to synthesize Dirents.
    let names: string[];
    try {
      names = JSON.parse(rpc.fsReaddir(resolved));
    } catch (e) {
      throw toFsErrorShape(e, 'scandir', path);
    }
    return names.map((name) => {
      const childPath = resolved === '/' ? `/${name}` : `${resolved}/${name}`;
      let isDir = false;
      try {
        rpc.fsReadFile(childPath);
      } catch {
        isDir = true;
      }
      return {
        name,
        isFile: () => !isDir,
        isDirectory: () => isDir,
        isSymbolicLink: () => false,
      };
    });
  }

  function rmSyncInner(path: string, opts?: { recursive?: boolean; force?: boolean }): void {
    const resolved = resolvePath(path);
    try {
      invalidateDirCache();
      rpc.fsRm(resolved, opts?.recursive ?? false);
    } catch (err) {
      // Node's rm with { force: true } swallows ENOENT (the file didn't
      // exist). Match that — Vite's dep-optimizer cleanup relies on it
      // for the .vite cache dir which may not yet exist.
      if (opts?.force) return;
      throw err;
    }
    mtimeByPath.delete(resolved);
    notifyWatchers(resolved, 'rename');
  }

  function renameSyncInner(oldPath: string, newPath: string): void {
    const oldResolved = resolvePath(oldPath);
    const newResolved = resolvePath(newPath);
    // POSIX rename replaces an existing target atomically when
    // both paths refer to directories. Our Rust kernel's fsRename
    // only works when the target doesn't exist (or is empty), so
    // it fails with ENOTEMPTY when a non-empty target dir is
    // present. This blocks Vite's dep-optimizer, which pattern:
    //   mkdir(deps_temp_XXX); esbuild.build → outputs into temp;
    //   fs.rename(deps_temp_XXX, deps)
    // where `deps` already exists with the previous optimize's
    // output. Match POSIX semantics by recursively removing the
    // target dir first, then renaming.
    if (rpc.fsExists(newResolved)) {
      // Distinguish file vs dir via readdir: readdir succeeds on
      // dirs, throws on files. Rust kernel's fsRm(path, recursive)
      // handles both, but we only want to clobber dirs here (renaming
      // onto a file is a different contract).
      let isDir = false;
      try { rpc.fsReaddir(newResolved); isDir = true; } catch {}
      if (isDir) {
        try { rpc.fsRm(newResolved, true); } catch { /* fall through */ }
      }
    }
    rpc.fsRename(oldResolved, newResolved);
    const prev = mtimeByPath.get(oldResolved);
    if (prev !== undefined) mtimeByPath.set(newResolved, prev);
    mtimeByPath.delete(oldResolved);
    touchMtime(newResolved);
    notifyWatchers(oldResolved, 'rename');
    notifyWatchers(newResolved, 'rename');
  }

  // Return type is inferred to an anonymous union of the three stat
  // shapes below — that's fine; the only consumer is JS-side code
  // doing `.isFile()` / `.size`.
  // eslint-disable-next-line @typescript-eslint/explicit-function-return-type
  // PG-2 L8j/L8l/L8p diagnostic, extracted + CAPPED (enoentTraceAllowed):
  // surface the call site for statSync ENOENTs when __wc_debug_render is
  // on. ENOENT is a legitimate Node return path used by package probers
  // (yargs/escalade, pkg-types, exsolve, find-up), so the marker stays
  // gated; and at resolver-storm volume the Error-stack capture + the
  // unbounded __wc_trace_log pushes were themselves an OOM contributor,
  // so past the cap this is a no-op.
  function traceStatEnoent(path: string): void {
    const trace = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
    const renderDebug = Array.isArray(trace) || (globalThis as { __wc_debug_render?: boolean }).__wc_debug_render === true;
    if (!renderDebug || !enoentTraceAllowed()) return;
    try {
      const proc = (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process;
      proc?.stderr?.write(`[wc-fs-stat-throw] path=${path}\n`);
    } catch { /* isolated */ }
    const cap = new Error('stat-call-site').stack ?? '';
    const top = cap.split('\n').slice(0, 18).join(' | ');
    const m = `[wc-render] fs.statSync-ENOENT path='${path}' stack=${top}`;
    try { trace?.push(m); } catch { /* ignore */ }
    try {
      const proc = (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process;
      proc?.stderr?.write(m + '\n');
    } catch { /* ignore */ }
    try {
      const g = globalThis as { __wc_uncaught_count?: number; __wc_trace_log?: string[] };
      const ord = (g.__wc_uncaught_count = (g.__wc_uncaught_count ?? 0) + 1);
      const um = `[wc-render] uncaught[${ord}] kind=fs.statSync.throw msg=ENOENT: no such file or directory, stat '${path}' stack=${top}`;
      g.__wc_trace_log?.push(um);
    } catch { /* ignore */ }
  }

  function statSyncInner(path: string, opts?: { throwIfNoEntry?: boolean }): Record<string, unknown> | undefined {
    const resolved = resolvePath(path);
    // Fast path: type from cached parent listings — no per-prefix
    // content probes, no full-file read to learn "is a file". Size is
    // a lazy getter so the rare .size consumer still gets the truth
    // without every resolver stat copying whole files out of the
    // kernel. Falls through to the legacy path on 'unknown' or when
    // the RPC adapter lacks fsReaddirWithTypes.
    if (rpc.fsReaddirWithTypes) {
      const t = resolveTypeViaListings(resolved);
      if (t === 'absent') {
        if (opts && opts.throwIfNoEntry === false) return undefined;
        const err = new Error(`ENOENT: no such file or directory, stat '${path}'`) as Error & { code?: string; errno?: number; syscall?: string; path?: string };
        err.code = 'ENOENT';
        err.errno = -2;
        err.syscall = 'stat';
        err.path = path;
        traceStatEnoent(path);
        throw err;
      }
      if (t === 'file' || t === 'dir') {
        const ms = statTimeMs(resolved);
        if (resolved.endsWith('index.vue') && (globalThis as { process?: { env?: Record<string, string> } }).process?.env?.WC_TRACE_TIMERS === '1') {
          try { (globalThis as { __wcRingProbe?: (m: string) => void }).__wcRingProbe?.(`[wc-tmr] t=${Date.now()} STAT ${resolved} mtimeMs=${ms}`); } catch { /* isolated */ }
        }
        const when = new Date(ms);
        const base: Record<string, unknown> = {
          isFile: () => t === 'file',
          isDirectory: () => t === 'dir',
          isSymbolicLink: () => false,
          isBlockDevice: () => false,
          isCharacterDevice: () => false,
          isFIFO: () => false,
          isSocket: () => false,
          mtime: when,
          atime: when,
          ctime: when,
          birthtime: when,
          mtimeMs: ms,
          atimeMs: ms,
          ctimeMs: ms,
          birthtimeMs: ms,
          mode: t === 'file' ? 0o644 : 0o755,
          uid: 1000,
          gid: 1000,
          nlink: 1,
          ino: 0,
          dev: 0,
        };
        if (t === 'dir') {
          base.size = 0;
        } else {
          // Lazy size: resolved on FIRST ACCESS (then pinned), not at
          // stat time — the kernel has no metadata RPC, so eager size
          // would re-copy full file content on every resolver stat
          // (the storm this fast path exists to kill). Caveat vs real
          // Node: a Stats object whose .size is first read AFTER a
          // subsequent write sees the newer length. Practical
          // consumers (webpack snapshots, fs-extra, tar) read .size
          // immediately after stat, before further mutation.
          let cachedSize: number | undefined;
          Object.defineProperty(base, 'size', {
            enumerable: true,
            configurable: true,
            get(): number {
              if (cachedSize === undefined) {
                try { cachedSize = rpc.fsReadFile(resolved).length; } catch { cachedSize = 0; }
              }
              return cachedSize;
            },
          });
        }
        return base;
      }
      /* 'unknown' → legacy path below */
    }
    // Reject paths whose intermediate components are files — see
    // existsSync for the same rationale. The kernel's raw fsExists
    // doesn't validate this; without the check, resolver libraries
    // (pkg-types, exsolve, etc.) treat `/foo.mjs/package.json` as
    // a valid file and return mangled paths.
    if (!rpc.fsExists(resolved)) {
      if (opts && opts.throwIfNoEntry === false) return undefined;
      const err = new Error(`ENOENT: no such file or directory, stat '${path}'`) as Error & { code?: string; errno?: number; syscall?: string; path?: string };
      err.code = 'ENOENT';
      err.errno = -2;
      err.syscall = 'stat';
      err.path = path;
      // PG-2 L8j/L8l/L8p: when __wc_debug_render is on, surface the
      // call site (and a path-keyed marker) for every ENOENT from
      // statSync. ENOENT is a legitimate Node return path used by
      // package probers (yargs/escalade, pkg-types, exsolve, find-up),
      // so the marker MUST stay gated — otherwise it bleeds into the
      // merged stdout/stderr stream that test harnesses read (the
      // mega-matrix npm probe captured it as the failure signature
      // for mjml-cli via yargs whose `{ ok: ... }` JSON line was
      // preempted by the marker).
      traceStatEnoent(path);
      throw err;
    }
    const parts = resolved.split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i++) {
      const prefix = '/' + parts.slice(0, i).join('/');
      if (!rpc.fsExists(prefix)) {
        if (opts && opts.throwIfNoEntry === false) return undefined;
        const err = new Error(`ENOENT: no such file or directory, stat '${path}'`) as Error & { code?: string; errno?: number; syscall?: string; path?: string };
        err.code = 'ENOENT';
        err.errno = -2;
        err.syscall = 'stat';
        err.path = path;
        // PG-2 L8n diagnostic: this is the intermediate-component
        // ENOENT branch — distinct from line 419's primary branch.
        // Until L8m we only instrumented the primary; the bare
        // ENOENT in stderr for /home/project/server came from
        // somewhere — possibly here. Mirror the same uncaught[N]
        // shape so we can grep-confirm.
        const trace = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
        if (Array.isArray(trace) && enoentTraceAllowed()) {
          const cap = new Error('stat-call-site').stack ?? '';
          const top = cap.split('\n').slice(0, 18).join(' | ');
          const g = globalThis as { __wc_uncaught_count?: number };
          const ord = (g.__wc_uncaught_count = (g.__wc_uncaught_count ?? 0) + 1);
          const um = `[wc-render] uncaught[${ord}] kind=fs.statSync.throw-intermediate path='${path}' prefix='${prefix}' stack=${top}`;
          try { trace.push(um); } catch { /* ignore */ }
        }
        throw err;
      }
      try {
        rpc.fsReadFile(prefix);
        // prefix is a file — illegitimate path
        if (opts && opts.throwIfNoEntry === false) return undefined;
        const err = new Error(`ENOTDIR: not a directory, stat '${path}'`) as Error & { code?: string };
        err.code = 'ENOTDIR';
        throw err;
      } catch (e) {
        if ((e as Error & { code?: string }).code === 'ENOTDIR') throw e;
        /* prefix is a dir, continue */
      }
    }
    // Try reading as file to determine type
    try {
      const data = rpc.fsReadFile(resolved);
      const fMs = statTimeMs(resolved);
      const fWhen = new Date(fMs);
      return {
        isFile: () => true,
        isDirectory: () => false,
        isSymbolicLink: () => false,
        size: data.length,
        mtime: fWhen,
        atime: fWhen,
        ctime: fWhen,
        birthtime: fWhen,
        mtimeMs: fMs,
        atimeMs: fMs,
        ctimeMs: fMs,
        birthtimeMs: fMs,
        mode: 0o644,
        uid: 1000,
        gid: 1000,
      };
    } catch {
      const dMs = statTimeMs(resolved);
      const dWhen = new Date(dMs);
      return {
        isFile: () => false,
        isDirectory: () => true,
        isSymbolicLink: () => false,
        size: 0,
        mtime: dWhen,
        atime: dWhen,
        ctime: dWhen,
        birthtime: dWhen,
        mtimeMs: dMs,
        atimeMs: dMs,
        ctimeMs: dMs,
        birthtimeMs: dMs,
        mode: 0o755,
        uid: 1000,
        gid: 1000,
      };
    }
  }

  function unlinkSyncInner(path: string): void {
    const resolved = resolvePath(path);
    invalidateDirCache();
    rpc.fsRm(resolved, false);
    notifyWatchers(resolved, 'rename');
  }

  function copyFileSyncInner(src: string, dest: string): void {
    const data = rpc.fsReadFile(resolvePath(src));
    rpc.fsWriteFile(resolvePath(dest), data);
  }

  // fs.cpSync (Node 16.7+) — recursive copy for trees. Real-world
  // callers (Nuxt fixtures, Vite's HMR temp staging, oxc-parser's
  // webcontainer fallback) reach for this when copyFileSync isn't
  // enough. Honors {recursive}, {force}, {filter}; skips other
  // options (preserveTimestamps/dereference/errorOnExist) — they
  // matter for POSIX semantics we don't faithfully reproduce.
  function cpSync(src: string, dest: string, opts?: { recursive?: boolean; force?: boolean; filter?: (s: string, d: string) => boolean }): void {
    const o = opts ?? {};
    if (o.filter && !o.filter(src, dest)) return;
    const st = statSync(src) as { isDirectory: () => boolean } | undefined;
    if (!st) throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${src}'`), { code: 'ENOENT' });
    if (st.isDirectory()) {
      if (!o.recursive) {
        const e = new Error(`EISDIR: illegal operation on a directory, copy '${src}' -> '${dest}'`) as Error & { code: string };
        e.code = 'EISDIR';
        throw e;
      }
      mkdirSync(dest, { recursive: true });
      for (const name of readdirSync(src) as string[]) {
        cpSync(`${src}/${name}`, `${dest}/${name}`, o);
      }
    } else {
      // If !force and dest exists, behavior matches real Node: throw EEXIST.
      if (o.force === false) {
        try { statSync(dest); throw Object.assign(new Error(`EEXIST: file already exists, copyfile '${src}' -> '${dest}'`), { code: 'EEXIST' }); }
        catch (e) { if ((e as { code?: string }).code === 'EEXIST') throw e; /* not-exists is fine */ }
      }
      // Real Node's fs.cp creates missing destination parent directories
      // (measured 2026-07-31: `fs.promises.cp('a.txt','deep/nested/dir/a.txt')`
      // succeeds on a clean tree). Ours did not, so nitropack's per-file
      // `promises.cp(src, '.output/public/_nuxt/<file>')` in copyPublicAssets
      // threw ENOENT on the first file — the last step of an otherwise
      // complete Nuxt build.
      const parent = dest.slice(0, dest.lastIndexOf('/'));
      if (parent) mkdirSync(parent, { recursive: true });
      copyFileSync(src, dest);
    }
  }
  function cp(src: string, dest: string, optsOrCb: unknown, cb?: Function): void {
    const callback = typeof optsOrCb === 'function' ? optsOrCb : cb;
    const opts = typeof optsOrCb === 'function' ? undefined : optsOrCb as Parameters<typeof cpSync>[2];
    try { cpSync(src, dest, opts); callback?.(null); } catch (e) { callback?.(e); }
  }

  // Async wrappers using callbacks
  function readFile(path: string, encoding: unknown, cb?: Function): void {
    if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    try { cb!(null, readFileSync(path, encoding as string)); } catch (e) { cb!(e); }
  }

  function writeFile(path: string, data: string | Uint8Array, encoding: unknown, cb?: Function): void {
    if (typeof encoding === 'function') { cb = encoding; }
    try { writeFileSync(path, data); cb!(null); } catch (e) { cb!(e); }
  }

  function mkdir(path: string, opts: unknown, cb?: Function): void {
    if (typeof opts === 'function') { cb = opts; opts = undefined; }
    try { mkdirSync(path, opts as { recursive?: boolean }); cb!(null); } catch (e) { cb!(e); }
  }

  function readdir(path: string, opts: unknown, cb?: Function): void {
    if (typeof opts === 'function') { cb = opts; opts = undefined; }
    try { cb!(null, readdirSync(path, opts as { withFileTypes?: boolean })); } catch (e) { cb!(e); }
  }

  function stat(path: string, cb: Function): void {
    try { cb(null, statSync(path)); } catch (e) { cb(e); }
  }

  // lstat / realpath async callbacks — required by npm packages that
  // promisify them (readdirp, glob, chokidar, tar, archiver). Without
  // a callback variant, `util.promisify(fs.lstat)` throws
  // "argument must be a function" during module top-level execution.
  function lstat(path: string, cb: Function): void {
    try { cb(null, lstatSync(path)); } catch (e) { cb(e); }
  }
  // copyFile + access callback wrappers — same rationale.
  function copyFile(src: string, dest: string, cb?: Function): void;
  function copyFile(src: string, dest: string, flags: number, cb: Function): void;
  function copyFile(src: string, dest: string, flagsOrCb: unknown, cb?: Function): void {
    const callback = typeof flagsOrCb === 'function' ? flagsOrCb : cb;
    try { copyFileSync(src, dest); callback?.(null); } catch (e) { callback?.(e); }
  }
  function access(path: string, modeOrCb: unknown, cb?: Function): void {
    const callback = typeof modeOrCb === 'function' ? modeOrCb : cb;
    try { accessSync(path); callback?.(null); } catch (e) { callback?.(e); }
  }
  function chmod(path: string, modeOrCb: unknown, cb?: Function): void {
    const callback = typeof modeOrCb === 'function' ? modeOrCb : cb;
    try { chmodSync(path, typeof modeOrCb === 'number' ? modeOrCb : 0o644); callback?.(null); } catch (e) { callback?.(e); }
  }
  function appendFile(path: string, data: string | Uint8Array, encodingOrCb: unknown, cb?: Function): void {
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    try { appendFileSync(path, data); callback?.(null); } catch (e) { callback?.(e); }
  }
  // open/close/fsync async wrappers — chokidar + readdirp promisify these
  // at top-level; a missing entry breaks module init not just later use.
  function open(path: string, flagsOrCb: unknown, modeOrCb?: unknown, cb?: Function): void {
    const callback = typeof flagsOrCb === 'function' ? flagsOrCb
      : typeof modeOrCb === 'function' ? modeOrCb : cb;
    try { const fd = openSync(path, typeof flagsOrCb === 'string' ? flagsOrCb : undefined); callback?.(null, fd); }
    catch (e) { callback?.(e); }
  }
  function close(_fd: number, cb?: Function): void {
    try { callback(cb, null); } catch (e) { callback(cb, e); }
  }
  function fsync(_fd: number, cb?: Function): void { callback(cb, null); }
  function fdatasync(_fd: number, cb?: Function): void { callback(cb, null); }
  function utimes(_path: string, _atime: Date | number, _mtime: Date | number, cb?: Function): void { callback(cb, null); }
  function futimes(_fd: number, _atime: Date | number, _mtime: Date | number, cb?: Function): void { callback(cb, null); }
  function ftruncate(_fd: number, _lenOrCb: unknown, cb?: Function): void {
    const callback_ = typeof _lenOrCb === 'function' ? _lenOrCb : cb; callback(callback_, null);
  }
  /**
   * P12a: both of these were MISSING entirely — calling them raised
   * "fs.truncateSync is not a function", a TypeError with no `code`, which is
   * indistinguishable from success to a caller that branches on err.code.
   */
  function truncateSyncInner(path: string, len = 0): void {
    if (!rpc.fsExists(resolvePath(path))) {
      throw toFsErrorShape('ENOENT: no such file or directory', 'open', path);
    }
    if (len === 0) { writeFileSync(path, ''); return; }
    const cur = readFileSync(path) as Uint8Array;
    writeFileSync(path, cur.slice(0, len));
  }
  function utimesSyncInner(path: string, _atime: Date | number, _mtime: Date | number): void {
    // Times are not modelled; the existence check is what callers branch on.
    if (!rpc.fsExists(resolvePath(path))) {
      throw toFsErrorShape('ENOENT: no such file or directory', 'utime', path);
    }
  }
  function truncate(path: string, lenOrCb: unknown, cb?: Function): void {
    const callback_ = typeof lenOrCb === 'function' ? lenOrCb : cb;
    try { writeFileSync(path, ''); callback(callback_, null); } catch (e) { callback(callback_, e); }
  }
  function unwatchFileCb(_p: string, _listener?: unknown): void { /* no-op */ }
  function callback(cb: unknown, err: unknown, value?: unknown): void {
    if (typeof cb === 'function') (cb as Function)(err, value);
  }

  function exists(path: string, cb: Function): void {
    cb(existsSync(path));
  }

  function unlink(path: string, cb: Function): void {
    try { unlinkSync(path); cb(null); } catch (e) { cb(e); }
  }

  // Promises API.
  //
  // Every wrapper is `async` on purpose. If you write
  //   readFile: (p, e) => Promise.resolve(readFileSync(p, e))
  // then a throw from `readFileSync` (ENOENT on a missing file, EACCES on
  // a permission error, etc.) escapes *during argument evaluation* — the
  // `Promise.resolve` call never runs, the caller's `.catch` never sees
  // it, and you get an unhandled synchronous exception that masquerades
  // as an "Unhandled rejection" when it crashes the runtime (observed
  // with cc-wasm's mcp auth-cache lookup against a missing file).
  //
  // Declaring these as `async` funnels any sync throw from the underlying
  // *Sync call into a rejected promise, which is what callers written
  // against Node's `fs.promises` contract expect.
  /**
   * P13c instrument (WC_TRACE_MODULES=1). Astro's build stalls after
   * `../sync/index.js` resolves: no further module is evaluated and no further
   * import is requested, so whatever it awaits is in already-loaded code. The
   * remaining candidate is fs. Wrap every fs.promises method to log the call
   * AND its settle, so a call that is issued and never comes back is visible by
   * name — the same both-sides discipline that found the import boundary.
   */
  const tracePromises = <T extends Record<string, unknown>>(api: T): T => {
    const p0 = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
    if (p0?.env?.WC_TRACE_MODULES !== '1') return api;
    let seq = 0;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(api)) {
      const fn = api[key];
      if (typeof fn !== 'function') { out[key] = fn; continue; }
      out[key] = (...args: unknown[]) => {
        const id = ++seq;
        const arg0 = typeof args[0] === 'string' ? args[0] : '';
        try { p0.stderr?.write(`[wc-fsp] REQ #${id} ${key} ${arg0}\n`); } catch { /* isolated */ }
        let r: unknown;
        try { r = (fn as (...a: unknown[]) => unknown)(...args); }
        catch (e) { try { p0.stderr?.write(`[wc-fsp] THREW #${id} ${key}\n`); } catch { /* isolated */ } throw e; }
        if (r && typeof (r as Promise<unknown>).then === 'function') {
          return (r as Promise<unknown>).then(
            (v) => { try { p0.stderr?.write(`[wc-fsp] ok #${id} ${key}\n`); } catch { /* isolated */ } return v; },
            (e) => { try { p0.stderr?.write(`[wc-fsp] ERR #${id} ${key}\n`); } catch { /* isolated */ } throw e; },
          );
        }
        try { p0.stderr?.write(`[wc-fsp] sync #${id} ${key}\n`); } catch { /* isolated */ }
        return r;
      };
    }
    return out as T;
  };

  const promises = {
    readFile: async (path: string, encoding?: string | { encoding?: string }) =>
      readFileSync(path, encoding),
    writeFile: async (path: string, data: string | Uint8Array) =>
      writeFileSync(path, data),
    mkdir: async (path: string, opts?: { recursive?: boolean }) =>
      mkdirSync(path, opts),
    readdir: async (path: string, opts?: { withFileTypes?: boolean }) =>
      readdirSync(path, opts),
    stat: async (path: string) => statSync(path),
    // fs.promises.opendir — async-iterable Dir over the listing cache.
    // Next.js's app-router metadata discovery (lib/get-files-in-dir.js)
    // does `for await (const f of await fs.promises.opendir(dir))` for
    // EVERY icon/opengraph/manifest probe of every segment; with
    // opendir missing, each probe threw and (uncached by the caller's
    // catch) re-threw across thousands of calls inside the app-route
    // compile (docs/NEXT-APP-ROUTER-OOM-2026-07-03.md round 9).
    opendir: async (path: string) => {
      // Node reports syscall 'opendir' here, not the 'scandir' the readdir
      // beneath it would produce — the API decides.
      let entries: Array<{ name: string; isFile: () => boolean; isDirectory: () => boolean; isSymbolicLink: () => boolean }>;
      try {
        entries = readdirSync(path, { withFileTypes: true }) as Array<{
          name: string; isFile: () => boolean; isDirectory: () => boolean; isSymbolicLink: () => boolean;
        }>;
      } catch (e) { tagFsError(e, 'opendir', path); }
      let i = 0;
      const dir = {
        path,
        async read() { return i < entries.length ? entries[i++] : null; },
        async close() { /* no-op */ },
        async next() {
          return i < entries.length
            ? { value: entries[i++], done: false as const }
            : { value: undefined, done: true as const };
        },
        [Symbol.asyncIterator]() { return dir; },
      };
      return dir;
    },
    unlink: async (path: string) => unlinkSync(path),
    rm: async (path: string, opts?: { recursive?: boolean; force?: boolean }) =>
      rmSync(path, opts),
    rmdir: async (path: string, opts?: { recursive?: boolean }) =>
      rmSync(path, { recursive: opts?.recursive ?? false }),
    rename: async (oldPath: string, newPath: string) =>
      renameSync(oldPath, newPath),
    copyFile: async (src: string, dest: string) =>
      copyFileSync(src, dest),
    /*
     * fs.promises.cp — Node 16.7+. `cpSync` and the callback-style `cp` were
     * both implemented; only the promise form was missing, so any caller using
     * `await fs.promises.cp(...)` got `TypeError: ... .cp is not a function`.
     *
     * MEASURED 2026-07-31: this is what fails Nuxt's production build. It
     * transforms 55 modules, writes a real `.output/{public,server}`, and then
     * dies on `__wcimp_735.promises.cp is not a function` — the last step of an
     * otherwise complete build.
     */
    cp: async (
      src: string,
      dest: string,
      opts?: { recursive?: boolean; force?: boolean; filter?: (s: string, d: string) => boolean },
    ) => cpSync(src, dest, opts),
    access: (path: string) =>
      existsSync(path)
        ? Promise.resolve()
        : Promise.reject(toFsErrorShape('ENOENT: no such file or directory', 'access', path)),
    realpath: (path: string) => {
      const resolved = resolvePath(path);
      // Node reports syscall 'realpath' for fs.promises.realpath but 'lstat'
      // for the sync form — the API decides, not the operation.
      if (!rpc.fsExists(resolved)) {
        return Promise.reject(toFsErrorShape('ENOENT: no such file or directory', 'realpath', path));
      }
      return Promise.resolve(resolved);
    },
    lstat: async (path: string) => statSync(path),
    // Real symlinks now that the VFS tracks link inodes. We fall back to
    // a file-copy if fsSymlink isn't available on the kernel (older RPC
    // adapters / test fixtures) so nothing silently regresses.
    symlink: (target: string, path: string) => {
      const resolvedPath = resolvePath(path);
      try {
        if (typeof rpc.fsSymlink === 'function') {
          invalidateDirCache();
          rpc.fsSymlink(target, resolvedPath);
        } else {
          // Legacy fallback — one-shot content copy.
          const resolvedTarget = target.startsWith('/') ? target : resolvePath(target);
          const content = rpc.fsReadFile(resolvedTarget);
          rpc.fsWriteFile(resolvedPath, content);
        }
      } catch {
        try { rpc.fsWriteFileStr(resolvedPath, ''); } catch {}
      }
      return Promise.resolve();
    },
    appendFile: async (path: string, data: string | Uint8Array) => {
      let existing = '';
      try { existing = rpc.fsReadFileUtf8(resolvePath(path)); } catch {}
      writeFileSync(path, existing + (typeof data === 'string' ? data : new TextDecoder().decode(data)));
    },
    chmod: (_path: string, _mode: number) => Promise.resolve(),
    truncate: async (path: string) => writeFileSync(path, ''),
    link: (_existingPath: string, _newPath: string) => Promise.resolve(),
    readlink: (path: string) => {
      // Delegate to readlinkSync so both surfaces reject with the SAME
      // Node-exact error shape (code + errno + syscall + path).
      try { return Promise.resolve(readlinkSync(path)); }
      catch (err) { return Promise.reject(err); }
    },
    mkdtemp: (prefix: string) => {
      const name = prefix + Math.random().toString(36).slice(2, 8);
      invalidateDirCache();
      try { rpc.fsMkdir(name, true); } catch {}
      return Promise.resolve(name);
    },
    utimes: (_path: string, _atime: Date | number, _mtime: Date | number) => Promise.resolve(),
    open: async (path: string, flags?: string) => {
      const resolved = resolvePath(path);
      // PG-2 fix (Layer-8 root cause): Node's `fs.promises.open(path, 'r')`
      // REJECTS with ENOENT when the file doesn't exist — that's the
      // primary signal callers use to probe path existence. Real bug
      // this defends against: @nuxt/kit's `_resolvePathType` does
      //     const fd = await promises.open(path, 'r').catch(() => null);
      //     const stats = await fd?.stat();
      // The .catch() handles ENOENT cleanly when open() rejects.
      // Without the throw here, open() always returned a fake fd, fd.stat()
      // then threw INSIDE the try (no surrounding catch), and the
      // rejection escaped to nuxt CLI's unhandledRejection → process.exit(1).
      // After exit-suppression (port already registered), the request
      // handler was left in a torn-down zombie state, returning 504 on
      // every dispatch. Honoring Node's open() semantics fixes the
      // entire chain: resolver probe → catch → try next ext → succeed.
      //
      // Limited to read-shape flag values (default, 'r', 'r+', 'rs',
      // 'rs+'). Write/append/create flags ('w', 'a', 'wx', 'ax', etc.)
      // are allowed to open a not-yet-existing file as Node would.
      const readShape = !flags || /^r[s+]?(?:\+s?)?$/.test(flags);
      if (readShape && !rpc.fsExists(resolved)) {
        const err = new Error(`ENOENT: no such file or directory, open '${path}'`) as Error & { code?: string; path?: string };
        err.code = 'ENOENT';
        err.path = path;
        throw err;
      }
      return {
        fd: 42,
        close: async () => {},
        read: async (buf: Uint8Array) => {
          const data = rpc.fsReadFile(resolved);
          buf.set(data.subarray(0, buf.length));
          return { bytesRead: Math.min(data.length, buf.length), buffer: buf };
        },
        write: async (data: string | Uint8Array) => {
          const str = typeof data === 'string' ? data : new TextDecoder().decode(data);
          rpc.fsWriteFileStr(resolved, str);
          return { bytesWritten: str.length };
        },
        stat: async () => statSync(path),
        readFile: async (encoding?: string | { encoding?: string }) => readFileSync(resolved, encoding),
        writeFile: async (data: string | Uint8Array) => writeFileSync(resolved, data),
        appendFile: async (data: string | Uint8Array) => {
          let existing = '';
          try { existing = rpc.fsReadFileUtf8(resolved); } catch {}
          const append = typeof data === 'string' ? data : new TextDecoder().decode(data);
          rpc.fsWriteFileStr(resolved, existing + append);
        },
        datasync: async () => {},
        sync: async () => {},
      };
    },
  };

  /**
   * Create a readable stream backed by a file. The whole file is read
   * from the VFS and pushed into the stream; start/end options let the
   * caller slice a byte range.
   */
  function createReadStream(
    path: string,
    options?: {
      encoding?: string;
      start?: number;
      end?: number;
      highWaterMark?: number;
      fd?: number;
    }
  ): Readable {
    const stream = new Readable() as Readable & {
      path: string;
      bytesRead: number;
      pending: boolean;
      fd: number | null;
    };
    const resolved = resolvePath(path);
    // Real Node's ReadStream exposes these. `serve-static` and koa-send
    // probe `path` for mime-type detection; express's `res.sendFile`
    // checks `pending` before piping; loggers report `bytesRead`.
    stream.path = path;
    stream.bytesRead = 0;
    stream.pending = true;
    stream.fd = null;

    queueMicrotask(() => {
      try {
        const full = rpc.fsReadFile(resolved);
        const start = options?.start ?? 0;
        // `end` in Node's fs.createReadStream is inclusive
        const end = options?.end !== undefined ? options.end + 1 : full.length;
        const slice = full.subarray(start, end);
        const hwm = options?.highWaterMark ?? 64 * 1024;

        // Real Node emits 'open' (with a fake fd) and then 'ready'
        // BEFORE the first 'data'. serve-static/koa-send wait for one
        // of these before piping; without them the stream hangs.
        const fakeFd = options?.fd ?? 1 + Math.floor(Math.random() * 1_000_000);
        stream.fd = fakeFd;
        stream.pending = false;
        stream.emit('open', fakeFd);
        stream.emit('ready');

        if (slice.length === 0) {
          stream.push(null);
          stream.emit('close');
          return;
        }

        // Chunked push to simulate streaming behavior. When no encoding
        // is set, chunks are emitted as Node-style Buffers so readers
        // that do `.toString()` see decoded text, not comma-joined bytes.
        for (let i = 0; i < slice.length; i += hwm) {
          const chunk = slice.subarray(i, Math.min(i + hwm, slice.length));
          stream.bytesRead += chunk.length;
          if (options?.encoding) {
            stream.push(new TextDecoder(options.encoding).decode(chunk));
          } else {
            stream.push(wrapAsBuffer(chunk) as unknown as Uint8Array);
          }
        }
        stream.push(null);
        stream.emit('close');
      } catch (err) {
        stream.pending = false;
        stream.destroy(err as Error);
      }
    });

    return stream;
  }

  /**
   * Create a writable stream that buffers chunks and flushes to the VFS
   * on end(). `flags: 'a'` appends to an existing file.
   */
  function createWriteStream(
    path: string,
    options?: { flags?: string; encoding?: string }
  ): Writable {
    const chunks: Uint8Array[] = [];
    const flags = options?.flags ?? 'w';
    const resolved = resolvePath(path);

    return new Writable({
      write(chunk, _encoding, cb) {
        const bytes = typeof chunk === 'string'
          ? new TextEncoder().encode(chunk)
          : chunk;
        chunks.push(bytes);
        cb();
      },
      final(cb) {
        try {
          // Concatenate chunks
          const total = chunks.reduce((a, c) => a + c.length, 0);
          let data = new Uint8Array(total);
          let off = 0;
          for (const c of chunks) {
            data.set(c, off);
            off += c.length;
          }

          // Append mode: read existing file and prepend
          if (flags === 'a' || flags === 'a+') {
            try {
              const existing = rpc.fsReadFile(resolved);
              const combined = new Uint8Array(existing.length + data.length);
              combined.set(existing);
              combined.set(data, existing.length);
              data = combined;
            } catch {
              // File doesn't exist yet — write as new
            }
          }

          rpc.fsWriteFile(resolved, data);
          cb();
        } catch (err) {
          cb(err as Error);
        }
      },
    });
  }

  /**
   * FSWatcher returned by fs.watch(). EventEmitter that fires 'change'
   * events when intra-runtime mutations happen on the watched path.
   *
   * Limitations:
   *   - Only catches mutations made through this runtime's fs module.
   *     External writes (from other processes or the host) are not seen.
   *   - No real inotify/FSEvent integration.
   */
  class FSWatcher extends EventEmitter {
    private entry: WatcherEntry;

    constructor(entry: WatcherEntry) {
      super();
      this.entry = entry;
    }

    close(): void {
      watchers.delete(this.entry);
      this.emit('close');
    }

    ref(): this { return this; }
    unref(): this { return this; }
  }

  /**
   * fs.watch(path[, options][, listener]) — returns an FSWatcher that
   * fires 'change' (eventType, filename) events.
   */
  function watch(
    path: string,
    optionsOrListener?:
      | { recursive?: boolean; persistent?: boolean; encoding?: string }
      | ((eventType: string, filename: string) => void),
    maybeListener?: (eventType: string, filename: string) => void
  ): FSWatcherLike {
    const resolved = resolvePath(path);
    // P12b: record every fs.watch REGISTRATION. Vite bundles chokidar into its
    // own dist chunk, so a package patch on chokidar's source never matches —
    // this is the only place chokidar's actual requests are observable. Kept in
    // a capped global rather than a file: writing a log from inside the fs
    // layer risks feeding the watcher its own diagnostic.
    try {
      const g = globalThis as { __wc_watch_log?: string[] };
      (g.__wc_watch_log ??= []);
      if (g.__wc_watch_log.length < 500) g.__wc_watch_log.push(`REG ${resolved}`);
    } catch { /* isolated */ }

    let recursive = false;
    let listener: ((eventType: string, filename: string) => void) | undefined;

    if (typeof optionsOrListener === 'function') {
      listener = optionsOrListener;
    } else if (typeof optionsOrListener === 'object' && optionsOrListener !== null) {
      recursive = optionsOrListener.recursive ?? false;
      listener = maybeListener;
    } else {
      listener = maybeListener;
    }

    const entry: WatcherEntry = {
      path: resolved,
      recursive,
      emitter: undefined as unknown as FSWatcher,
    };
    const watcher = new FSWatcher(entry);
    entry.emitter = watcher;
    watchers.add(entry);

    if (listener) {
      watcher.on('change', listener as (...args: unknown[]) => void);
    }

    return watcher;
  }

  // Additional sync functions needed by cc-wasm bundle
  function realpathSyncInner(p: string): string {
    const resolved = resolvePath(p);
    if (!rpc.fsExists(resolved)) throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${resolved}'`), { code: 'ENOENT' });
    return resolved;
  }

  function lstatSyncInner(p: string): ReturnType<typeof statSync> {
    return statSync(p);
  }

  function fstatSync(_fd: number): ReturnType<typeof statSync> {
    return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, size: 0, mode: 0o644, mtime: new Date(), atime: new Date(), ctime: new Date(), birthtime: new Date(), uid: 1000, gid: 1000 };
  }

  // PG-3 nextjs: real fd-backed sync I/O for write flows. Atomic-write
  // libraries (write-file-atomic, used by `conf` → Next.js telemetry)
  // do openSync(tmp,'w') → writeSync → closeSync → renameSync(tmp,target).
  // Previously openSync was a stub that threw ENOENT when the file
  // didn't exist — fine for 'r' but breaks every 'w'/'a' path that
  // expects file creation. Track open fds in a map so writeSync/
  // closeSync can flush a real file via fsWriteFile.
  interface OpenFdEntry {
    path: string;
    flag: string;
    chunks: Uint8Array[];
    closed: boolean;
  }
  const openFds = new Map<number, OpenFdEntry>();
  let nextFd = 100;

  function parentDirOf(absPath: string): string {
    const i = absPath.lastIndexOf('/');
    return i <= 0 ? '/' : absPath.slice(0, i);
  }

  function openSyncInner(p: string, _flags?: string | number, _mode?: number): number {
    const resolved = resolvePath(p);
    const flag = typeof _flags === 'string' ? _flags : 'r';
    const isWrite = /^[wa]/.test(flag);
    const isExclusive = /x/.test(flag);
    const fileExists = rpc.fsExists(resolved);
    if (!isWrite) {
      // Read flow ('r', 'r+'): file must exist.
      if (!fileExists) {
        throw Object.assign(new Error(`ENOENT: no such file or directory, open '${resolved}'`), { code: 'ENOENT' });
      }
      return 42; // fake fd; readSync is a no-op so readFileSync path is unused
    }
    // Write flow ('w', 'w+', 'a', 'a+', 'wx', 'wx+', 'ax', 'ax+').
    if (isExclusive && fileExists) {
      throw Object.assign(new Error(`EEXIST: file already exists, open '${resolved}'`), { code: 'EEXIST' });
    }
    const parent = parentDirOf(resolved);
    if (parent !== '/' && !rpc.fsExists(parent)) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${resolved}'`), { code: 'ENOENT' });
    }
    const fd = nextFd++;
    const chunks: Uint8Array[] = [];
    if (flag.startsWith('a') && fileExists) {
      // Append: pre-seed buffer with existing bytes.
      try { chunks.push(rpc.fsReadFile(resolved)); } catch { /* treat as empty */ }
    }
    openFds.set(fd, { path: resolved, flag, chunks, closed: false });
    return fd;
  }

  function closeSync(fd: number): void {
    const entry = openFds.get(fd);
    if (!entry || entry.closed) return;
    entry.closed = true;
    openFds.delete(fd);
    // Concatenate chunks and flush via the regular write path so
    // watchers + mtime are touched.
    let total = 0;
    for (const c of entry.chunks) total += c.byteLength;
    const out = new Uint8Array(total);
    let off = 0;
    for (const c of entry.chunks) { out.set(c, off); off += c.byteLength; }
    rpc.fsWriteFile(entry.path, out);
    touchMtime(entry.path);
    notifyWatchers(entry.path, 'change');
  }
  function fsyncSync(_fd: number): void {}

  function appendFileSyncInner(p: string, data: string | Uint8Array): void {
    const resolved = resolvePath(p);
    let existing = '';
    try { existing = rpc.fsReadFileUtf8(resolved); } catch {}
    const newData = typeof data === 'string' ? existing + data : existing + new TextDecoder().decode(data);
    rpc.fsWriteFileStr(resolved, newData);
  }

  // PG-3 nextjs: webpack's enhanced-resolve does symlink probing through
  // fs.readlink/readlinkSync. Our kernel has no symlink table — every
  // path is a real file or directory. Match Node's behavior on a
  // non-symlink: throw EINVAL. Webpack handles EINVAL by treating the
  // path as a regular file (no resolution rewrite needed), which is
  // exactly the truth in our VFS.
  // Build a Node-exact readlink error. Node sets code + errno + syscall +
  // path; libraries (webpack's enhanced-resolve, next build) branch on all
  // of these, so a bare { code } is not enough.
  function nodeReadlinkError(kind: 'ENOENT' | 'EINVAL', resolved: string): Error {
    const msg = kind === 'ENOENT'
      ? `ENOENT: no such file or directory, readlink '${resolved}'`
      : `EINVAL: invalid argument, readlink '${resolved}'`;
    return Object.assign(new Error(msg), {
      code: kind, errno: kind === 'ENOENT' ? -2 : -22, syscall: 'readlink', path: resolved,
    });
  }
  function readlinkSyncInner(p: string): string {
    const resolved = resolvePath(p);
    if (!rpc.fsExists(resolved)) throw nodeReadlinkError('ENOENT', resolved);
    if (typeof rpc.fsReadlink === 'function') {
      let target: string | undefined;
      try { target = rpc.fsReadlink(resolved) as string; }
      catch (e) {
        // Normalize ANY kernel error to a Node-shaped readlink error.
        if ((e as { code?: string }).code === 'ENOENT') throw nodeReadlinkError('ENOENT', resolved);
        throw nodeReadlinkError('EINVAL', resolved);
      }
      if (typeof target === 'string' && target.length > 0) return target;
      throw nodeReadlinkError('EINVAL', resolved); // exists but is not a symlink
    }
    throw nodeReadlinkError('EINVAL', resolved);
  }
  function readlink(
    p: string,
    optsOrCb?: { encoding?: string } | ((err: Error | null, link?: string) => void),
    cb?: (err: Error | null, link?: string) => void,
  ): void {
    const callback = typeof optsOrCb === 'function' ? optsOrCb : cb;
    try { callback?.(null, readlinkSync(p)); }
    catch (err) { callback?.(err as Error); }
  }

  function accessSyncInner(p: string, _mode?: number): void {
    const resolved = resolvePath(p);
    if (!rpc.fsExists(resolved)) throw Object.assign(new Error(`ENOENT: no such file or directory, access '${resolved}'`), { code: 'ENOENT' });
  }

  function chmodSyncInner(p: string, _mode: number): void {
    // Permissions are not modelled, but the EXISTENCE check is: real Node
    // throws ENOENT here, and callers branch on that (P12a found this as a
    // bare no-op, which silently reported success for a missing file).
    if (!rpc.fsExists(resolvePath(p))) {
      throw toFsErrorShape('ENOENT: no such file or directory', 'chmod', p);
    }
  }
  function readSync(_fd: number, _buf: Uint8Array, _offset?: number, _length?: number, _pos?: number): number { return 0; }
  function writeSync(fd: number, data: string | Uint8Array, _offset?: number, _length?: number, _pos?: number): number {
    const entry = openFds.get(fd);
    if (entry && !entry.closed) {
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
      entry.chunks.push(bytes);
      return bytes.byteLength;
    }
    return typeof data === 'string' ? data.length : data.byteLength;
  }

  // PG-3 nextjs: tar's compiled bundle has a `fs.writev || process.binding('fs')`
  // fallback. process.binding doesn't exist in our worker — providing
  // a writev shim (even just sequential writeSync) keeps tar off that
  // path so Next.js's setup-dev-bundler require chain succeeds.
  function writev(
    fd: number,
    buffers: ArrayBufferView[],
    posOrCb?: number | null | ((err: Error | null, bytesWritten?: number, buffers?: ArrayBufferView[]) => void),
    cb?: (err: Error | null, bytesWritten?: number, buffers?: ArrayBufferView[]) => void,
  ): void {
    const callback = typeof posOrCb === 'function' ? posOrCb : cb;
    try {
      let total = 0;
      for (const view of buffers) {
        const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
        total += writeSync(fd, bytes);
      }
      callback?.(null, total, buffers);
    } catch (e) {
      callback?.(e as Error);
    }
  }
  function writevSync(fd: number, buffers: ArrayBufferView[], _pos?: number): number {
    let total = 0;
    for (const view of buffers) {
      const bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      total += writeSync(fd, bytes);
    }
    return total;
  }

  /**
   * fs.watchFile(path[, options], listener) — polls stat() at interval and
   * invokes `listener(curr, prev)` when size or mtime change. Same-process
   * writes via this fs module are detected immediately via notifyWatchers;
   * the poll also runs so cross-runtime changes (e.g. Rust-side installs)
   * are eventually observed.
   */
  function watchFile(
    p: string,
    optOrCb?: { interval?: number } | ((curr: unknown, prev: unknown) => void),
    maybeCb?: (curr: unknown, prev: unknown) => void
  ): { stop(): void } {
    let interval = 5007;
    let cb: ((curr: unknown, prev: unknown) => void) | undefined;
    if (typeof optOrCb === 'function') {
      cb = optOrCb;
    } else if (optOrCb && typeof optOrCb === 'object') {
      interval = optOrCb.interval ?? 5007;
      cb = maybeCb;
    } else {
      cb = maybeCb;
    }
    if (!cb) return { stop() {} };

    const resolved = resolvePath(p);
    let entry = pollWatchers.get(resolved);
    if (!entry) {
      entry = {
        callbacks: new Set(),
        timer: null,
        lastStat: snapshotStat(resolved),
      };
      pollWatchers.set(resolved, entry);
      entry.timer = setInterval(() => {
        const curr = snapshotStat(resolved);
        if (!statsEqual(curr, entry!.lastStat)) {
          const prev = entry!.lastStat;
          entry!.lastStat = curr;
          for (const c of entry!.callbacks) c(curr, prev);
        }
      }, Math.max(interval, 100));
    }
    entry.callbacks.add(cb as (curr: Record<string, unknown>, prev: Record<string, unknown>) => void);
    return {
      stop() {
        const e = pollWatchers.get(resolved);
        if (!e) return;
        e.callbacks.delete(cb as (curr: Record<string, unknown>, prev: Record<string, unknown>) => void);
        if (e.callbacks.size === 0) {
          if (e.timer) clearInterval(e.timer);
          pollWatchers.delete(resolved);
        }
      },
    };
  }

  /** Detach all (or one) watchFile listeners for `p`. */
  function unwatchFile(p: string, listener?: (curr: unknown, prev: unknown) => void): void {
    const resolved = resolvePath(p);
    const entry = pollWatchers.get(resolved);
    if (!entry) return;
    if (listener) {
      entry.callbacks.delete(listener as (curr: Record<string, unknown>, prev: Record<string, unknown>) => void);
    } else {
      entry.callbacks.clear();
    }
    if (entry.callbacks.size === 0) {
      if (entry.timer) clearInterval(entry.timer);
      pollWatchers.delete(resolved);
    }
  }

  // Async versions for missing functions
  function rm(p: string, opts: { recursive?: boolean; force?: boolean } | ((err?: Error) => void), cb?: (err?: Error) => void): void {
    const callback = typeof opts === 'function' ? opts : cb;
    const options = typeof opts === 'object' ? opts : {};
    try {
      // Delegate to rmSync rather than calling rpc.fsRm directly.
      //
      // MEASURED 2026-07-31: this path ignored `options.force`, so removing a
      // path that does not exist reported ENOENT to the callback. Node's
      // `rm(..., { force: true })` swallows it, and `rmSync`/`promises.rm`
      // here already do — only the callback form did not, the same
      // one-shape-of-three gap as `promises.cp`.
      //
      // That is what fails Remix's build: fs-extra's `remove()` is the
      // callback form, and `cleanBuildDirectory` calls it on `build/` before
      // it exists, so `remix vite:build` died with
      // `ENOENT: stat '/home/project/build'` before producing anything.
      //
      // Delegating also picks up the dir-cache invalidation and watcher
      // notification that the direct rpc call skipped.
      rmSync(p, options);
      callback?.();
    } catch (e) {
      if (callback) callback(e as Error);
      else throw e;
    }
  }

  // Directory-specific removal. Node's `fs.rmdir` fails on non-empty dirs
  // unless `recursive: true` is passed (deprecated since Node 14 but
  // still supported). Callers that already use `fs.rm` don't need this,
  // but older libraries — notably proper-lockfile's removeLock, used by
  // Claude Code's prompt-history flush — call `fs.rmdir` directly and
  // would throw "fs.rmdir is not a function" without it.
  function rmdirSyncInner(path: string, opts?: { recursive?: boolean }): void {
    rpc.fsRm(resolvePath(path), opts?.recursive ?? false);
  }
  function rmdir(p: string, opts: { recursive?: boolean } | ((err?: Error) => void), cb?: (err?: Error) => void): void {
    const callback = typeof opts === 'function' ? opts : cb;
    const options = typeof opts === 'object' ? opts : {};
    try { rmdirSync(p, options); callback?.(); }
    catch (e) { if (callback) callback(e as Error); else throw e; }
  }

  function fstat(fd: number, cb: (err: Error | null, stats?: ReturnType<typeof fstatSync>) => void): void {
    try { cb(null, fstatSync(fd)); } catch (e) { cb(e as Error); }
  }

  // realpath async
  function realpath(p: string, optOrCb?: unknown, cb?: (err: Error | null, resolvedPath?: string) => void): void {
    const callback = typeof optOrCb === 'function' ? optOrCb as typeof cb : cb;
    try { callback?.(null, realpathSync(p)); } catch (e) { callback?.(e as Error); }
  }
  realpath.native = realpath;
  realpathSync.native = realpathSync;

  /**
   * Release every interval timer and listener owned by this fs module.
   * Call on container teardown so long-lived tabs don't accumulate
   * background pollers after the container that owns them is gone.
   */
  /**
   * PROCESS-level release. Called by NodeRuntime.disposeBuiltins() when a
   * process exits — which is NOT container teardown, and the difference is
   * load-bearing: a forked dev server outlives the process that launched it
   * and keeps using this same fs module. `remix vite:dev` does exactly that.
   *
   * Tearing the module down here unsubscribed it from the cross-runtime
   * watcher bridge, so every later host-side `container.fs.writeFile`
   * published to a bridge holding only the host's own subscriber — which the
   * publisher skips — and reached nobody. Measured as
   * `HOST-PUB … bridgeSubs=1` with no dispatch (docs/repros/P12b-remix-hmr.md).
   *
   * So this releases only what is unambiguously idle. Guarding on
   * `watchers.size > 0` is NOT sufficient and was tried: at dispose time the
   * module has no watchers yet, because chokidar registers them after the
   * launcher exits. Ordering, not count.
   */
  function __dispose(): void {
    for (const [key, entry] of pollWatchers) {
      if (entry.callbacks.size === 0) {
        if (entry.timer) clearInterval(entry.timer);
        pollWatchers.delete(key);
      }
    }
  }

  /**
   * CONTAINER-level release: drop every timer, watcher and bridge
   * subscription this module owns. Safe only when nothing can still be using
   * the container, so call it on teardown — never on process exit.
   */
  function __disposeAll(): void {
    for (const entry of pollWatchers.values()) {
      if (entry.timer) clearInterval(entry.timer);
      entry.callbacks.clear();
    }
    pollWatchers.clear();
    for (const entry of watchers) {
      try { entry.emitter.emit('close'); } catch { /* ignore */ }
    }
    watchers.clear();
    mtimeByPath.clear();
    globalBridge.delete(bridgeSubscriber);
  }

  // P12a: public wrappers that stamp the API-specific syscall/errno/path.
  function truncateSync(...args: any[]): any {
    try { return (truncateSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'open', typeof args[0] === 'string' ? args[0] : ''); }
  }
  function utimesSync(...args: any[]): any {
    try { return (utimesSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'utime', typeof args[0] === 'string' ? args[0] : ''); }
  }
  function lstatSync(...args: any[]): any {
    try { return (lstatSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'lstat', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function rmSync(...args: any[]): any {
    try { return (rmSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'lstat', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function rmdirSync(...args: any[]): any {
    try { return (rmdirSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'rmdir', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function copyFileSync(...args: any[]): any {
    try { return (copyFileSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'copyfile', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function realpathSync(...args: any[]): any {
    try { return (realpathSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'lstat', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function accessSync(...args: any[]): any {
    try { return (accessSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'access', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function openSync(...args: any[]): any {
    try { return (openSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'open', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function readFileSync(...args: any[]): any {
    try { return (readFileSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'open', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function writeFileSync(...args: any[]): any {
    try { return (writeFileSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'open', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function appendFileSync(...args: any[]): any {
    try { return (appendFileSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'open', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function unlinkSync(...args: any[]): any {
    try { return (unlinkSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'unlink', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function renameSync(...args: any[]): any {
    try { return (renameSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'rename', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function chmodSync(...args: any[]): any {
    try { return (chmodSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'chmod', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function readlinkSync(...args: any[]): any {
    try { return (readlinkSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'readlink', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function statSync(...args: any[]): any {
    try { return (statSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'stat', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function readdirSync(...args: any[]): any {
    try { return (readdirSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'scandir', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function mkdirSync(...args: any[]): any {
    try { return (mkdirSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'mkdir', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }

  return {
    readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync,
    rmSync, rmdirSync, renameSync, statSync, unlinkSync, copyFileSync, cpSync,
    truncateSync, utimesSync,
    cp,
    realpathSync, lstatSync, fstatSync, openSync, closeSync, fsyncSync,
    appendFileSync, accessSync, chmodSync, readSync, writeSync, writev, writevSync,
    readlink, readlinkSync,
    unwatchFile, watchFile,
    readFile, writeFile, mkdir, readdir, stat, exists, unlink,
    rm, rmdir, fstat, realpath,
    lstat, copyFile, access, chmod, appendFile,
    open, close, fsync, fdatasync, utimes, futimes, ftruncate, truncate,
    // Promise-returning open() lives under fs.promises.open — callers
    // that need a FileHandle should go through fs.promises, matching
    // Node's separation. Don't shadow the callback-style `open` above.
    createReadStream, createWriteStream,
    ReadStream: createReadStream,
    watch,
    promises: tracePromises(promises as unknown as Record<string, unknown>) as unknown as typeof promises,
    // Full Node/Linux fs.constants set. The old four-entry object
    // (F_OK/R_OK/W_OK/X_OK) broke every Go-compiled WASM tool: Go's GOOS=js
    // syscall package reads fs.constants.O_WRONLY etc. as ints at INIT, and
    // js.Value.Int on undefined panics — @astrojs/compiler's node build died
    // with exit code 2 before registering its service, which is the defect
    // the L8an stub then converted into a green 200 (P8a). Values are
    // Linux/Node x64, matching what real Node reports.
    constants: {
      F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1,
      O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2,
      O_CREAT: 64, O_EXCL: 128, O_NOCTTY: 256, O_TRUNC: 512,
      O_APPEND: 1024, O_NONBLOCK: 2048, O_DSYNC: 4096, O_SYNC: 1052672,
      O_DIRECT: 16384, O_DIRECTORY: 65536, O_NOFOLLOW: 131072, O_NOATIME: 262144,
      S_IFMT: 61440, S_IFREG: 32768, S_IFDIR: 16384, S_IFCHR: 8192,
      S_IFBLK: 24576, S_IFIFO: 4096, S_IFLNK: 40960, S_IFSOCK: 49152,
      S_IRWXU: 448, S_IRUSR: 256, S_IWUSR: 128, S_IXUSR: 64,
      S_IRWXG: 56, S_IRGRP: 32, S_IWGRP: 16, S_IXGRP: 8,
      S_IRWXO: 7, S_IROTH: 4, S_IWOTH: 2, S_IXOTH: 1,
      COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, COPYFILE_FICLONE_FORCE: 4,
      UV_FS_COPYFILE_EXCL: 1, UV_FS_COPYFILE_FICLONE: 2, UV_FS_COPYFILE_FICLONE_FORCE: 4,
    },
    __dispose,
    __disposeAll,
  };
}

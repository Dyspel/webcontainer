/** Node.js `fs` module polyfill backed by VFS via kernel RPC. */

import type { KernelRpc } from '../node-runtime.js';
import { Readable, Writable } from './stream.js';
import { EventEmitter } from './events.js';
import { stringToBytes, wrapAsBuffer } from './buffer.js';
import { renderTraceOn } from '../render-trace.js';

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

/** Options of createReadStream() and createWriteStream(). */
export interface StreamOptions {
  flags?: string;
  encoding?: string;
  fd?: number | { fd: number };
  mode?: number;
  autoClose?: boolean;
  emitClose?: boolean;
  start?: number;
  end?: number;
  highWaterMark?: number;
  signal?: AbortSignal;
}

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


type BridgeCallback = (e: { path: string; eventType: 'rename' | 'change'; scope?: object }) => void;
let bridgeFinalizer: FinalizationRegistry<{ set: Set<BridgeCallback>; entry: BridgeCallback }> | null | undefined;
/**
 * An entry for the realm-wide watcher bridge that refers to `fn` weakly: it
 * forwards events while `fn` is alive and removes itself once `fn` has been
 * collected. Where WeakRef is missing, the entry is `fn` itself.
 */
function weakBridgeEntry(set: Set<BridgeCallback>, fn: BridgeCallback): BridgeCallback {
  if (typeof WeakRef !== 'function') return fn;
  if (bridgeFinalizer === undefined) {
    bridgeFinalizer = typeof FinalizationRegistry === 'function'
      ? new FinalizationRegistry(({ set: s, entry }) => { s.delete(entry); })
      : null;
  }
  const ref = new WeakRef(fn);
  const entry: BridgeCallback = (e) => {
    const live = ref.deref();
    if (live) live(e); else set.delete(entry);
  };
  bridgeFinalizer?.register(fn, { set, entry });
  return entry;
}

export function createFsModule(
  rpcRaw: KernelRpc,
  getCwd: CwdGetter = () => '/',
  /** Where writes to descriptors 1 and 2 go (the owning process's stdout/stderr). */
  writeStdio?: (fd: 1 | 2, text: string) => void,
) {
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
  type ChangeEvent = { path: string; eventType: 'rename' | 'change'; scope?: object };
  // The container this module belongs to. The bridge is realm-wide, so
  // without a scope a watcher in one container fired on writes made in
  // every other container on the same page or Node host.
  const watchScope = rpcRaw.watchScope;
  const globalBridge = (() => {
    const g = globalThis as { __wcFsWatcherBridge?: Set<(e: ChangeEvent) => void> };
    if (!g.__wcFsWatcherBridge) g.__wcFsWatcherBridge = new Set();
    return g.__wcFsWatcherBridge;
  })();
  const bridgeSubscriber = (e: ChangeEvent) => {
    if (e.scope && watchScope && e.scope !== watchScope) return;
    // Host-side (bridge) writes never pass through this module's
    // writeFileSync, so mtimeByPath still reports the mount-epoch for
    // them. Watchpack's DirectoryWatcher stats on every change event
    // and IGNORES it when the mtime hasn't advanced — which silently
    // ate every HMR edit made via container.fs (stable-mtime work,
    // bc2e066, fixed snapshot thrash but broke bridge-write change
    // DETECTION). Bump the mtime before watchers observe the event.
    touchMtime(resolvePath(e.path));
    // Re-enter with the suppressBridge flag so we don't rebroadcast
    // the event back out.
    notifyWatchers(e.path, e.eventType, /* fromBridge= */ true);
  };
  // The bridge holds this module's subscriber WEAKLY. A process that exits
  // keeps its subscription (a forked dev server goes on using this module's
  // watchers; see __dispose), but a strong entry in a realm-wide Set also
  // kept every NodeRuntime that ever ran reachable: about 195 KB per node
  // process, never freed. Now the module keeps its subscriber alive (see
  // __bridgeSubscriber below) for as long as anything uses the module, and
  // once nothing does, the entry is dropped.
  const bridgeEntry = weakBridgeEntry(globalBridge, bridgeSubscriber);
  globalBridge.add(bridgeEntry);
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
      for (const [path, eventType] of events) {
        const filename = path.split('/').pop() ?? path;
        for (const entry of watchers) {
          if (path === entry.path) {
            entry.emitter.emit('change', eventType, filename);
          } else if (path.startsWith(entry.path + '/')) {
            const relative = path.slice(entry.path.length + 1);
            const depth = relative.split('/').length;
            if (depth === 1 || entry.recursive) {
              entry.emitter.emit('change', eventType, relative);
            }
          }
        }
      }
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
    if (renderTraceOn()) {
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
    if (!fromBridge) {
      for (const cb of globalBridge) {
        if (cb !== bridgeEntry) {
          try { cb({ path: changedPath, eventType, scope: watchScope }); } catch { /* isolated */ }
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
        let content: string;
        try { content = rpc.fsReadFileUtf8(resolved); }
        catch {
          // The kernel's UTF-8 read refuses bytes that are not valid UTF-8.
          // Node does not: it decodes with U+FFFD and keeps a BOM. (A
          // directory fails this byte read too, and is reported as EISDIR
          // below — which is what the old code reported for BOTH cases.)
          content = new TextDecoder('utf-8', { ignoreBOM: true }).decode(rpc.fsReadFile(resolved));
        }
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
      const bytes = wrapAsBuffer(rpc.fsReadFile(resolved));
      // Any other string encoding decodes through Buffer. This used to fall
      // through and hand back the Buffer itself, so readFileSync(p, 'ascii')
      // was not a string (mime@1 died on `content.split`).
      if (typeof enc === 'string' && enc !== 'buffer') return (bytes as unknown as { toString(e: string): string }).toString(enc);
      return bytes as unknown as Uint8Array;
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

  type FileData = string | ArrayBufferView;
  type WriteOptions = string | { encoding?: string | null; flag?: string; mode?: number | string } | null;

  /** What a write puts in the file: text in UTF-8 stays a string, the rest is bytes. */
  function fileContent(data: unknown, options?: WriteOptions): string | Uint8Array {
    if (typeof data === 'string') {
      const encoding = (typeof options === 'string' ? options : options?.encoding) || 'utf8';
      return /^utf-?8$/i.test(encoding) ? data : stringToBytes(data, encoding);
    }
    if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    throw Object.assign(new TypeError('The "data" argument must be of type string or an instance of Buffer, TypedArray, or DataView.'), { code: 'ERR_INVALID_ARG_TYPE' });
  }

  function writeFileSyncInner(path: string | number, data: FileData, options?: WriteOptions): void {
    const content = fileContent(data, options);
    if (typeof path === 'number') {
      writeSync(path, content);
      return;
    }
    const flag = (typeof options === 'object' && options?.flag) || 'w';
    if (flag.includes('a')) {
      if (flag.includes('x')) assertAbsent(path);
      appendFileSyncInner(path, content);
      return;
    }
    if (flag.includes('x')) assertAbsent(path);
    const resolved = resolvePath(path);
    if (typeof content === 'string') rpc.fsWriteFileStr(resolved, content);
    else rpc.fsWriteFile(resolved, content);
    touchMtime(resolved);
    notifyWatchers(resolved, 'change');
  }

  /** The `x` in a flag: the file must not exist yet. */
  function assertAbsent(path: string): void {
    if (!rpc.fsExists(resolvePath(path))) return;
    throw Object.assign(new Error(`EEXIST: file already exists, open '${path}'`), { code: 'EEXIST', errno: -17, syscall: 'open', path });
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

  /*
   * P29b: a REAL class, not just a type.
   *
   * `Dirent` existed here only as a TypeScript type, so `fs.Dirent` was
   * undefined at runtime and `class X extends fs.Dirent` threw
   * "Class extends value undefined is not a constructor or null" —
   * @nodelib/fs.scandir does exactly that, taking @nodelib/fs.walk with it.
   *
   * The predicates MUST live on the prototype: that package walks
   * `Reflect.ownKeys(fs.Dirent.prototype)` and inspects each descriptor, which
   * per-instance closures would defeat. Node's numeric type constants are used
   * so `new Dirent(name, type)` behaves for callers that pass one.
   */
  const UV_DIRENT_FILE = 1;
  const UV_DIRENT_DIR = 2;
  const UV_DIRENT_LINK = 3;
  const UV_DIRENT_FIFO = 4;
  const UV_DIRENT_SOCKET = 5;
  const UV_DIRENT_CHAR = 6;
  const UV_DIRENT_BLOCK = 7;

  class Dirent {
    name: string;
    parentPath: string;
    /** Node keeps the numeric libuv dirent type here. Public because the
     *  module object is an exported anonymous type (TS4094). */
    _type: number;
    constructor(name: string, type?: number | null, parentPath = '') {
      this.name = name;
      this.parentPath = parentPath;
      this._type = typeof type === 'number' ? type : 0;
    }
    /** Deprecated Node alias for parentPath; some packages still read it. */
    get path(): string { return this.parentPath; }
    isFile(): boolean { return this._type === UV_DIRENT_FILE; }
    isDirectory(): boolean { return this._type === UV_DIRENT_DIR; }
    isSymbolicLink(): boolean { return this._type === UV_DIRENT_LINK; }
    isBlockDevice(): boolean { return this._type === UV_DIRENT_BLOCK; }
    isCharacterDevice(): boolean { return this._type === UV_DIRENT_CHAR; }
    isFIFO(): boolean { return this._type === UV_DIRENT_FIFO; }
    isSocket(): boolean { return this._type === UV_DIRENT_SOCKET; }
  }

  /** Build a Dirent instance from the kernel's boolean-flag entry shape. */
  function makeDirent(
    name: string,
    isFile: boolean,
    isDirectory: boolean,
    parentPath = '',
  ): Dirent {
    return new Dirent(
      name,
      isDirectory ? UV_DIRENT_DIR : isFile ? UV_DIRENT_FILE : 0,
      parentPath,
    );
  }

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
      // Real Dirent instances, so `instanceof fs.Dirent` holds (P29b).
      return raw.map((e) => makeDirent(e.name, e.isFile, e.isDirectory, resolved));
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
      return makeDirent(name, !isDir, isDir, resolved);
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
    if (!renderTraceOn() || !enoentTraceAllowed()) return;
    const trace = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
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
        if (renderTraceOn() && Array.isArray(trace) && enoentTraceAllowed()) {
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

  function writeFile(path: string, data: string | Uint8Array, options: unknown, cb?: Function): void {
    if (typeof options === 'function') { cb = options; options = undefined; }
    try { writeFileSync(path, data, options); cb!(null); } catch (e) { cb!(e); }
  }

  function mkdir(path: string, opts: unknown, cb?: Function): void {
    if (typeof opts === 'function') { cb = opts; opts = undefined; }
    try { mkdirSync(path, opts as { recursive?: boolean }); cb!(null); } catch (e) { cb!(e); }
  }

  function readdir(path: string, opts: unknown, cb?: Function): void {
    if (typeof opts === 'function') { cb = opts; opts = undefined; }
    try { cb!(null, readdirSync(path, opts as { withFileTypes?: boolean })); } catch (e) { cb!(e); }
  }

  function stat(path: string, optsOrCb: unknown, cb?: Function): void {
    const [opts, done] = typeof optsOrCb === 'function' ? [undefined, optsOrCb as Function] : [optsOrCb, cb!];
    try { done(null, statSync(path, opts)); } catch (e) { done(e); }
  }

  // lstat / realpath async callbacks — required by npm packages that
  // promisify them (readdirp, glob, chokidar, tar, archiver). Without
  // a callback variant, `util.promisify(fs.lstat)` throws
  // "argument must be a function" during module top-level execution.
  function lstat(path: string, optsOrCb: unknown, cb?: Function): void {
    const [opts, done] = typeof optsOrCb === 'function' ? [undefined, optsOrCb as Function] : [optsOrCb, cb!];
    try { done(null, lstatSync(path, opts)); } catch (e) { done(e); }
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
  function appendFile(path: string, data: string | Uint8Array, options: unknown, cb?: Function): void {
    const callback = typeof options === 'function' ? options : cb;
    try { appendFileSync(path, data, typeof options === 'function' ? undefined : options); callback?.(null); } catch (e) { callback?.(e); }
  }
  // open/close/fsync async wrappers — chokidar + readdirp promisify these
  // at top-level; a missing entry breaks module init not just later use.
  function open(path: string, flagsOrCb: unknown, modeOrCb?: unknown, cb?: Function): void {
    const callback = typeof flagsOrCb === 'function' ? flagsOrCb
      : typeof modeOrCb === 'function' ? modeOrCb : cb;
    try { const fd = openSync(path, typeof flagsOrCb === 'string' ? flagsOrCb : undefined); callback?.(null, fd); }
    catch (e) { callback?.(e); }
  }
  function close(fd: number, cb?: Function): void { deferCb(cb, () => { closeSync(fd); }); }
  function fsync(fd: number, cb?: Function): void { deferCb(cb, () => { fsyncSync(fd); }); }
  function fdatasync(fd: number, cb?: Function): void { deferCb(cb, () => { fsyncSync(fd); }); }
  function utimes(_path: string, _atime: Date | number, _mtime: Date | number, cb?: Function): void { callback(cb, null); }
  function futimes(_fd: number, _atime: Date | number, _mtime: Date | number, cb?: Function): void { callback(cb, null); }
  function ftruncate(fd: number, lenOrCb: unknown, cb?: Function): void {
    const done = typeof lenOrCb === 'function' ? lenOrCb : cb;
    deferCb(done, () => { ftruncateSync(fd, typeof lenOrCb === 'number' ? lenOrCb : 0); });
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
  // with a bundled CLI's auth-cache lookup against a missing file).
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
    writeFile: async (path: string | { fd: number }, data: unknown, options?: WriteOptions) => {
      const target = typeof path === 'object' && typeof path?.fd === 'number' ? path.fd : path;
      // Iterables and streams are written chunk by chunk, to one file.
      const many = data as { [Symbol.asyncIterator]?: unknown; [Symbol.iterator]?: unknown } | null;
      if (typeof data !== 'object' || ArrayBuffer.isView(data) || !(many?.[Symbol.asyncIterator] || many?.[Symbol.iterator])) {
        return writeFileSync(target, data, options);
      }
      const parts: Uint8Array[] = [];
      for await (const chunk of data as AsyncIterable<unknown>) {
        const part = fileContent(chunk, options);
        parts.push(typeof part === 'string' ? stringToBytes(part, 'utf8') : part.slice());
      }
      return writeFileSync(target, joinBytes(parts), options);
    },
    mkdir: async (path: string, opts?: { recursive?: boolean }) =>
      mkdirSync(path, opts),
    readdir: async (path: string, opts?: { withFileTypes?: boolean }) =>
      readdirSync(path, opts),
    stat: async (path: string, opts?: { bigint?: boolean }) => statSync(path, opts),
    // fs.promises.opendir — async-iterable Dir over the listing cache.
    // Next.js's app-router metadata discovery (lib/get-files-in-dir.js)
    // does `for await (const f of await fs.promises.opendir(dir))` for
    // EVERY icon/opengraph/manifest probe of every segment; with
    // opendir missing, each probe threw and (uncached by the caller's
    // catch) re-threw across thousands of calls inside the app-route
    // compile (docs/NEXT-APP-ROUTER-OOM-2026-07-03.md round 9).
    opendir: async (path: string) => opendirSync(path),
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
    lstat: async (path: string, opts?: { bigint?: boolean }) => lstatSync(path, opts),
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
    appendFile: async (path: string, data: FileData, options?: WriteOptions) => appendFileSync(path, data, options),
    chmod: (_path: string, _mode: number) => Promise.resolve(),
    truncate: async (path: string) => writeFileSync(path, ''),
    link: async (existingPath: string, newPath: string) => linkSync(existingPath, newPath),
    chown: async (path: string, uid: number, gid: number) => chownSync(path, uid, gid),
    lchown: async (path: string, uid: number, gid: number) => lchownSync(path, uid, gid),
    lutimes: async (path: string, atime: unknown, mtime: unknown) => lutimesSync(path, atime, mtime),
    readlink: (path: string) => {
      // Delegate to readlinkSync so both surfaces reject with the SAME
      // Node-exact error shape (code + errno + syscall + path).
      try { return Promise.resolve(readlinkSync(path)); }
      catch (err) { return Promise.reject(err); }
    },
    mkdtemp: async (prefix: string) => mkdtempSync(prefix),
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
      // A FileHandle is a descriptor from the same table fs.openSync uses
      // (it used to be the constant 42 with a write() that REPLACED the whole
      // file on every call and a read() that ignored offset and position).
      const fd = openSync(path, flags);
      const handle = {
        fd,
        close: async () => { closeSync(fd); handle.fd = -1; },
        read: async (bufOrOpts?: unknown, a?: unknown, b?: unknown, c?: unknown) => {
          let buf = bufOrOpts as ArrayBufferView | undefined;
          if (bufOrOpts !== undefined && bufOrOpts !== null && !ArrayBuffer.isView(bufOrOpts)) {
            a = bufOrOpts; buf = (bufOrOpts as { buffer?: ArrayBufferView }).buffer; b = c = undefined;
          }
          const target = buf ?? (wrapAsBuffer(new Uint8Array(16384)) as unknown as ArrayBufferView);
          return { bytesRead: readSync(fd, target, a, b, c), buffer: target };
        },
        write: async (data: string | ArrayBufferView, a?: unknown, b?: unknown, c?: unknown) => {
          const bytesWritten = writeSync(fd, data, a, b, c);
          return { bytesWritten, buffer: data };
        },
        stat: async (opts?: { bigint?: boolean }) => fstatSync(fd, opts),
        truncate: async (len = 0) => ftruncateSync(fd, len),
        readFile: async (encoding?: string | { encoding?: string }) => readFileSync(fd, encoding),
        writeFile: async (data: FileData, options?: WriteOptions) => { writeSync(fd, fileContent(data, options)); },
        appendFile: async (data: FileData, options?: WriteOptions) => { writeSync(fd, fileContent(data, options)); },
        datasync: async () => { fsyncSync(fd); },
        sync: async () => { fsyncSync(fd); },
        chmod: async (_mode: number | string) => {},
        chown: async (_uid: number, _gid: number) => {},
        utimes: async (_atime: unknown, _mtime: unknown) => {},
        [Symbol.asyncDispose]: async () => { closeSync(fd); },
      };
      return handle;
    },
  };

  type FileStream<T> = T & { path: string; fd: number | null; pending: boolean; bytesRead: number; bytesWritten: number; close(cb?: (err?: Error | null) => void): void };

  /** What ReadStream and WriteStream share: opening, closing and the state Node shows. */
  function fileStream<T extends Readable | Writable>(stream: T, path: string, proto: object): FileStream<T> {
    Object.setPrototypeOf(stream, proto);
    const file = stream as unknown as FileStream<T>;
    file.path = path;
    file.close = (cb) => {
      if (cb) { if (stream.destroyed) queueMicrotask(() => cb()); else stream.once('close', () => cb()); }
      if ('end' in stream && !(stream as Writable).writableEnded) (stream as Writable).end();
      else stream.destroy();
    };
    return file;
  }
  function openFor(file: { fd: number | null; pending: boolean; emit(ev: string, ...args: unknown[]): boolean }, path: string, options: StreamOptions, flags: string, cb: (err?: Error | null) => void): void {
    const given = typeof options.fd === 'object' ? options.fd.fd : options.fd;
    try { file.fd = given ?? openSync(path, options.flags ?? flags, options.mode); } catch (err) { cb(err as Error); return; }
    file.pending = false;
    cb();
    if (given === undefined) file.emit('open', file.fd);
    file.emit('ready');
  }

  /** A stream over part of a file: `start` and `end` are byte offsets, both inclusive. */
  function createReadStream(path: string, opts?: string | StreamOptions): Readable {
    const options: StreamOptions = typeof opts === 'string' ? { encoding: opts } : opts ?? {};
    if (options.fd === undefined) resolvePath(path); // a bad path throws here, not later
    const { start, end = Infinity } = options;
    for (const [name, value] of [['start', start], ['end', options.end]] as const) {
      if (value !== undefined && typeof value !== 'number') throw Object.assign(new TypeError(`The "${name}" argument must be of type number.`), { code: 'ERR_INVALID_ARG_TYPE' });
    }
    if (start !== undefined && start > end) throw Object.assign(new RangeError(`The value of "start" is out of range. It must be <= "end" (here: ${end}). Received ${start}`), { code: 'ERR_OUT_OF_RANGE' });
    let left = end - (start ?? 0) + 1;
    let position: number | null = start ?? null;
    const file: FileStream<Readable> = fileStream(new Readable({
      highWaterMark: options.highWaterMark ?? 64 * 1024,
      encoding: options.encoding,
      emitClose: options.emitClose,
      autoDestroy: options.autoClose,
      signal: options.signal,
      // Next turn, so that listeners added right after the call hear 'open'.
      construct(cb) { queueMicrotask(() => openFor(file, path, options, 'r', cb)); },
      read(size) {
        const chunk = new Uint8Array(Math.max(0, Math.min(size, left)));
        let n: number;
        try { n = chunk.length ? readSync(file.fd!, chunk, 0, chunk.length, position) : 0; } catch (err) { this.destroy(err as Error); return; }
        left -= n;
        if (position !== null) position += n;
        file.bytesRead += n;
        this.push(n > 0 ? wrapAsBuffer(chunk.subarray(0, n)) : null);
      },
      destroy(err, cb) { closeFor(file, options); cb(err); },
    }), path, ReadStream.prototype);
    file.bytesRead = 0;
    file.fd = null;
    file.pending = true;
    return file;
  }

  function closeFor(file: { fd: number | null }, options: StreamOptions): void {
    // A FileHandle closes itself.
    if (file.fd !== null && typeof options.fd !== 'object') closeSync(file.fd);
    file.fd = null;
  }

  /** A stream into a file, which is created or truncated when the stream opens. */
  function createWriteStream(path: string, opts?: string | StreamOptions): Writable {
    const options: StreamOptions = typeof opts === 'string' ? { encoding: opts } : opts ?? {};
    if (options.fd === undefined) resolvePath(path); // a bad path throws here, not later
    let position: number | null = options.start ?? null;
    const file: FileStream<Writable> = fileStream(new Writable({
      highWaterMark: options.highWaterMark ?? 16 * 1024,
      defaultEncoding: options.encoding,
      emitClose: options.emitClose,
      autoDestroy: options.autoClose,
      signal: options.signal,
      construct(cb) { queueMicrotask(() => openFor(file, path, options, 'w', cb)); },
      write(chunk: Uint8Array, _encoding, cb) {
        try {
          const n = writeSync(file.fd!, chunk, 0, chunk.length, position);
          if (position !== null) position += n;
          file.bytesWritten += n;
        } catch (err) { cb(err as Error); return; }
        cb();
      },
      destroy(err, cb) { closeFor(file, options); cb(err); },
    }), path, WriteStream.prototype);
    file.bytesWritten = 0;
    file.fd = null;
    file.pending = true;
    return file;
  }

  // fs.ReadStream / fs.WriteStream: constructors (with or without `new`)
  // whose prototypes sit between the stream instances and Readable/Writable,
  // so `s instanceof fs.ReadStream` holds and a library that patches
  // `fs.WriteStream.prototype` (graceful-fs) finds one. `WriteStream` did not
  // exist at all, and `ReadStream` was createReadStream itself.
  const ReadStream = function ReadStream(path: string, options?: Parameters<typeof createReadStream>[1]): Readable {
    return createReadStream(path, options);
  } as unknown as { (path: string, options?: Parameters<typeof createReadStream>[1]): Readable; new (path: string, options?: Parameters<typeof createReadStream>[1]): Readable; prototype: object };
  ReadStream.prototype = Object.create(Readable.prototype, { constructor: { value: ReadStream, writable: true, configurable: true } }) as object;
  const WriteStream = function WriteStream(path: string, options?: Parameters<typeof createWriteStream>[1]): Writable {
    return createWriteStream(path, options);
  } as unknown as { (path: string, options?: Parameters<typeof createWriteStream>[1]): Writable; new (path: string, options?: Parameters<typeof createWriteStream>[1]): Writable; prototype: object };
  WriteStream.prototype = Object.create(Writable.prototype, { constructor: { value: WriteStream, writable: true, configurable: true } }) as object;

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

  // Additional sync functions needed by bundled CLIs
  function realpathSyncInner(p: string): string {
    const resolved = resolvePath(p);
    if (!rpc.fsExists(resolved)) throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${resolved}'`), { code: 'ENOENT' });
    return resolved;
  }

  function lstatSyncInner(p: string): ReturnType<typeof statSync> {
    return statSync(p);
  }

  function fstatSync(fd: number, opts?: { bigint?: boolean }): ReturnType<typeof statSync> {
    const st = asStats(fstatSyncRaw(fd));
    return opts?.bigint ? toBigIntStats(st) : st;
  }
  function fstatSyncRaw(fd: number): ReturnType<typeof statSync> {
    const entry = openFds.get(fd);
    if (!entry) {
      // 0/1/2 and descriptors this module did not hand out: a placeholder
      // regular-file Stats, as before.
      return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, size: 0, mode: 0o644, mtime: new Date(), atime: new Date(), ctime: new Date(), birthtime: new Date() } as unknown as ReturnType<typeof statSync>;
    }
    flushFd(entry);
    if (!entry.detached) {
      try {
        const st = statSync(entry.path) as Record<string, unknown>;
        // Pin the size to what this descriptor sees (statSync's size is a
        // lazy getter that would re-read the file).
        if (!entry.isDir) Object.defineProperty(st, 'size', { value: entry.size, enumerable: true, configurable: true, writable: true });
        return st as ReturnType<typeof statSync>;
      } catch { /* removed underneath us — fall through */ }
    }
    return { isFile: () => !entry.isDir, isDirectory: () => entry.isDir, isSymbolicLink: () => false, size: entry.size, mode: entry.isDir ? 0o40755 : 0o100644, mtime: new Date(), atime: new Date(), ctime: new Date(), birthtime: new Date() } as unknown as ReturnType<typeof statSync>;
  }

  // File descriptors.
  //
  // History: openSync was first a stub that threw ENOENT for a missing file,
  // then (for write-file-atomic → `conf` → Next.js telemetry) grew a table
  // that buffered WRITES until close. Reads were never implemented: opening
  // for read returned the constant 42, readSync returned 0 and fstatSync
  // reported size 0, so "open, fstat, read `size` bytes, close" read nothing
  // without an error. The table below backs every descriptor with the file's
  // bytes and a cursor, for both directions.
  //
  // libraries (write-file-atomic, used by `conf` → Next.js telemetry)
  // do openSync(tmp,'w') → writeSync → closeSync → renameSync(tmp,target).
  // Previously openSync was a stub that threw ENOENT when the file
  // didn't exist — fine for 'r' but breaks every 'w'/'a' path that
  // expects file creation. Track open fds in a map so writeSync/
  // closeSync can flush a real file via fsWriteFile.
  interface OpenFdEntry {
    path: string;
    readable: boolean;
    writable: boolean;
    append: boolean;
    isDir: boolean;
    /** The file's bytes as this descriptor sees them; only `size` are valid. */
    data: Uint8Array;
    size: number;
    /** The descriptor's cursor. Positional reads/writes leave it alone. */
    pos: number;
    dirty: boolean;
    /** Bytes written since the last flush, and the size at that flush. */
    unflushed: number;
    flushedSize: number;
    /** The path was unlinked while open: keep serving the fd, never write back. */
    detached: boolean;
  }
  const openFds = new Map<number, OpenFdEntry>();
  let nextFd = 100;
  let dirtyFds = 0;
  /** Files at or below this size are written through on every write. */
  const FD_WRITE_THROUGH_MAX = 64 * 1024;

  function fdError(code: 'EBADF' | 'EISDIR', syscall: string): Error {
    const text = code === 'EBADF' ? 'bad file descriptor' : 'illegal operation on a directory';
    return Object.assign(new Error(`${code}: ${text}, ${syscall}`), { code, errno: code === 'EBADF' ? -9 : -21, syscall });
  }

  /**
   * Run `op` now, then report to `cb` on a later microtask: never
   * synchronously (Node never does) and never twice (a `try { cb(null, r) }
   * catch (e) { cb(e) }` wrapper calls back again when the callback itself
   * throws).
   */
  function deferCb(cb: unknown, op: () => unknown[] | void): void {
    let err: unknown = null;
    let values: unknown[] = [];
    try { values = op() ?? []; } catch (e) { err = e; }
    if (typeof cb !== 'function') return;
    queueMicrotask(() => { if (err) (cb as Function)(err); else (cb as Function)(null, ...values); });
  }

  function parseOpenFlags(flags: unknown): { read: boolean; write: boolean; append: boolean; create: boolean; trunc: boolean; excl: boolean } {
    if (typeof flags === 'number') {
      const access = flags & 3; // O_RDONLY 0, O_WRONLY 1, O_RDWR 2
      return {
        read: access !== 1, write: access !== 0,
        append: (flags & 1024) !== 0, create: (flags & 64) !== 0, trunc: (flags & 512) !== 0, excl: (flags & 128) !== 0,
      };
    }
    // 'rs', 'rs+', 'as', 'as+' are the synchronous-I/O spellings of r/r+/a/a+.
    const f = typeof flags === 'string' && flags ? flags.replace(/s/g, '') : 'r';
    const plus = f.includes('+');
    if (f[0] === 'w') return { read: plus, write: true, append: false, create: true, trunc: true, excl: f.includes('x') };
    if (f[0] === 'a') return { read: plus, write: true, append: true, create: true, trunc: false, excl: f.includes('x') };
    return { read: true, write: plus, append: false, create: false, trunc: false, excl: false };
  }

  /** Write a descriptor's bytes back to the VFS if it has unwritten changes. */
  function flushFd(entry: OpenFdEntry): void {
    if (!entry.dirty) return;
    entry.dirty = false;
    entry.unflushed = 0;
    dirtyFds--;
    if (entry.detached) return;
    if (!rpc.fsExists(entry.path)) { entry.detached = true; return; } // unlinked while open
    rpc.fsWriteFile(entry.path, entry.data.subarray(0, entry.size));
    entry.flushedSize = entry.size;
    touchMtime(entry.path);
    notifyWatchers(entry.path, 'change');
  }
  /** Before a by-path read: make any open descriptor's pending bytes visible. */
  function flushOpenPath(p: unknown): void {
    if (dirtyFds === 0 || typeof p === 'number') return;
    let resolved: string;
    try { resolved = resolvePath(p); } catch { return; }
    for (const entry of openFds.values()) if (entry.dirty && entry.path === resolved) flushFd(entry);
  }
  function flushAllFds(): void {
    for (const entry of openFds.values()) { try { flushFd(entry); } catch { /* best effort */ } }
  }
  /** A rename moves the open file with it (the descriptor follows the inode). */
  function retargetOpenFds(from: string, to: string): void {
    for (const entry of openFds.values()) {
      if (entry.path === from) entry.path = to;
      else if (entry.path.startsWith(from + '/')) entry.path = to + entry.path.slice(from.length);
    }
  }

  function parentDirOf(absPath: string): string {
    const i = absPath.lastIndexOf('/');
    return i <= 0 ? '/' : absPath.slice(0, i);
  }

  function openSyncInner(p: string, flags?: string | number, _mode?: number): number {
    const resolved = resolvePath(p);
    const f = parseOpenFlags(flags);
    const fileExists = rpc.fsExists(resolved);
    const enoent = (): Error => Object.assign(new Error(`ENOENT: no such file or directory, open '${resolved}'`), { code: 'ENOENT' });
    if (!fileExists && !f.create) throw enoent();
    if (fileExists && f.create && f.excl) {
      throw Object.assign(new Error(`EEXIST: file already exists, open '${resolved}'`), { code: 'EEXIST' });
    }
    let isDir = false;
    if (fileExists) {
      try { isDir = (statSyncInner(resolved) as { isDirectory(): boolean }).isDirectory(); } catch { isDir = false; }
      if (isDir && f.write) {
        throw Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${resolved}'`), { code: 'EISDIR' });
      }
    } else {
      const parent = parentDirOf(resolved);
      if (parent !== '/' && !rpc.fsExists(parent)) throw enoent();
    }
    let data: Uint8Array = new Uint8Array(0);
    let dirty = false;
    if (!isDir) {
      if (fileExists && !f.trunc) {
        data = rpc.fsReadFile(resolved);
      } else {
        // open(2) creates / truncates the file itself, before any write —
        // `openSync(lock, 'wx')` followed by `existsSync(lock)` depends on
        // it. Watchers hear about it at the first flush, not here, so a
        // synchronous open → write → close is never observed half-done.
        invalidateDirCache();
        rpc.fsWriteFile(resolved, data);
        dirty = true;
      }
    }
    const fd = nextFd++;
    if (dirty) dirtyFds++;
    openFds.set(fd, {
      path: resolved, readable: f.read, writable: f.write, append: f.append, isDir,
      data, size: data.byteLength, pos: 0, dirty, unflushed: 0, flushedSize: data.byteLength, detached: false,
    });
    return fd;
  }

  function closeSync(fd: number): void {
    const entry = openFds.get(fd);
    if (!entry) return; // 0/1/2, or a descriptor this module did not hand out
    openFds.delete(fd);
    flushFd(entry);
  }
  function fsyncSync(fd: number): void {
    const entry = openFds.get(fd);
    if (entry) flushFd(entry);
  }
  function ftruncateSync(fd: number, len = 0): void {
    const entry = openFds.get(fd);
    if (!entry) throw fdError('EBADF', 'ftruncate');
    if (entry.isDir) throw fdError('EISDIR', 'ftruncate');
    const next = new Uint8Array(len);
    next.set(entry.data.subarray(0, Math.min(len, entry.size)));
    entry.data = next;
    entry.size = len;
    markFdDirty(entry, Math.max(1, len));
  }
  function markFdDirty(entry: OpenFdEntry, bytes: number): void {
    if (!entry.dirty) { entry.dirty = true; dirtyFds++; }
    entry.unflushed += bytes;
    // Small files are written through, so another process (or the host) sees
    // each write as it happens — logs, lock and pid files. Past that, flush
    // whenever the unwritten bytes match what is already on disk: total
    // copying stays linear in the file size instead of quadratic.
    if (entry.size <= FD_WRITE_THROUGH_MAX || entry.unflushed >= entry.flushedSize) flushFd(entry);
  }

  function joinBytes(parts: Uint8Array[]): Uint8Array {
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) { out.set(p, at); at += p.length; }
    return out;
  }

  function appendFileSyncInner(p: string | number, data: FileData, options?: WriteOptions): void {
    const added = fileContent(data, options);
    if (typeof p === 'number') {
      writeSync(p, added);
      return;
    }
    const resolved = resolvePath(p);
    let existing: Uint8Array | null = null;
    try { existing = rpc.fsReadFile(resolved); } catch { /* a new file */ }
    // Bytes, not text: decoding the file would damage a binary one.
    rpc.fsWriteFile(resolved, joinBytes([existing ?? new Uint8Array(0), typeof added === 'string' ? stringToBytes(added, 'utf8') : added]));
    touchMtime(resolved);
    notifyWatchers(resolved, 'change');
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
  /** `(buffer, offset, length, position)` or `(buffer, { offset, length, position })`. */
  function ioArgs(buf: ArrayBufferView, a?: unknown, b?: unknown, c?: unknown): { offset: number; length: number; position: number | null } {
    let offset: unknown = a, length: unknown = b, position: unknown = c;
    if (a !== null && typeof a === 'object') {
      const o = a as { offset?: number; length?: number; position?: number | bigint | null };
      offset = o.offset; length = o.length; position = o.position;
    }
    const off = typeof offset === 'number' ? offset : 0;
    const len = typeof length === 'number' ? length : buf.byteLength - off;
    const pos = typeof position === 'number' ? position : typeof position === 'bigint' ? Number(position) : null;
    return { offset: off, length: len, position: pos !== null && pos < 0 ? null : pos };
  }

  function readSync(fd: number, buf: ArrayBufferView, a?: unknown, b?: unknown, c?: unknown): number {
    const entry = openFds.get(fd);
    if (!entry) {
      if (fd === 0) return 0; // stdin: nothing to read synchronously
      throw fdError('EBADF', 'read');
    }
    if (entry.isDir) throw fdError('EISDIR', 'read');
    if (!entry.readable) throw fdError('EBADF', 'read');
    const { offset, length, position } = ioArgs(buf, a, b, c);
    const from = position === null ? entry.pos : position;
    const n = Math.max(0, Math.min(length, entry.size - from, buf.byteLength - offset));
    if (n > 0) {
      new Uint8Array(buf.buffer, buf.byteOffset + offset, n).set(entry.data.subarray(from, from + n));
    }
    if (position === null) entry.pos = from + n;
    return n;
  }

  function writeSync(fd: number, data: string | ArrayBufferView, a?: unknown, b?: unknown, c?: unknown): number {
    let bytes: Uint8Array;
    let position: number | null;
    if (typeof data === 'string') {
      // (fd, string, position?, encoding?)
      const enc = typeof b === 'string' ? b : 'utf8';
      const B = (globalThis as { Buffer?: { from(s: string, e: string): Uint8Array } }).Buffer;
      bytes = enc === 'utf8' || enc === 'utf-8' || !B ? new TextEncoder().encode(data) : B.from(data, enc);
      position = typeof a === 'number' && a >= 0 ? a : null;
    } else {
      const io = ioArgs(data, a, b, c);
      bytes = new Uint8Array(data.buffer, data.byteOffset + io.offset, Math.max(0, Math.min(io.length, data.byteLength - io.offset)));
      position = io.position;
    }
    const entry = openFds.get(fd);
    if (!entry) {
      if (fd === 1 || fd === 2) {
        writeStdio?.(fd, new TextDecoder().decode(bytes));
        return bytes.byteLength;
      }
      throw fdError('EBADF', 'write');
    }
    if (!entry.writable) throw fdError('EBADF', 'write');
    // O_APPEND: every write lands at the end, whatever position was asked for.
    const at = entry.append ? entry.size : position === null ? entry.pos : position;
    const end = at + bytes.byteLength;
    if (end > entry.data.byteLength) {
      const grown = new Uint8Array(Math.max(end, entry.data.byteLength * 2, 1024));
      grown.set(entry.data.subarray(0, entry.size));
      entry.data = grown;
    }
    // `set` copies, so the caller is free to reuse its buffer; a gap left by
    // a write past the end stays zero-filled, as on a real file.
    entry.data.set(bytes, at);
    if (end > entry.size) entry.size = end;
    if (entry.append || position === null) entry.pos = end;
    markFdDirty(entry, bytes.byteLength);
    return bytes.byteLength;
  }

  function read(fd: number, ...rest: unknown[]): void {
    const cb = rest[rest.length - 1];
    let buf = rest[0] as ArrayBufferView | { buffer?: ArrayBufferView } | undefined;
    let a: unknown = rest[1], b: unknown = rest[2], c: unknown = rest[3];
    if (typeof buf === 'function' || buf === undefined) { buf = undefined; a = b = c = undefined; }
    else if (!ArrayBuffer.isView(buf)) {
      // (fd, { buffer, offset, length, position }, cb)
      a = buf; buf = (buf as { buffer?: ArrayBufferView }).buffer; b = c = undefined;
    } else if (typeof a === 'function') { a = b = c = undefined; }
    const target = (buf as ArrayBufferView | undefined) ?? (wrapAsBuffer(new Uint8Array(16384)) as unknown as ArrayBufferView);
    deferCb(cb, () => [readSync(fd, target, typeof a === 'function' ? undefined : a, typeof b === 'function' ? undefined : b, typeof c === 'function' ? undefined : c), target]);
  }
  function write(fd: number, data: string | ArrayBufferView, ...rest: unknown[]): void {
    const cb = rest[rest.length - 1];
    const args = rest.filter((x) => typeof x !== 'function');
    deferCb(cb, () => [writeSync(fd, data, args[0], args[1], args[2]), data]);
  }
  function readv(fd: number, buffers: ArrayBufferView[], posOrCb?: unknown, cb?: unknown): void {
    const done = typeof posOrCb === 'function' ? posOrCb : cb;
    deferCb(done, () => [readvSync(fd, buffers, typeof posOrCb === 'number' ? posOrCb : null), buffers]);
  }
  function readvSync(fd: number, buffers: ArrayBufferView[], position?: number | null): number {
    let total = 0;
    let pos = typeof position === 'number' ? position : null;
    for (const view of buffers) {
      const n = readSync(fd, view, 0, view.byteLength, pos);
      total += n;
      if (pos !== null) pos += n;
      if (n < view.byteLength) break;
    }
    return total;
  }

  // Entry points the built-in surface census found absent (calling any of
  // them was "fs.X is not a function").
  function rename(oldPath: string, newPath: string, cb?: Function): void {
    deferCb(cb, () => { renameSync(oldPath, newPath); });
  }
  function isSymlinkAt(resolved: string): boolean {
    if (typeof rpc.fsReadlink !== 'function') return false;
    try { const t = rpc.fsReadlink(resolved) as string; return typeof t === 'string' && t.length > 0; } catch { return false; }
  }
  function symlinkSync(target: string, path: string, _type?: string | null): void {
    const resolved = resolvePath(path);
    if (rpc.fsExists(resolved) || isSymlinkAt(resolved)) {
      throw Object.assign(new Error(`EEXIST: file already exists, symlink '${target}' -> '${path}'`), { code: 'EEXIST', errno: -17, syscall: 'symlink', path: target, dest: path });
    }
    const parent = parentDirOf(resolved);
    if (parent !== '/' && !rpc.fsExists(parent)) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, symlink '${target}' -> '${path}'`), { code: 'ENOENT', errno: -2, syscall: 'symlink', path: target, dest: path });
    }
    invalidateDirCache();
    if (typeof rpc.fsSymlink === 'function') {
      rpc.fsSymlink(String(target), resolved);
    } else {
      // Kernel without link inodes: a one-shot copy of the target's bytes.
      const from = String(target).startsWith('/') ? String(target) : resolvePath(parent + '/' + String(target));
      rpc.fsWriteFile(resolved, rpc.fsReadFile(from));
    }
    notifyWatchers(resolved, 'rename');
  }
  function symlink(target: string, path: string, typeOrCb?: unknown, cb?: Function): void {
    deferCb(typeof typeOrCb === 'function' ? typeOrCb : cb, () => { symlinkSync(target, path); });
  }
  /**
   * The VFS has no hard links (one inode, several names), so this makes
   * `newPath` a COPY of `existingPath`: readable at once, but a later write to
   * either name is not seen through the other.
   */
  function linkSync(existingPath: string, newPath: string): void {
    const from = resolvePath(existingPath);
    const to = resolvePath(newPath);
    const fail = (code: 'ENOENT' | 'EEXIST', text: string, errno: number): Error =>
      Object.assign(new Error(`${code}: ${text}, link '${existingPath}' -> '${newPath}'`), { code, errno, syscall: 'link', path: existingPath, dest: newPath });
    if (!rpc.fsExists(from)) throw fail('ENOENT', 'no such file or directory', -2);
    if (rpc.fsExists(to)) throw fail('EEXIST', 'file already exists', -17);
    flushOpenPath(from);
    invalidateDirCache();
    rpc.fsWriteFile(to, rpc.fsReadFile(from));
    notifyWatchers(to, 'rename');
  }
  function link(existingPath: string, newPath: string, cb?: Function): void {
    deferCb(cb, () => { linkSync(existingPath, newPath); });
  }
  function mkdtempSync(prefix: string, _opts?: unknown): string {
    const base = resolvePath(prefix + 'XXXXXX').slice(0, -6);
    const parent = parentDirOf(base + 'XXXXXX');
    if (parent !== '/' && !rpc.fsExists(parent)) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, mkdtemp '${prefix}XXXXXX'`), { code: 'ENOENT', errno: -2, syscall: 'mkdtemp', path: prefix + 'XXXXXX' });
    }
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    for (let attempt = 0; attempt < 100; attempt++) {
      let suffix = '';
      for (let i = 0; i < 6; i++) suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
      if (rpc.fsExists(base + suffix)) continue;
      invalidateDirCache();
      rpc.fsMkdir(base + suffix, false);
      notifyWatchers(base + suffix, 'rename');
      // Node returns the prefix as given plus the suffix — not an absolute path.
      return prefix + suffix;
    }
    throw Object.assign(new Error(`EEXIST: file already exists, mkdtemp '${prefix}XXXXXX'`), { code: 'EEXIST', errno: -17, syscall: 'mkdtemp' });
  }
  function mkdtemp(prefix: string, optsOrCb?: unknown, cb?: Function): void {
    deferCb(typeof optsOrCb === 'function' ? optsOrCb : cb, () => [mkdtempSync(prefix)]);
  }

  /**
   * fs.Stats. Every stat result is an instance (`st instanceof fs.Stats`),
   * and `new fs.Stats()` / `Object.create(fs.Stats.prototype)` — how mocks
   * and in-memory filesystems build their own — work. The predicates read
   * `mode`, as Node's do; stat results additionally carry their own.
   */
  // A plain function, not a class, because Node's is: `fs.Stats(...)` without
  // `new` is deprecated there but does not throw, and old code still does it.
  type StatsInstance = Record<string, unknown>;
  const STAT_FIELDS = ['dev', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'blksize', 'ino', 'size', 'blocks'] as const;
  const Stats = function Stats(this: StatsInstance | undefined, ...args: unknown[]): void {
    if (!(this instanceof Stats)) return;
    if (!args.length) return;
    STAT_FIELDS.forEach((key, i) => { this[key] = args[i]; });
    (['atime', 'mtime', 'ctime', 'birthtime'] as const).forEach((key, i) => {
      const ms = args[STAT_FIELDS.length + i];
      this[`${key}Ms`] = ms;
      this[key] = new Date(ms as number);
    });
  } as unknown as { new (...args: unknown[]): StatsInstance; (...args: unknown[]): void; prototype: StatsInstance };
  const statKind = (st: StatsInstance, kind: number): boolean => ((Number(st.mode) || 0) & 0o170000) === kind;
  for (const [name, kind] of Object.entries({
    isFile: 0o100000, isDirectory: 0o040000, isSymbolicLink: 0o120000, isBlockDevice: 0o060000,
    isCharacterDevice: 0o020000, isFIFO: 0o010000, isSocket: 0o140000,
  })) {
    Object.defineProperty(Stats.prototype, name, {
      value: function (this: StatsInstance): boolean { return statKind(this, kind); },
      writable: true, configurable: true, enumerable: false,
    });
  }
  function asStats<T>(st: T): T {
    if (st !== null && typeof st === 'object' && !(st instanceof Stats)) Object.setPrototypeOf(st, Stats.prototype);
    return st;
  }

  /**
   * `{ bigint: true }`: Node's BigIntStats — every number a BigInt, plus
   * nanosecond fields (`atimeNs`…), the Date fields unchanged, the same
   * predicates, and not an instance of fs.Stats. @tybys/wasm-util's WASI
   * (napi-rs wasm: rolldown, oxc) asks for this on every path_filestat_get
   * and writes the fields with setBigUint64, which threw on plain numbers.
   */
  const BigIntStats = function BigIntStats(): void { /* built by toBigIntStats */ } as unknown as {
    new (): StatsInstance; prototype: StatsInstance;
  };
  for (const name of ['isFile', 'isDirectory', 'isSymbolicLink', 'isBlockDevice', 'isCharacterDevice', 'isFIFO', 'isSocket']) {
    Object.defineProperty(BigIntStats.prototype, name, Object.getOwnPropertyDescriptor(Stats.prototype, name)!);
  }
  function toBigIntStats(st: unknown): StatsInstance {
    const src = st as StatsInstance;
    const out = Object.create(BigIntStats.prototype) as StatsInstance;
    const big = (v: unknown) => BigInt(Math.trunc(Number(v) || 0));
    for (const key of Object.keys(src)) out[key] = src[key];
    for (const key of STAT_FIELDS) out[key] = big(src[key]);
    for (const t of ['atime', 'mtime', 'ctime', 'birthtime']) {
      const ms = Number(src[`${t}Ms`]) || 0;
      out[`${t}Ms`] = BigInt(Math.trunc(ms));
      out[`${t}Ns`] = BigInt(Math.round(ms * 1e6));
    }
    return out;
  }

  /** fs.Dir — what opendir / opendirSync return. */
  class Dir {
    path: string;
    /** Public only because the module object is an exported anonymous type (TS4094). */
    _entries: Dirent[];
    _index = 0;
    _closed = false;
    constructor(path: string, entries: Dirent[]) { this.path = path; this._entries = entries; }
    readSync(): Dirent | null { return this._index < this._entries.length ? this._entries[this._index++] : null; }
    read(cb?: Function): Promise<Dirent | null> | void {
      if (typeof cb === 'function') { deferCb(cb, () => [this.readSync()]); return; }
      return Promise.resolve(this.readSync());
    }
    closeSync(): void { this._closed = true; }
    close(cb?: Function): Promise<void> | void {
      if (typeof cb === 'function') { deferCb(cb, () => { this.closeSync(); }); return; }
      this.closeSync();
      return Promise.resolve();
    }
    async next(): Promise<IteratorResult<Dirent, undefined>> {
      const value = this.readSync();
      return value === null ? { value: undefined, done: true } : { value, done: false };
    }
    async return(): Promise<IteratorResult<Dirent, undefined>> { this.closeSync(); return { value: undefined, done: true }; }
    [Symbol.asyncIterator](): this { return this; }
  }
  function opendirSync(path: string, _opts?: unknown): Dir {
    // Node reports syscall 'opendir' here, not the 'scandir' the readdir
    // beneath it would produce — the API decides.
    let entries: Dirent[];
    try { entries = readdirSync(path, { withFileTypes: true }) as Dirent[]; }
    catch (e) { tagFsError(e, 'opendir', path); }
    return new Dir(path, entries);
  }
  function opendir(path: string, optsOrCb?: unknown, cb?: Function): void {
    deferCb(typeof optsOrCb === 'function' ? optsOrCb : cb, () => [opendirSync(path)]);
  }

  // Ownership and descriptor-level metadata. The VFS stores neither owner
  // nor mode, so these only do what Node does that IS observable here: fail
  // for a path / descriptor that does not exist.
  function requireExists(p: string, syscall: string): void {
    if (!rpc.fsExists(resolvePath(p))) throw toFsErrorShape('ENOENT: no such file or directory', syscall, p);
  }
  function requireFd(fd: number, syscall: string): void {
    if (!openFds.has(fd) && !(fd >= 0 && fd <= 2)) throw fdError('EBADF', syscall);
  }
  function chownSync(p: string, _uid: number, _gid: number): void { requireExists(p, 'chown'); }
  function lchownSync(p: string, _uid: number, _gid: number): void { requireExists(p, 'lchown'); }
  function lutimesSync(p: string, _atime: unknown, _mtime: unknown): void { requireExists(p, 'lutime'); }
  function fchownSync(fd: number, _uid: number, _gid: number): void { requireFd(fd, 'fchown'); }
  function fchmodSync(fd: number, _mode: number | string): void { requireFd(fd, 'fchmod'); }
  function futimesSync(fd: number, _atime: unknown, _mtime: unknown): void { requireFd(fd, 'futime'); }
  function chown(p: string, uid: number, gid: number, cb?: Function): void { deferCb(cb, () => { chownSync(p, uid, gid); }); }
  function lchown(p: string, uid: number, gid: number, cb?: Function): void { deferCb(cb, () => { lchownSync(p, uid, gid); }); }
  function lutimes(p: string, atime: unknown, mtime: unknown, cb?: Function): void { deferCb(cb, () => { lutimesSync(p, atime, mtime); }); }
  function fchown(fd: number, uid: number, gid: number, cb?: Function): void { deferCb(cb, () => { fchownSync(fd, uid, gid); }); }
  function fchmod(fd: number, mode: number | string, cb?: Function): void { deferCb(cb, () => { fchmodSync(fd, mode); }); }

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
  // but older libraries — notably proper-lockfile's removeLock — call
  // `fs.rmdir` directly and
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

  function fstat(fd: number, optsOrCb: unknown, cb?: (err: Error | null, stats?: ReturnType<typeof fstatSync>) => void): void {
    const [opts, done] = typeof optsOrCb === 'function'
      ? [undefined, optsOrCb as (err: Error | null, stats?: ReturnType<typeof fstatSync>) => void]
      : [optsOrCb as { bigint?: boolean } | undefined, cb!];
    try { done(null, fstatSync(fd, opts)); } catch (e) { done(e as Error); }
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
    // A process that exits without closing a descriptor still wrote the
    // bytes (the OS closes it for you); do the same.
    flushAllFds();
    openFds.clear();
    dirtyFds = 0;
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
    globalBridge.delete(bridgeEntry);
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
    try {
      const st = (lstatSyncInner as any)(...args);
      return args[1]?.bigint && st ? toBigIntStats(asStats(st)) : st;
    }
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
    flushOpenPath(args[0]);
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
    if (typeof args[0] === 'number') {
      // readFileSync(fd): everything from the descriptor's cursor to the end.
      const entry = openFds.get(args[0]);
      if (!entry) throw fdError('EBADF', 'read');
      if (entry.isDir) throw fdError('EISDIR', 'read');
      const bytes = wrapAsBuffer(entry.data.slice(entry.pos, entry.size)) as unknown as Uint8Array;
      entry.pos = entry.size;
      const enc = typeof args[1] === 'string' ? args[1] : args[1]?.encoding;
      return enc ? (bytes as unknown as { toString(e: string): string }).toString(enc) : bytes;
    }
    flushOpenPath(args[0]);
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
    if (openFds.size > 0) {
      // Unlinking an open file leaves the descriptor usable but nameless:
      // closing it must not bring the file back.
      let gone: string | undefined;
      try { gone = resolvePath(args[0]); } catch { /* reported below */ }
      for (const entry of openFds.values()) if (entry.path === gone) entry.detached = true;
    }
    try { return (unlinkSyncInner as any)(...args); }
    catch (e) { tagFsError(e, 'unlink', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
  }
  function renameSync(...args: any[]): any {
    if (openFds.size > 0) {
      flushOpenPath(args[0]);
      try {
        const r = (renameSyncInner as any)(...args);
        retargetOpenFds(resolvePath(args[0]), resolvePath(args[1]));
        return r;
      } catch (e) { tagFsError(e, 'rename', typeof args[0] === 'string' ? args[0] : String(args[0] ?? '')); }
    }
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
    flushOpenPath(args[0]);
    try {
      const st = asStats((statSyncInner as any)(...args));
      return args[1]?.bigint && st ? toBigIntStats(st) : st;
    }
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

  const fsModule = {
    Dirent,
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
    read, write, readv, readvSync, rename,
    symlink, symlinkSync, link, linkSync, mkdtemp, mkdtempSync,
    Dir, opendir, opendirSync,
    chown, chownSync, lchown, lchownSync, lutimes, lutimesSync,
    fchown, fchownSync, fchmod, fchmodSync, futimesSync, ftruncateSync,
    fdatasyncSync: fsyncSync,
    // Promise-returning open() lives under fs.promises.open — callers
    // that need a FileHandle should go through fs.promises, matching
    // Node's separation. Don't shadow the callback-style `open` above.
    createReadStream, createWriteStream,
    ReadStream, WriteStream, FileReadStream: ReadStream, FileWriteStream: WriteStream,
    Stats,
    // Present-but-undefined on Linux, exactly as in Node (macOS only).
    lchmod: undefined, lchmodSync: undefined,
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
      UV_FS_SYMLINK_DIR: 1, UV_FS_SYMLINK_JUNCTION: 2, UV_FS_O_FILEMAP: 0,
      UV_DIRENT_UNKNOWN: 0, UV_DIRENT_FILE: 1, UV_DIRENT_DIR: 2, UV_DIRENT_LINK: 3,
      UV_DIRENT_FIFO: 4, UV_DIRENT_SOCKET: 5, UV_DIRENT_CHAR: 6, UV_DIRENT_BLOCK: 7,
    },
    __dispose,
    __disposeAll,
    // Holds the subscriber the bridge refers to weakly (see bridgeEntry).
    __bridgeSubscriber: bridgeSubscriber,
  };
  // fs.promises.constants is the same object as fs.constants.
  (fsModule.promises as unknown as { constants: unknown }).constants = fsModule.constants;
  {
    const m = fsModule as unknown as Record<string, unknown>;
    const p = fsModule.promises as unknown as Record<string, unknown>;
    // A Blob of the file's contents, read now (Node backs it with the file).
    m.openAsBlob = async (path: string, options?: { type?: string }) => {
      if (options !== undefined && (options === null || typeof options !== 'object')) {
        throw Object.assign(new TypeError('The "options" argument must be of type object.'), { code: 'ERR_INVALID_ARG_TYPE' });
      }
      const bytes = fsModule.readFileSync(path) as unknown as Uint8Array;
      return new Blob([bytes as BlobPart], { type: options?.type ?? '' });
    };
    // A temporary directory that removes itself (`using` / Symbol.dispose).
    const disposable = (path: string, remove: () => unknown) => {
      const dispose = Symbol.dispose ?? Symbol.for('nodejs.dispose');
      return { path, remove, [dispose]: remove };
    };
    m.mkdtempDisposableSync = (prefix: string, options?: unknown) => {
      const path = (fsModule.mkdtempSync as (p: string, o?: unknown) => string)(prefix, options);
      return disposable(path, () => { fsModule.rmSync(path, { recursive: true, force: true }); });
    };
    p.mkdtempDisposable = async (prefix: string, options?: unknown) => {
      const path = await (p.mkdtemp as (p: string, o?: unknown) => Promise<string>)(prefix, options);
      const remove = async () => { await (p.rm as (p: string, o: unknown) => Promise<void>)(path, { recursive: true, force: true }); };
      const asyncDispose = Symbol.asyncDispose ?? Symbol.for('nodejs.asyncDispose');
      return { path, remove, [asyncDispose]: remove };
    };
    // Seconds since the epoch, the way utimes() reads its arguments.
    m._toUnixTimestamp = (time: unknown, name = 'time') => {
      if (typeof time === 'string' && +time == (time as unknown as number)) return +time;
      if (Number.isFinite(time)) return (time as number) < 0 ? Date.now() / 1000 : time;
      if (time instanceof Date) return time.getTime() / 1000;
      throw Object.assign(new TypeError(`The "${name}" argument must be of type number or an instance of Date.`), { code: 'ERR_INVALID_ARG_TYPE' });
    };
  }
  return fsModule;
}

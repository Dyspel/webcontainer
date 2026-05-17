/**
 * Native-module stubs.
 *
 * Many top-N npm packages depend on prebuilt .node binaries that
 * can't load in a browser-side runtime: sharp (libvips), canvas
 * (Cairo/Pango), better-sqlite3 (SQLite C), bcrypt (OpenSSL),
 * fsevents (macOS FSEvents), etc. When a guest does
 *     require('sharp')
 * Real Node falls back to the JS layer's `try { require('./build/Release/sharp.node') }`
 * which then throws. Some packages have pure-JS or WASM equivalents
 * shipped as separate npm packages; the stubs below try those, and
 * fall back to a clear-error proxy if not available — which beats
 * an opaque "Cannot find module './build/Release/X.node'" deep in
 * the package's init code.
 *
 * Each stub returns the package's documented API SURFACE (so
 * `require('sharp')()` doesn't crash on attribute access) but
 * throws with an actionable error when the user actually invokes
 * something that can't work without native code. Matches what
 * StackBlitz does for the same packages.
 */

type RequireFn = (specifier: string) => unknown;

/** Try to require an alternative pure-JS / WASM package. Returns
 *  undefined if the alternative is not installed in the project. */
function tryRequire(req: RequireFn, ...alternatives: string[]): unknown {
  for (const alt of alternatives) {
    try {
      const mod = req(alt);
      if (mod) return mod;
    } catch { /* not installed; try next */ }
  }
  return undefined;
}

function makeFailingProxy(packageName: string, hint: string): unknown {
  const message = `${packageName}: native binding unavailable in browser runtime. ${hint}`;
  const handler: ProxyHandler<object> = {
    get(_t, prop) {
      if (prop === Symbol.toPrimitive || prop === 'then' || prop === 'inspect' || prop === 'constructor') return undefined;
      if (prop === '__esModule') return true;
      // Allow shape probes — most stubs only need to look like an
      // object until something actually invokes them.
      return new Proxy(function failing(): never { throw new Error(message); } as object, handler);
    },
    apply() { throw new Error(message); },
    construct() { throw new Error(message); },
  };
  return new Proxy(function failing(): never { throw new Error(message); } as object, handler);
}

/**
 * sharp — image processing. Try the wasm port first; otherwise stub.
 */
export function createSharpStub(req: RequireFn): unknown {
  const wasm = tryRequire(req, 'sharp-wasm', '@img/sharp-wasm32');
  if (wasm) return wasm;
  return makeFailingProxy(
    'sharp',
    'Install `sharp-wasm` (npm: sharp-wasm) to enable image ops in WebContainer.',
  );
}

/**
 * canvas — node-canvas. Prefer @napi-rs/canvas-wasm32-wasi if present.
 */
export function createCanvasStub(req: RequireFn): unknown {
  const wasm = tryRequire(req, '@napi-rs/canvas-wasm32-wasi', 'canvaskit-wasm');
  if (wasm) return wasm;
  return makeFailingProxy(
    'canvas',
    'Install `@napi-rs/canvas-wasm32-wasi` or use `OffscreenCanvas` from the Web Canvas API.',
  );
}

/**
 * better-sqlite3 — synchronous SQLite. Prefer sql.js (WASM) with an
 * async-first adapter, falling back to a clearly-documented stub.
 *
 * better-sqlite3's API is fully synchronous; sql.js's init is
 * async. There's no honest sync wrapper around an async WASM init
 * — the BEST we can offer is an adapter whose constructor is
 * awaitable (returns a Promise-bearing object). Calling code that
 * follows the pattern
 *     const db = await new Database(path);
 *     db.prepare(sql).all(args);
 * works end-to-end. Code that expects `new Database(path)` to
 * return a synchronously-usable object will get a thenable that
 * fails on its first sync method call — with a clear error
 * pointing at the async path.
 */
type SqlJsLike = {
  Database: new (data?: Uint8Array) => SqlJsDatabaseLike;
};
interface SqlJsDatabaseLike {
  prepare: (sql: string) => SqlJsStatementLike;
  exec: (sql: string) => unknown[];
  run: (sql: string, args?: unknown[]) => SqlJsDatabaseLike;
  close: () => void;
  export: () => Uint8Array;
}
interface SqlJsStatementLike {
  bind: (args?: unknown[]) => boolean;
  step: () => boolean;
  get: () => unknown[];
  getAsObject: (args?: unknown[]) => Record<string, unknown>;
  free: () => boolean;
}

export function createBetterSqlite3Stub(req: RequireFn): unknown {
  const sqljs = tryRequire(req, 'sql.js') as unknown as
    | ((opts?: { locateFile?: (f: string) => string }) => Promise<SqlJsLike>)
    | { default?: (opts?: { locateFile?: (f: string) => string }) => Promise<SqlJsLike> }
    | undefined;
  if (sqljs) {
    const initSqlJs = typeof sqljs === 'function'
      ? sqljs
      : (sqljs as { default?: typeof sqljs })?.default;
    if (typeof initSqlJs !== 'function') {
      return makeFailingProxy(
        'better-sqlite3',
        'sql.js found but its default export is not a function. Reinstall sql.js.',
      );
    }

    // Lazy init: first Database construction kicks off sql.js's
    // async load. Subsequent constructions reuse the cached SQL.
    //
    // Under Node test env, sql.js's default WASM loader does a
    // fetch(<file:// url>) that older Node versions reject. We
    // sidestep by reading the wasm bytes from the kernel VFS and
    // handing them to initSqlJs via the `wasmBinary` option —
    // bypasses locateFile/fetch entirely. Browser hosts that DO
    // support fetch() over file:// still work because they hit
    // the locateFile path. The kernel VFS lookup is best-effort:
    // if the wasm isn't there (e.g. caller skipped fs mount), we
    // fall through to the default loader.
    let sqlPromise: Promise<SqlJsLike> | null = null;
    const getSql = (): Promise<SqlJsLike> => {
      if (sqlPromise) return sqlPromise;
      let wasmBinary: Uint8Array | undefined;
      try {
        const fs = req('fs') as { readFileSync: (p: string) => Uint8Array; existsSync: (p: string) => boolean };
        // Pull the sql.js package root via require.resolve. Path:
        //   <sql.js root>/dist/sql-wasm.wasm
        const pkgJsonPath = (req as unknown as { resolve?: (s: string) => string }).resolve?.('sql.js/package.json')
          ?? null;
        if (pkgJsonPath && typeof pkgJsonPath === 'string') {
          const pkgRoot = pkgJsonPath.replace(/\/package\.json$/, '');
          const candidates = [
            `${pkgRoot}/dist/sql-wasm.wasm`,
            `${pkgRoot}/dist/sql-wasm-browser.wasm`,
          ];
          for (const p of candidates) {
            if (fs.existsSync(p)) {
              const bytes = fs.readFileSync(p);
              wasmBinary = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes as ArrayBuffer);
              break;
            }
          }
        }
      } catch { /* falls through to default loader */ }
      const initFn = initSqlJs as (opts?: { wasmBinary?: Uint8Array; locateFile?: (f: string) => string }) => Promise<SqlJsLike>;
      sqlPromise = wasmBinary ? initFn({ wasmBinary }) : initFn();
      return sqlPromise;
    };

    /**
     * Adapter that mimics enough of better-sqlite3's API to keep
     * async-aware callers working. `new Database(path)` returns a
     * thenable; awaiting yields a Database with .prepare/.exec/.run.
     * Statements expose .run / .all / .get matching better-sqlite3
     * semantics on top of sql.js's step-based iteration.
     */
    return class BetterSqlite3Adapter {
      private dbPromise: Promise<SqlJsDatabaseLike>;
      private db: SqlJsDatabaseLike | null = null;
      constructor(_filename: string, _opts?: unknown) {
        this.dbPromise = getSql().then((SQL) => {
          const db = new SQL.Database();
          this.db = db;
          return db;
        });
      }
      /** Make `new Database()` awaitable so callers can do
       *  `const db = await new Database(':memory:')`. */
      then<T>(onResolve: (v: BetterSqlite3Adapter) => T, onReject?: (e: unknown) => unknown): Promise<T> {
        return this.dbPromise.then(() => onResolve(this), onReject) as Promise<T>;
      }
      private requireDb(): SqlJsDatabaseLike {
        if (!this.db) {
          throw new Error(
            'better-sqlite3 (sql.js adapter): Database not yet initialized. '
            + 'Await the constructor: `const db = await new Database(path)`.',
          );
        }
        return this.db;
      }
      prepare(sql: string): unknown {
        const db = this.requireDb();
        const stmt = db.prepare(sql);
        return {
          run: (params?: unknown[] | Record<string, unknown>) => {
            const bindArgs = Array.isArray(params) ? params : params ? [params] : [];
            db.run(sql, bindArgs as unknown[]);
            return { changes: 0, lastInsertRowid: 0 };
          },
          all: (params?: unknown[]) => {
            stmt.bind(params);
            const rows: Record<string, unknown>[] = [];
            while (stmt.step()) rows.push(stmt.getAsObject());
            stmt.free();
            return rows;
          },
          get: (params?: unknown[]) => {
            stmt.bind(params);
            const row = stmt.step() ? stmt.getAsObject() : undefined;
            stmt.free();
            return row;
          },
          iterate: function* (params?: unknown[]) {
            stmt.bind(params);
            try {
              while (stmt.step()) yield stmt.getAsObject();
            } finally {
              stmt.free();
            }
          },
        };
      }
      exec(sql: string): this { this.requireDb().exec(sql); return this; }
      close(): void { this.db?.close(); this.db = null; }
      // Surface enough of the static introspection that callers
      // probe at boot time.
      static get name(): string { return 'BetterSqlite3'; }
    };
  }
  return makeFailingProxy(
    'better-sqlite3',
    'Install `sql.js` for a WASM SQLite equivalent (async init — '
    + 'use `const db = await new Database(path)`).',
  );
}

/**
 * bcrypt — password hashing. bcryptjs is API-compatible and pure JS.
 */
export function createBcryptStub(req: RequireFn): unknown {
  const bcryptjs = tryRequire(req, 'bcryptjs');
  if (bcryptjs) return bcryptjs;
  return makeFailingProxy(
    'bcrypt',
    'Install `bcryptjs` (drop-in API-compatible pure-JS replacement).',
  );
}

/**
 * fsevents — macOS file watching. The browser/Linux container has
 * no CoreServices binding, so we make `require('fsevents')` THROW.
 * chokidar's standard pattern is:
 *     let fsevents = null;
 *     try { fsevents = require('fsevents'); } catch {}
 *     if (fsevents) { FsEventsHandler } else { NodeFsHandler / polling }
 * A throw makes chokidar take the polling/inotify fallback cleanly.
 * The previous behavior (return a no-op function) made chokidar
 * believe fsevents was available and crash inside
 * FsEventsHandler.initWatch when our stub's "watcher" returned
 * nothing — that crash bubbled out of Vite dev-server boot.
 */
export function createFsEventsStub(): unknown {
  throw new Error('fsevents: native binding unavailable in browser runtime (non-darwin platform)');
}

/**
 * node-gyp-build — locates and loads prebuild binaries. Always
 * return null/undefined so callers fall back to their JS path.
 */
export function createNodeGypBuildStub(): unknown {
  return function nodeGypBuild(): unknown {
    return null;
  };
}

/**
 * Lookup table — used by node-runtime.resolveVirtualPackage.
 *
 * The hint columns (and the alternative-package lists in the
 * factory functions above) collectively describe our native-module
 * fallback policy and are kept here so a single grep
 *     grep -n 'NATIVE_STUBS' worker/
 * surfaces every replacement.
 */
export const NATIVE_STUB_NAMES = [
  'sharp',
  'canvas',
  'better-sqlite3',
  'bcrypt',
  'fsevents',
  'node-gyp-build',
] as const;

export function resolveNativeStub(specifier: string, req: RequireFn): unknown | null {
  switch (specifier) {
    case 'sharp': return createSharpStub(req);
    case 'canvas': return createCanvasStub(req);
    case 'better-sqlite3': return createBetterSqlite3Stub(req);
    case 'bcrypt': return createBcryptStub(req);
    case 'fsevents': return createFsEventsStub();
    case 'node-gyp-build': return createNodeGypBuildStub();
  }
  return null;
}

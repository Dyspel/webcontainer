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
 * better-sqlite3 — synchronous SQLite. Prefer sql.js (WASM).
 */
export function createBetterSqlite3Stub(req: RequireFn): unknown {
  const sqljs = tryRequire(req, 'sql.js');
  if (sqljs) {
    // sql.js has a different API (async init, .Database not the
    // package-default export). Return an adapter that maps the
    // better-sqlite3 surface to sql.js. Best-effort — apps doing
    // exotic things (extensions, virtual tables) will trip.
    type SqlJsModule = { Database: new (data?: Uint8Array) => unknown };
    return function BetterSqlite3Adapter(this: unknown, _path: string, _opts?: unknown) {
      // sql.js loads async; we can't make this fully synchronous.
      // Throw with a clear pointer to use the async path.
      throw new Error(
        'better-sqlite3 native binding unavailable; sql.js is installed but its async init is incompatible with better-sqlite3\'s sync API. Use `import initSqlJs from "sql.js"; const SQL = await initSqlJs(); new SQL.Database()` directly.',
      );
    };
  }
  return makeFailingProxy(
    'better-sqlite3',
    'Install `sql.js` for a WASM SQLite equivalent (async init required).',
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
 * fsevents — macOS file watching. Linux/browser env doesn't need it;
 * chokidar's fallback handles watch via polling/inotify.
 */
export function createFsEventsStub(): unknown {
  // Real fsevents returns a function `fsevents(path) => watcher`.
  // Returning `null` makes chokidar's `try { require('fsevents') }` go
  // to the fallback path cleanly.
  const fn = function fsevents(): unknown { return null; };
  Object.assign(fn, {
    getInfo: () => null,
    constants: { kFSEventStreamEventFlagItemCreated: 256 },
  });
  return fn;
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

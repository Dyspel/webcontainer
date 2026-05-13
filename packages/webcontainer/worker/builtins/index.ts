/**
 * Registry of Node.js built-in module polyfills.
 *
 * Uses lazy initialization: heavy modules are created on first access
 * via Proxy, not at boot time. Static imports are kept (module code is
 * loaded but factory functions aren't called until needed).
 */

import type { KernelRpc, HandleTracker } from '../node-runtime.js';
import pathModule from './path.js';
import { EventEmitter, once, on, addAbortListener, setMaxListeners } from './events.js';
import utilModule, { isDeepStrictEqual } from './util.js';
import osModule from './os.js';
import { createFsModule } from './fs.js';
import { createBufferModule } from './buffer.js';
import { createStreamModule } from './stream.js';
import { createHttpModule } from './http.js';
import { createNetModule } from './net.js';
import { createZlibModule } from './zlib.js';
import { createReadlineModule } from './readline.js';
import { createDnsModule } from './dns.js';
import { createChildProcessModule } from './child_process.js';
import { createVmModule } from './vm.js';
import { createWorkerThreadsModule } from './worker_threads.js';
import { createWsModule } from './ws.js';
import {
  createHash, createHmac, randomBytes, randomFill, randomFillSync,
  randomInt, randomUUID, timingSafeEqual, pbkdf2, pbkdf2Sync,
} from './crypto.js';
import {
  createCipheriv, createDecipheriv, createPrivateKey, createPublicKey, sign as cryptoSign,
} from './crypto-ciphers.js';

/**
 * Wrap a factory so it runs on first property access, then caches.
 *
 * Every mutating trap (`defineProperty`, `set`, `deleteProperty`)
 * forwards to the real instance rather than letting V8 install the
 * property on the empty Proxy target. Without this, callers that do
 *   Object.defineProperty(require('fs'), 'writeSync', { value, writable: false, configurable: false })
 * (esbuild-wasm's Go runtime does exactly this against its fs stdio
 * hooks) install a non-configurable data property on the Proxy's
 * `{}` target. Our `get` trap still returns the factory-produced
 * value, which doesn't match what's pinned on the target — Proxy
 * invariant violated, throws "the proxy did not return its actual
 * value". Forwarding `defineProperty` keeps the target clean and
 * puts all mutations on `instance`, where the `get` trap will read
 * them back on next access.
 */
function lazy<T extends object>(factory: () => T): T {
  let instance: T | undefined;
  const ensure = () => (instance ??= factory());
  return new Proxy({} as T, {
    get(_, prop, receiver) {
      return Reflect.get(ensure(), prop, receiver);
    },
    has(_, prop) {
      return Reflect.has(ensure(), prop);
    },
    ownKeys() {
      return Reflect.ownKeys(ensure());
    },
    getOwnPropertyDescriptor(_, prop) {
      return Reflect.getOwnPropertyDescriptor(ensure(), prop);
    },
    defineProperty(_, prop, descriptor) {
      return Reflect.defineProperty(ensure(), prop, descriptor);
    },
    set(_, prop, value, receiver) {
      return Reflect.set(ensure(), prop, value, receiver);
    },
    deleteProperty(_, prop) {
      return Reflect.deleteProperty(ensure(), prop);
    },
  });
}

export function createBuiltins(rpc: KernelRpc, runtime: HandleTracker) {
  // -- Lazy module instances (created on first require) --
  const fs = lazy(() => createFsModule(rpc, () => runtime.getCwd()));
  const bufferModule = lazy(() => createBufferModule());
  // Stream cannot be lazy-wrapped: real Node's `require('stream')`
  // is a CONSTRUCTOR (Stream class with attached subclasses), so
  // `class X extends require('stream')` must call it as a class.
  // The lazy() Proxy wraps an empty {} which is non-constructable —
  // attempting to extend it throws "Class extends value #<Object>
  // is not a constructor or null", which is the minipass/node-tar
  // bootstrap failure remix and many cacache-using packages hit.
  const streamMod = createStreamModule();
  const http = lazy(() => createHttpModule(runtime));
  const net = lazy(() => createNetModule(runtime));
  const zlib = lazy(() => createZlibModule(runtime));
  const readline = lazy(() => createReadlineModule());
  const dns = lazy(() => createDnsModule());
  const childProcess = lazy(() => createChildProcessModule(runtime));
  const vm = lazy(() => createVmModule());

  const builtins: Record<string, unknown> = {
    // -- Core (always needed, cheap) --
    path: pathModule,
    'path/posix': pathModule.posix,
    'path/win32': pathModule, // win32 not meaningful in WebContainer
    v8: { serialize: () => new Uint8Array(), deserialize: () => ({}), getHeapStatistics: () => ({}) },
    tls: { createSecureContext: () => ({}), connect: () => { throw new Error('TLS not supported'); } },
    constants: { fs: {}, os: {} },
    // Node's `events` module is the EventEmitter class itself with named
    // exports attached as static properties (`module.exports = EventEmitter`).
    // Third-party bundles routinely do `const E = require('events')` and
    // `class X extends E` — returning a plain object here breaks that.
    events: Object.assign(EventEmitter, {
      EventEmitter,
      default: EventEmitter,
      once,
      on,
      addAbortListener,
      setMaxListeners,
    }),
    util: utilModule,
    // node:util/types — used by undici, debug, axios, looseEnvify and many
    // others to discriminate ArrayBuffer / TypedArray / Promise / Map / etc.
    // We expose the same predicate map util.types holds, so
    // `require('util/types').isPromise(x)` etc. just work.
    get 'util/types'() {
      return (utilModule as { types?: unknown }).types ?? {};
    },
    os: osModule,

    // -- File system --
    fs,
    get 'fs/promises'() {
      return (builtins['fs'] as { promises: unknown }).promises;
    },

    // -- Binary data --
    buffer: bufferModule,

    // -- Streams --
    stream: streamMod,
    get 'stream/promises'() {
      const s = builtins['stream'] as {
        pipeline: (...args: unknown[]) => void;
        finished: (s: unknown, cb: (err?: Error) => void) => () => void;
      };
      return {
        pipeline: (...args: unknown[]) =>
          new Promise<void>((resolve, reject) => {
            s.pipeline(...args, (err?: Error) => (err ? reject(err) : resolve()));
          }),
        finished: (stream: unknown, options?: { signal?: AbortSignal; cleanup?: boolean }) =>
          new Promise<void>((resolve, reject) => {
            const cleanup = s.finished(stream as Parameters<typeof s.finished>[0], (err) => (err ? reject(err) : resolve()));
            if (options?.signal) {
              if (options.signal.aborted) { cleanup(); resolve(); return; }
              options.signal.addEventListener('abort', () => { cleanup(); resolve(); }, { once: true });
            }
          }),
      };
    },

    // -- Networking --
    http,
    get https() { return builtins['http']; },
    net,
    dns,
    get 'dns/promises'() {
      return (builtins['dns'] as { promises: unknown }).promises;
    },

    // -- Compression --
    zlib,

    // -- Input --
    readline,
    get 'readline/promises'() { return builtins['readline']; },

    // -- Process management --
    child_process: childProcess,

    // -- Code execution --
    vm,

    // -- Crypto --
    crypto: {
      createHash, createHmac, randomBytes, randomFill, randomFillSync,
      randomInt, randomUUID, timingSafeEqual, pbkdf2, pbkdf2Sync,
      subtle: (globalThis.crypto as Crypto | undefined)?.subtle,
      webcrypto: globalThis.crypto,
      // Node 19+ exposes getRandomValues directly on the crypto module.
      // Vite 7's resolveConfig uses it for cache-key generation.
      getRandomValues: (arr: ArrayBufferView) => {
        (globalThis.crypto as Crypto).getRandomValues(arr as unknown as Uint8Array);
        return arr;
      },
      // Node 21+ shortcut: crypto.hash(algo, data, outputEncoding?)
      // Vite 7 uses it to hash the lockfile for dep-optimizer cache keys.
      hash: (algorithm: string, data: string | Uint8Array, outputEncoding?: string) => {
        const h = createHash(algorithm);
        h.update(data);
        return h.digest(outputEncoding as 'hex' | 'base64' | 'base64url' | undefined);
      },
      createCipheriv, createDecipheriv,
      createPrivateKey, createPublicKey,
      sign: cryptoSign,
      // undici's subresource-integrity module enumerates supported
      // hash algos via crypto.getHashes() to pre-flight which SRI
      // algorithms can be verified. Real Node returns ~60 names; we
      // only implement md5/sha1/sha256, so report those three. Returning
      // an empty array would make undici skip SRI entirely; returning
      // names we don't implement would let it crash later in createHash.
      getHashes: () => ['md5', 'sha1', 'sha256'],
      // Cipher enumeration — analogous. Same selectivity rationale.
      getCiphers: () => ['aes-128-cbc', 'aes-192-cbc', 'aes-256-cbc', 'aes-128-ctr', 'aes-192-ctr', 'aes-256-ctr'],
      constants: {},
    },

    // -- Timers --
    // Every pending timer registers a HandleTracker entry so the
    // runtime stays alive until it fires (matching Node's event loop
    // behavior — a sync `-e` script that schedules a setTimeout
    // shouldn't exit before the callback runs).
    timers: (() => {
      const handleMap = new Map<unknown, object>();
      const track = (id: unknown) => {
        const h = { __kind: 'timer' };
        handleMap.set(id, h);
        runtime.addHandle(h);
      };
      const drop = (id: unknown) => {
        const h = handleMap.get(id);
        if (h) {
          handleMap.delete(id);
          runtime.removeHandle(h);
        }
      };
      // Swallow ProcessExitError inside timer callbacks — process.exit()
      // from an async callback records the exit code on the runtime and
      // forceExit()s; the thrown marker would otherwise escape to Node's
      // event loop as uncaughtException and confuse the test harness.
      const safeInvoke = (fn: Function, args: unknown[]) => {
        try { fn(...args); } catch (err) {
          if ((err as { name?: string })?.name !== 'ProcessExitError') throw err;
        }
      };
      // Real Node's setTimeout returns a `Timeout` object with
      // `.ref()/.unref()/.refresh()/.hasRef()`. Browser/Worker hosts
      // return a plain number, so libraries doing
      //   setTimeout(fn, ms).unref()
      // — pg keep-alive, ioredis reconnect, ws ping, node-fetch
      // timeout, http-keepalive-agent — crash with TypeError. Wrap
      // the underlying ID so the methods exist; clear* accepts both
      // the wrapper and the raw ID for back-compat.
      type Wrapped = {
        _raw: unknown;
        _isInterval: boolean;
        ref(): Wrapped;
        unref(): Wrapped;
        refresh(): Wrapped;
        hasRef(): boolean;
        [Symbol.toPrimitive](): unknown;
      };
      const wrap = (raw: unknown, isInterval: boolean): Wrapped => {
        const w: Wrapped = {
          _raw: raw,
          _isInterval: isInterval,
          ref() { return this; },
          unref() { return this; },
          refresh() { return this; },
          hasRef() { return true; },
          [Symbol.toPrimitive]() { return this._raw; },
        };
        return w;
      };
      const unwrap = (id: unknown): unknown =>
        id && typeof id === 'object' && '_raw' in id ? (id as Wrapped)._raw : id;
      return {
        setTimeout: (fn: Function, ms?: number, ...args: unknown[]): unknown => {
          let wrapped: Wrapped;
          const raw = globalThis.setTimeout(() => {
            drop(wrapped);
            safeInvoke(fn, args);
          }, ms);
          wrapped = wrap(raw, false);
          track(wrapped);
          return wrapped;
        },
        clearTimeout: (id: unknown) => {
          drop(id);
          globalThis.clearTimeout(unwrap(id) as ReturnType<typeof globalThis.setTimeout>);
        },
        setInterval: (fn: Function, ms?: number, ...args: unknown[]): unknown => {
          const raw = globalThis.setInterval(() => safeInvoke(fn, args), ms);
          const wrapped = wrap(raw, true);
          track(wrapped);
          return wrapped;
        },
        clearInterval: (id: unknown) => {
          drop(id);
          globalThis.clearInterval(unwrap(id) as ReturnType<typeof globalThis.setInterval>);
        },
        setImmediate: (fn: Function, ...args: unknown[]): unknown => {
          let wrapped: Wrapped;
          const raw = globalThis.setTimeout(() => {
            drop(wrapped);
            safeInvoke(fn, args);
          }, 0);
          wrapped = wrap(raw, false);
          track(wrapped);
          return wrapped;
        },
        clearImmediate: (id: unknown) => {
          drop(id);
          globalThis.clearTimeout(unwrap(id) as ReturnType<typeof globalThis.setTimeout>);
        },
      };
    })(),
    'timers/promises': {
      setTimeout: (ms: number) => new Promise((r) => setTimeout(r, ms)),
      setInterval: async function* (ms: number) {
        while (true) { await new Promise(r => setTimeout(r, ms)); yield; }
      },
      setImmediate: () => new Promise((r) => setTimeout(r, 0)),
      scheduler: { wait: (ms: number) => new Promise((r) => setTimeout(r, ms)), yield: () => new Promise((r) => setTimeout(r, 0)) },
    },

    // -- URL / query --
    url: {
      URL: globalThis.URL,
      URLSearchParams: globalThis.URLSearchParams,
      fileURLToPath: (urlStr: string | URL) => {
        if (typeof urlStr === 'object' && urlStr !== null && 'href' in urlStr) urlStr = (urlStr as URL).href;
        if (urlStr.startsWith('file:///')) return urlStr.slice(7);
        if (urlStr.startsWith('file://')) return urlStr.slice(6);
        // blob: URLs — return a synthetic path
        if (urlStr.startsWith('blob:')) return '/virtual/' + urlStr.slice(5).replace(/[^a-zA-Z0-9]/g, '_');
        return urlStr;
      },
      pathToFileURL: (filepath: string) => new URL('file://' + filepath),
      parse: (urlStr: string, parseQueryString: boolean = false) => {
        // Real Node's legacy parser handles absolute URLs AND
        // path-only inputs ('/api/users?id=1'). Try the absolute
        // path first; if it throws, fall back to a base + relative
        // resolve so path-only URLs still get pathname/search/query
        // populated. Express routing, http-proxy, vite's listen URL
        // parser all hit the path-only branch.
        let u: URL;
        let isAbsolute = true;
        try {
          u = new URL(urlStr);
        } catch {
          try {
            u = new URL(urlStr, 'http://__placeholder__.invalid');
            isAbsolute = false;
          } catch {
            return { href: urlStr };
          }
        }
        const queryStr = u.search.startsWith('?') ? u.search.slice(1) : u.search;
        return {
          protocol: isAbsolute ? u.protocol : null,
          hostname: isAbsolute ? u.hostname : null,
          port: isAbsolute ? u.port : null,
          pathname: u.pathname,
          search: u.search || null,
          hash: u.hash || null,
          href: isAbsolute ? u.href : urlStr,
          path: u.pathname + (u.search || ''),
          host: isAbsolute ? u.host : null,
          auth: null,
          slashes: isAbsolute,
          query: parseQueryString
            ? Object.fromEntries(new URLSearchParams(u.search))
            : (u.search ? queryStr : null),
        };
      },
      format: (obj: { protocol?: string; hostname?: string; port?: string; pathname?: string }) =>
        `${obj.protocol || 'http:'}//${obj.hostname || 'localhost'}${obj.port ? ':' + obj.port : ''}${obj.pathname || '/'}`,
      resolve: (from: string, to: string) => new URL(to, from).href,
    },
    querystring: {
      parse: (str: string) => Object.fromEntries(new URLSearchParams(str)),
      stringify: (obj: Record<string, string>) => new URLSearchParams(obj).toString(),
      encode: (obj: Record<string, string>) => new URLSearchParams(obj).toString(),
      decode: (str: string) => Object.fromEntries(new URLSearchParams(str)),
    },

    // -- Testing --
    assert: createAssertModule(),

    // -- Worker threads (same-context emulation; see worker_threads.ts) --
    worker_threads: createWorkerThreadsModule(),

    // -- `ws` npm package polyfill, used by Vite/Next/SvelteKit HMR --
    ws: createWsModule(),
    tty: {
      isatty: (_fd: number) => false, ReadStream: class {}, WriteStream: class {},
    },
    perf_hooks: {
      performance: globalThis.performance, PerformanceObserver: class {},
    },
    async_hooks: {
      AsyncLocalStorage: class {
        private store: unknown = undefined;
        getStore() { return this.store; }
        run(store: unknown, fn: (...a: unknown[]) => unknown, ...args: unknown[]) {
          const prev = this.store;
          this.store = store;
          try { return fn(...args); }
          finally { this.store = prev; }
        }
        enterWith(store: unknown) { this.store = store; }
        disable() {}
      },
      AsyncResource: class {
        constructor(_type?: string) {}
        runInAsyncScope(fn: (...a: unknown[]) => unknown, _thisArg?: unknown, ...args: unknown[]) { return fn(...args); }
        emitDestroy() {}
        bind(fn: unknown) { return fn; }
        static bind(fn: unknown) { return fn; }
      },
      createHook: () => ({ enable() {}, disable() {} }),
      executionAsyncId: () => 1,
      triggerAsyncId: () => 0,
      executionAsyncResource: () => ({}),
    },
    diagnostics_channel: {
      channel: (name: string) => ({
        name,
        hasSubscribers: false,
        subscribe: () => {},
        unsubscribe: () => {},
        publish: () => false,
      }),
      tracingChannel: (name: string) => ({
        name,
        hasSubscribers: false,
        subscribe: () => {},
        unsubscribe: () => {},
        start: { hasSubscribers: false, subscribe: () => {}, unsubscribe: () => {} },
        end: { hasSubscribers: false, subscribe: () => {}, unsubscribe: () => {} },
        asyncStart: { hasSubscribers: false, subscribe: () => {}, unsubscribe: () => {} },
        asyncEnd: { hasSubscribers: false, subscribe: () => {}, unsubscribe: () => {} },
        error: { hasSubscribers: false, subscribe: () => {}, unsubscribe: () => {} },
      }),
      Channel: class { name = ''; hasSubscribers = false; subscribe() {} unsubscribe() {} publish() { return false; } },
      hasSubscribers: () => false,
    },
    http2: {
      constants: {},
      createServer: () => { throw new Error('HTTP/2 not supported in WebContainer'); },
      createSecureServer: () => { throw new Error('HTTP/2 not supported in WebContainer'); },
      connect: () => { throw new Error('HTTP/2 not supported in WebContainer'); },
    },
    // node:inspector — no real debugger here, but nuxi.mjs imports it
    // unconditionally and probes `inspector.url()` early. Return null
    // so the import succeeds and the probe returns "not active".
    inspector: {
      open: () => {},
      close: () => {},
      url: () => null,
      waitForDebugger: () => {},
      console: { log: () => {}, warn: () => {}, error: () => {} },
      Session: class {
        connect() {}
        disconnect() {}
        post() {}
        on() { return this; }
      },
    },
    string_decoder: {
      // StringDecoder must buffer partial multi-byte sequences across
      // write() calls. Hand off to TextDecoder with { stream: true } —
      // the spec'd behavior is exactly Node's. Without this, splitting
      // a multi-byte UTF-8 char across two chunks produced U+FFFD
      // garbage, corrupting any streamed JSON, WebSocket text frame,
      // or fetch body that crossed a multibyte boundary.
      StringDecoder: class {
        private decoder: TextDecoder;
        constructor(encoding = 'utf8') {
          // TextDecoder requires the dash form for some encodings:
          // 'utf-8' is canonical, 'utf8' is also accepted. Normalize.
          this.decoder = new TextDecoder(encoding);
        }
        write(buf: Uint8Array): string {
          return this.decoder.decode(buf, { stream: true });
        }
        end(buf?: Uint8Array): string {
          // Flush any buffered partial bytes by passing { stream: false }.
          return this.decoder.decode(buf ?? new Uint8Array(0));
        }
      },
    },

    // -- Globals (set dynamically per execution context) --
    console: globalThis.console,
    process: null,
    module: null as unknown,
  };

  // `module` built-in. createRequire is the load-bearing piece — Vite,
  // TypeScript, ESBuild, and any ESM-in-CJS shim calls it to get a
  // require() bound to a given URL. We return the runtime's own require
  // since it can already resolve paths via the kernel RPC.
  builtins['module'] = {
    builtinModules: Object.keys(builtins),
    createRequire: (filenameOrUrl: string | URL) => {
      // Derive a stable fromDir from the caller's URL/path so subsequent
      // relative + node_modules lookups resolve correctly. Previously we
      // called globalThis.require which was undefined, and every
      // createRequire-returned function threw "Cannot find module".
      let fromDir = runtime.getCwd();
      let asStr = typeof filenameOrUrl === 'string' ? filenameOrUrl : filenameOrUrl?.href ?? '';
      if (asStr.startsWith('file://')) {
        try { asStr = new URL(asStr).pathname; } catch { /* keep original */ }
      }
      if (asStr) {
        // Grab the directory component. pathModule isn't in scope here;
        // walk the string manually to keep this module import-free.
        const slash = asStr.lastIndexOf('/');
        if (slash > 0) fromDir = asStr.slice(0, slash);
      }
      const rt = runtime as HandleTracker & {
        require?: (s: string, d: string) => unknown;
        rpc?: { nodeResolve(s: string, d: string): { type: string; path?: string } };
      };
      const req = (specifier: string) => {
        if (typeof rt.require !== 'function') {
          throw new Error(`module.createRequire: runtime.require is unavailable (no fromDir resolution)`);
        }
        return rt.require(specifier, fromDir);
      };
      // Attach `.resolve` — Vite, TypeScript, and countless other
      // CJS consumers call `require.resolve('pkg')` to get an
      // absolute path without loading the module. Without this
      // method, Vite crashed with "__require$1.resolve is not a
      // function" from its `resolveDependencyVersion` helper the
      // moment `node_modules/vite/dist/node/cli.js` tried to
      // inspect the project's installed dep versions.
      (req as typeof req & {
        resolve?: (s: string) => string;
        cache?: Record<string, unknown>;
        main?: unknown;
      }).resolve = (specifier: string) => {
        if (!rt.rpc?.nodeResolve) {
          throw new Error(`Cannot find module '${specifier}' (resolver unavailable)`);
        }
        const res = rt.rpc.nodeResolve(specifier, fromDir);
        if (res.type === 'notFound' || !res.path) {
          throw new Error(`Cannot find module '${specifier}'`);
        }
        return res.path;
      };
      (req as typeof req & { cache: Record<string, unknown> }).cache = {};
      // Vite's loadConfigFromBundledFile probes
      //   `extension in _require.extensions ? extension : ".js"`
      // before overriding the loader to inject its bundled config. If
      // `.extensions` is undefined, `"X" in undefined` throws a
      // TypeError, and Vite reports:
      //   "failed to load config from vite.config.js
      //    TypeError: Cannot use 'in' operator to search for '.js' in undefined"
      // Node's own createRequire returns a function with a populated
      // `.extensions` object keyed by file suffix (`.js`, `.json`,
      // `.node`, `.cjs`, `.mjs`, `.cts`, `.mts`). We stub the same
      // shape — the loader functions are no-ops but Vite only
      // reassigns them for its bundled-config trick, and `delete
      // require.cache[require.resolve(fileName)]` uses our .cache
      // object above.
      (req as typeof req & {
        extensions: Record<string, (module: unknown, filename: string) => void>;
      }).extensions = {
        '.js': () => {},
        '.json': () => {},
        '.node': () => {},
        '.cjs': () => {},
        '.mjs': () => {},
      };
      return req;
    },
    isBuiltin: (name: string) => Object.prototype.hasOwnProperty.call(builtins, name),
    register: () => { /* esm loaders not supported */ },
    // Module.prototype + internals stubs — Next.js (and any package that
    // tweaks node module hooks: ts-node, tsx, mock-require, proxyquire)
    // reach into Module.prototype.require and Module._resolveFilename.
    // Without them, `const originalRequire = mod.prototype.require;`
    // reads undefined and the next assignment hits the
    // "Cannot read properties of undefined" wall.
    prototype: {
      require: function (this: unknown, specifier: string) {
        const rt = runtime as HandleTracker & {
          require?: (s: string, d: string) => unknown;
          getCwd?: () => string;
        };
        if (typeof rt.require === 'function') {
          return rt.require(specifier, rt.getCwd?.() ?? '/');
        }
        throw new Error('Module.prototype.require: runtime.require unavailable');
      },
    },
    _resolveFilename: (specifier: string, parent?: { filename?: string }) => {
      const rt = runtime as HandleTracker & {
        rpc?: { nodeResolve(s: string, d: string): { type: string; path?: string } };
        getCwd?: () => string;
      };
      const fromDir = parent?.filename
        ? parent.filename.slice(0, parent.filename.lastIndexOf('/'))
        : (rt.getCwd?.() ?? '/');
      if (!rt.rpc?.nodeResolve) throw new Error(`Cannot find module '${specifier}' (resolver unavailable)`);
      const res = rt.rpc.nodeResolve(specifier, fromDir);
      if (res.type === 'notFound' || !res.path) throw new Error(`Cannot find module '${specifier}'`);
      return res.path;
    },
    _cache: {},
    _extensions: { '.js': () => {}, '.json': () => {}, '.node': () => {}, '.cjs': () => {}, '.mjs': () => {} },
    // Module.findPnpApi — TypeScript / pnp-aware loaders probe this.
    findPnpApi: () => null,
    // Module.syncBuiltinESMExports — re-exports ESM bindings. No-op
    // because we don't track ESM bindings separately.
    syncBuiltinESMExports: () => {},
  };
  return builtins;
}

// -- Assert module (inline, small) --
function createAssertModule() {
  function assert(val: unknown, msg?: string) {
    if (!val) throw new Error(msg || 'Assertion failed');
  }
  assert.ok = assert;
  assert.equal = (a: unknown, b: unknown, msg?: string) => {
    if (a != b) throw new Error(msg || `${a} != ${b}`);
  };
  assert.strictEqual = (a: unknown, b: unknown, msg?: string) => {
    if (a !== b) throw new Error(msg || `${a} !== ${b}`);
  };
  assert.notEqual = (a: unknown, b: unknown, msg?: string) => {
    if (a == b) throw new Error(msg || `${a} == ${b}`);
  };
  assert.notStrictEqual = (a: unknown, b: unknown, msg?: string) => {
    if (a === b) throw new Error(msg || `${a} === ${b}`);
  };
  // Real recursive deep equality — see util.isDeepStrictEqual. The
  // JSON.stringify shortcut was wrong on key order, NaN, Sets, Maps,
  // typed arrays, and threw on circular refs.
  assert.deepEqual = (a: unknown, b: unknown, msg?: string) => {
    if (!isDeepStrictEqual(a, b)) throw new Error(msg || 'deepEqual failed');
  };
  assert.deepStrictEqual = assert.deepEqual;
  assert.notDeepEqual = (a: unknown, b: unknown, msg?: string) => {
    if (isDeepStrictEqual(a, b)) throw new Error(msg || 'notDeepEqual failed');
  };
  assert.notDeepStrictEqual = assert.notDeepEqual;
  // throws(fn, matcher?) — matcher may be a RegExp checked against
  // err.message, a string (treated as the assertion message), or
  // an Error constructor.
  assert.throws = (fn: Function, matcher?: unknown, msg?: string) => {
    let err: unknown = null;
    try { fn(); } catch (e) { err = e; }
    if (err === null) throw new Error(typeof matcher === 'string' ? matcher : 'Expected function to throw');
    if (matcher instanceof RegExp) {
      const message = (err as Error)?.message ?? String(err);
      if (!matcher.test(message)) {
        throw new Error(msg || `Thrown error '${message}' does not match ${matcher}`);
      }
    } else if (typeof matcher === 'function') {
      if (!(err instanceof (matcher as new (...a: unknown[]) => Error))) {
        throw new Error(msg || `Thrown error is not an instance of ${(matcher as Function).name}`);
      }
    }
  };
  assert.doesNotThrow = (fn: Function) => { fn(); };
  assert.fail = (msg?: string) => { throw new Error(msg || 'Assert.fail'); };
  // Node 13+ — regex match assertions.
  assert.match = (input: string, pattern: RegExp, msg?: string) => {
    if (!pattern.test(input)) throw new Error(msg || `'${input}' does not match ${pattern}`);
  };
  assert.doesNotMatch = (input: string, pattern: RegExp, msg?: string) => {
    if (pattern.test(input)) throw new Error(msg || `'${input}' matches ${pattern}`);
  };
  // Promise-aware variants — vitest, jest's node-side helpers,
  // config-validation libs all consume these.
  assert.rejects = async (
    promiseOrFn: Promise<unknown> | (() => Promise<unknown>),
    matcher?: unknown,
    msg?: string
  ): Promise<void> => {
    const p = typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn;
    let err: unknown = null;
    try { await p; } catch (e) { err = e; }
    if (err === null) throw new Error(typeof matcher === 'string' ? matcher : msg || 'Expected promise to reject');
    if (matcher instanceof RegExp) {
      const message = (err as Error)?.message ?? String(err);
      if (!matcher.test(message)) {
        throw new Error(msg || `Rejection '${message}' does not match ${matcher}`);
      }
    }
  };
  assert.doesNotReject = async (
    promiseOrFn: Promise<unknown> | (() => Promise<unknown>)
  ): Promise<void> => {
    const p = typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn;
    await p; // any rejection will bubble naturally
  };
  // Surface the namespace under both `assert.strict` and as the
  // module's default export so `import assert from 'node:assert/strict'`
  // works (Node 16+).
  (assert as unknown as { strict: typeof assert }).strict = assert;
  return assert;
}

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
import utilModule from './util.js';
import osModule from './os.js';
import { legacyFlatConstants } from './os.js';
import { wrapAsBuffer } from './buffer.js';
import {
  completeBuffer, completeCrypto, completeDns, completeEvents, completeHttp, completeHttp2, completeNet, completeOs, completePath,
  completeQuerystring, completeTls, completeUrl, completeUtil, completeVm, completeWorkerThreads, completeZlib,
  createDiagnosticsChannel, createPerfHooks, createTimersPromises,
  completePerfHooks, completeUtil2, completeUrl2, completeWorkerThreads2, completeDns2, completeFs2, completeStream2,
  completeCrypto2, completeModule, completeFs3, completeReadlinePromises, completeUtil3, completeCrypto3,
} from './node-surface.js';
import { setDefaultHighWaterMark } from './stream.js';
import { createFsModule } from './fs.js';
import { setSocketFileHooks } from './socket-files.js';
import { createBufferModule } from './buffer.js';
import { createStreamModule } from './stream.js';
import { createHttpModule, createHttpsModule } from './http.js';
import { createNetModule } from './net.js';
import { createZlibModule } from './zlib.js';
import { createReadlineModule } from './readline.js';
import { createDnsModule } from './dns.js';
import { createChildProcessModule } from './child_process.js';
import { createVmModule } from './vm.js';
import { createTlsModule } from './tls.js';
import { createWorkerThreadsModule } from './worker_threads.js';
import { createWsModule } from './ws.js';
import { createAssertModule } from './assert.js';
import { createDgramModule } from './dgram.js';
import { createAsyncHooksModule, bindToAsyncContext } from './async_hooks.js';
import { resolveBareSubpathViaExports } from './resolve-exports.js';
import * as bundledWasmUtil from '@tybys/wasm-util';
import {
  createHash, createHmac, randomBytes, randomFill, randomFillSync,
  randomInt, randomUUID, timingSafeEqual, pbkdf2, pbkdf2Sync,
} from './crypto.js';
import {
  createCipheriv, createDecipheriv, createPrivateKey, createPublicKey,
  sign as cryptoSign, verify as cryptoVerify,
} from './crypto-ciphers.js';
import { privateDecrypt, privateEncrypt, publicDecrypt, publicEncrypt } from './crypto-rsa-cipher.js';
import {
  scryptSync, scrypt as cryptoScrypt,
  createCipher as cryptoCreateCipher, createDecipher as cryptoCreateDecipher,
  createSignShell, createVerifyShell,
} from './crypto-extra.js';
import { createSqliteModule } from './sqlite.js';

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
  const fs = lazy(() => createFsModule(rpc, () => runtime.getCwd(), (fd, text) => {
    // fs.writeSync(1 | 2, …) is this process's stdout / stderr.
    const rt = runtime as HandleTracker & { writeStdout?: (s: string) => void; writeStderr?: (s: string) => void };
    if (fd === 1) rt.writeStdout?.(text); else rt.writeStderr?.(text);
  }));
  const bufferModule = lazy(() => completeBuffer(createBufferModule()));
  // Stream cannot be lazy-wrapped: real Node's `require('stream')`
  // is a CONSTRUCTOR (Stream class with attached subclasses), so
  // `class X extends require('stream')` must call it as a class.
  // The lazy() Proxy wraps an empty {} which is non-constructable —
  // attempting to extend it throws "Class extends value #<Object>
  // is not a constructor or null", which is the minipass/node-tar
  // bootstrap failure remix and many cacache-using packages hit.
  const streamMod = createStreamModule();
  const http = lazy(() => completeHttp(createHttpModule(runtime)));
  const net = lazy(() => completeNet(createNetModule(
    runtime,
    typeof (runtime as { getEnv?: () => Record<string, string> }).getEnv === 'function'
      ? (runtime as { getEnv: () => Record<string, string> }).getEnv()
      : {},
  )));
  const zlib = lazy(() => completeZlib(createZlibModule(runtime)));
  const readline: object = lazy(() => {
    const mod = createReadlineModule() as unknown as Record<string, unknown>;
    // require('readline').promises is the readline/promises module, which
    // here is this same module.
    if (mod.promises === undefined) mod.promises = readline;
    completeReadlinePromises(mod);
    return mod;
  });
  const dns = lazy(() => { const d = completeDns(createDnsModule()); completeDns2(d as unknown as Record<string, unknown>); return d; });
  const childProcess = lazy(() => createChildProcessModule(runtime));
  const vm = lazy(() => completeVm(createVmModule()));


  // Node's crypto hands back Buffers — callers write
  // `pbkdf2Sync(...).toString('hex')` and `digest().equals(other)`. The
  // primitives in crypto*.ts produce bare Uint8Arrays (whose toString() is
  // "36,238,163,…"), so their results are wrapped on the way out: return
  // values, and the value passed to a trailing callback.
  const toBuffer = (value: unknown): unknown => (value instanceof Uint8Array ? wrapAsBuffer(value) : value);
  const bufferResult = <F extends (...args: never[]) => unknown>(fn: F): F => ((...args: unknown[]) => {
    const last = args[args.length - 1];
    if (typeof last === 'function') {
      args[args.length - 1] = (err: unknown, value: unknown, ...rest: unknown[]) => (last as (...a: unknown[]) => unknown)(err, toBuffer(value), ...rest);
    }
    return toBuffer((fn as unknown as (...a: unknown[]) => unknown)(...args));
  }) as unknown as F;
  // …and digest(encoding) is Buffer#toString(encoding), for every encoding
  // Buffer knows; no encoding (or 'buffer') is the Buffer itself.
  type Digester = { update(data: unknown, encoding?: string): Digester; digest(encoding?: string): unknown };
  const bufferDigest = <A extends unknown[]>(make: (...args: A) => unknown) => (...args: A): Digester => {
    const hash = make(...args) as Digester;
    const raw = hash.digest.bind(hash);
    hash.digest = (encoding?: string) => {
      const bytes = wrapAsBuffer(raw() as Uint8Array) as unknown as { toString(encoding: string): string };
      return encoding && encoding !== 'buffer' ? bytes.toString(encoding) : bytes;
    };
    return hash;
  };
  const builtins: Record<string, unknown> = {
    // -- Core (always needed, cheap) --
    path: pathModule,
    'path/posix': pathModule.posix,
    'path/win32': pathModule, // win32 not meaningful in WebContainer
    v8: { serialize: () => new Uint8Array(), deserialize: () => ({}), getHeapStatistics: () => ({}) },
    // Full tls module surface (TLSSocket / connect / DEFAULT_*) with a
    // host-relay path when WC_TLS_RELAY_URL is set. Previously a
    // single-line stub that threw "TLS not supported" on require-time
    // probes from pg/mongoose/redis. See worker/builtins/tls.ts +
    // docs/PARITY.md §TLS for the relay wire format. The getEnv()
    // check tolerates the older HandleTracker shapes some test
    // harnesses still construct (quickjs-integration, esm-ast-*) — env
    // defaults to {} in that case, which means the no-relay branch.
    tls: createTlsModule(
      typeof (runtime as { getEnv?: () => Record<string, string> }).getEnv === 'function'
        ? (runtime as { getEnv: () => Record<string, string> }).getEnv()
        : {},
    ),
    // Legacy `constants` module — flat (see legacyFlatConstants). Was
    // `{ fs: {}, os: {} }`, a shape Node has never had.
    get constants() {
      const fsMod = builtins['fs'] as { constants?: object } | undefined;
      const cryptoMod = builtins['crypto'] as { constants?: object } | undefined;
      return legacyFlatConstants(fsMod?.constants, cryptoMod?.constants);
    },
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
    /**
     * `stream/consumers` — Node's helpers for converting a readable
     * stream into a single Promise<Buffer|string|json|arrayBuffer|blob>.
     * Prisma's bundled bin script imports this (`require('node:stream/
     * consumers')`); without it, `require('prisma')` blows up at
     * module-init time. The implementations are simple "read all
     * chunks → return X".
     */
    get 'stream/consumers'() {
      type Readable = { on(event: string, cb: (...args: unknown[]) => void): void };
      const readChunks = (stream: Readable): Promise<Array<unknown>> =>
        new Promise((resolve, reject) => {
          const chunks: Array<unknown> = [];
          stream.on('data', (c) => chunks.push(c));
          stream.on('end', () => resolve(chunks));
          stream.on('error', (err) => reject(err as Error));
        });
      const concat = (chunks: Array<unknown>): Uint8Array => {
        const arrs = chunks.map((c) =>
          typeof c === 'string' ? new TextEncoder().encode(c)
          : c instanceof Uint8Array ? c
          : new Uint8Array(c as ArrayBuffer));
        const total = arrs.reduce((n, a) => n + a.length, 0);
        const out = new Uint8Array(total);
        let i = 0;
        for (const a of arrs) { out.set(a, i); i += a.length; }
        return out;
      };
      const B = (globalThis as { Buffer?: { from(b: Uint8Array): Uint8Array } }).Buffer;
      return {
        async buffer(stream: Readable): Promise<Uint8Array> {
          const bytes = concat(await readChunks(stream));
          return B ? B.from(bytes) : bytes;
        },
        async text(stream: Readable): Promise<string> {
          const bytes = concat(await readChunks(stream));
          return new TextDecoder('utf-8').decode(bytes);
        },
        async json(stream: Readable): Promise<unknown> {
          const bytes = concat(await readChunks(stream));
          return JSON.parse(new TextDecoder('utf-8').decode(bytes));
        },
        async arrayBuffer(stream: Readable): Promise<ArrayBuffer> {
          const bytes = concat(await readChunks(stream));
          return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        },
        async blob(stream: Readable): Promise<unknown> {
          const bytes = concat(await readChunks(stream));
          const Blob = (globalThis as { Blob?: typeof globalThis.Blob }).Blob;
          if (!Blob) throw new Error('stream/consumers.blob: Blob is not available in this realm');
          // Cast: the underlying ArrayBufferLike may be a
          // SharedArrayBuffer (Phase 6 SAB-backed buffers); Blob's
          // BlobPart type is over-strict here and the spec accepts
          // any ArrayBufferView at runtime.
          return new Blob([bytes as BlobPart]);
        },
      };
    },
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
    /**
     * `stream/web` — WHATWG streams namespace. Next.js's download-swc
     * does `const { WritableStream } = require('node:stream/web')` to
     * pipeTo a fetch body. Real Node re-exports these from globalThis
     * (where the platform impl lives); we do the same.
     */
    get 'stream/web'() {
      const g = globalThis as Record<string, unknown>;
      return {
        ReadableStream: g.ReadableStream,
        WritableStream: g.WritableStream,
        TransformStream: g.TransformStream,
        ByteLengthQueuingStrategy: g.ByteLengthQueuingStrategy,
        CountQueuingStrategy: g.CountQueuingStrategy,
        ReadableStreamBYOBReader: g.ReadableStreamBYOBReader,
        ReadableStreamBYOBRequest: g.ReadableStreamBYOBRequest,
        ReadableStreamDefaultController: g.ReadableStreamDefaultController,
        ReadableStreamDefaultReader: g.ReadableStreamDefaultReader,
        TransformStreamDefaultController: g.TransformStreamDefaultController,
        WritableStreamDefaultController: g.WritableStreamDefaultController,
        WritableStreamDefaultWriter: g.WritableStreamDefaultWriter,
        ReadableByteStreamController: g.ReadableByteStreamController,
        CompressionStream: g.CompressionStream,
        DecompressionStream: g.DecompressionStream,
        TextEncoderStream: g.TextEncoderStream,
        TextDecoderStream: g.TextDecoderStream,
      };
    },

    // -- Networking --
    http,
    https: lazy(() => createHttpsModule(http as ReturnType<typeof createHttpModule>)),
    net,
    dns,
    get 'dns/promises'() {
      return (builtins['dns'] as { promises: unknown }).promises;
    },
    // UDP — best-effort stub (browsers have no UDP API, so send() is
    // a no-op that reports byte count via callback). See dgram.ts.
    dgram: createDgramModule(),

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
      createHash: bufferDigest(createHash), createHmac: bufferDigest(createHmac),
      randomBytes: bufferResult(randomBytes), randomFill, randomFillSync,
      randomInt, randomUUID, timingSafeEqual, pbkdf2: bufferResult(pbkdf2), pbkdf2Sync: bufferResult(pbkdf2Sync),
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
        // Hex unless told otherwise; 'buffer' for the bytes.
        return bufferDigest(createHash)(algorithm).update(data).digest(outputEncoding ?? 'hex');
      },
      createCipheriv, createDecipheriv,
      // Legacy createCipher/createDecipher (no IV) — throw with a
      // helpful "use createCipheriv" pointer (closes SB#1179 'Operation
      // Unsupported in node crypto' for callers that catch and fall
      // back to the modern API).
      createCipher: cryptoCreateCipher,
      createDecipher: cryptoCreateDecipher,
      createPrivateKey, createPublicKey,
      publicEncrypt: bufferResult(publicEncrypt), privateDecrypt: bufferResult(privateDecrypt),
      privateEncrypt: bufferResult(privateEncrypt), publicDecrypt: bufferResult(publicDecrypt),
      // KeyObject + createSecretKey stubs — jsonwebtoken's sign()
      // does `if (secretOrPrivateKey instanceof KeyObject) …` before
      // any key-derivation step. Without a value (or with one that
      // can't be a constructor on the RHS of instanceof) the runtime
      // throws "Right-hand side of 'instanceof' is not an object"
      // before any HMAC code path runs. Exposing KeyObject as an
      // empty class is enough: secrets are strings/Buffers, not
      // KeyObjects, so the check returns false and execution falls
      // through to createPrivateKey/createSecretKey. createSecretKey
      // just wraps a Buffer-like payload so libraries that detect
      // KeyObject can opt into the modern path.
      KeyObject: class KeyObject {},
      createSecretKey: (key: Uint8Array | string, encoding?: string) => {
        const k = typeof key === 'string'
          ? new TextEncoder().encode(encoding === 'hex'
              ? key  // hex decoding for legacy callers — best-effort
              : key)
          : key;
        return Object.assign(Object.create(({ KeyObject: class {} }).KeyObject.prototype), {
          type: 'secret',
          asymmetricKeyType: undefined,
          symmetricKeySize: k.byteLength,
          export: () => k,
        });
      },
      // crypto.sign/verify — RSA PKCS#1-v1.5 with SHA-256 is real
      // (BigInt modPow synchronous). Wires up the JWT RS256 path
      // jose / jsonwebtoken / openid-client all hit first before
      // falling back to webcrypto. ECDSA / EdDSA still throw with
      // the WebCrypto pointer.
      sign: cryptoSign,
      verify: cryptoVerify,
      // createSign / createVerify shells — HMAC algos work via
      // update().sign(key) through createHmac; RSA-* delegates to
      // crypto-rsa.ts (RS256 round-trips end-to-end).
      createSign: createSignShell,
      createVerify: createVerifyShell,
      // scrypt / scryptSync (closes SB#1851 'scrypt from node:crypto
      // throws') — RFC 7914 with Node-shape API + cb adapter.
      scryptSync: bufferResult(scryptSync),
      scrypt: bufferResult(cryptoScrypt),
      // undici's subresource-integrity module enumerates supported
      // hash algos via crypto.getHashes() to pre-flight which SRI
      // algorithms can be verified. Real Node returns ~60 names; we
      // report exactly the ones createHash implements. Returning
      // an empty array would make undici skip SRI entirely; returning
      // names we don't implement would let it crash later in createHash.
      getHashes: () => ['md5', 'ripemd160', 'rmd160', 'sha1', 'sha224', 'sha256', 'sha384', 'sha512', 'sha512-224', 'sha512-256'],
      // Same rule for curves: list what works. No elliptic-curve primitive is
      // implemented (no createECDH, no EC keys), so the honest list is empty.
      // The function has to EXIST, though — ssh2 calls it at module scope
      // (`const curves = getCurves()`) to decide which key types to offer,
      // and without it ssh2 cannot be required at all.
      getCurves: (): string[] => [],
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
          fn = bindToAsyncContext(fn as (...a: never[]) => unknown);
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
          fn = bindToAsyncContext(fn as (...a: never[]) => unknown);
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
          fn = bindToAsyncContext(fn as (...a: never[]) => unknown);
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
    'timers/promises': createTimersPromises(),

    // -- URL / query --
    url: {
      URL: globalThis.URL,
      URLSearchParams: globalThis.URLSearchParams,
      fileURLToPath: (urlStr: string | URL) => {
        if (typeof urlStr === 'object' && urlStr !== null && 'href' in urlStr) urlStr = (urlStr as URL).href;
        if (urlStr.startsWith('file:')) {
          // Node: the URL's path, percent-decoded, without query or hash.
          let parsed: URL;
          try { parsed = new URL(urlStr); } catch {
            throw Object.assign(new TypeError(`Invalid URL`), { code: 'ERR_INVALID_URL', input: urlStr });
          }
          if (parsed.hostname !== '' && parsed.hostname !== 'localhost') {
            throw Object.assign(new TypeError('File URL host must be "localhost" or empty on linux'), { code: 'ERR_INVALID_FILE_URL_HOST' });
          }
          if (/%2f/i.test(parsed.pathname)) {
            throw Object.assign(new TypeError('File URL path must not include encoded / characters'), { code: 'ERR_INVALID_FILE_URL_PATH' });
          }
          return decodeURIComponent(parsed.pathname);
        }
        // blob: URLs — return a synthetic path
        if (urlStr.startsWith('blob:')) return '/virtual/' + urlStr.slice(5).replace(/[^a-zA-Z0-9]/g, '_');
        return urlStr;
      },
      pathToFileURL: (filepath: unknown): URL => {
        // Match Node: throws on non-strings, percent-encodes
        // chars that would otherwise produce an invalid URL
        // (#, ?, %, backslash, control chars). Qwik's Vite
        // plugin feeds raw paths containing query-string suffixes
        // ("/src/routes/index.tsx?id=...") that blow up new URL()
        // without encoding.
        const path = typeof filepath === 'string' ? filepath : String(filepath);
        // Ensure leading slash so "file://" + relative still
        // produces a parseable URL (Node throws ERR_INVALID_ARG_VALUE
        // for relative paths, but a soft fallback keeps brittle
        // callers alive).
        const abs = path.startsWith('/') ? path : '/' + path;
        // Percent-encode everything that would break URL parsing
        // except the path separator. encodeURI leaves `/` alone,
        // which is what we want, but also leaves `#` and `?` —
        // those need explicit encoding since they introduce
        // fragment/query in the URL grammar.
        const encoded = encodeURI(abs).replace(/[#?]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
        return new URL('file://' + encoded);
      },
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
    // Node-parity querystring. The URLSearchParams shortcuts broke BOTH
    // directions for array values: `new URLSearchParams(obj)` coerces an
    // array into ONE comma-joined param, and Object.fromEntries keeps
    // only the LAST repeated key. Next.js builds every app-router entry
    // as `next-app-loader?${stringify(opts)}!` where opts.pageExtensions
    // is an array — the comma-joined value came back as a STRING, so
    // `pageExtensions.map` threw and every app-route compile AND every
    // post-edit rebuild 500'd.
    querystring: (() => {
      const qsEscape = (v: unknown): string => encodeURIComponent(String(v));
      const prim = (v: unknown): string =>
        (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') ? qsEscape(v) : '';
      const stringify = (obj?: Record<string, unknown>, sep = '&', eq = '='): string => {
        if (!obj || typeof obj !== 'object') return '';
        const parts: string[] = [];
        for (const [k, v] of Object.entries(obj)) {
          const ek = qsEscape(k);
          if (Array.isArray(v)) { for (const item of v) parts.push(ek + eq + prim(item)); }
          else parts.push(ek + eq + prim(v));
        }
        return parts.join(sep);
      };
      const parse = (str?: string, sep = '&', eq = '='): Record<string, string | string[]> => {
        const out: Record<string, string | string[]> = {};
        if (typeof str !== 'string' || str.length === 0) return out;
        const dec = (x: string): string => { try { return decodeURIComponent(x.replace(/\+/g, ' ')); } catch { return x; } };
        const pairs: Array<[string, string]> = (sep === '&' && eq === '=')
          ? [...new URLSearchParams(str)] as Array<[string, string]>
          : str.split(sep).map((p): [string, string] => {
              const i = p.indexOf(eq);
              return i < 0 ? [dec(p), ''] : [dec(p.slice(0, i)), dec(p.slice(i + eq.length))];
            });
        for (const [k, v] of pairs) {
          const prev = out[k];
          if (prev === undefined) out[k] = v;
          else if (Array.isArray(prev)) prev.push(v);
          else out[k] = [prev, v];
        }
        return out;
      };
      return {
        parse,
        stringify,
        encode: stringify,
        decode: parse,
        escape: qsEscape,
        unescape: (s: string) => { try { return decodeURIComponent(s); } catch { return s; } },
      };
    })(),

    // -- Testing --
    assert: createAssertModule(),
    get 'assert/strict'() {
      return (builtins['assert'] as { strict: unknown }).strict;
    },

    // -- Worker threads (cooperative + real-thread modes; see worker_threads.ts) --
    // Pass `runtime` as the HandleTracker so Worker instances pin the
    // script's lifetime while running — without this, a multi-Worker
    // script exits the runtime's 250ms grace window before the second
    // Worker's 'exit' fires.
    worker_threads: createWorkerThreadsModule(runtime),

    // -- `ws` npm package polyfill, used by Vite/Next/SvelteKit HMR --
    ws: createWsModule(runtime),
    tty: {
      isatty: (_fd: number) => false, ReadStream: class {}, WriteStream: class {},
    },
    perf_hooks: createPerfHooks(),
    async_hooks: createAsyncHooksModule(),
    diagnostics_channel: createDiagnosticsChannel(),
    http2: {
      constants: {},
      createServer: () => { throw new Error('HTTP/2 not supported in WebContainer'); },
      createSecureServer: () => { throw new Error('HTTP/2 not supported in WebContainer'); },
      connect: () => { throw new Error('HTTP/2 not supported in WebContainer'); },
      // Class shims. HTTP/2 isn't actually wired up, so no real request
      // will ever be an instance of these — `instanceof` returns false,
      // letting callers (e.g. Qwik City's `req instanceof Http2ServerRequest`)
      // take the HTTP/1 branch instead of throwing `RHS of 'instanceof'
      // is not an object`.
      Http2ServerRequest: class {},
      Http2ServerResponse: class {},
      Http2Session: class {},
      Http2Stream: class {},
      ClientHttp2Session: class {},
      ClientHttp2Stream: class {},
      ServerHttp2Session: class {},
      ServerHttp2Stream: class {},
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
      // Classic-function shape, NOT an ES class: iconv-lite (bundled
      // inside next/dist/compiled/raw-body and countless other
      // streams-era packages) subclasses via
      //   function InternalDecoder(o, codec) { StringDecoder.call(this, codec.enc); }
      //   InternalDecoder.prototype = StringDecoder.prototype;
      // An ES class throws "Class constructor StringDecoder cannot be
      // invoked without 'new'" on that .call — which surfaced as every
      // Next.js API route 400ing ("Invalid body": raw-body's decoder
      // construction died before reading the stream).
      StringDecoder: (() => {
        type SDState = { encoding: string; __wcTextDecoder: TextDecoder };
        const normalize = (encoding?: string): string => {
          const enc = (encoding || 'utf8').toLowerCase();
          if (enc === 'binary') return 'latin1';
          if (enc === 'ucs2' || enc === 'ucs-2' || enc === 'utf16le') return 'utf-16le';
          return enc;
        };
        const StringDecoder = function (this: SDState | undefined, encoding?: string): unknown {
          // Bare call (no receiver): behave like `new StringDecoder()`.
          if (this === undefined || this === null || (this as unknown) === globalThis) {
            return new (StringDecoder as unknown as new (e?: string) => unknown)(encoding);
          }
          // Constructor OR legacy Parent.call(this, enc) — initialize
          // decoding state on whatever `this` is.
          const self = this as SDState;
          self.encoding = (encoding || 'utf8').toLowerCase();
          self.__wcTextDecoder = new TextDecoder(normalize(encoding), { ignoreBOM: true });
          return undefined;
        };
        (StringDecoder as unknown as { prototype: Record<string, unknown> }).prototype.write =
          function (this: SDState, buf?: Uint8Array): string {
            // StringDecoder must buffer partial multi-byte sequences
            // across write() calls — TextDecoder {stream:true} is
            // exactly Node's spec'd behavior.
            return buf == null ? '' : this.__wcTextDecoder.decode(buf, { stream: true });
          };
        (StringDecoder as unknown as { prototype: Record<string, unknown> }).prototype.end =
          function (this: SDState, buf?: Uint8Array): string {
            // Flush any buffered partial bytes ({ stream: false }).
            return this.__wcTextDecoder.decode(buf ?? new Uint8Array(0));
          };
        (StringDecoder as unknown as { prototype: Record<string, unknown> }).prototype.text =
          function (this: SDState, buf: Uint8Array, offset?: number): string {
            return this.__wcTextDecoder.decode(offset ? buf.subarray(offset) : buf, { stream: true });
          };
        return StringDecoder as unknown;
      })(),
    },

    // -- Globals (set dynamically per execution context) --
    console: globalThis.console,
    process: null,
    module: null as unknown,
  };

  // Members the surface census found missing (see node-surface.ts).
  completeUtil(utilModule as unknown as Record<string, unknown>, (osModule as { constants?: { errno?: Record<string, number> } }).constants?.errno);
  completeOs(osModule as unknown as Record<string, unknown>);
  completeCrypto(builtins['crypto'] as Record<string, unknown>);
  completeCrypto2(builtins['crypto'] as Record<string, unknown>);
  completeWorkerThreads(builtins['worker_threads'] as Record<string, unknown>);
  completeWorkerThreads2(builtins['worker_threads'] as Record<string, unknown>);
  completePerfHooks(builtins['perf_hooks'] as Record<string, unknown>);
  completeUtil2(utilModule as unknown as Record<string, unknown>);
  completeUrl2(builtins['url'] as Record<string, unknown>);
  completeFs2(builtins['fs'] as Record<string, unknown>);
  // Unix socket servers create and remove their path through this fs.
  setSocketFileHooks({
    create: (path) => (builtins['fs'] as { writeFileSync: (p: string, d: string) => void }).writeFileSync(path, ''),
    remove: (path) => (builtins['fs'] as { unlinkSync: (p: string) => void }).unlinkSync(path),
  });
  completeFs3(builtins['fs'] as Record<string, unknown>, {
    getCwd: () => runtime.getCwd(),
    matchesGlob: (p, pattern) => (pathModule as unknown as { matchesGlob(p: string, g: string): boolean }).matchesGlob(p, pattern),
  });
  completeUtil3(utilModule as unknown as Record<string, unknown>);
  completeCrypto3(builtins['crypto'] as Record<string, unknown>, (utilModule as { types?: Record<string, unknown> }).types);
  completeStream2(builtins['stream'] as Record<string, unknown>, setDefaultHighWaterMark);
  completeTls(builtins['tls'] as Record<string, unknown>);
  completePath(pathModule as unknown as Record<string, unknown>);
  completeUrl(builtins['url'] as Record<string, unknown>);
  completeQuerystring(builtins['querystring'] as Record<string, unknown>, {
    from: (data: unknown) => (bufferModule as unknown as { Buffer: { from(d: unknown): unknown } }).Buffer.from(data),
  });
  {
    type B = { from(d: unknown, o?: number, l?: number): Uint8Array; alloc(n: number): never; isBuffer(v: unknown): boolean };
    const BufferCtor = (bufferModule as unknown as { Buffer: B }).Buffer;
    completeEvents(builtins['events'] as Record<string, unknown>, (builtins['async_hooks'] as { AsyncResource?: never }).AsyncResource);
    completeHttp2(builtins['http2'] as Record<string, unknown>, BufferCtor);
    const streamM = builtins['stream'] as Record<string, unknown>;
    if (streamM._uint8ArrayToBuffer === undefined) {
      streamM._uint8ArrayToBuffer = (chunk: Uint8Array) => BufferCtor.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    }
    const urlM = builtins['url'] as Record<string, unknown>;
    const toPath = urlM.fileURLToPath as ((u: unknown, o?: unknown) => string) | undefined;
    if (urlM.fileURLToPathBuffer === undefined && typeof toPath === 'function') {
      urlM.fileURLToPathBuffer = (u: unknown, options?: unknown) => BufferCtor.from(toPath(u, options));
    }
  }

  // `x.promises` is the same object as require('x/promises'), not a look-alike:
  // the …/promises getters above build their value once.
  for (const id of ['stream/promises']) {
    const d = Object.getOwnPropertyDescriptor(builtins, id);
    if (!d?.get) continue;
    let value: unknown;
    let built = false;
    Object.defineProperty(builtins, id, {
      enumerable: true, configurable: true,
      get() { if (!built) { value = d.get!.call(builtins); built = true; } return value; },
    });
  }
  Object.defineProperty(streamMod, 'promises', { enumerable: true, configurable: true, get: () => builtins['stream/promises'] });
  (builtins['timers'] as Record<string, unknown>).promises = builtins['timers/promises'];

  // `module` built-in. createRequire is the load-bearing piece — Vite,
  // TypeScript, ESBuild, and any ESM-in-CJS shim calls it to get a
  // require() bound to a given URL. We return the runtime's own require
  // since it can already resolve paths via the kernel RPC.
  const moduleStatics = {
    builtinModules: [...Object.keys(builtins), 'module'],
    createRequire: (filenameOrUrl: string | URL) => {
      // Derive a stable fromDir from the caller's URL/path so subsequent
      // relative + node_modules lookups resolve correctly. Previously we
      // called globalThis.require which was undefined, and every
      // createRequire-returned function threw "Cannot find module".
      let fromDir = runtime.getCwd();
      let asStr = typeof filenameOrUrl === 'string' ? filenameOrUrl : filenameOrUrl?.href ?? '';
      if (asStr.startsWith('file://')) {
        try { asStr = new URL(asStr).pathname; } catch { /* keep original */ }
      } else if (/^[a-z][a-z0-9+.-]*:/.test(asStr)) {
        // Non-file URL scheme (http/https/blob/data) — bundled guest
        // code sometimes computes `new URL('index.cjs', document.baseURI)`
        // when it can't see Node's __filename (e.g. @vitejs/plugin-vue's
        // CJS shim). The URL string is meaningless as a filesystem path
        // and would make the resolver walk a non-existent parent chain.
        // Use the runtime's CWD as a sane default — vue's `node_modules`
        // hoist hangs off there in any sane install.
        asStr = '';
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
      const resolveFn = ((specifier: string) => {
        if (!rt.rpc?.nodeResolve) {
          throw new Error(`Cannot find module '${specifier}' (resolver unavailable)`);
        }
        // Bare-subpath override: mirror the path used by runtime.require.
        // Without this, plugin-vue's `_require.resolve('vue/compiler-sfc')`
        // bypassed the exports walker entirely and bounced off the Rust
        // resolver's CJS pick — fatal for any plugin that uses
        // `require.resolve` to locate a subpath entry. See
        // builtins/resolve-exports.ts for the condition-walk order.
        const viaExports = resolveBareSubpathViaExports(
          specifier,
          fromDir,
          (p) => (rt.rpc as KernelRpc).fsReadFileUtf8(p),
        );
        if (viaExports) return viaExports;
        const res = rt.rpc.nodeResolve(specifier, fromDir);
        if (res.type === 'notFound' || !res.path) {
          throw new Error(`Cannot find module '${specifier}'`);
        }
        return res.path;
      }) as ((specifier: string) => string) & {
        paths?: (specifier: string) => string[] | null;
      };
      // Node's `require.resolve.paths(request)` returns the directory
      // walk Node would search (`<dir>/node_modules`, `<parent>/node_modules`,
      // …, plus global module paths), or null for core modules. Turbo's
      // bin script joins the result for error reporting; without this,
      // every turbo invocation hits "require.resolve.paths is not a
      // function". We return the directory walk from `fromDir`; core-module
      // detection short-circuits to null.
      resolveFn.paths = (specifier: string): string[] | null => {
        if (Object.prototype.hasOwnProperty.call(builtins, specifier)) return null;
        // Absolute / relative specs don't trigger a node_modules walk in
        // real Node either — empty array signals "no search paths".
        if (specifier.startsWith('/') || specifier.startsWith('./') || specifier.startsWith('../')) {
          return [];
        }
        const paths: string[] = [];
        let dir = fromDir || '/';
        // Normalize trailing slash to make the loop termination clean.
        while (dir && dir !== '/') {
          paths.push(`${dir}/node_modules`);
          const slash = dir.lastIndexOf('/');
          if (slash <= 0) break;
          dir = dir.slice(0, slash);
        }
        paths.push('/node_modules');
        return paths;
      };
      (req as typeof req & {
        resolve?: (s: string) => string;
        cache?: Record<string, unknown>;
        main?: unknown;
      }).resolve = resolveFn;
      // Live require.cache — cache-eviction tooling (Next.js
      // require-cache hot-reloader, Vite's bundled-config trick below)
      // must see and delete REAL registry entries through
      // createRequire()'d functions too; a dummy {} made every such
      // eviction a silent no-op.
      (req as typeof req & { cache: Record<string, unknown> }).cache =
        (rt as { requireCache?: Record<string, unknown> }).requireCache ?? {};
      // Node's createRequire returns require where `.main` is a Module-shaped
      // object describing the calling script. Packages introspect it (jiti
      // checks `require.main?.filename`, jest-resolve walks `require.main?.paths`).
      // We expose a minimal Module-like stub derived from the caller's fromDir
      // so those checks succeed; setting it to `undefined` made `require.main &&
      // require.main.x` short-circuit and a few packages crashed.
      (req as typeof req & { main: unknown }).main = {
        id: '.',
        filename: asStr || `${fromDir}/`,
        exports: {},
        paths: [`${fromDir}/node_modules`, '/node_modules'],
        loaded: true,
        parent: null,
        children: [],
      };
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
    isBuiltin: (name: string) => {
      const id = typeof name === 'string' && name.startsWith('node:') ? name.slice(5) : name;
      return id === 'module' || Object.prototype.hasOwnProperty.call(builtins, id);
    },
    register: () => { /* esm loaders not supported */ },
    // PG-2 L8g: `Module` constructor. jiti's runtime (loaded by nuxt
    // for nuxt.config.ts evaluation) does `new (require('module')).Module(id, parent)`
    // to bridge its own require chain. Without a real constructor here,
    // jiti throws `Module is not a constructor` and nuxt config loading
    // aborts before the dev server can listen. Real Node exposes
    // `Module` as the class behind `module.exports = function Module(id, parent) {...}`
    // — same shape, same lifecycle hooks.
    Module: (function () {
      class Module {
        public id: string;
        public filename: string | null;
        public parent: Module | null;
        public children: Module[];
        public loaded: boolean;
        public exports: unknown;
        declare public paths: string[];
        declare public path: string;
        constructor(id: string = '', parent: Module | null = null) {
          this.id = id;
          this.filename = id || null;
          this.parent = parent;
          this.children = [];
          this.loaded = false;
          this.exports = {};
          if (parent && Array.isArray(parent.children)) {
            parent.children.push(this);
          }
        }
        require(specifier: string): unknown {
          const rt = runtime as HandleTracker & {
            require?: (s: string, d: string) => unknown;
            getCwd?: () => string;
          };
          const fromDir = this.filename
            ? this.filename.slice(0, this.filename.lastIndexOf('/')) || '/'
            : (rt.getCwd?.() ?? '/');
          if (typeof rt.require !== 'function') {
            throw new Error('Module#require: runtime.require unavailable');
          }
          return rt.require(specifier, fromDir);
        }
        _compile(_content: string, _filename: string): void {
          // jiti / ts-node call this when injecting transformed source.
          // Our evalModule pipeline does this work upstream — guests that
          // call _compile manually get a no-op (their `this.exports`
          // remains the empty object set in the constructor). This is a
          // surface-completeness stub; if a guest depends on _compile's
          // actual semantics we'll surface that as a new layer.
          this.loaded = true;
        }
        load(filename: string): void {
          this.filename = filename;
          this.loaded = true;
        }
        // PG-2 L8h: jiti calls `Module._nodeModulePaths(directory)` as
        // a STATIC method to enumerate the node_modules walk for a
        // given directory. Node's private API used by every loader that
        // bypasses createRequire (jiti, ts-node, tsx, mock-require,
        // proxyquire). Returns the same list shape as Node's internal
        // helper: `<dir>/node_modules`, `<parent>/node_modules`, …, up
        // to `/node_modules`. Mirrors the logic in resolveFn.paths
        // above (used by require.resolve.paths).
        static _nodeModulePaths(from: string): string[] {
          if (!from || typeof from !== 'string') return ['/node_modules'];
          const paths: string[] = [];
          let dir = from;
          while (dir && dir !== '/') {
            // Skip if we're already inside a node_modules — Node's
            // _nodeModulePaths does the same to avoid recursive
            // node_modules/foo/node_modules/foo lookup loops.
            const tail = dir.slice(dir.lastIndexOf('/') + 1);
            if (tail !== 'node_modules') {
              paths.push(`${dir}/node_modules`);
            }
            const slash = dir.lastIndexOf('/');
            if (slash <= 0) break;
            dir = dir.slice(0, slash);
          }
          paths.push('/node_modules');
          return paths;
        }
        // _resolveFilename + _cache exposed as static helpers too — jiti
        // and ts-node both expect them on the Module class itself (not
        // just on `require('module')`). Mirror to the module-level
        // helpers below.
        static _cache: Record<string, unknown> = {};
        static _globalPaths: string[] = [];
        static globalPaths: string[] = [];
        static _resolveFilename(specifier: string, parent?: { filename?: string }): string {
          const rt = runtime as HandleTracker & {
            rpc?: { nodeResolve(s: string, d: string): { type: string; path?: string } };
            getCwd?: () => string;
          };
          const fromDir = parent?.filename
            ? parent.filename.slice(0, parent.filename.lastIndexOf('/')) || '/'
            : (rt.getCwd?.() ?? '/');
          if (!rt.rpc?.nodeResolve) {
            throw new Error(`Cannot find module '${specifier}' (resolver unavailable)`);
          }
          const res = rt.rpc.nodeResolve(specifier, fromDir);
          if (res.type === 'notFound' || !res.path) {
            throw new Error(`Cannot find module '${specifier}'`);
          }
          return res.path;
        }
      }
      return Module;
    })(),
    // Internals that module-hook tooling reaches into (Next.js, ts-node,
    // tsx, mock-require, proxyquire): Module.prototype.require is the class
    // method above; the statics follow.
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
    // Module._cache IS require.cache — cache-busting code deletes from
    // either and expects the other to see it.
    get _cache(): Record<string, unknown> {
      return (runtime as { requireCache?: Record<string, unknown> }).requireCache ?? {};
    },
    _extensions: { '.js': () => {}, '.json': () => {}, '.node': () => {}, '.cjs': () => {}, '.mjs': () => {} },
    /** Module._load(request, parent) — what require() calls. */
    _load: (request: string, parent?: { filename?: string | null } | null) => {
      const rt = runtime as HandleTracker & { require?: (s: string, d: string) => unknown; getCwd?: () => string };
      if (typeof rt.require !== 'function') throw new Error('Module._load: runtime.require unavailable');
      const from = parent?.filename ? parent.filename.slice(0, parent.filename.lastIndexOf('/')) || '/' : (rt.getCwd?.() ?? '/');
      return rt.require(request, from);
    },
    /** Module._resolveLookupPaths(request, parent) — null for a builtin, the search directories otherwise. */
    _resolveLookupPaths: (request: string, parent?: { filename?: string | null; paths?: string[] } | null): string[] | null => {
      const id = request.startsWith('node:') ? request.slice(5) : request;
      if (id === 'module' || Object.prototype.hasOwnProperty.call(builtins, id)) return null;
      if (request.startsWith('./') || request.startsWith('../') || request === '.' || request === '..') {
        return [parent?.filename ? parent.filename.slice(0, parent.filename.lastIndexOf('/')) || '/' : '.'];
      }
      return [...(parent?.paths ?? [])];
    },
    /** Module._findPath(request, paths) — the file `request` names under one of `paths`, or false. */
    _findPath: (request: string, paths: string[]): string | false => {
      const rt = runtime as { rpc?: { nodeResolve(s: string, d: string): { type: string; path?: string } } };
      if (!rt.rpc?.nodeResolve) return false;
      if (request.startsWith('/')) {
        const res = rt.rpc.nodeResolve(request, '/');
        return res.type === 'file' && res.path ? res.path : false;
      }
      for (const dir of paths ?? []) {
        const res = rt.rpc.nodeResolve(`${dir}/${request}`, '/');
        if (res.type === 'file' && res.path) return res.path;
      }
      return false;
    },
    _initPaths: () => {},
    wrapper: ['(function (exports, require, module, __filename, __dirname) { ', '\n});'],
    wrap: (script: string) => `(function (exports, require, module, __filename, __dirname) { ${script}\n});`,
    // The compile cache does not exist here, and says so: enableCompileCache
    // reports DISABLED, which is what Node reports when it is switched off.
    constants: { compileCacheStatus: { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2, DISABLED: 3 } },
    enableCompileCache: () => ({ status: 3 }),
    getCompileCacheDir: () => undefined,
    flushCompileCache: () => {},
    findSourceMap: () => undefined,
    // require('module').globalPaths must be an iterable array, not
    // undefined. app-root-path reads it at top level and does
    // `for (const p of globalPaths)` — without an array there it
    // throws "globalPaths is not iterable". Mirrored from the
    // Module class static. _globalPaths is the underscore-prefixed
    // alias older code paths (notably the bundled @vercel/* and
    // module-deps shims) reach for as a fallback.
    globalPaths: [] as string[],
    _globalPaths: [] as string[],
    // Module.findPnpApi — TypeScript / pnp-aware loaders probe this.
    findPnpApi: () => null,
    // Module.syncBuiltinESMExports — re-exports ESM bindings. No-op
    // because we don't track ESM bindings separately.
    syncBuiltinESMExports: () => {},
  };
  // require('module') IS the Module constructor in Node, with everything
  // above as statics — `const Module = require('module'); new Module(id)`
  // and `class X extends require('module')` are both in the wild
  // (require-relative, module-alias, older babel presets). It used to be a
  // plain object with the class tucked under `.Module`: "Module is not a
  // constructor".
  const ModuleClass = moduleStatics.Module as unknown as (new (id?: string, parent?: unknown) => object) & Record<string, unknown>;
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(moduleStatics))) {
    if (key === 'Module') continue;
    Object.defineProperty(ModuleClass, key, { ...descriptor, configurable: true });
  }
  ModuleClass.Module = ModuleClass;
  completeModule(ModuleClass, {
    existsSync: (path) => (builtins['fs'] as { existsSync(p: string): boolean }).existsSync(path),
    resolve: (spec, fromDir) => (ModuleClass.createRequire as (f: string) => { resolve(s: string): string })(`${fromDir === '/' ? '' : fromDir}/__wc_find_package_json.js`).resolve(spec),
  });
  // `module.paths` / `module.path` for every module object, computed from its
  // filename on first read rather than stored on each of them. Assigning
  // replaces the value for that module, as it would a plain property.
  const dirOfModule = (m: { filename?: string | null; id?: string }): string => {
    const file = m.filename || m.id || '';
    const slash = file.lastIndexOf('/');
    return slash > 0 ? file.slice(0, slash) : (slash === 0 ? '/' : '.');
  };
  const lazyOwn = (key: string, compute: (m: { filename?: string | null; id?: string }) => unknown): void => {
    Object.defineProperty(ModuleClass.prototype, key, {
      configurable: true,
      enumerable: false,
      // The first read fixes the value on the instance, so that
      // `module.paths.push(dir)` mutates the module's list and not a copy.
      get(this: { filename?: string | null; id?: string }) {
        if (this === ModuleClass.prototype) return undefined;
        const value = compute(this);
        Object.defineProperty(this, key, { value, writable: true, configurable: true, enumerable: true });
        return value;
      },
      set(this: object, value: unknown) { Object.defineProperty(this, key, { value, writable: true, configurable: true, enumerable: true }); },
    });
  };
  lazyOwn('paths', (m) => (ModuleClass._nodeModulePaths as (from: string) => string[])(dirOfModule(m)));
  lazyOwn('path', (m) => dirOfModule(m));
  builtins['module'] = ModuleClass;

  // node:wasi — Node's WASI module. The browser/worker doesn't ship
  // a native node:wasi, so we delegate to @tybys/wasm-util: the project's
  // copy when it has one (older napi-rs wasm32-wasi bindings pull it in
  // transitively — oxc-parser, @rspack/binding-wasm32-wasi, etc.), else
  // the one this package ships. Newer bindings (rolldown 1.5) bundle their
  // runtime and depend on nothing but `node:wasi`, so a project that lists
  // only vite 8 has no copy of its own.
  //
  // The browser variant of these bindings imports from
  // @napi-rs/wasm-runtime instead, which itself re-exports WASI
  // from @tybys/wasm-util — so the CJS path through node:wasi just
  // needs the same source.
  //
  // Without this shim, `parser.wasi.cjs` throws "Cannot find module
  // 'node:wasi'" the moment a consumer tries to load it (Nuxt's
  // dev pipeline goes through oxc-parser).
  builtins['wasi'] = new Proxy({} as Record<string, unknown>, {
    get(_, prop) {
      const rt = runtime as HandleTracker & {
        require?: (s: string, d: string) => unknown;
        getCwd?: () => string;
      };
      if (typeof rt.require !== 'function') {
        throw new Error(`node:wasi: runtime.require unavailable for ${String(prop)}`);
      }
      const cwd = rt.getCwd?.() ?? '/';
      let mod: Record<string, unknown> | undefined;
      try { mod = rt.require('@tybys/wasm-util', cwd) as Record<string, unknown>; }
      catch { /* not installed in this project */ }
      if (!mod) {
        try {
          const wr = rt.require('@napi-rs/wasm-runtime', cwd) as Record<string, unknown>;
          if (wr && (wr as { WASI?: unknown }).WASI) mod = wr;
        } catch { /* not installed */ }
      }
      if (!mod) mod = bundledWasmUtil as unknown as Record<string, unknown>;
      // Real Node serves { preopens } from the host filesystem; @tybys's WASI
      // serves them through a Node-style `fs` option and throws "filesystem
      // is disabled" without one. Hand it this runtime's fs, so wasm that
      // really reads files works: rolldown's resolver opens the entry
      // through WASI, and with preopens stripped every build failed with
      // UNRESOLVED_ENTRY. Only if that construction fails are the preopens
      // dropped, which is enough for parsers (oxc-parser, swc-wasm) that use
      // WASI just for clocks and env.
      if (prop === 'WASI' && typeof mod[prop as string] === 'function') {
        const RealWASI = mod[prop as string] as new (opts: Record<string, unknown>) => unknown;
        return function PatchedWASI(opts?: Record<string, unknown>) {
          const o = { ...(opts ?? {}) };
          if (o.preopens && o.fs === undefined) {
            try { return new RealWASI({ ...o, fs: builtins['fs'] }); } catch { /* fall through */ }
          }
          delete o.preopens;
          return new RealWASI(o);
        } as unknown;
      }
      return mod[prop as string];
    },
  });

  // node:sqlite — adapter wrapping sql.js with the DatabaseSync /
  // StatementSync classes Node 22's experimental built-in exposes.
  // For any guest that imports `node:sqlite` (for example an agent's
  // transcript store). The adapter requires `sql.js` as a peer
  // dep; without it, every `new DatabaseSync(path)` throws an
  // actionable error pointing at the install command.
  builtins['sqlite'] = createSqliteModule(
    ((spec: string) => {
      const rt = runtime as HandleTracker & {
        require?: (s: string, d: string) => unknown;
        getCwd?: () => string;
      };
      const cwd = rt.getCwd?.() ?? '/';
      if (typeof rt.require !== 'function') throw new Error(`require unavailable for ${spec}`);
      return rt.require(spec, cwd);
    }) as ((spec: string) => unknown) & { resolve?: (s: string) => string },
  );

  return builtins;
}


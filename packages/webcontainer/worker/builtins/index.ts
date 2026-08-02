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
import { createTlsModule } from './tls.js';
import { createWorkerThreadsModule } from './worker_threads.js';
import { createWsModule } from './ws.js';
import { createAssertModule } from './assert.js';
import { createDgramModule } from './dgram.js';
import { createAsyncHooksModule } from './async_hooks.js';
import { resolveBareSubpathViaExports } from './resolve-exports.js';
import {
  createHash, createHmac, randomBytes, randomFill, randomFillSync,
  randomInt, randomUUID, timingSafeEqual, pbkdf2, pbkdf2Sync,
} from './crypto.js';
import {
  createCipheriv, createDecipheriv, createPrivateKey, createPublicKey,
  sign as cryptoSign, verify as cryptoVerify,
} from './crypto-ciphers.js';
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
  const net = lazy(() => createNetModule(
    runtime,
    typeof (runtime as { getEnv?: () => Record<string, string> }).getEnv === 'function'
      ? (runtime as { getEnv: () => Record<string, string> }).getEnv()
      : {},
  ));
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
      // Legacy createCipher/createDecipher (no IV) — throw with a
      // helpful "use createCipheriv" pointer (closes SB#1179 'Operation
      // Unsupported in node crypto' for callers that catch and fall
      // back to the modern API).
      createCipher: cryptoCreateCipher,
      createDecipher: cryptoCreateDecipher,
      createPrivateKey, createPublicKey,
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
      scryptSync,
      scrypt: cryptoScrypt,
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
      /*
       * P14a instrument (WC_TRACE_MODULES=1). Nuxt HMR: setTimeout scheduled
       * from vite's watcher-flush context never fires (measured, P13b) while
       * timers scheduled moments earlier do. Guest modules receive THIS
       * setTimeout via the CJS wrapper params, so this is the layer where
       * schedule→fire pairs can be logged with the scheduling site attached —
       * both sides of the boundary in one readout, keyed by #id:
       *   [wc-tmr] SCHED #n ms=<delay> ctx=<first wc:// guest frame>
       *   [wc-tmr] FIRE  #n            (the callback actually ran)
       *   [wc-tmr] CLEAR #n            (cancelled — a cleared timer is NOT a
       *                                 dropped one, and conflating them is
       *                                 how P12's false finding happened)
       * A SCHED with neither FIRE nor CLEAR is a genuinely dropped timer, and
       * its ctx names who scheduled it.
       */
      let tmrSeq = 0;
      /*
       * Per-instance id (P16a). Timer readings in this investigation were never
       * necessarily from the instance running the dev server: the control's
       * setTimeout IS this builtin, yet logged no SCHED (tmrEnabled() false)
       * while 1884 SCHEDs arrived from somewhere. Minted once per
       * createBuiltins call and stamped on every line, so "which runtime owns
       * chokidar's timers" stops being an inference.
       */
      const tmrInst = (() => {
        const g = globalThis as { __wc_tmr_inst_seq?: number };
        g.__wc_tmr_inst_seq = (g.__wc_tmr_inst_seq ?? 0) + 1;
        return g.__wc_tmr_inst_seq;
      })();
      const tmrIds = new Map<unknown, number>();
      // One unconditional line per instance at first timer use: which
      // instance, and whether IT thinks tracing is on. Without this, an
      // instance that never traces is invisible in its own log.
      let tmrAnnounced = false;
      const tmrAnnounce = (on: boolean): void => {
        // Record into a GLOBAL MAP, not the ring: the first announce happens at
        // boot and the ring (6000, evict-oldest) had already discarded it by
        // drain time — the reading came back empty and said nothing. A map
        // survives regardless of volume, and updates so the LAST state per
        // instance is what the page sees.
        try {
          const g = globalThis as { __wc_tmr_instances?: Record<string, string> };
          (g.__wc_tmr_instances ??= {})[`i${tmrInst}`] =
            `enabled=${on} hasGlobal=${(globalThis as { __wc_tmr_on?: boolean }).__wc_tmr_on === true} calls=${tmrSeq}`;
        } catch { /* isolated */ }
        if (tmrAnnounced) return;
        tmrAnnounced = true;
      };
      /*
       * UNCONDITIONAL (P16a). Gating cost this investigation three wrong turns:
       * the flag read false in the very context under study, so a suppressed
       * SCHED line was repeatedly misread as "the timer was never scheduled".
       * The ring is in-memory and capped, so tracing always-on costs an array
       * push per timer — cheaper than another wrong conclusion.
       */
      const tmrEnabledGated = (): boolean => {
        // Runtime toggle first: nuxt schedules thousands of timers during
        // boot, and a per-SCHED stack capture would distort the very timing
        // being measured. The page flips `__wc_tmr_on` around the HMR window
        // so the trace covers exactly the interval in question.
        if ((globalThis as { __wc_tmr_on?: boolean }).__wc_tmr_on === true) { tmrAnnounce(true); return true; }
        const p0 = (globalThis as { process?: { env?: Record<string, string> } }).process;
        // Dedicated flag: WC_TRACE_MODULES also floods [wc-mod]/[wc-fsp] on
        // every module eval, which would distort a timing measurement.
        const on = p0?.env?.WC_TRACE_TIMERS === '1' || p0?.env?.WC_TRACE_MODULES === '1';
        tmrAnnounce(on);
        return on;
      };
      const tmrEnabled = (): boolean => { tmrEnabledGated(); return true; };
      const tmrTrace = (msg: string): void => {
        if (!tmrEnabled()) return;
        // Write through the wc-hmr-probe channel (VFS file + in-memory list):
        // stderr from a forked dev server is blind (P9c), and total:0 from the
        // stderr version of this trace re-measured exactly that. The probe
        // writer fails loudly, which is the property that made P13b land.
        const probe = (globalThis as { __wcRingProbe?: (m: string) => void }).__wcRingProbe;
        if (probe) { try { probe(`[wc-tmr] t=${Date.now()} ${msg}`); return; } catch { /* fall through */ } }
        const p0 = (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process;
        try { p0?.stderr?.write(`[wc-tmr] ${msg}\n`); } catch { /* isolated */ }
      };
      const tmrCtx = (): string => {
        const st = new Error().stack ?? '';
        const m = st.match(/wc:\/\/[^)\n]+/);
        return m ? m[0] : '(no-guest-frame)';
      };
      return {
        setTimeout: (fn: Function, ms?: number, ...args: unknown[]): unknown => {
          let wrapped: Wrapped;
          const id = tmrEnabled() ? ++tmrSeq : 0;
          const raw = globalThis.setTimeout(() => {
            // realm tag: FIRE lines demonstrably run; if their realm tag ever
            // differs from FLIS-PID's, the dead-continuation context is a
            // different realm. Same tag = one realm dropping its own queue,
            // i.e. termination mid-tick.
            if (id) tmrTrace(`FIRE  #${id} i${tmrInst} raw=${String(raw)}`);
            drop(wrapped);
            safeInvoke(fn, args);
          }, ms);
          wrapped = wrap(raw, false);
          // raw host id on every line: a CLEAR carrying the same raw as a
          // SCHED proves the wrapper cancelled that timer. Without it,
          // "scheduled, never fired" cannot be told from "cancelled by us".
          if (id) tmrTrace(`SCHED #${id} i${tmrInst} raw=${String(raw)} ms=${ms ?? 0} ctx=${tmrCtx()}`);
          if (id) tmrIds.set(wrapped, id);
          track(wrapped);
          return wrapped;
        },
        clearTimeout: (id: unknown) => {
          const n = tmrIds.get(id as object);
          if (n) { tmrTrace(`CLEAR #${n} i${tmrInst} raw=${String(unwrap(id))}`); tmrIds.delete(id as object); }
          else if (tmrEnabled()) tmrTrace(`CLEAR #? raw=${String(unwrap(id))} (untracked wrapper)`);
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
    perf_hooks: {
      performance: globalThis.performance, PerformanceObserver: class {},
    },
    async_hooks: createAsyncHooksModule(),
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
          self.__wcTextDecoder = new TextDecoder(normalize(encoding));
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
    isBuiltin: (name: string) => Object.prototype.hasOwnProperty.call(builtins, name),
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
        public paths: string[];
        constructor(id: string = '', parent: Module | null = null) {
          this.id = id;
          this.filename = id || null;
          this.parent = parent;
          this.children = [];
          this.loaded = false;
          this.exports = {};
          this.paths = [];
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

  // node:wasi — Node's WASI module. The browser/worker doesn't ship
  // a native node:wasi, so we delegate to @tybys/wasm-util when the
  // host project has it installed (every npm package that ships a
  // wasm32-wasi binding via napi-rs pulls it in transitively —
  // oxc-parser, @rspack/binding-wasm32-wasi, etc.).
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
      if (!mod) {
        throw new Error(
          `node:wasi.${String(prop)}: no WASI implementation found ` +
          `(neither @tybys/wasm-util nor @napi-rs/wasm-runtime installed). ` +
          `Add @tybys/wasm-util as a dep, or use the package's browser variant.`
        );
      }
      // Wrap WASI so callers passing { preopens } (which real Node
      // honors via fd_prestat_get; @tybys throws "filesystem is
      // disabled") get a working WASI instance. Parsers / language
      // tools (oxc-parser, swc-wasm) call WASI only for clock /
      // env imports — the preopens are vestigial from real-Node
      // copy-paste. Stripping them at the boundary unblocks the
      // module load.
      if (prop === 'WASI' && typeof mod[prop as string] === 'function') {
        const RealWASI = mod[prop as string] as new (opts: Record<string, unknown>) => unknown;
        return function PatchedWASI(opts?: Record<string, unknown>) {
          const o = { ...(opts ?? {}) };
          delete o.preopens;
          return new RealWASI(o);
        } as unknown;
      }
      return mod[prop as string];
    },
  });

  // node:sqlite — adapter wrapping sql.js with the DatabaseSync /
  // StatementSync classes Node 22's experimental built-in exposes.
  // Required by cc-wasm (transcript store) and any other guest that
  // imports `node:sqlite`. The adapter requires `sql.js` as a peer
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


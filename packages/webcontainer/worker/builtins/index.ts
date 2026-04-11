/** Registry of Node.js built-in module polyfills. */

import type { KernelRpc, HandleTracker } from '../node-runtime.js';
import pathModule from './path.js';
import eventsModule from './events.js';
import { EventEmitter } from './events.js';
import utilModule from './util.js';
import osModule from './os.js';
import { createFsModule } from './fs.js';
import {
  createHash,
  createHmac,
  randomBytes,
  randomFill,
  randomFillSync,
  randomInt,
  randomUUID,
  timingSafeEqual,
  pbkdf2,
  pbkdf2Sync,
} from './crypto.js';
import { createHttpModule } from './http.js';
import { createChildProcessModule } from './child_process.js';
import { createNetModule } from './net.js';
import { createStreamModule } from './stream.js';
import { createZlibModule } from './zlib.js';
import { createReadlineModule } from './readline.js';
import { createDnsModule } from './dns.js';

export function createBuiltins(rpc: KernelRpc, runtime: HandleTracker) {
  const fs = createFsModule(rpc, () => runtime.getCwd());
  const http = createHttpModule(runtime);
  const childProcess = createChildProcessModule(runtime);
  const net = createNetModule(runtime);
  const streamMod = createStreamModule();
  const zlib = createZlibModule(runtime);
  const readline = createReadlineModule();
  const dns = createDnsModule();

  const builtins: Record<string, unknown> = {
    path: pathModule,
    'path/posix': pathModule.posix,
    events: { EventEmitter, default: EventEmitter },
    util: utilModule,
    os: osModule,
    fs,
    'fs/promises': fs.promises,

    // Minimal stubs for commonly required built-ins
    buffer: {
      Buffer: {
        from: (data: unknown, encoding?: string) => {
          if (typeof data === 'string') {
            return new TextEncoder().encode(data);
          }
          if (data instanceof Uint8Array) return data;
          if (Array.isArray(data)) return new Uint8Array(data);
          return new Uint8Array(0);
        },
        alloc: (size: number) => new Uint8Array(size),
        isBuffer: (obj: unknown) => obj instanceof Uint8Array,
        concat: (list: Uint8Array[]) => {
          const total = list.reduce((a, b) => a + b.length, 0);
          const result = new Uint8Array(total);
          let offset = 0;
          for (const buf of list) { result.set(buf, offset); offset += buf.length; }
          return result;
        },
        byteLength: (str: string) => new TextEncoder().encode(str).length,
      },
    },

    stream: streamMod,
    'stream/promises': {
      pipeline: (...args: unknown[]) =>
        new Promise<void>((resolve, reject) => {
          streamMod.pipeline(...args, (err?: Error) => (err ? reject(err) : resolve()));
        }),
      finished: (stream: unknown) =>
        new Promise<void>((resolve, reject) => {
          streamMod.finished(stream as Parameters<typeof streamMod.finished>[0], (err) =>
            err ? reject(err) : resolve()
          );
        }),
    },

    url: {
      URL: globalThis.URL,
      URLSearchParams: globalThis.URLSearchParams,
      parse: (urlStr: string) => {
        try {
          const u = new URL(urlStr);
          return { protocol: u.protocol, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search, hash: u.hash, href: u.href };
        } catch { return { href: urlStr }; }
      },
      format: (obj: { protocol?: string; hostname?: string; port?: string; pathname?: string }) => {
        return `${obj.protocol || 'http:'}//${obj.hostname || 'localhost'}${obj.port ? ':' + obj.port : ''}${obj.pathname || '/'}`;
      },
      resolve: (from: string, to: string) => new URL(to, from).href,
    },

    querystring: {
      parse: (str: string) => Object.fromEntries(new URLSearchParams(str)),
      stringify: (obj: Record<string, string>) => new URLSearchParams(obj).toString(),
      encode: (obj: Record<string, string>) => new URLSearchParams(obj).toString(),
      decode: (str: string) => Object.fromEntries(new URLSearchParams(str)),
    },

    assert: createAssertModule(),

    http,
    https: http, // Share the same implementation; TLS isn't in scope
    net,
    zlib,
    readline,
    'readline/promises': readline,
    dns,
    'dns/promises': dns.promises,

    crypto: {
      createHash,
      createHmac,
      randomBytes,
      randomFill,
      randomFillSync,
      randomInt,
      randomUUID,
      timingSafeEqual,
      pbkdf2,
      pbkdf2Sync,
      // Re-export WebCrypto subtle for modern use cases
      subtle: (globalThis.crypto as Crypto | undefined)?.subtle,
      webcrypto: globalThis.crypto,
    },

    timers: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      setInterval: globalThis.setInterval.bind(globalThis),
      clearInterval: globalThis.clearInterval.bind(globalThis),
      setImmediate: (fn: Function) => setTimeout(fn, 0),
      clearImmediate: (id: number) => clearTimeout(id),
    },
    'timers/promises': {
      setTimeout: (ms: number) => new Promise((r) => setTimeout(r, ms)),
      setInterval: async function* (ms: number) { while (true) { await new Promise(r => setTimeout(r, ms)); yield; } },
      setImmediate: () => new Promise((r) => setTimeout(r, 0)),
    },

    child_process: childProcess,

    worker_threads: {
      isMainThread: true,
      parentPort: null,
      Worker: class {},
      workerData: null,
    },

    console: globalThis.console,
    process: null, // Set dynamically per execution context
    module: null as unknown, // Populated below after builtins is assigned

    string_decoder: {
      StringDecoder: class {
        private encoding: string;
        constructor(encoding = 'utf8') { this.encoding = encoding; }
        write(buf: Uint8Array) { return new TextDecoder(this.encoding).decode(buf); }
        end(buf?: Uint8Array) { return buf ? this.write(buf) : ''; }
      },
    },

    perf_hooks: {
      performance: globalThis.performance,
      PerformanceObserver: class {},
    },
  };

  builtins['module'] = { builtinModules: Object.keys(builtins) };

  return builtins;
}

function createAssertModule() {
  function assert(val: unknown, msg?: string) {
    if (!val) throw new Error(msg || 'Assertion failed');
  }
  assert.ok = assert;
  assert.equal = (a: unknown, b: unknown, msg?: string) => { if (a != b) throw new Error(msg || `${a} != ${b}`); };
  assert.strictEqual = (a: unknown, b: unknown, msg?: string) => { if (a !== b) throw new Error(msg || `${a} !== ${b}`); };
  assert.notEqual = (a: unknown, b: unknown, msg?: string) => { if (a == b) throw new Error(msg || `${a} == ${b}`); };
  assert.notStrictEqual = (a: unknown, b: unknown, msg?: string) => { if (a === b) throw new Error(msg || `${a} === ${b}`); };
  assert.deepEqual = (a: unknown, b: unknown, msg?: string) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error(msg || 'deepEqual failed'); };
  assert.deepStrictEqual = assert.deepEqual;
  assert.throws = (fn: Function, msg?: string | RegExp) => {
    try { fn(); } catch { return; }
    throw new Error(typeof msg === 'string' ? msg : 'Expected function to throw');
  };
  assert.doesNotThrow = (fn: Function) => { fn(); };
  assert.fail = (msg?: string) => { throw new Error(msg || 'Assert.fail'); };
  return assert;
}


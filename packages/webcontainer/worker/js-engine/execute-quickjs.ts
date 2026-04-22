/**
 * QuickJS-backed executeCode — drop-in replacement for the AST
 * transform path when WC_USE_QUICKJS=1.
 *
 * First landing supports `node -e <code>` style snippets:
 *   process.stdout.write / process.stderr.write
 *   process.exit(code)
 *   process.cwd() / process.argv / process.env
 *   console.log / error / warn
 *
 * No require/import graph yet — just enough for integration tests
 * that exercise the spawn → eval → output path. The module loader
 * for full npm packages lands once this integration is green.
 */

import type { KernelRpc } from '../node-runtime.js';
import type { ExecOptions, ExecResult } from '../node-runtime.js';
import { createBuiltins } from '../builtins/index.js';
import { GuestRuntime } from './guest-runtime.js';
import { installVfsRequire } from './vfs-require.js';

export async function executeCodeQuickJS(
  rpc: KernelRpc,
  code: string,
  options: ExecOptions,
): Promise<ExecResult> {
  const rt = await GuestRuntime.create();
  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  let exited = false;

  // Build the TS-side builtin layer with a minimal HandleTracker
  // stub. The QuickJS runtime doesn't use the same handle-refcount
  // model as NodeRuntime, so handles tracked here just no-op.
  const handleCount = { n: 0 };
  const tracker = {
    addHandle: () => { handleCount.n++; },
    removeHandle: () => { handleCount.n--; },
    getCwd: () => options.cwd,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const builtins = createBuiltins(rpc, tracker as any);
  const builtinRegistry = {
    get: (name: string) => builtins[name],
  };

  try {
    rt.setHostImport('__wcStdoutWrite', {
      invoke: ([data]) => {
        if (typeof data === 'string') {
          stdout += data;
          options.onStdout?.(data);
        }
        return true;
      },
    });
    rt.setHostImport('__wcStderrWrite', {
      invoke: ([data]) => {
        if (typeof data === 'string') {
          stderr += data;
          options.onStderr?.(data);
        }
        return true;
      },
    });
    rt.setHostImport('__wcExit', {
      invoke: ([code]) => {
        exitCode = typeof code === 'number' ? code : 0;
        exited = true;
        // Throw inside guest to unwind. The evalModule promise
        // catch below will see this as a rejection and treat as
        // clean-exit since `exited` is true.
        throw new Error('__wcExit');
      },
    });
    rt.setHostImport('__wcCwd', { invoke: () => options.cwd });
    rt.setHostImport('__wcArgv', { invoke: () => options.argv ?? ['node'] });
    rt.setHostImport('__wcEnv', { invoke: () => options.env ?? {} });

    // Install kernel-backed require() + module loader. Resolution
    // + source reads go through the real VFS via rpc, and
    // builtins (fs/http/etc) are served by the existing TS layer.
    installVfsRequire(rt,
      {
        nodeResolve: (spec, fromDir) => rpc.nodeResolve(spec, fromDir),
        fsReadFileUtf8: (path) => rpc.fsReadFileUtf8(path),
      },
      builtinRegistry,
      options.cwd,
    );

    // ESM static-import + dynamic-import() loader. The engine
    // calls resolve(base, spec) when it encounters an import;
    // we route through the kernel resolver. The load(name) hook
    // then reads the file. Guests can `import 'fs'` (served as
    // a synthetic builtin wrapper) or `import './foo.js'` / bare
    // package specifiers (served from the VFS).
    rt.setModuleLoader({
      resolve: (base, spec) => {
        const baseDir = base
          ? base.slice(0, base.lastIndexOf('/')) || options.cwd
          : options.cwd;
        const cleanSpec = spec.startsWith('node:') ? spec.slice(5) : spec;
        const res = rpc.nodeResolve(cleanSpec, baseDir);
        if (res.type === 'builtin') return `__wc_builtin:${cleanSpec}`;
        if (res.type === 'file' && res.path) return res.path;
        // Fallback — let the engine throw a resolve error.
        return spec;
      },
      load: (fullName) => {
        // Vite's bin/vite.js does `if (!import.meta.url.includes('node_modules'))`
        // at line 5. QuickJS doesn't auto-populate import.meta.url,
        // so the guest sees undefined.includes → TypeError. Patch at
        // load-time: prepend a line that sets it from the host-known
        // filename before the module's own code runs. We can't stomp
        // `import.meta` directly (it's an engine binding), but we
        // CAN intercept references to `import.meta.url` in the
        // source text. For reliability, rewrite the AST-safe form
        // `import.meta.url` → a file:// URL computed from fullName.
        // Uses a word-boundary regex; ESM parse stays valid because
        // `('file://' + path)` is a plain expression.
        const applyImportMetaShim = (src: string) => {
          const fileUrl = 'file://' + fullName.replace(/\\/g, '/');
          return src.replace(
            /\bimport\.meta\.url\b/g,
            JSON.stringify(fileUrl),
          );
        };
        // Some Node builtins are only ambient on globalThis in our
        // shim layer (performance, URL, TextEncoder, etc.). For
        // those, synthesize an ESM module that re-exports them
        // from the global — so `import { performance } from
        // 'node:perf_hooks'` picks up globalThis.performance.
        if (fullName === '__wc_builtin:perf_hooks') {
          return `
            export const performance = globalThis.performance;
            export default { performance };
            export class PerformanceObserver {}
          `;
        }
        if (fullName.startsWith('__wc_builtin:')) {
          // Synthesize an ESM module that re-exports every public
          // key of the host builtin. This covers both
          //   import fs from 'fs'
          //   import { readFileSync } from 'fs'
          // Names are extracted at load-time from the real host
          // module so we never lag the snapshot.
          const name = fullName.slice('__wc_builtin:'.length);
          const mod = builtinRegistry.get(name);
          const keys: string[] = [];
          if (mod && (typeof mod === 'object' || typeof mod === 'function')) {
            for (const k of Object.keys(mod)) {
              if (/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(k)) keys.push(k);
            }
          }
          const nameJson = JSON.stringify(name);
          const namedExports = keys
            .map((k) => `export const ${k} = _[${JSON.stringify(k)}];`)
            .join(' ');
          return `const _ = require(${nameJson}); export default _; ${namedExports}`;
        }
        try {
          return applyImportMetaShim(rpc.fsReadFileUtf8(fullName));
        } catch {
          return null;
        }
      },
    });

    // ---- Timers ------------------------------------------------
    // Host-managed timer ids so the guest can clear/cancel. Map
    // numeric guest-side id → host-side id returned by the
    // underlying setTimeout/setInterval. Guests always see
    // numeric ids even when the host returns an opaque token.
    const timers = new Map<number, ReturnType<typeof setTimeout>>();
    let nextTimerId = 1;

    rt.setHostImport('__wcSetTimeout', {
      invoke: ([cb, ms]) => {
        const id = nextTimerId++;
        const fn = cb as (() => void) | undefined;
        timers.set(id, setTimeout(() => {
          timers.delete(id);
          if (typeof fn === 'function') {
            try { fn(); } catch (e) {
              stderr += (e instanceof Error ? e.message : String(e)) + '\n';
            }
          }
        }, (ms as number) || 0));
        return id;
      },
    });
    rt.setHostImport('__wcSetInterval', {
      invoke: ([cb, ms]) => {
        const id = nextTimerId++;
        const fn = cb as (() => void) | undefined;
        timers.set(id, setInterval(() => {
          if (typeof fn === 'function') {
            try { fn(); } catch (e) {
              stderr += (e instanceof Error ? e.message : String(e)) + '\n';
            }
          }
        }, (ms as number) || 0));
        return id;
      },
    });
    rt.setHostImport('__wcClearTimer', {
      invoke: ([id]) => {
        const token = timers.get(id as number);
        if (token !== undefined) {
          clearTimeout(token as ReturnType<typeof setTimeout>);
          timers.delete(id as number);
        }
        return undefined;
      },
    });

    // ---- Web globals (URL/TextEncoder/etc. via eval of polyfills) -
    // Simpler than full host-bridge routing: ship the browser
    // implementations as guest-side JS. QuickJS doesn't have any
    // of these, so we install minimal spec-compliant versions.
    rt.eval(`
      // Node globals shims: 'global' aliases globalThis; 'performance'
      // is spec-global, performance.now() used widely
      globalThis.global = globalThis;
      globalThis.performance = globalThis.performance || {
        now: () => Date.now(),
        mark: () => {},
        measure: () => {},
        getEntries: () => [],
        getEntriesByName: () => [],
        getEntriesByType: () => [],
        clearMarks: () => {},
        clearMeasures: () => {},
      };
      globalThis.setTimeout = (cb, ms) => __host.__wcSetTimeout(cb, ms || 0);
      globalThis.setInterval = (cb, ms) => __host.__wcSetInterval(cb, ms || 0);
      globalThis.clearTimeout = (id) => __host.__wcClearTimer(id);
      globalThis.clearInterval = (id) => __host.__wcClearTimer(id);
      globalThis.setImmediate = (cb) => __host.__wcSetTimeout(cb, 0);
      globalThis.clearImmediate = (id) => __host.__wcClearTimer(id);
      globalThis.queueMicrotask = (cb) => Promise.resolve().then(cb);

      // crypto.getRandomValues — minimal Web Crypto surface. Any
      // deeper need (subtle) delegates through the host.
      globalThis.crypto = globalThis.crypto || {};
      globalThis.crypto.getRandomValues = (buf) => {
        for (let i = 0; i < buf.length; i++) {
          buf[i] = (Math.random() * 256) | 0;
        }
        return buf;
      };
      globalThis.crypto.randomUUID = () => {
        const b = new Uint8Array(16);
        for (let i = 0; i < 16; i++) b[i] = (Math.random() * 256) | 0;
        b[6] = (b[6] & 0x0f) | 0x40;
        b[8] = (b[8] & 0x3f) | 0x80;
        const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
        return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);
      };

      // AbortController / AbortSignal — used by fetch, many Node
      // async APIs. Minimal event-emitter-based impl.
      globalThis.AbortSignal = class AbortSignal {
        constructor() { this.aborted = false; this.reason = undefined; this._listeners = []; }
        addEventListener(type, cb) { if (type === 'abort') this._listeners.push(cb); }
        removeEventListener(type, cb) {
          if (type === 'abort') this._listeners = this._listeners.filter((l) => l !== cb);
        }
        dispatchEvent(ev) { for (const l of this._listeners) try { l(ev); } catch {} ; return true; }
        throwIfAborted() { if (this.aborted) throw this.reason ?? new Error('aborted'); }
      };
      globalThis.AbortController = class AbortController {
        constructor() { this.signal = new AbortSignal(); }
        abort(reason) {
          if (this.signal.aborted) return;
          this.signal.aborted = true;
          this.signal.reason = reason ?? new Error('aborted');
          for (const l of this.signal._listeners) { try { l({ type: 'abort' }); } catch {} }
        }
      };

      // URL / URLSearchParams — RFC 3986 basics. Not full spec
      // (no punycode, no IDNA); adequate for the ~95% of Node
      // use cases that just parse localhost / file / https URLs.
      globalThis.URLSearchParams = class URLSearchParams {
        constructor(init) {
          this._entries = [];
          if (typeof init === 'string') {
            const s = init.startsWith('?') ? init.slice(1) : init;
            for (const pair of s.split('&')) {
              if (!pair) continue;
              const i = pair.indexOf('=');
              const k = i === -1 ? pair : pair.slice(0, i);
              const v = i === -1 ? '' : pair.slice(i + 1);
              this._entries.push([decodeURIComponent(k.replace(/\\+/g, ' ')), decodeURIComponent(v.replace(/\\+/g, ' '))]);
            }
          } else if (init && typeof init === 'object') {
            if (Array.isArray(init)) {
              for (const [k, v] of init) this._entries.push([String(k), String(v)]);
            } else {
              for (const k of Object.keys(init)) this._entries.push([k, String(init[k])]);
            }
          }
        }
        append(k, v) { this._entries.push([String(k), String(v)]); }
        delete(k) { this._entries = this._entries.filter(([ek]) => ek !== k); }
        get(k) { const e = this._entries.find(([ek]) => ek === k); return e ? e[1] : null; }
        getAll(k) { return this._entries.filter(([ek]) => ek === k).map(([,v]) => v); }
        has(k) { return this._entries.some(([ek]) => ek === k); }
        set(k, v) {
          let found = false;
          this._entries = this._entries.filter(([ek]) => {
            if (ek !== k) return true;
            if (found) return false;
            found = true;
            return true;
          }).map(([ek, ev]) => ek === k ? [ek, String(v)] : [ek, ev]);
          if (!found) this._entries.push([String(k), String(v)]);
        }
        toString() {
          return this._entries
            .map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v))
            .join('&');
        }
        entries() { return this._entries[Symbol.iterator](); }
        keys() { return this._entries.map(([k]) => k)[Symbol.iterator](); }
        values() { return this._entries.map(([,v]) => v)[Symbol.iterator](); }
        [Symbol.iterator]() { return this.entries(); }
        forEach(cb) { for (const [k, v] of this._entries) cb(v, k, this); }
        get size() { return this._entries.length; }
      };

      globalThis.URL = class URL {
        constructor(input, base) {
          const parsed = URL._parse(input, base);
          this.href = parsed.href;
          this.protocol = parsed.protocol;
          this.username = parsed.username;
          this.password = parsed.password;
          this.host = parsed.host;
          this.hostname = parsed.hostname;
          this.port = parsed.port;
          this.pathname = parsed.pathname;
          this.search = parsed.search;
          this.hash = parsed.hash;
          this.origin = parsed.origin;
          this.searchParams = new URLSearchParams(this.search);
        }
        toString() { return this.href; }
        toJSON() { return this.href; }
        static _parse(input, base) {
          // Minimal parser — good enough for standard URLs we see
          // in npm packages. Not spec-perfect.
          let full = String(input);
          if (base && !/^[a-z][a-z0-9+.-]*:\\/\\//i.test(full)) {
            // Resolve relative to base.
            const b = URL._parse(base);
            if (full.startsWith('//')) {
              full = b.protocol + full;
            } else if (full.startsWith('/')) {
              full = b.protocol + '//' + b.host + full;
            } else {
              const dir = b.pathname.slice(0, b.pathname.lastIndexOf('/') + 1);
              full = b.protocol + '//' + b.host + dir + full;
            }
          }
          const m = full.match(/^([a-z][a-z0-9+.-]*:)\\/\\/(?:([^:@\\/]*)(?::([^@\\/]*))?@)?([^:\\/?#]+)(?::(\\d+))?([^?#]*)(\\?[^#]*)?(#.*)?$/i);
          if (!m) {
            // file:/// or no host
            const fm = full.match(/^([a-z][a-z0-9+.-]*:)([^?#]*)(\\?[^#]*)?(#.*)?$/i);
            if (!fm) throw new TypeError('Invalid URL: ' + full);
            const protocol = fm[1].toLowerCase();
            const pathname = fm[2] || '';
            const search = fm[3] || '';
            const hash = fm[4] || '';
            return {
              href: protocol + pathname + search + hash,
              protocol, username: '', password: '', host: '', hostname: '',
              port: '', pathname, search, hash, origin: 'null',
            };
          }
          const protocol = m[1].toLowerCase();
          const username = m[2] || '';
          const password = m[3] || '';
          const hostname = (m[4] || '').toLowerCase();
          const port = m[5] || '';
          const pathname = m[6] || '/';
          const search = m[7] || '';
          const hash = m[8] || '';
          const host = hostname + (port ? ':' + port : '');
          const origin = protocol + '//' + host;
          return {
            href: full, protocol, username, password, host, hostname, port,
            pathname, search, hash, origin,
          };
        }
      };

      // TextEncoder/Decoder — UTF-8 only, adequate for npm code.
      globalThis.TextEncoder = class {
        get encoding() { return 'utf-8'; }
        encode(input) {
          if (typeof input !== 'string') input = String(input ?? '');
          const out = [];
          for (let i = 0; i < input.length; i++) {
            let c = input.charCodeAt(i);
            if (c >= 0xd800 && c <= 0xdbff && i + 1 < input.length) {
              const c2 = input.charCodeAt(i + 1);
              if (c2 >= 0xdc00 && c2 <= 0xdfff) {
                c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
                i++;
              }
            }
            if (c < 0x80) out.push(c);
            else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
            else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
            else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
          }
          return new Uint8Array(out);
        }
      };
      globalThis.TextDecoder = class {
        constructor(enc) { this.encoding = (enc || 'utf-8').toLowerCase(); }
        decode(bytes) {
          if (!bytes) return '';
          const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer || bytes);
          let result = '';
          let i = 0;
          while (i < arr.length) {
            let c = arr[i++];
            if (c < 0x80) { result += String.fromCharCode(c); }
            else if (c < 0xc0) continue;
            else if (c < 0xe0) result += String.fromCharCode(((c & 0x1f) << 6) | (arr[i++] & 0x3f));
            else if (c < 0xf0) result += String.fromCharCode(((c & 0x0f) << 12) | ((arr[i++] & 0x3f) << 6) | (arr[i++] & 0x3f));
            else {
              const cp = ((c & 0x07) << 18) | ((arr[i++] & 0x3f) << 12) | ((arr[i++] & 0x3f) << 6) | (arr[i++] & 0x3f);
              const cc = cp - 0x10000;
              result += String.fromCharCode(0xd800 + (cc >> 10), 0xdc00 + (cc & 0x3ff));
            }
          }
          return result;
        }
      };
    `);

    // Guest globals shim. Installed BEFORE eval so module-top
    // references to process / console work.
    rt.eval(`
      globalThis.process = {
        get cwd() { return () => __host.__wcCwd(); },
        get argv() { return __host.__wcArgv(); },
        get env() { return __host.__wcEnv(); },
        get platform() { return 'linux'; },
        get version() { return 'v20.0.0'; },
        exit(code) { __host.__wcExit(code || 0); },
        stdout: {
          write(data) { return __host.__wcStdoutWrite(String(data)); },
        },
        stderr: {
          write(data) { return __host.__wcStderrWrite(String(data)); },
        },
      };
      // process.cwd is a method, not a getter — override above
      // gave a getter that returns a fn. Replace with the fn
      // directly so process.cwd() works.
      process.cwd = () => __host.__wcCwd();
      globalThis.process.nextTick = (cb, ...args) => Promise.resolve().then(() => cb(...args));
      globalThis.console = {
        log: (...args) => __host.__wcStdoutWrite(args.map(String).join(' ') + '\\n'),
        error: (...args) => __host.__wcStderrWrite(args.map(String).join(' ') + '\\n'),
        warn: (...args) => __host.__wcStderrWrite(args.map(String).join(' ') + '\\n'),
        info: (...args) => __host.__wcStdoutWrite(args.map(String).join(' ') + '\\n'),
        debug: (...args) => __host.__wcStderrWrite(args.map(String).join(' ') + '\\n'),
      };
    `);

    // Apply import.meta.url shim to the initial eval source too
    // (the module loader only sees subsequently-loaded files).
    const initialFilename = (options.argv && options.argv[1]) || '<eval>';
    const initialUrl = 'file://' + initialFilename.replace(/\\/g, '/');
    const shimmedCode = code.replace(
      /\bimport\.meta\.url\b/g,
      JSON.stringify(initialUrl),
    );
    await rt.evalModule(shimmedCode, initialFilename);
    // Post-module drain: keep yielding to the host loop while the
    // guest has pending work (timers active, microtasks in the
    // engine's job queue). Without this, modules that fire-and-
    // forget a floating import (vite/bin/vite.js does `start()`
    // without await) return from evalModule before the dynamic
    // import chain resolves, and the runtime tears down before
    // the dev server ever reaches `server.listen()`.
    const quiescenceMs = 30_000;
    const qStart = Date.now();
    while (!exited && Date.now() - qStart < quiescenceMs) {
      // If nothing's scheduled and no active timers, we're done.
      const hasJobs = rt.hasPendingJobs();
      if (!hasJobs && timers.size === 0) {
        // Give one more tick to catch any microtask-queuing
        // side-effect (setTimeout callback that enqueues more).
        await new Promise<void>((r) => setTimeout(r, 10));
        if (!rt.hasPendingJobs() && timers.size === 0) break;
      }
      if (hasJobs) await rt.drainJobsOnce();
      await new Promise<void>((r) => setTimeout(r, 10));
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // `__wcExit` throws are expected — user called process.exit.
    if (!exited && !msg.includes('__wcExit')) {
      stderr += msg + '\n';
      exitCode = 1;
      options.onStderr?.(msg + '\n');
    }
  } finally {
    rt.dispose();
  }

  return { exitCode, stdout, stderr };
}

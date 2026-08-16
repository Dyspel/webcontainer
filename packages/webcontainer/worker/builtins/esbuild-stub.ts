/**
 * Virtual `esbuild` module backed (where possible) by esbuild-wasm.
 *
 * Real esbuild ships a platform-specific native binary under
 * `@esbuild/<platform>-<arch>`. No such binary exists for a browser-hosted
 * WebContainer kernel, so `require('esbuild')` would throw at load time.
 *
 * This module stands in for the esbuild package. It:
 *   - Exposes the full esbuild surface so modules can destructure every
 *     known field without TypeError.
 *   - Lazily loads esbuild-wasm when `transform` / `build` / `context` /
 *     `formatMessages` are actually called — Vite's dev-server boot path
 *     imports esbuild eagerly but doesn't always need to transform code
 *     synchronously, so lazy init keeps the import cheap.
 *   - Falls back to a pass-through transform when esbuild-wasm isn't
 *     reachable. The pass-through returns the input unchanged, matching
 *     esbuild's `loader: 'default'` behavior for plain JS.
 *
 * transformSync / buildSync throw with ERR_WEBCONTAINER_NO_SYNC_ESBUILD
 * because esbuild-wasm's browser mode can't do sync (no SharedArrayBuffer
 * available on our `none` isolation path). Callers that need sync must
 * catch and use the async variant.
 */

// Future: route real transforms through esbuild-wasm's browser-mode
// (`useWorker: false`). The Node-mode entry (main.js) spawns a child
// `node wasm_exec_node.js esbuild.wasm` which our child_process cannot
// satisfy, so calling it produces "spawn node ENOENT" errors. Until
// we wire browser-mode, everything falls through to passthrough below.

/**
 * Scan an esbuild-bundled CJS file for every named export the
 * original CJS source declared. Covers the common static patterns:
 *   - `exports.NAME = …`
 *   - `module.exports.NAME = …`
 *   - `Object.defineProperty(exports, "NAME", …)`
 *   - `Object.defineProperty(module.exports, "NAME", …)`
 *
 * When esbuild wraps multi-file CJS re-exports (tslib's
 * `__exportStar`) into a single bundle, the named-export writes
 * from the TRANSITIVE files show up at the bundle level too —
 * so scanning the bundled text catches names ethers re-exports
 * from `./ethers.js` without us having to walk the require graph
 * ourselves.
 */
/**
 * Run cjs-module-lexer on bundled source. The library statically
 * resolves the common re-export patterns that bare regex can't see
 * (Object.keys(X).forEach loops, `_exportNames` tables, etc.).
 *
 * Static import so Vite (when it serves this stub to the host
 * frontend) rewrites the bare specifier to a real URL. A dynamic
 * `import('cjs-module-lexer')` inside a file served from @fs does
 * NOT get rewritten, which is how we ended up with "Failed to
 * resolve module specifier" at runtime and the lexer silently
 * unavailable. The module is ~64KB so the extra cold-start cost
 * is negligible.
 */
import * as _cjsModuleLexer from 'cjs-module-lexer';
import { resolveBareSubpathViaExports } from './resolve-exports.js';
const ensureCjsLexer = (): Promise<void> => {
  const g = globalThis as {
    __wc_cjs_lexer_init?: Promise<void>;
    __wc_cjs_lexer?: unknown;
    __wc_cjs_lexer_error?: string;
  };
  if (g.__wc_cjs_lexer_init) return g.__wc_cjs_lexer_init;
  g.__wc_cjs_lexer_init = (async () => {
    const mod = _cjsModuleLexer as unknown as {
      init?: () => Promise<void>;
      parse?: (src: string) => { exports: string[]; reexports: string[] };
    };
    if (mod.init) {
      // cjs-module-lexer ships a base64-embedded WASM blob and
      // prefers `Buffer.from(b64, "base64")` when Buffer is
      // globally defined, falling back to atob only otherwise.
      // The webcontainer installs a Buffer polyfill (inside the
      // guest runtime) that does NOT decode base64 correctly —
      // WebAssembly.compile then rejects with "expected magic word
      // 00 61 73 6d". Shadowing forces the atob path.
      //
      // BUT: we must NOT shadow when Buffer is the real Node global
      // (which decodes base64 fine). The eager init at module-load
      // runs before any guest spawn, so on Node hosts the global is
      // genuine Node Buffer and the shadow is both pointless AND
      // breaks downstream `require('ws')` on Node 18 (ws calls
      // `Buffer.alloc(0)` at module-init, sees undefined, throws).
      // Detect the polyfill by its missing `.poolSize` static —
      // the userland `buffer` shim doesn't define it.
      const gAny = globalThis as unknown as { Buffer?: { poolSize?: number } };
      const realNodeBuffer =
        typeof gAny.Buffer === 'function' &&
        typeof (gAny.Buffer as { poolSize?: number }).poolSize === 'number';
      if (realNodeBuffer) {
        await mod.init();
      } else {
        const savedBuffer = gAny.Buffer;
        try {
          gAny.Buffer = undefined;
          await mod.init();
        } finally {
          if (savedBuffer !== undefined) gAny.Buffer = savedBuffer;
        }
      }
    }
    if (typeof mod.parse !== 'function') {
      throw new Error('cjs-module-lexer import missing .parse');
    }
    g.__wc_cjs_lexer = { parse: mod.parse };
  })().catch((err) => {
    // Record reason so `__wc_cjs_lexer_error` on globalThis tells
    // us why the harvester is empty — the previous swallow-and-go
    // pattern left us guessing across the SW + iframe + main
    // boundary.
    g.__wc_cjs_lexer_error = String(err?.stack || err?.message || err);
  });
  return g.__wc_cjs_lexer_init;
};
// Fire init eagerly so most callers see a ready lexer.
ensureCjsLexer();

function cjsLexerNames(bundled: string): string[] {
  const cached = (globalThis as { __wc_cjs_lexer?: { parse: (src: string) => { exports: string[]; reexports: string[] } } }).__wc_cjs_lexer;
  if (!cached) return [];
  const body = extractBundleCjsBody(bundled);
  if (!body) return [];
  try {
    const { exports: e, reexports: re } = cached.parse(body);
    const out = new Set<string>([...e, ...re]);
    out.delete('default');
    out.delete('__esModule');
    return Array.from(out).filter((n) => /^[A-Za-z_$][\w$]*$/.test(n));
  } catch {
    return [];
  }
}

/**
 * Extract the JavaScript body of the entry __commonJS wrapper so
 * we can hand it to cjs-module-lexer as if it were the raw CJS
 * source. esbuild emits:
 *   var require_X = __commonJS({ "wc-vfs:/path": (exports, module) => {
 *       // real CJS code
 *   } });
 * followed by `export default require_X()`.
 * We find the require_X matching the export default, then extract
 * its body.
 */
function extractBundleCjsBody(bundled: string): string | null {
  // Two tail shapes from esbuild when bundling a CJS package for
  // ESM output:
  //   A) `export default require_X()` — plain CJS default.
  //   B) `export default __toESM(require_X())` — esbuild's interop
  //      wrapper used when the package ships chunked __commonJS
  //      modules and needs to present an ESM namespace shape.
  // Either way, we just need the `require_X` name so we can locate
  // and extract the matching __commonJS wrapper body.
  const m = bundled.match(/export default (?:__toESM\s*\(\s*)?require_([A-Za-z_$][\w$]*)/);
  if (!m) return null;
  return extractCommonJsBodyByName(bundled, m[1]);
}

/**
 * Same shape as extractBundleCjsBody but targets a specific
 * `require_NAME` wrapper. Used to harvest names from each source
 * of a `__reExport(dst, __toESM(require_X()))` call when the
 * bundle doesn't have a single `export default require_X` tail —
 * e.g. react-router-dom's index.mjs which re-exports through
 * multiple CJS subpackages (react-router + react-router/dom).
 */
function extractCommonJsBodyByName(bundled: string, name: string): string | null {
  const startMarker = `var require_${name} = __commonJS(`;
  const start = bundled.indexOf(startMarker);
  if (start === -1) return null;
  // Find the matching closing `)` for __commonJS(…). Use a quick
  // paren-depth scan so commas inside nested calls don't confuse
  // us.
  let depth = 0;
  let i = start + startMarker.length;
  let bodyStart = -1;
  let bodyEnd = -1;
  while (i < bundled.length) {
    const ch = bundled[i];
    if (ch === '(') { depth++; }
    else if (ch === ')') {
      if (depth === 0) { break; }
      depth--;
    } else if (ch === '{' && depth === 0 && bodyStart === -1) {
      bodyStart = i + 1;
    }
    i++;
  }
  // Walk backward from i (the closing `)`) to find the matching `}`.
  for (let j = i - 1; j > (bodyStart ?? -1); j--) {
    if (bundled[j] === '}') { bodyEnd = j; break; }
  }
  if (bodyStart === -1 || bodyEnd === -1 || bodyEnd <= bodyStart) return null;
  return bundled.slice(bodyStart, bodyEnd);
}

/**
 * Collect every name the bundled file already exports at top level
 * (so we don't emit duplicate `export const X` statements that
 * would cause "Identifier has already been declared" at parse).
 * Catches:
 *   - `export const X`, `export var X`, `export let X`, `export function X`, `export class X`
 *   - `export { X, Y as Z, … }`
 */
function collectExistingExports(src: string): Set<string> {
  const out = new Set<string>();
  for (const m of src.matchAll(/(?:^|\n)export\s+(?:const|var|let|function\*?|class)\s+([A-Za-z_$][\w$]*)/g)) {
    out.add(m[1]);
  }
  for (const m of src.matchAll(/(?:^|\n)export\s*\{([^}]+)\}/g)) {
    for (const part of m[1].split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const asMatch = trimmed.match(/\bas\s+([A-Za-z_$][\w$]*)/);
      if (asMatch) {
        out.add(asMatch[1]);
      } else {
        out.add(trimmed.replace(/\s.*/, ''));
      }
    }
  }
  return out;
}

function harvestCjsNames(bundled: string): string[] {
  const names = new Set<string>();
  // exports.NAME = …
  for (const m of bundled.matchAll(/(?:^|[\s;{,])(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) {
    names.add(m[1]);
  }
  // exports["NAME"] = …  (bracket notation, happens in transpiled output)
  for (const m of bundled.matchAll(/(?:^|[\s;{,])(?:module\.)?exports\[\s*["']([^"']+)["']\s*\]\s*=/g)) {
    names.add(m[1]);
  }
  // Object.defineProperty(exports, "NAME", …)
  for (const m of bundled.matchAll(/Object\.defineProperty\(\s*(?:module\.)?exports\s*,\s*["']([^"']+)["']/g)) {
    names.add(m[1]);
  }
  // Rollup / Babel emit helper calls like _exportNames = { Link: true, … }
  // followed by a loop that copies each key onto exports. Pick up
  // those static name tables directly.
  for (const m of bundled.matchAll(/\b_?exportNames\s*=\s*\{([^}]+)\}/g)) {
    for (const k of m[1].matchAll(/\b([A-Za-z_$][\w$]*)\s*:\s*(?:!?0|true|false)/g)) {
      names.add(k[1]);
    }
  }
  // Skip names that aren't valid JS identifiers — the CJS side
  // can carry them, but `export const X =` requires a real ident.
  const out: string[] = [];
  for (const n of names) {
    if (/^[A-Za-z_$][\w$]*$/.test(n) && n !== 'default' && n !== '__esModule') {
      out.push(n);
    }
  }
  return out;
}

/**
 * Find the last `require_NAME` esbuild emitted — that's the entry
 * CJS wrapper whose return value becomes the bundle's default
 * export. Matches the `__commonJS` pattern esbuild uses when
 * bundling CJS at ESM format.
 */
function extractEntryRequireName(bundled: string): string {
  const m = bundled.match(/export default (?:__toESM\s*\(\s*)?require_([A-Za-z_$][\w$]*)/);
  return m ? m[1] : '';
}

function sanitizeIdent(name: string): string {
  // JS reserved words that would make `export const <word>` illegal.
  const reserved = new Set(['default', 'class', 'const', 'let', 'var', 'function',
    'return', 'if', 'else', 'import', 'export', 'new', 'this']);
  return reserved.has(name) ? `_${name}` : name;
}

/**
 * Apply esbuild's `define` substitution to source text.
 *
 * P26b: the passthrough returned input VERBATIM, silently dropping every
 * substitution vite asked for. Vite implements its `define:` config through
 * esbuild.transform, so nuxt's built chunks kept bare `__NUXT_ASYNC_CONTEXT__`
 * / `__NUXT_VERSION__` and the server 500'd every SSR request on a
 * ReferenceError — while the same fixture under real Node has zero bare
 * defines. A pass-through that silently drops a requested substitution is
 * worse than one that refuses: the output looks fine and fails at runtime.
 *
 * Identifier-boundary matching only. Real esbuild is AST-aware (it also
 * handles dotted keys like `process.env.NODE_ENV`); this covers the bare
 * identifier case that build-time defines overwhelmingly use, and the
 * boundary guard keeps `__NUXT_DATA__X` and `Y__NUXT_DATA__` intact — nuxt's
 * renderer output contains `__NUXT_DATA__` as a real script-tag id.
 */
function applyDefines(input: string, define: unknown): string {
  if (!define || typeof define !== 'object') return input;
  let out = input;
  for (const [key, value] of Object.entries(define as Record<string, unknown>)) {
    // Dotted keys need member-expression rewriting, which this text pass
    // cannot do safely — skip rather than corrupt.
    if (!/^[A-Za-z_$][\w$]*$/.test(key)) continue;
    const re = new RegExp(`(^|[^\\w$.])${key.replace(/[$]/g, '\\$&')}(?![\\w$])`, 'g');
    out = out.replace(re, (_m, pre: string) => `${pre}${String(value)}`);
  }
  return out;
}

function passthroughTransform(input: string, define?: unknown): { code: string; map: string; warnings: unknown[] } {
  // Pass-through transform: esbuild is commonly used for .ts/.jsx →
  // .js, but a lot of Vite's internal calls transform already-JS sources
  // (e.g. to inject HMR shims). For those, returning the input verbatim
  // is correct. For real TS/JSX, callers will see raw syntax — acceptable
  // fallback while esbuild-wasm is loading or when it's unavailable.
  // The source map has to be a valid (if identity) mapping — Vite's
  // plugin pipeline feeds it to @jridgewell/trace-mapping via
  // @ampproject/remapping, which throws "invalid source map:" on
  // an empty `sources: []`. Emit at least one source and empty
  // mappings so the walker has a degenerate-but-valid map.
  const map = JSON.stringify({
    version: 3,
    sources: ['<anonymous>'],
    sourcesContent: [input],
    names: [],
    mappings: '',
  });
  return { code: applyDefines(input, define), map, warnings: [] };
}

/**
 * Build an `inputs` record that tolerates lookups for keys we never
 * pre-populated. Vite's dep optimizer walks
 * `metafile.outputs[*].inputs` to discover input paths, then reads
 * `metafile.inputs[path].imports` — and if our stub only seeded the
 * user-provided entryPoints (but Vite probed paths we didn't know
 * about), `.imports` on undefined blows up and surfaces as an
 * unhandled rejection after the ready banner. Proxy return a
 * sensible default for any missing key so the walk succeeds.
 */
function tolerantInputs(seed: Record<string, { bytes: number; imports: unknown[]; format?: string }>): Record<string, { bytes: number; imports: unknown[]; format?: string }> {
  return new Proxy(seed, {
    get(target, key) {
      if (typeof key !== 'string') return Reflect.get(target, key);
      if (key in target) return target[key];
      return { bytes: 0, imports: [], format: 'esm' };
    },
  });
}

/**
 * Same pattern for the `outputs` record. Vite's dep-optimizer
 * iterates `metafile.outputs` keys and reads `.imports` /
 * `.exports` / `.inputs` off each. Any key we didn't pre-populate
 * needs to hand back the full shape so the chain doesn't throw.
 */
function tolerantOutputs(seed: Record<string, {
  imports: unknown[];
  exports: unknown[];
  inputs: Record<string, { bytesInOutput: number }>;
  bytes: number;
  entryPoint?: string;
}>): Record<string, {
  imports: unknown[];
  exports: unknown[];
  inputs: Record<string, { bytesInOutput: number }>;
  bytes: number;
  entryPoint?: string;
}> {
  return new Proxy(seed, {
    get(target, key) {
      if (typeof key !== 'string') return Reflect.get(target, key);
      if (key in target) return target[key];
      return { imports: [], exports: [], inputs: {}, bytes: 0 };
    },
  });
}

/**
 * npm packages whose import trees don't survive the browser even
 * with empty node-builtin stubs. We replace them wholesale with a
 * minimal module that keeps the consumer's top-level code path
 * from throwing at load time.
 *
 * Include native-only packages (sharp, sqlite3, bcrypt, fsevents,
 * canvas) and Node-only network packages (ws) — any of these in a
 * consumer's transitive tree would otherwise crash the browser
 * bundle at init. The stubs in `nodeBuiltinStub` keep class-shape
 * consumers from blowing up at module-load time.
 */
const STUB_PACKAGES = new Set([
  'ws',
  'fsevents',
  'sharp',
  'canvas',
  'bcrypt',
  'sqlite3',
  'better-sqlite3',
  'pg-native',
  '@napi-rs/canvas',
]);

/**
 * Minimal runtime-shape stubs for node builtins. A bare
 * `module.exports = {}` trips up modules like `ws/lib/receiver.js`
 * which do `class X extends stream.Writable {}` at top level —
 * `Writable` is undefined, `extends undefined` throws. Providing
 * dummy classes / functions keeps module evaluation from crashing
 * even though the actual behavior only fails if someone tries to
 * *use* the APIs.
 */
function nodeBuiltinStub(name: string): string {
  const cleaned = name.replace(/^node:/, '');
  const stubs: Record<string, string> = {
    stream: 'class B {} class W extends B {} class R extends B {} class D extends B {} class T extends B {} class P extends B {} R.from = () => new R(); module.exports = { Readable: R, Writable: W, Duplex: D, Transform: T, PassThrough: P, finished: () => () => {}, pipeline: (...a) => { const cb = typeof a[a.length - 1] === "function" ? a[a.length - 1] : null; if (cb) cb(); return {}; } };',
    'stream/web': 'module.exports = { ReadableStream: globalThis.ReadableStream, WritableStream: globalThis.WritableStream, TransformStream: globalThis.TransformStream };',
    'stream/promises': 'module.exports = { finished: () => Promise.resolve(), pipeline: () => Promise.resolve() };',
    events: 'class EE { constructor(){ this._events = {}; } on(e,l){ (this._events[e] ||= []).push(l); return this; } once(e,l){ const w = (...a) => { this.off(e,w); l(...a); }; return this.on(e,w); } off(e,l){ if(this._events[e]) this._events[e] = this._events[e].filter(x=>x!==l); return this; } emit(e,...a){ const ls = this._events[e]; if(!ls) return false; for(const l of ls.slice()) l(...a); return true; } removeListener(e,l){ return this.off(e,l); } addListener(e,l){ return this.on(e,l); } setMaxListeners(){ return this; } removeAllListeners(e){ if(e) delete this._events[e]; else this._events = {}; return this; } listeners(e){ return (this._events[e] || []).slice(); } listenerCount(e){ return this._events[e]?.length || 0; } } module.exports = EE; module.exports.EventEmitter = EE; module.exports.default = EE;',
    buffer: 'const B = globalThis.Buffer; module.exports = { Buffer: B, default: B, kMaxLength: 2147483647, constants: { MAX_LENGTH: 2147483647, MAX_STRING_LENGTH: 536870888 } };',
    util: 'const iEE = (c,s) => { if (s) c.prototype = Object.create(s.prototype); }; module.exports = { inherits: iEE, promisify: (f) => (...a) => new Promise((res, rej) => { try { f(...a, (e, v) => e ? rej(e) : res(v)); } catch(e) { rej(e); } }), callbackify: (f) => (...a) => { const cb = a.pop(); Promise.resolve(f(...a)).then(v => cb(null, v), cb); }, inspect: (x) => { try { return JSON.stringify(x); } catch { return String(x); } }, format: (...a) => a.map(String).join(" "), deprecate: (f) => f, isArray: Array.isArray, isString: (x) => typeof x === "string", isNumber: (x) => typeof x === "number", isFunction: (x) => typeof x === "function", isObject: (x) => x && typeof x === "object", types: { isPromise: (x) => x && typeof x.then === "function", isArrayBuffer: (x) => x instanceof ArrayBuffer, isDate: (x) => x instanceof Date, isRegExp: (x) => x instanceof RegExp, isMap: (x) => x instanceof Map, isSet: (x) => x instanceof Set, isTypedArray: (x) => ArrayBuffer.isView(x) && !(x instanceof DataView) } };',
    'util/types': 'module.exports = { isPromise: (x) => x && typeof x.then === "function", isArrayBuffer: (x) => x instanceof ArrayBuffer, isDate: (x) => x instanceof Date, isRegExp: (x) => x instanceof RegExp, isMap: (x) => x instanceof Map, isSet: (x) => x instanceof Set, isTypedArray: (x) => ArrayBuffer.isView(x) && !(x instanceof DataView) };',
    path: 'const sep = "/"; function norm(p){return String(p).replace(/\\\\+/g,"/");} const impl = { sep, delimiter: ":", join: (...a) => a.filter(Boolean).map(norm).join(sep).replace(/\\/+/g, sep), resolve: (...a) => { let r = "/"; for (const s of a) { if (!s) continue; const n = norm(s); r = n.startsWith("/") ? n : r + sep + n; } return r.replace(/\\/+/g, sep); }, dirname: (p) => { p = norm(p); const i = p.lastIndexOf(sep); return i > 0 ? p.slice(0, i) : i === 0 ? "/" : "."; }, basename: (p, ext) => { p = norm(p); let b = p.slice(p.lastIndexOf(sep) + 1); if (ext && b.endsWith(ext)) b = b.slice(0, -ext.length); return b; }, extname: (p) => { p = norm(p); const i = p.lastIndexOf("."); const s = p.lastIndexOf(sep); return i > s ? p.slice(i) : ""; }, isAbsolute: (p) => norm(p).startsWith(sep), normalize: norm, relative: (from, to) => norm(to), parse: (p) => { p = norm(p); const i = p.lastIndexOf(sep); const d = i > 0 ? p.slice(0, i) : i === 0 ? "/" : ""; const base = p.slice(i + 1); const e = base.lastIndexOf("."); return { root: p.startsWith("/") ? "/" : "", dir: d, base, ext: e > 0 ? base.slice(e) : "", name: e > 0 ? base.slice(0, e) : base }; }, format: (p) => (p.dir ? p.dir + sep : "") + (p.base || ((p.name || "") + (p.ext || ""))) }; module.exports = { ...impl, posix: impl, win32: impl };',
    url: 'const U = globalThis.URL; const USP = globalThis.URLSearchParams; module.exports = { URL: U, URLSearchParams: USP, parse: (s) => { try { const u = new U(s); return { href: u.href, protocol: u.protocol, host: u.host, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search, hash: u.hash }; } catch { return { href: s }; } }, format: (u) => u.href || String(u), fileURLToPath: (u) => typeof u === "string" ? u.replace(/^file:\\/\\//, "") : u.pathname, pathToFileURL: (p) => new U("file://" + (String(p).startsWith("/") ? "" : "/") + String(p)) };',
    querystring: 'module.exports = (() => { const esc = (v) => encodeURIComponent(String(v)); const prim = (v) => (typeof v === "string" || typeof v === "number" || typeof v === "boolean") ? esc(v) : ""; const stringify = (o, sep, eq) => { sep = sep || "&"; eq = eq || "="; if (!o || typeof o !== "object") return ""; const parts = []; for (const k of Object.keys(o)) { const v = o[k], ek = esc(k); if (Array.isArray(v)) { for (const it of v) parts.push(ek + eq + prim(it)); } else parts.push(ek + eq + prim(v)); } return parts.join(sep); }; const parse = (s) => { const out = {}; if (typeof s !== "string" || !s.length) return out; for (const [k, v] of new URLSearchParams(s)) { if (out[k] === undefined) out[k] = v; else if (Array.isArray(out[k])) out[k].push(v); else out[k] = [out[k], v]; } return out; }; return { parse, stringify, encode: stringify, decode: parse, escape: esc, unescape: (s) => { try { return decodeURIComponent(s); } catch { return s; } } }; })();',
    os: 'module.exports = { platform: () => "browser", arch: () => "x64", type: () => "Browser", EOL: "\\n", homedir: () => "/", tmpdir: () => "/tmp", cpus: () => [], hostname: () => "browser", networkInterfaces: () => ({}), totalmem: () => 0, freemem: () => 0, uptime: () => 0, release: () => "", userInfo: () => ({ username: "browser", homedir: "/", uid: -1, gid: -1, shell: null }) };',
    assert: 'function A(v, m) { if (!v) throw new Error(m || "assert"); } A.strictEqual = (a, b, m) => { if (a !== b) throw new Error(m || "not strictly equal"); }; A.deepEqual = A.strictEqual; A.deepStrictEqual = A.strictEqual; A.ok = A; A.equal = A.strictEqual; A.notEqual = (a, b, m) => { if (a === b) throw new Error(m || "equal"); }; A.notStrictEqual = A.notEqual; A.fail = (m) => { throw new Error(m || "fail"); }; A.throws = (f, e, m) => { try { f(); } catch { return; } throw new Error(m || "did not throw"); }; A.doesNotThrow = (f) => { f(); }; A.rejects = async (p) => { try { await (typeof p === "function" ? p() : p); throw new Error("did not reject"); } catch {} }; module.exports = A;',
    crypto: 'const C = globalThis.crypto; function rb(n) { const o = new Uint8Array(n); if (C?.getRandomValues) C.getRandomValues(o); return o; } module.exports = { randomBytes: rb, randomFillSync: (buf) => { if (C?.getRandomValues) C.getRandomValues(buf); return buf; }, createHash: () => ({ update: function(){ return this; }, digest: () => "" }), createHmac: () => ({ update: function(){ return this; }, digest: () => "" }), randomUUID: () => C?.randomUUID?.() || "", subtle: C?.subtle, webcrypto: C, getRandomValues: (b) => C?.getRandomValues?.(b) ?? b };',
    zlib: 'module.exports = { createGzip: () => ({}), createGunzip: () => ({}), createDeflate: () => ({}), createInflate: () => ({}), gzip: (b, cb) => cb(null, b), gunzip: (b, cb) => cb(null, b), deflate: (b, cb) => cb(null, b), inflate: (b, cb) => cb(null, b), gzipSync: (b) => b, gunzipSync: (b) => b, deflateSync: (b) => b, inflateSync: (b) => b, constants: {} };',
    tty: 'module.exports = { isatty: () => false, ReadStream: class {}, WriteStream: class {} };',
    fs: 'module.exports = { existsSync: () => false, readFileSync: () => "", writeFileSync: () => {}, statSync: () => ({ isFile: () => false, isDirectory: () => false }), readdirSync: () => [], mkdirSync: () => {}, rmSync: () => {}, unlinkSync: () => {}, promises: { readFile: async () => "", writeFile: async () => {}, stat: async () => ({ isFile: () => false, isDirectory: () => false }), readdir: async () => [], mkdir: async () => {}, rm: async () => {}, unlink: async () => {} }, constants: {}, createReadStream: () => ({}), createWriteStream: () => ({}) };',
    'fs/promises': 'module.exports = { readFile: async () => "", writeFile: async () => {}, stat: async () => ({ isFile: () => false, isDirectory: () => false }), readdir: async () => [], mkdir: async () => {}, rm: async () => {}, unlink: async () => {}, access: async () => {} };',
    http: 'class A {} module.exports = { createServer: () => ({ listen: () => {}, close: () => {}, on: () => {} }), request: () => ({ on: () => {}, end: () => {}, write: () => {} }), get: () => ({}), Agent: A, STATUS_CODES: {}, METHODS: [], IncomingMessage: class {}, ServerResponse: class {} };',
    https: 'class A {} module.exports = { createServer: () => ({ listen: () => {}, close: () => {}, on: () => {} }), request: () => ({ on: () => {}, end: () => {}, write: () => {} }), get: () => ({}), Agent: A };',
    net: 'class S {} class Srv {} module.exports = { createServer: () => new Srv(), createConnection: () => new S(), connect: () => new S(), Socket: S, Server: Srv, isIP: () => 0, isIPv4: () => false, isIPv6: () => false };',
    tls: 'module.exports = { createServer: () => ({ listen: () => {}, close: () => {} }), connect: () => ({}), TLSSocket: class {} };',
    dns: 'module.exports = { lookup: (_h, cb) => cb(null, "127.0.0.1"), resolve: (_h, cb) => cb(null, []), resolve4: (_h, cb) => cb(null, []), promises: { lookup: async () => ({ address: "127.0.0.1", family: 4 }), resolve: async () => [], resolve4: async () => [] } };',
    child_process: 'module.exports = { spawn: () => ({ on: () => {}, stdout: { on: () => {} }, stderr: { on: () => {} }, kill: () => {} }), exec: (_c, cb) => cb?.(null, "", ""), execSync: () => Buffer.alloc(0), execFile: (_c, _a, cb) => cb?.(null, "", ""), fork: () => ({ on: () => {}, send: () => {}, kill: () => {} }) };',
    perf_hooks: 'module.exports = { performance: globalThis.performance || { now: () => Date.now() }, PerformanceObserver: class { observe(){} disconnect(){} } };',
    worker_threads: 'class W { constructor(){ this._l = {}; } on(e,l){ (this._l[e] ||= []).push(l); return this; } postMessage(){} terminate(){ return Promise.resolve(0); } } module.exports = { Worker: W, isMainThread: true, parentPort: null, workerData: null, threadId: 0, MessageChannel: globalThis.MessageChannel, MessagePort: globalThis.MessagePort };',
    cluster: 'module.exports = { isMaster: true, isPrimary: true, isWorker: false, fork: () => ({ on: () => {} }), workers: {}, on: () => {} };',
    dgram: 'module.exports = { createSocket: () => ({ bind: () => {}, send: () => {}, close: () => {}, on: () => {} }) };',
    readline: 'module.exports = { createInterface: () => ({ on: () => {}, close: () => {}, question: (_, cb) => cb?.("") }) };',
    string_decoder: 'function SD(e) { if (this === undefined || this === null || this === globalThis) return new SD(e); var l = (e || "utf-8").toLowerCase(); if (l === "binary") l = "latin1"; if (l === "ucs2" || l === "ucs-2" || l === "utf16le") l = "utf-16le"; this._dec = new TextDecoder(l); } SD.prototype.write = function(buf){ return buf == null ? "" : this._dec.decode(buf, { stream: true }); }; SD.prototype.end = function(buf){ return buf ? this._dec.decode(buf) : this._dec.decode(); }; module.exports = { StringDecoder: SD };',
    timers: 'module.exports = { setTimeout, clearTimeout, setInterval, clearInterval, setImmediate: (f,...a) => setTimeout(f, 0, ...a), clearImmediate: clearTimeout, promises: { setTimeout: (ms, v) => new Promise(r => setTimeout(() => r(v), ms)), setImmediate: (v) => Promise.resolve(v) } };',
    'timers/promises': 'module.exports = { setTimeout: (ms, v) => new Promise(r => setTimeout(() => r(v), ms)), setImmediate: (v) => Promise.resolve(v) };',
    async_hooks: 'class AL { constructor(){} run(_s, cb, ...a){ return cb(...a); } getStore(){} enterWith(){} exit(cb){ return cb(); } } module.exports = { AsyncLocalStorage: AL, createHook: () => ({ enable: () => {}, disable: () => {} }), executionAsyncId: () => 0, triggerAsyncId: () => 0 };',
    vm: 'module.exports = { runInThisContext: (src) => (0, eval)(src), runInNewContext: (src) => (0, eval)(src), Script: class { constructor(src){ this._src = src; } runInThisContext(){ return (0, eval)(this._src); } } };',
    process: 'module.exports = globalThis.process || { env: {}, argv: [], version: "", platform: "browser", browser: true, nextTick: (f, ...a) => Promise.resolve().then(() => f(...a)), cwd: () => "/", exit: () => {}, on: () => {}, emit: () => false };',
    constants: 'module.exports = {};',
    punycode: 'module.exports = { encode: (s) => s, decode: (s) => s, toASCII: (s) => s, toUnicode: (s) => s };',
    // `module.createRequire` MUST delegate to the runtime — otherwise
    // bundled guest code (e.g. @vitejs/plugin-vue's
    // `createRequire(import.meta.url)`) gets a no-op stub and its
    // `_require.resolve('vue/compiler-sfc', ...)` chain silently fails.
    // `globalThis.__wc_node_createRequire` is set up in
    // worker/node-runtime.ts when the runtime boots. The fallback throw
    // only fires if no runtime ever set it (host-side bundle).
    module: 'class M {} module.exports = { Module: M, createRequire: (url) => { const r = globalThis.__wc_node_createRequire; if (r) return r(url); return () => { throw new Error("require not available in browser"); }; }, builtinModules: [], _resolveFilename: (p) => p, _nodeModulePaths: () => [] };',
    v8: 'module.exports = { serialize: (v) => new Uint8Array(), deserialize: () => null };',
    inspector: 'module.exports = { open: () => {}, close: () => {}, url: () => null, Session: class { connect(){} disconnect(){} post(){} } };',
  };
  // The `ws` package, when stubbed, returns a minimal WebSocket
  // constructor that forwards to the browser's native global.
  // ethers' WebSocket provider calls `new WebSocket(url)` only
  // when the user explicitly instantiates it, so most apps never
  // hit this path.
  if (cleaned === 'ws') {
    return 'const G = globalThis; class WS { constructor(url) { if (G.WebSocket) return new G.WebSocket(url); } } module.exports = WS; module.exports.WebSocket = WS; module.exports.Server = class {}; module.exports.default = WS;';
  }
  // Generic native-addon/service-only stubs. `fsevents` (rollup's
  // watcher), `sharp`/`canvas`/`bcrypt` (native), `sqlite3`/`pg-native`
  // (native DB bindings): returning an empty object keeps `require()`
  // from throwing; anything that actually dereferences the native
  // surface will fail at call time, which is better than crashing at
  // import.
  if (STUB_PACKAGES.has(cleaned) && cleaned !== 'ws') {
    return 'module.exports = new Proxy({}, { get: () => () => {} });';
  }
  return stubs[cleaned] ?? 'module.exports = {};';
}

export interface VfsIO {
  /** Read a file's UTF-8 contents from the VFS. */
  read: (path: string) => string;
  /** Write UTF-8 contents to the VFS. */
  write?: (path: string, data: string) => void;
  /** Resolve a bare specifier against a dir using kernel node-resolve. */
  resolve?: (spec: string, fromDir: string) => { type: string; path?: string };
  /** Create a directory (recursive). */
  mkdir?: (path: string) => void;
}

/**
 * Build the virtual esbuild module. Pass a VFS IO bundle so build()
 * can actually BUNDLE deps with esbuild-wasm: we wire an `onResolve` /
 * `onLoad` plugin that uses the kernel's node-resolve + VFS reads,
 * and when the caller passes `write: true` we persist the output
 * files to the VFS. Without this Vite's dep-optimizer thinks it
 * pre-bundled `.vite/deps/react_jsx-dev-runtime.js` etc. but those
 * files never exist on disk and the iframe's `<script>` imports all
 * 404.
 */
export function createEsbuildModule(io?: VfsIO | ((p: string) => string), runtimeEnv?: Record<string, string>): Record<string, unknown> {
  // Back-compat: the old signature was a bare reader function.
  const vfs: VfsIO = typeof io === 'function'
    ? { read: io }
    : (io ?? { read: () => { throw new Error('no VFS reader'); } });
  const readFromVfs = vfs.read;
  // ─────────────────────────────────────────────────────────────────
  // Phase 11 — content-addressed transform cache.
  //
  // esbuild-wasm's `transform()` is async (browser mode can't sync
  // without SAB+COOP/COEP). The kernel's `require()` chain is sync.
  // To bridge: callers pre-warm the cache async (during import-graph
  // walk or at module-resolution time), and the kernel's sync read
  // path looks up the transformed bytes by (source-hash, loader).
  //
  // Cold miss on sync lookup throws by design — silent passthrough
  // would let invalid TS/JSX reach V8 and the failure mode would
  // look like a kernel bug instead of a "you forgot to pre-warm"
  // bug. The error message names the file so it's actionable.
  //
  // The cache is reachable from any realm sharing this globalThis
  // (which is how node-runtime.ts consults it from the kernel's
  // require flow).
  // ─────────────────────────────────────────────────────────────────
  type CacheEntry = { code: string; map: string };
  type TransformLoader = 'ts' | 'tsx' | 'jsx';
  const transformCache = new Map<string, CacheEntry>();

  function cacheKey(source: string, loader: TransformLoader): string {
    // FNV-1a 32-bit. Cheap; only needs collision resistance against
    // accidental collisions inside a single container. Source-length
    // is included as a separator so distinct sources with the same
    // FNV are still distinguishable.
    let h = 0x811c9dc5 >>> 0;
    for (let i = 0; i < source.length; i++) {
      h ^= source.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return loader + ':' + source.length + ':' + h.toString(16);
  }

  function lookupTransform(source: string, loader: TransformLoader): CacheEntry | null {
    return transformCache.get(cacheKey(source, loader)) ?? null;
  }

  // Lazily-initialized esbuild-wasm handle. Browser mode is async
  // and needs the .wasm bytes up-front; we keep the first call's
  // initialization promise so subsequent transforms reuse it.
  interface WasmEsbuild {
    transform: (src: string, opts: unknown) => Promise<{ code: string; map: string; warnings: unknown[] }>;
    build: (opts: unknown) => Promise<{
      errors: unknown[];
      warnings: unknown[];
      outputFiles?: Array<{ path: string; text: string; contents: Uint8Array; hash: string }>;
      metafile?: { inputs: Record<string, unknown>; outputs: Record<string, unknown> };
    }>;
  }
  // Concurrency gates for the worker-mode service. With esbuild off
  // the main thread (worker:true), nothing serializes callers anymore:
  // the phase-11 prewalk can blast hundreds of concurrent transform()
  // calls, each pinning source+output buffers in the worker — boot
  // memory became BISTABLE (~150MB or ~2.5GB + renderer crash,
  // run-to-run). Bounded in-flight windows keep the worker's resident
  // set flat. Separate pools for transform and build so a build
  // awaiting transforms can never self-starve.
  /**
   * Keep the runtime alive while an esbuild job is in flight.
   *
   * MEASURED 2026-07-31: astro's build was reported as "esbuild build() never
   * returns". It returns — it was never given the chance. The wc-vfs plugin
   * trace shows 598 resolutions in progress (walking axobject-query's role
   * modules) at the moment the runtime called disposeBuiltins. esbuild jobs
   * incremented only `wasmInflightJobs`, a counter local to this module, and
   * registered nothing with the runtime, so `waitForExit` saw activeHandles=0,
   * waited out its 250ms grace and exited 0 mid-build.
   *
   * That is why the build reported success with no artifacts, and why four
   * hypotheses about a "hang" were all refuted: nothing was hung. Dynamic
   * imports and timers already register handles; a long esbuild job is exactly
   * the same kind of in-flight work and must too.
   */
  const withRuntimeHandle = <R,>(fn: () => Promise<R>): Promise<R> => {
    const rt = (globalThis as {
      __wc_current_runtime?: { addHandle?: (h: object) => void; removeHandle?: (h: object) => void };
    }).__wc_current_runtime;
    if (!rt?.addHandle || !rt.removeHandle) return fn();
    const h = { __kind: 'esbuild' };
    rt.addHandle(h);
    return fn().finally(() => { try { rt.removeHandle?.(h); } catch { /* isolated */ } });
  };

  const makeLimiter = (max: number, label = ''): (<R>(fn: () => Promise<R>, opts?: unknown) => Promise<R>) => {
    let inflight = 0;
    const waiters: Array<() => void> = [];
    // P13c instrument (WC_TRACE_MODULES=1). Astro's build stalls inside Vite's
    // dependency optimizer, whose next step is esbuild. Three points are logged
    // — REQUESTED, ADMITTED (slot acquired) and SETTLED — because "waiting in
    // this queue forever" and "esbuild itself never returns" are different
    // bugs and are indistinguishable from a single log line.
    let seq = 0;
    // Log the option object itself for build(), not just the call. Four
    // hypotheses about WHY build() hangs were refuted by replaying guessed
    // option sets; the remaining difference is what Vite actually passes, and
    // guessing it again would repeat the same mistake. Functions and plugin
    // objects are summarised rather than serialised (they do not survive
    // JSON), but their presence is what matters.
    const describeOpts = (o: unknown): string => {
      if (!o || typeof o !== 'object') return String(o);
      const r = o as Record<string, unknown>;
      const out: string[] = [];
      for (const k of Object.keys(r).sort()) {
        const v = r[k];
        if (typeof v === 'function') { out.push(`${k}=fn`); continue; }
        if (Array.isArray(v)) {
          if (k === 'plugins') { out.push(`plugins=[${v.map((x) => (x as { name?: string })?.name ?? '?').join(',')}]`); continue; }
          out.push(`${k}=[${v.length}]${v.length <= 6 ? JSON.stringify(v) : ''}`);
          continue;
        }
        if (v && typeof v === 'object') { out.push(`${k}={${Object.keys(v as object).length}}`); continue; }
        out.push(`${k}=${JSON.stringify(v)}`);
      }
      return out.join(' ');
    };
    const trace = (() => {
      const p0 = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
      /*
       * P23c: gate on the CONSTRUCTING runtime's env first. globalThis.process
       * is re-pointed by every NodeRuntime construction (last-writer-wins,
       * P16a), so under the isolated boot a later runtime without the flag
       * owned the global and this trace silently never armed — same-realm
       * only ever worked by construction order.
       */
      const on = runtimeEnv?.WC_TRACE_MODULES === '1' || p0?.env?.WC_TRACE_MODULES === '1';
      if (!on) return null;
      return (phase: string, id: number) => {
        try { p0?.stderr?.write(`[wc-esb] ${phase} #${id} ${label} inflight=${inflight} queued=${waiters.length}\n`); } catch { /* isolated */ }
      };
    })();
    return async <R,>(fn: () => Promise<R>, opts?: unknown): Promise<R> => {
      const id = ++seq;
      trace?.('REQ ', id);
      if (opts !== undefined) {
        const p1 = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
        if (runtimeEnv?.WC_TRACE_MODULES === '1' || p1?.env?.WC_TRACE_MODULES === '1') {
          try { p1?.stderr?.write(`[wc-esb] OPTS #${id} ${describeOpts(opts)}\n`); } catch { /* isolated */ }
        }
      }
      if (inflight >= max) await new Promise<void>((res) => waiters.push(res));
      inflight++;
      trace?.('ADMIT', id);
      try {
        const out = await fn();
        trace?.('ok  ', id);
        return out;
      } catch (e) {
        trace?.('ERR ', id);
        throw e;
      } finally {
        inflight--;
        // Liveness signal for the http idle-bailout: a completing
        // esbuild job means the kernel is WORKING, not hung.
        const g = globalThis as { __wc_activity_count?: number };
        g.__wc_activity_count = (g.__wc_activity_count ?? 0) + 1;
        const next = waiters.shift();
        if (next) next();
      }
    };
  };
  const limitTransform = makeLimiter(4, 'transform');
  const limitBuild = makeLimiter(2, 'build');

  // Worker recycling: the Go-compiled esbuild service's wasm heap only
  // grows (Go GC rarely returns pages under wasm), and the dedicated
  // worker lives in the SAME renderer process — its growth is invisible
  // to page-side heap metrics but counts toward the renderer's RSS.
  // A Next.js app-router compile pushes thousands of jobs through it;
  // the renderer died at >3.3GB with the page's own JS heap flat at
  // ~700MB (docs/NEXT-APP-ROUTER-OOM-2026-07-03.md). Recycle the
  // service every N jobs: drain in-flight work, esbuild.stop() kills
  // the worker, the next call re-initializes fresh. The transform
  // cache is OURS (page side), so recycling loses no cached work.
  // 40, not 400: the app-router compile issues FEWER than 400 jobs
  // total (recycling never fired at 400), but individual RSC jobs are
  // huge — the Go runtime's wasm32 memory is hard-capped at 4GB and
  // its OOM kills the whole renderer (deterministic ~560s crash point
  // across different V8 heap ceilings). Recycle often enough that the
  // Go heap never approaches the wasm32 wall.
  const WASM_JOBS_PER_WORKER = 40;
  let wasmJobsSinceInit = 0;
  let wasmInflightJobs = 0;
  let wasmRecycling: Promise<void> | null = null;

  const maybeRecycle = async (): Promise<void> => {
    if (wasmRecycling) { await wasmRecycling; return; }
    if (wasmJobsSinceInit < WASM_JOBS_PER_WORKER) return;
    wasmRecycling = (async () => {
      // Drain: wait for in-flight jobs (bounded by the limiters).
      for (let i = 0; i < 600 && wasmInflightJobs > 0; i++) {
        await new Promise((r) => setTimeout(r, 50));
      }
      try {
        const current = wasmEsbuild ? await wasmEsbuild : null;
        await (current as { stop?: () => Promise<void> } | null)?.stop?.();
      } catch { /* worker already dead is fine */ }
      wasmEsbuild = null;
      wasmJobsSinceInit = 0;
      try { console.log('[esbuild-recycle] worker recycled'); } catch { /* ignore */ }
    })().finally(() => { wasmRecycling = null; });
    await wasmRecycling;
  };

  /*
   * P26c: capture the process reference at MODULE-CREATION time, exactly as
   * the working [wc-esb] limiter trace does. A call-time
   * `globalThis.process` lookup produced NOTHING under isolation while
   * [wc-esb] logged fine from the same file — globalThis.process is
   * last-writer-wins across runtimes (P16a), so the two are not equivalent.
   */
  const bootProc = (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process;
  const esbBoot = (m: string): void => {
    try { bootProc?.stderr?.write(`[wc-esb-boot] ${m}\n`); } catch { /* isolated */ }
  };
  let wasmEsbuild: Promise<WasmEsbuild> | null = null;
  const initWasm = async () => {
    esbBoot(`ENTER cached=${!!wasmEsbuild}`);
    if (wasmEsbuild) return wasmEsbuild;
    wasmEsbuild = (async () => {
      // Dynamic import the browser-mode entry. The URL paths point at
      // the package files as served by the host dev-server (@fs
      // virtual mount that Vite dev exposes). initialize() runs the
      // Go-compiled service in a WEB WORKER (its default): worker
      // mode only needs postMessage, not SharedArrayBuffer. The
      // earlier `worker: false` ran every build/transform ON THE MAIN
      // THREAD — a Next.js app-router compile pegged the tab in
      // uninterruptible WASM for minutes while the 35s idle-bailout
      // 503'd each request, piling additional compiles on top until
      // the renderer OOM-crashed (>3.3GB). Node mode ignores the
      // flag, so vitest runs are unaffected either way.
      //
      // Use a runtime variable + `@vite-ignore` comment so:
      //   - Vite leaves the URL alone (no static-analysis bundling).
      //   - The dynamic import inherits this module's host-defined
      //     importModuleDynamically callback. An earlier version
      //     wrapped the import in `new Function('u','return import(u)')`
      //     to defeat TS resolution — that creates a function whose
      //     [[Realm]] has no callback under runners like Vitest, and
      //     every call failed with "A dynamic import callback was
      //     not specified", silently dropping us to passthrough.
      // esbuild-wasm browser.js references `self` and `location`
      // (browser/Worker globals). Real Web Workers have these;
      // Node test runners (vitest) do not. Polyfill before import so
      // module top-level evaluation succeeds in both contexts.
      // `location.href` is used to absolutize the wasm URL — give it
      // a benign file:// base; the call still passes our absolute
      // /@fs URL unchanged through new URL(abs, base).
      const g = globalThis as Record<string, unknown>;
      if (typeof (g as { self?: unknown }).self === 'undefined') g.self = g;
      if (typeof (g as { location?: unknown }).location === 'undefined') {
        g.location = { href: 'file:///' };
      }
      // URLs to the esbuild-wasm package — hosts that bundle the
      // package via Vite/webpack/etc need to expose them at known
      // paths. Configurable via globalThis so embedding apps can
      // point at their own served URLs (Vite's @fs prefix in dev,
      // a CDN in prod, etc). Defaults try the hoisted node_modules
      // path first (works when npm hoists esbuild-wasm to the
      // consumer's root), then fall back to the package's nested
      // copy (works when @dyspel/webcontainer is `file:`-linked or
      // pnpm-style isolated and the dep can't hoist out).
      type EsbuildMod2 = {
        initialize: (opts: { wasmURL?: string; wasmModule?: WebAssembly.Module; worker: boolean }) => Promise<void>;
        transform: WasmEsbuild['transform'];
        build: WasmEsbuild['build'];
      };
      // ISOLATION path: inside the opaque-origin sandbox there is NO
      // served origin to import()/fetch esbuild-wasm from. runtime-entry
      // bundles the browser MODULE and compiles the host-transferred
      // .wasm bytes into a Module, publishing both here. Use them
      // directly — no URL resolution, no network.
      const provided = (globalThis as {
        __wc_esbuild_provided?: { module: EsbuildMod2; wasmModule: WebAssembly.Module };
      }).__wc_esbuild_provided;
      if (provided) {
        // P26c: this is the ISOLATED path — runtime-entry.ts pre-provides the
        // module + compiled wasm so the guest never fetches a URL. Bracket the
        // initialize so a hang here is stated, not inferred.
        esbBoot('PROVIDED-INIT-START worker=false');
        let provSettled = false;
        const provTimer = setTimeout(() => { if (!provSettled) esbBoot('PROVIDED-INIT-HANG 20s'); }, 20_000);
        try {
          /*
           * P26c: worker:TRUE first. initialize({worker:false}) SUCCEEDS under
           * isolation and then every transform/build hangs forever — measured:
           * PROVIDED-INIT-OK followed by REQ/ADMIT with no settle, which is
           * exactly the astro vite:invoke timeout. The same-realm boot takes
           * the URL path with worker:true and works, so the discriminator is
           * the in-thread service, not the realm. Falls back to worker:false so
           * a realm that genuinely forbids workers still initializes.
           */
          let workerMode = true;
          try {
            await provided.module.initialize({ wasmModule: provided.wasmModule, worker: true });
          } catch (werr) {
            workerMode = false;
            esbBoot(`PROVIDED-INIT-WORKER-FAIL ${(werr as Error)?.message?.slice(0, 120)}`);
            await provided.module.initialize({ wasmModule: provided.wasmModule, worker: false });
          }
          provSettled = true; esbBoot(`PROVIDED-INIT-OK worker=${workerMode}`);
        } catch (e) {
          provSettled = true; esbBoot(`PROVIDED-INIT-ERR ${(e as Error)?.message?.slice(0, 160)}`); throw e;
        } finally { clearTimeout(provTimer); }
        const raw = provided.module as unknown as WasmEsbuild & { stop?: () => Promise<void> };
        const trackedP = <R,>(fn: () => Promise<R>): Promise<R> => {
          wasmJobsSinceInit++;
          wasmInflightJobs++;
          return withRuntimeHandle(fn).finally(() => { wasmInflightJobs--; });
        };
        return {
          transform: (src: string, opts: unknown) => limitTransform(() => trackedP(() => raw.transform(src, opts))),
          build: (opts: unknown) => limitBuild(() => trackedP(() => raw.build(opts)), opts),
          stop: () => raw.stop?.() ?? Promise.resolve(),
        } as unknown as WasmEsbuild;
      }
      type EsbuildUrlOverrides = { esmUrl?: string; wasmUrl?: string };
      const overrides = (globalThis as { __wc_esbuild_wasm_urls?: EsbuildUrlOverrides })
        .__wc_esbuild_wasm_urls ?? {};
      const esmCandidates = overrides.esmUrl
        ? [overrides.esmUrl]
        : [
            '/node_modules/esbuild-wasm/esm/browser.js',
            '/node_modules/@dyspel/webcontainer/node_modules/esbuild-wasm/esm/browser.js',
          ];
      const wasmCandidates = overrides.wasmUrl
        ? [overrides.wasmUrl]
        : [
            '/node_modules/esbuild-wasm/esbuild.wasm',
            '/node_modules/@dyspel/webcontainer/node_modules/esbuild-wasm/esbuild.wasm',
          ];
      type EsbuildMod = {
        initialize: (opts: { wasmURL: string; worker: boolean }) => Promise<void>;
        transform: WasmEsbuild['transform'];
        build: WasmEsbuild['build'];
      };
      /*
       * P26c: bootstrap trace. Under the ISOLATED boot every esbuild job is
       * ADMITted and never settles (P24c), which is consistent with either a
       * failed module import, a wasm fetch that never resolves, or a Worker
       * that an opaque origin refuses to create. Those need telling apart, and
       * only a step-by-step trace does it. stderr, because that is the channel
       * proven to cross the iframe realm (globalThis arrays do not).
       */
      const esbTrace = esbBoot;
      let lastErr: unknown = null;
      let mod: EsbuildMod | null = null;
      let wasmUrl = '';
      for (let i = 0; i < esmCandidates.length; i++) {
        try {
          esbTrace(`ESM-TRY ${esmCandidates[i]}`);
          mod = (await import(/* @vite-ignore */ esmCandidates[i])) as EsbuildMod;
          wasmUrl = wasmCandidates[Math.min(i, wasmCandidates.length - 1)];
          esbTrace(`ESM-OK ${esmCandidates[i]}`);
          break;
        } catch (err) { lastErr = err; esbTrace(`ESM-FAIL ${esmCandidates[i]} :: ${(err as Error)?.message?.slice(0, 120)}`); }
      }
      if (!mod) {
        // Phase 11 — clause 8: silent passthrough on init failure is
        // forbidden. The error names every attempted URL so callers
        // can fix their host's serving config rather than chase a
        // confusing kernel error downstream.
        const tried = esmCandidates.map((u) => '  - ' + u).join('\n');
        const lastMsg = lastErr instanceof Error
          ? ': ' + lastErr.message
          : lastErr
            ? ': ' + String(lastErr)
            : '';
        throw new Error(
          '[wc:phase11] esbuild-wasm browser-mode load failed — none of ' +
          esmCandidates.length + ' candidate URLs resolved' + lastMsg + '. ' +
          'Attempted (in order):\n' + tried,
        );
      }
      const inBrowser = typeof document !== 'undefined' || typeof importScripts === 'function';
      esbTrace(`INIT-START wasmUrl=${wasmUrl} worker=${inBrowser} origin=${(globalThis as { location?: { origin?: string } }).location?.origin ?? '<none>'}`);
      // Race a timer so a HANG is distinguishable from a slow success — the
      // whole question here is hang-vs-throw and an unraced await answers
      // neither.
      let initSettled = false;
      const hangTimer = setTimeout(() => { if (!initSettled) esbTrace('INIT-HANG 20s (no resolve, no reject)'); }, 20_000);
      try {
        await mod.initialize({ wasmURL: wasmUrl, worker: inBrowser });
        initSettled = true;
        esbTrace('INIT-OK');
      } catch (err) {
        initSettled = true;
        esbTrace(`INIT-ERR ${(err as Error)?.message?.slice(0, 200)}`);
        throw err;
      } finally { clearTimeout(hangTimer); }
      const raw = mod as unknown as WasmEsbuild & { stop?: () => Promise<void> };
      const tracked = <R,>(fn: () => Promise<R>): Promise<R> => {
        wasmJobsSinceInit++;
        wasmInflightJobs++;
        return withRuntimeHandle(fn).finally(() => { wasmInflightJobs--; });
      };
      return {
        transform: (src: string, opts: unknown) => limitTransform(() => tracked(() => raw.transform(src, opts))),
        build: (opts: unknown) => limitBuild(() => tracked(() => raw.build(opts)), opts),
        stop: () => raw.stop?.() ?? Promise.resolve(),
      } as unknown as WasmEsbuild;
    })().catch((err) => {
      // One-shot initialization failure — fall back to passthrough
      // forever on this runtime. Recording the error in a global so
      // consumers can diagnose.
      (globalThis as { __wc_esbuild_wasm_error?: string }).__wc_esbuild_wasm_error = String(err?.message ?? err);
      wasmEsbuild = null;
      throw err;
    });
    return wasmEsbuild;
  };

  /**
   * Phase 11 — async pre-warm. Real esbuild-wasm transform, stash
   * the result keyed by (loader, source-hash). Safe to call
   * concurrently; deterministic transforms produce identical bytes
   * across concurrent writes. Throws if esbuild-wasm fails to load
   * (NO silent passthrough — silent would let invalid TS/JSX reach
   * V8 and look like a kernel bug).
   */
  async function prewarmTransform(source: string, loader: TransformLoader): Promise<CacheEntry> {
    const existing = lookupTransform(source, loader);
    if (existing) return existing;
    // Try browser-mode init first; fall back to Node-mode esbuild-wasm
    // for environments that don't have the /node_modules/... URL serving
    // layer (vitest Node runner, server-resident kernel).
    let wasm: { transform: (s: string, o: unknown) => Promise<{ code: string; map: string; warnings: unknown[] }> };
    try {
      await maybeRecycle();
      wasm = await initWasm();
    } catch (browserErr) {
      try {
        const nodeMod = (await import(/* @vite-ignore */ 'esbuild-wasm')) as {
          transform: (s: string, o: unknown) => Promise<{ code: string; map: string; warnings: unknown[] }>;
        };
        wasm = nodeMod;
      } catch {
        throw browserErr;
      }
    }
    const r = await wasm.transform(source, { loader });
    const entry: CacheEntry = { code: r.code, map: r.map };
    transformCache.set(cacheKey(source, loader), entry);
    return entry;
  }

  // Expose to other realms via globalThis. node-runtime.ts consults
  // `__wc_esbuild_sync.lookup(...)` from the kernel's require flow
  // to translate .ts/.tsx/.jsx bytes BEFORE handing them to V8.
  // Tests get a fresh cache because the factory runs per container.
  (globalThis as { __wc_esbuild_sync?: {
    lookup: (s: string, l: TransformLoader) => CacheEntry | null;
    prewarm: (s: string, l: TransformLoader) => Promise<CacheEntry>;
    _reset: () => void;
    _size: () => number;
  } }).__wc_esbuild_sync = {
    lookup: lookupTransform,
    prewarm: prewarmTransform,
    _reset: () => { transformCache.clear(); },
    _size: () => transformCache.size,
  };

  /**
   * Real esbuild-wasm bundle through an onResolve / onLoad plugin
   * backed by the container's VFS + kernel node-resolve. Returns
   * `null` if we can't (missing resolver, wasm init failure, etc.)
   * so the caller falls back to the passthrough path.
   */
  const runRealBuild = async (options: Record<string, unknown>): Promise<null | {
    errors: unknown[];
    warnings: unknown[];
    outputFiles: Array<{ path: string; text: string; contents: Uint8Array; hash: string }>;
    metafile: { inputs: Record<string, unknown>; outputs: Record<string, unknown> };
  }> => {
    if (!vfs.resolve || !vfs.read) return null;
    await maybeRecycle();
    const wasm = await initWasm();
    const resolveFn = vfs.resolve;
    const readFn = vfs.read;
    // Root for all absolute VFS paths the plugin touches. Vite's
    // dep-optimizer passes entry paths like "react" (bare) and the
    // outdir is relative. Anchor relative resolution at the project
    // root so bare specifiers resolve through node_modules there.
    const projectRoot = (options as { absWorkingDir?: string }).absWorkingDir
      ?? (globalThis as { process?: { cwd?: () => string } }).process?.cwd?.()
      ?? '/home/project';

    const inferLoader = (p: string) => {
      const ext = p.slice(p.lastIndexOf('.'));
      return ext === '.tsx' ? 'tsx'
        : ext === '.ts' ? 'ts'
        : ext === '.jsx' ? 'jsx'
        : ext === '.json' ? 'json'
        : ext === '.mjs' ? 'js'
        : 'js';
    };

    const toVfsPath = (p: string): string => {
      // Normalize incoming path to an absolute VFS path.
      if (p.startsWith('/')) return p;
      if (p.startsWith('./') || p.startsWith('../')) {
        // resolveDir-relative — caller already resolved to the
        // node-compat path most of the time.
        return projectRoot.replace(/\/$/, '') + '/' + p.replace(/^\.\//, '');
      }
      // Bare: trust the node-compat result.
      return p;
    };

    // When Vite pre-resolves an entry to a CJS-looking file under a
    // package that also ships an ESM entry (via the "import"
    // condition in exports), switch to the ESM entry. Preserves
    // named exports in the bundled output — without this, ethers
    // and similar packages bundle to a single `export default` and
    // user code that does `import { BrowserProvider }` fails with
    // "module does not provide an export named …".
    const preferEsmEntry = (absPath: string, read: (p: string) => string): string | null => {
      // Walk up from the resolved file to the package.json that
      // contains it.
      let dir = absPath.slice(0, absPath.lastIndexOf('/'));
      while (dir.length > 1 && !dir.endsWith('/node_modules')) {
        const pkgJsonPath = dir + '/package.json';
        try {
          const pkgStr = read(pkgJsonPath);
          const pkg = JSON.parse(pkgStr) as { exports?: unknown };
          const dotExport = (pkg.exports as Record<string, unknown> | undefined)?.['.'];
          if (dotExport && typeof dotExport === 'object') {
            const imp = (dotExport as { import?: unknown }).import;
            if (typeof imp === 'string') {
              const esmPath = dir + '/' + imp.replace(/^\.\//, '');
              // Only rewrite if the esm file exists AND the original
              // path doesn't already point at it.
              try {
                read(esmPath);
                if (esmPath !== absPath) return esmPath;
              } catch { /* esm entry doesn't exist */ }
            }
          }
          return null;
        } catch { /* no pkg here, walk up */ }
        const nextSlash = dir.lastIndexOf('/');
        if (nextSlash <= 0) break;
        dir = dir.slice(0, nextSlash);
      }
      return null;
    };

    // Unconditional in-memory trace for debugging. Pushes to
    // globalThis.__wc_esbuild_trace so page-side tooling can
    // inspect what the plugin saw during a bundle.
    const traceStore = ((globalThis as { __wc_esbuild_trace?: string[] }).__wc_esbuild_trace
      ??= []);
    const log = (s: string) => { traceStore.push(s); };

    const vfsPlugin = {
      name: 'wc-vfs',
      setup(build: {
        onResolve: (opts: { filter: RegExp; namespace?: string }, cb: (args: { path: string; importer: string; resolveDir: string; kind: string; namespace?: string }) => unknown) => unknown;
        onLoad: (opts: { filter: RegExp; namespace?: string }, cb: (args: { path: string; namespace?: string }) => unknown) => unknown;
      }): void {
        // Entry points arrive in the default namespace with kind
        // 'entry-point'. Plugin resolvers run for both entry and
        // import; filter /.*/ matches every path.
        build.onResolve({ filter: /.*/ }, (args) => {
          log('resolve ' + args.path + ' from ' + (args.importer || args.resolveDir) + ' [' + args.kind + ']');
          let resolvedPath: string | null = null;
          if (args.path.startsWith('/')) {
            resolvedPath = args.path;
          } else if (args.path.startsWith('#')) {
            // `#`-prefix imports use the package.json "imports" field
            // (Node subpath imports). Vite 7+ uses `#module-sync-enabled`
            // inside its own chunks/config.js — that subpath resolves
            // to either `./misc/true.js` (module-sync condition) or
            // `./misc/false.js` (default) per vite's package.json.
            // Without this branch the wc-vfs plugin falls through to
            // resolveFn which only knows bare specifiers, and esbuild
            // then errors with `Could not resolve "#module-sync-enabled"`
            // — silently breaking Vite's dep-optimizer prebundle.
            //
            // Mirror worker/node-runtime.ts:resolveSubpathImport: walk
            // up looking for a package.json with imports[args.path],
            // honour conditional exports preferring 'node' → 'import'
            // → 'default'.
            const fromDir = args.resolveDir
              || (args.importer ? args.importer.slice(0, args.importer.lastIndexOf('/')) : projectRoot);
            let dir = fromDir;
            while (dir && dir !== '/') {
              try {
                const pkgStr = readFn(dir + '/package.json');
                const pkg = JSON.parse(pkgStr) as { imports?: Record<string, string | Record<string, string>> };
                const entry = pkg.imports?.[args.path];
                if (entry) {
                  let rel: string | undefined;
                  if (typeof entry === 'string') rel = entry;
                  else if (typeof entry === 'object') {
                    for (const key of ['node', 'import', 'default']) {
                      if (entry[key]) { rel = entry[key]; break; }
                    }
                  }
                  if (rel) {
                    resolvedPath = toVfsPath(rel.startsWith('/') ? rel : dir + '/' + rel.replace(/^\.\//, ''));
                    log('  # subpath -> ' + resolvedPath);
                    break;
                  }
                }
              } catch { /* no package.json here */ }
              const slash = dir.lastIndexOf('/');
              if (slash <= 0) break;
              dir = dir.slice(0, slash);
            }
            if (!resolvedPath) {
              log('  # subpath NOT FOUND');
              return null;
            }
          } else {
            const fromDir = args.resolveDir
              || (args.importer ? args.importer.slice(0, args.importer.lastIndexOf('/')) : projectRoot);
            // B6 CLASS FIX (P8c): for node-platform bundles — vite's config
            // bundling, anything executed by the kernel's CJS runtime —
            // externalize EVERY bare import, exactly like vite's own
            // externalize-deps esbuild plugin does on real Node. Our plugin
            // runs first, so without this it resolved bare imports into the
            // VFS and INLINED whole plugin packages into
            // node_modules/.vite-temp/vite.config.*.mjs. Qwik's optimizer,
            // bundled that way, resolved its '../bindings/qwik.wasm.cjs'
            // relative to .vite-temp and died on boot — and any plugin doing
            // __dirname-relative asset loads breaks identically. Externalized,
            // the bundle keeps `require('pkg')` and the kernel resolves the
            // package from its real location with a correct __dirname.
            if ((options as { platform?: string }).platform === 'node') {
              log('  external bare (platform=node): ' + args.path);
              return { path: args.path, external: true };
            }
            // Bare-subpath override: try the importee's
            // package.json `exports` map FIRST. The Rust resolver
            // picks the `require` / CJS condition for things like
            // `vue/compiler-sfc`, which pulls in Node-only chains
            // that fail to evaluate. The exports walker prefers
            // `browser → import → default` (see
            // builtins/resolve-exports.ts), giving us the
            // browser-ESM build Vite's dep-optimizer needs.
            const viaExports = resolveBareSubpathViaExports(args.path, fromDir, readFn);
            if (viaExports) {
              log('  exports-override -> ' + viaExports);
              resolvedPath = toVfsPath(viaExports);
            } else {
              const res = resolveFn(args.path, fromDir);
              if (res.type === 'builtin') {
                // Platform-aware routing: when the caller targets
                // node (vite's loadConfigFromBundledFile, anything
                // that's going to be executed inside the kernel's
                // CJS runtime), node builtins MUST stay as real
                // imports so the kernel resolves them to its full
                // node:fs / node:path / etc. implementations. Our
                // browser-side stub (which returns `readFileSync:
                // () => ""`) silently produces empty JSON which
                // vite's `JSON.parse(readFileSync(.../package.json
                // ).toString())` crashes on with "Unexpected end
                // of JSON input". Returning external:true keeps
                // the `require('node:fs')` call intact in the
                // bundle.
                if ((options as { platform?: string }).platform === 'node') {
                  log('  external (platform=node)');
                  return { path: args.path, external: true };
                }
                // Browser iframe bundle — stubs are correct.
                return { path: args.path, namespace: 'wc-builtin' };
              }
              // Route known Node-only npm packages through the
              // same stub path. `ws` (pulled in transitively by
              // ethers' WebSocket provider) imports `stream` at
              // module init and uses `stream.Writable` as a base
              // class — no amount of polyfilling the stream
              // module gets us ws working in the browser, so we
              // short-circuit the whole package with a minimal
              // WebSocket-shaped stub.
              if (STUB_PACKAGES.has(args.path)) {
                return { path: args.path, namespace: 'wc-builtin' };
              }
              if (res.type === 'notFound' || !res.path) {
                log('  NOT FOUND');
                return null;
              }
              resolvedPath = toVfsPath(res.path);
            }
          }
          // Vite pre-resolves entry points before handing them to
          // esbuild, and its resolver can pick the `default` (CJS)
          // export when the `import` (ESM) entry would work. Our
          // bundled output then loses named exports ("module does
          // not provide an export named 'BrowserProvider'" etc).
          // Re-route absolute paths into an ESM sibling when the
          // package's exports map says one exists.
          if (resolvedPath && args.kind === 'entry-point') {
            const esmAlt = preferEsmEntry(resolvedPath, readFn);
            if (esmAlt && esmAlt !== resolvedPath) {
              log('  ESM rewrite: ' + resolvedPath + ' -> ' + esmAlt);
              resolvedPath = esmAlt;
            }
          }
          log('  -> ' + resolvedPath);
          return { path: resolvedPath, namespace: 'wc-vfs' };
        });
        // Vite's `loadConfigFromBundledFile` pairs an esbuild `define`
        // pass (mapping `import.meta.url` → `__vite_injected_original_
        // import_meta_url`, `__dirname` → `__vite_injected_original_
        // dirname`, `__filename` → `__vite_injected_original_filename`)
        // with an `inject-file-scope-variables` plugin that prepends
        // matching `const … = "file:///…"` declarations to every loaded
        // source. Vite's plugin uses `build.onLoad({ filter: /\.[cm]?
        // [jt]s$/ })` in the default `file` namespace — but our
        // `vfsPlugin` routes resolutions through `wc-vfs` namespace AND
        // registers an `onLoad` for `file` namespace too, so vite's
        // inject plugin never fires. esbuild then emits a bundle that
        // textually references the `__vite_injected_*` names without
        // declaring them, crashing at runtime with `ReferenceError:
        // __vite_injected_original_import_meta_url is not defined`.
        //
        // Detect the inject-pattern from `options.define` and apply
        // the same prepend ourselves. Harmless when vite isn't using
        // this pattern: the consts are unused but valid declarations.
        const callerDefine = (options as { define?: Record<string, string> }).define ?? {};
        const injectVarName = (key: string): string | null => {
          for (const [k, v] of Object.entries(callerDefine)) {
            if (k === key && typeof v === 'string' && /^__vite_injected_original_\w+$/.test(v)) {
              return v;
            }
          }
          return null;
        };
        const importMetaUrlVar = injectVarName('import.meta.url');
        const dirnameVar = injectVarName('__dirname');
        const filenameVar = injectVarName('__filename');
        const needsInject = importMetaUrlVar || dirnameVar || filenameVar;
        const buildInjectPrelude = (path: string): string => {
          const slash = path.lastIndexOf('/');
          const dir = slash > 0 ? path.slice(0, slash) : '/';
          const parts: string[] = [];
          if (dirnameVar) parts.push(`const ${dirnameVar} = ${JSON.stringify(dir)};`);
          if (filenameVar) parts.push(`const ${filenameVar} = ${JSON.stringify(path)};`);
          if (importMetaUrlVar) {
            parts.push(`const ${importMetaUrlVar} = ${JSON.stringify('file://' + path)};`);
          }
          return parts.join('');
        };

        // Catch loads in both namespaces: 'wc-vfs' (our own) and
        // the default file namespace (for absolute paths that
        // esbuild's internal resolver produces before any plugin
        // can namespace them — e.g. when bundle:false or when
        // esbuild pre-resolves relatives on its own).
        const loadHandler = (args: { path: string; namespace?: string }) => {
          try {
            let contents = readFn(args.path);
            if (needsInject && /\.[cm]?[jt]sx?$/.test(args.path)) {
              contents = buildInjectPrelude(args.path) + '\n' + contents;
            }
            return { contents, loader: inferLoader(args.path) };
          } catch (err) {
            log('  LOAD FAIL ' + args.path + ': ' + (err as Error).message);
            return null;
          }
        };
        build.onLoad({ filter: /.*/, namespace: 'wc-vfs' }, loadHandler);
        build.onLoad({ filter: /.*/, namespace: 'file' }, loadHandler);
        // Stubs for node builtins — see the wc-builtin resolve
        // branch above. Empty `module.exports = {}` wasn't enough
        // for modules that extend class members at top level
        // (`class Receiver extends stream.Writable`). Return
        // minimal shapes where there are known class hierarchies.
        build.onLoad({ filter: /.*/, namespace: 'wc-builtin' }, (args) => ({
          contents: nodeBuiltinStub(args.path),
          loader: 'js',
        }));
      },
    };

    // Minimal polyfill banner — some CJS deps reference `Buffer`
    // / `process` as bare globals (ethers' transitive `ws`
    // dependency does `EMPTY_BUFFER: Buffer.alloc(0)` at module
    // init). The iframe has no Node globals, so the module throws
    // ReferenceError before the fetch-based branch even decides
    // ws isn't needed. Providing Uint8Array-backed fakes is
    // enough to load the module; real use still fails at the
    // actual call site (acceptable since browser code paths
    // never exercise those).
    const polyfillBanner = [
      `(function(g){`,
      // Buffer: just enough surface for CJS modules that touch it
      // at top level (byteLength/compare/allocUnsafe used by
      // hashing + serialisation code). A full node:buffer ships
      // via node-runtime; this is only for the browser-side
      // iframe bundle.
      `if (typeof g.Buffer === 'undefined') g.Buffer = { alloc: (n)=>new Uint8Array(n), allocUnsafe: (n)=>new Uint8Array(n), from: (x,e)=>{ if(typeof x==='string'){ if(e==='base64'){ const b = atob(x); const o=new Uint8Array(b.length); for(let i=0;i<b.length;i++) o[i]=b.charCodeAt(i); return o; } if(e==='hex'){ const o=new Uint8Array(x.length/2); for(let i=0;i<o.length;i++) o[i]=parseInt(x.substr(i*2,2),16); return o; } return new TextEncoder().encode(x); } return new Uint8Array(x); }, isBuffer: (x)=>x instanceof Uint8Array, byteLength: (s,e)=>typeof s==='string'?new TextEncoder().encode(s).length:s.length, compare: (a,b)=>{ for(let i=0;i<Math.min(a.length,b.length);i++){ if(a[i]!==b[i]) return a[i]<b[i]?-1:1; } return a.length-b.length; }, concat: (a)=>{let t=0;for(const b of a)t+=b.length;const o=new Uint8Array(t);let p=0;for(const b of a){o.set(b,p);p+=b.length}return o} };`,
      // process: stdout/stderr hooks to console so scripts that
      // do `process.stdout.write(...)` don't crash.
      `if (typeof g.process === 'undefined') g.process = { env: {}, argv: [], argv0: '', execPath: '/', nextTick: (f,...a)=>Promise.resolve().then(()=>f(...a)), platform: 'browser', browser: true, version: 'v18.0.0', versions: { node: '18.0.0' }, arch: 'x64', cwd: () => '/', chdir: () => {}, exit: () => {}, on: () => {}, off: () => {}, once: () => {}, emit: () => false, stdout: { write: (s) => { console.log(s); return true; } }, stderr: { write: (s) => { console.error(s); return true; } }, stdin: { on: () => {}, read: () => null }, hrtime: { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) }, emitWarning: () => {} };`,
      `if (typeof g.global === 'undefined') g.global = g;`,
      // CJS modules read __filename / __dirname at load time as
      // bare identifiers; in a browser ESM module they're global
      // references that throw. ethers.js references __filename in
      // its geturl fallback path.
      `if (typeof g.__filename === 'undefined') g.__filename = '/index.js';`,
      `if (typeof g.__dirname === 'undefined') g.__dirname = '/';`,
      // Some CJS modules check `typeof setImmediate` and use it as
      // `setImmediate(fn)`. Shim with setTimeout(fn, 0).
      `if (typeof g.setImmediate === 'undefined') g.setImmediate = (f,...a) => setTimeout(f, 0, ...a);`,
      `if (typeof g.clearImmediate === 'undefined') g.clearImmediate = clearTimeout;`,
      `})(typeof globalThis !== 'undefined' ? globalThis : typeof self !== 'undefined' ? self : this);`,
    ].join('');

    // Preserve the caller's entryPoints / format / outdir but force
    // `write: false` — we handle file writing ourselves so we can
    // target the container VFS instead of the host filesystem.
    // Also force `metafile: true` so Vite's dep-optimizer can read
    // the real exports list and decide named-vs-interop imports.
    const callerBanner = (options as { banner?: { js?: string } }).banner ?? {};
    const buildResult = await wasm.build({
      ...options,
      banner: {
        ...callerBanner,
        js: polyfillBanner + (callerBanner.js ?? ''),
      },
      bundle: options.bundle ?? true,
      write: false,
      metafile: true,
      // Our plugin FIRST so its onResolve runs before any upstream
      // plugins Vite passes through — without this, Vite's own
      // plugin chain tries to resolve things via real fs and hits
      // "not implemented on js" from esbuild-wasm's Go layer.
      plugins: [vfsPlugin, ...((options as { plugins?: unknown[] }).plugins ?? [])],
    });
    // Build a map from output path → the exports list esbuild
    // reported in its metafile. `metafile.outputs` is keyed by the
    // output path esbuild chose; it carries `.exports: string[]`.
    // We use this FIRST because esbuild already did proper static
    // analysis; the regex harvester is a fallback for edge cases.
    const metafileOutputs = (buildResult.metafile?.outputs ?? {}) as Record<string, { exports?: string[] }>;
    const findMetaExports = (outPath: string): string[] => {
      // Try the exact key first.
      if (metafileOutputs[outPath]?.exports) {
        return metafileOutputs[outPath].exports!;
      }
      // Match on the tail — outPath is absolute but metafile keys
      // are often relative to absWorkingDir or the outdir.
      const tail = outPath.slice(outPath.lastIndexOf('/') + 1);
      for (const [k, v] of Object.entries(metafileOutputs)) {
        if (k.endsWith('/' + tail) || k === tail) {
          return v.exports ?? [];
        }
      }
      return [];
    };

    // Make sure the lexer is initialized before the harvest step
    // runs on any output. This lets the first dep-opt bundle
    // already benefit from cjs-module-lexer instead of waiting for
    // the second invocation.
    await ensureCjsLexer();

    const outputFiles = (buildResult.outputFiles ?? []).map((f) => {
      if (!f.path.endsWith('.js')) return f;

      const alreadyExported = collectExistingExports(f.text);
      const lexerParse = (globalThis as { __wc_cjs_lexer?: { parse: (src: string) => { exports: string[]; reexports: string[] } } }).__wc_cjs_lexer?.parse;
      // Harvest names for `require_NAME` and recursively follow
      // inner re-export calls. When an entry CJS wrapper does
      //   var tslib = require_tslib();
      //   tslib.__exportStar(require_INNER(), exports);
      // the outer body itself only exports a handful of static
      // names — all the useful ones live in require_INNER's body.
      // Walk each __exportStar / Object.keys-forEach / Object.assign
      // call into the inner wrapper so ethers' ~200 exports surface.
      const harvestAll = (requireName: string, seen: Set<string>): string[] => {
        if (seen.has(requireName)) return [];
        seen.add(requireName);
        const body = extractCommonJsBodyByName(f.text, requireName);
        if (!body) return [];
        const names = new Set<string>();
        const addName = (n: string) => {
          if (/^[A-Za-z_$][\w$]*$/.test(n) && n !== 'default' && n !== '__esModule') names.add(n);
        };
        if (lexerParse) {
          try {
            const { exports: e, reexports: re } = lexerParse(body);
            for (const n of [...e, ...re]) addName(n);
          } catch { /* fall through to regex */ }
        }
        for (const n of harvestCjsNames(body)) addName(n);
        // Follow common dynamic-re-export patterns to inner
        // wrappers. Each captures a `require_Y` identifier whose
        // body should also be harvested.
        const patterns: RegExp[] = [
          /__exportStar\s*\(\s*require_([A-Za-z_$][\w$]*)\s*\(/g,                  // tslib.__exportStar
          /Object\.keys\s*\(\s*require_([A-Za-z_$][\w$]*)\s*\(/g,                  // Object.keys(mod).forEach(...)
          /Object\.assign\s*\([^,]+,\s*require_([A-Za-z_$][\w$]*)\s*\(/g,          // Object.assign(exports, mod)
          /__reExport\s*\([^,]+,\s*__toESM\s*\(\s*require_([A-Za-z_$][\w$]*)\s*\(/g,
        ];
        for (const pat of patterns) {
          for (const m of body.matchAll(pat)) {
            for (const n of harvestAll(m[1], seen)) names.add(n);
          }
        }
        return Array.from(names);
      };
      const lexWrapper = (requireName: string): string[] => {
        return harvestAll(requireName, new Set<string>());
      };
      const token = Math.floor(Math.random() * 1e9).toString(36);

      // Shape detection. Three mutually-handled cases:
      //   A) Entry CJS: bundle ends with `export default
      //      [__toESM(]require_X()`. Synthesize named exports
      //      from require_X()'s CJS source.
      //   B) __reExport chain: mixed ESM/CJS package like
      //      react-router-dom v7 where index.mjs does
      //      `export * from 'cjs-pkg'`. esbuild lowers this to
      //      `__reExport(dst, __toESM(require_Y()))` — a runtime
      //      property copy that the browser module loader can't
      //      introspect. Synthesize static `export { … }` bindings
      //      for each re-exported name.
      //   C) Native ESM: promote top-level `var X = …` to
      //      `export var X = …` when metafile / lexer / regex
      //      harvester reports X should be exported but the
      //      bundle didn't emit it statically.
      const entryRequire = extractEntryRequireName(f.text);
      // Find every source of a `__reExport(...)` call. esbuild
      // emits either:
      //   (i)  inline: `__reExport(X_exports, __toESM(require_Y()))`
      //   (ii) via a cached var: `var import_Y = __toESM(require_Y()[, 1]);`
      //        then `__reExport(X_exports, import_Y);`
      // We collect the underlying require_Y names either way so
      // the lexer can harvest the CJS source's exports.
      const reExportSources: string[] = [];
      const addSource = (name: string) => {
        if (name && !reExportSources.includes(name)) reExportSources.push(name);
      };
      // Build ident → require_Y map for case (ii).
      const identToRequire = new Map<string, string>();
      for (const m of f.text.matchAll(/\b(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*__toESM\s*\(\s*require_([A-Za-z_$][\w$]*)\s*\(/g)) {
        identToRequire.set(m[1], m[2]);
      }
      // Case (i): inline __toESM(require_Y())
      for (const m of f.text.matchAll(/__reExport\s*\([^,]+,\s*__toESM\s*\(\s*require_([A-Za-z_$][\w$]*)\s*\(/g)) {
        addSource(m[1]);
      }
      // Case (ii): __reExport(X, ident)
      for (const m of f.text.matchAll(/__reExport\s*\([^,]+,\s*([A-Za-z_$][\w$]*)\s*(?:,|\))/g)) {
        const ident = m[1];
        const req = identToRequire.get(ident);
        if (req) addSource(req);
      }

      if (entryRequire) {
        // Case A — unchanged from prior logic.
        const metaNames = findMetaExports(f.path).filter((n) => n !== 'default');
        let names = metaNames.length ? metaNames : lexWrapper(entryRequire);
        if (names.length === 0) names = harvestCjsNames(f.text);
        names = names.filter((n) => !alreadyExported.has(n));
        if (names.length === 0) return f;

        const defaultSymbol = '__wcCjsDefault_' + token;
        const prefix = '__wcCjsX_' + token + '_';
        const decls = names.map((n) =>
          `const ${prefix}${sanitizeIdent(n)} = ${defaultSymbol} && ${defaultSymbol}[${JSON.stringify(n)}];`
        ).join('\n');
        const reexports = `export {\n${
          names.map((n) => `  ${prefix}${sanitizeIdent(n)} as ${sanitizeIdent(n)}`).join(',\n')
        }\n};`;
        const additions =
          '\n// wc-vfs: synthetic CJS → ESM named exports\n' +
          `const ${defaultSymbol} = require_${entryRequire}?.();\n` +
          decls + '\n' + reexports + '\n';
        const idx = f.text.lastIndexOf('export default');
        const newText = f.text.slice(0, idx) + additions + f.text.slice(idx);
        return { ...f, text: newText, contents: new TextEncoder().encode(newText) };
      }

      if (reExportSources.length > 0) {
        // Case B. For each `__reExport(..., __toESM(require_Y()))`
        // call, harvest names from Y's CJS source via the lexer
        // and emit `const alias = require_Y().Name; export
        // { alias as Name }`. Invoking require_Y() a second time
        // is free: __commonJS memoizes.
        const claimed = new Set<string>(alreadyExported);
        const pieces: string[] = [];
        const exportPairs: string[] = [];
        for (const requireName of reExportSources) {
          const names = lexWrapper(requireName).filter((n) => !claimed.has(n));
          if (names.length === 0) continue;
          const srcSymbol = `__wcReSrc_${token}_${requireName}`;
          const prefix = `__wcReX_${token}_${requireName}_`;
          pieces.push(`const ${srcSymbol} = require_${requireName}?.();`);
          for (const n of names) {
            const ident = sanitizeIdent(n);
            pieces.push(
              `const ${prefix}${ident} = ${srcSymbol} ? ${srcSymbol}[${JSON.stringify(n)}] : void 0;`
            );
            exportPairs.push(`  ${prefix}${ident} as ${ident}`);
            claimed.add(n);
          }
        }
        if (pieces.length > 0) {
          const additions =
            '\n// wc-vfs: synthetic __reExport CJS → ESM named exports\n' +
            pieces.join('\n') + '\n' +
            `export {\n${exportPairs.join(',\n')}\n};\n`;
          const newText = f.text + additions;
          return { ...f, text: newText, contents: new TextEncoder().encode(newText) };
        }
        // Fall through to Case C if no usable names came out of lexer.
      }

      // Case C — native-ESM promotion.
      const metaNames = findMetaExports(f.path).filter((n) => n !== 'default');
      let names = metaNames.length ? metaNames : cjsLexerNames(f.text);
      if (names.length === 0) names = harvestCjsNames(f.text);
      names = names.filter((n) => !alreadyExported.has(n));
      if (names.length === 0) return f;
      let newText = f.text;
      const missing: string[] = [];
      for (const n of names) {
        const ident = sanitizeIdent(n);
        const pat = new RegExp(`(^|\\n)(var|let|const)\\s+${ident}\\s*=`);
        if (pat.test(newText)) {
          newText = newText.replace(pat, (_, head, kw) => `${head}export ${kw} ${ident} =`);
        } else {
          missing.push(n);
        }
      }
      if (missing.length > 0) {
        log('unpromotable names for ' + f.path + ': ' + missing.join(','));
      }
      return { ...f, text: newText, contents: new TextEncoder().encode(newText) };
    });
    // If the caller asked for write:true OR gave us an outdir, emit
    // the files into the VFS so Vite's dep-optimizer can find them
    // on the next subresource fetch.
    const shouldWrite = options.write !== false && !!vfs.write;
    if (shouldWrite && vfs.write) {
      for (const f of outputFiles) {
        const p = f.path.startsWith('/') ? f.path : '/' + f.path;
        // mkdir -p the parent.
        const parent = p.slice(0, p.lastIndexOf('/'));
        try { vfs.mkdir?.(parent); } catch { /* best-effort */ }
        try { vfs.write(p, f.text); } catch { /* best-effort */ }
      }
    }
    // IMPORTANT: pass the REAL esbuild metafile through when it
    // exists — Vite's transformCjsImport / interopNamedImports
    // reads `metafile.outputs[path].exports` to decide whether a
    // dep needs an interop wrapper (single default export) or can
    // be imported by name. If we wrap every output in a tolerant
    // Proxy that defaults to `exports: []`, Vite thinks the dep
    // has no named exports and generates the wrong import shape —
    // which is how ethers ended up failing with "module does not
    // provide an export named 'BrowserProvider'" even after
    // bundling succeeded. Tolerant* stays only as the DEFAULT for
    // keys the real metafile doesn't contain.
    const rawInputs = (buildResult.metafile?.inputs ?? {}) as Record<string, { bytes: number; imports: unknown[]; format?: string }>;
    const rawOutputs = (buildResult.metafile?.outputs ?? {}) as Record<string, { imports: unknown[]; exports: unknown[]; inputs: Record<string, { bytesInOutput: number }>; bytes: number; entryPoint?: string }>;
    // P12b: esbuild keys metafile entries by NAMESPACE:path, and ours is
    // `wc-vfs`. Vite takes Object.keys(metafile.inputs) as
    // configFileDependencies and hands them straight to
    // `server.watcher.add()`, so the prefix arrives as a relative path and is
    // resolved against the project root — observed live in the Remix row:
    //   watcher-add "/home/project/wc-vfs:/home/project"
    //   watcher-add "/home/project/wc-vfs:"
    // Those are directories that do not exist, so the config file itself ends
    // up unwatched while chokidar tracks nonsense. Strip the namespace so the
    // keys are the real absolute VFS paths esbuild would have emitted natively.
    const stripNs = <T>(rec: Record<string, T>): Record<string, T> => {
      const out: Record<string, T> = {};
      for (const [k, v] of Object.entries(rec)) out[k.replace(/^wc-vfs:/, '')] = v;
      return out;
    };
    const realInputs = stripNs(rawInputs);
    const realOutputs = Object.fromEntries(
      Object.entries(stripNs(rawOutputs)).map(([k, v]) => [
        k,
        v && typeof v === 'object' && v.inputs ? { ...v, inputs: stripNs(v.inputs) } : v,
      ]),
    ) as typeof rawOutputs;
    return {
      errors: buildResult.errors ?? [],
      warnings: buildResult.warnings ?? [],
      outputFiles,
      metafile: {
        inputs: tolerantInputs(realInputs),
        outputs: tolerantOutputs(realOutputs),
      },
    };
  };

  const mod = {
    version: '0.28.0-webcontainer-wasm',

    transform: async (input: string | Uint8Array, options?: Record<string, unknown>) => {
      const src = typeof input === 'string' ? input : new TextDecoder().decode(input);
      // Route JSX / TSX / TS through esbuild-wasm so Vite's
      // @vitejs/plugin-react + import-analysis pass get real JS.
      // Plain .js goes through the passthrough because there's
      // nothing to transform and booting the wasm module has a
      // fixed cost.
      const loader = (options as { loader?: string } | undefined)?.loader;
      const needsTransform = loader === 'jsx' || loader === 'tsx' || loader === 'ts';
      if (needsTransform) {
        try {
          await maybeRecycle();
    const wasm = await initWasm();
          const result = await wasm.transform(src, { ...options, loader });
          // Phase 11 — populate the sync cache so the kernel's
          // require() flow can pick up the same transform without
          // duplicating the wasm call.
          transformCache.set(cacheKey(src, loader as TransformLoader), {
            code: result.code,
            map: result.map,
          });
          return { code: result.code, map: result.map, warnings: result.warnings ?? [] };
        } catch (err) {
          // Fall through to passthrough so the request doesn't 500;
          // callers will still see broken output at import-analysis
          // time but at least the failure mode has a clear label.
          const stderr = (globalThis as { __wc_host_process?: { stderr?: { write: (s: string) => void } } }).__wc_host_process?.stderr;
          stderr?.write(`[esbuild-stub] wasm transform failed: ${(err as Error).message}\n`);
        }
      }
      return passthroughTransform(src, (options as { define?: unknown } | undefined)?.define);
    },

    transformSync: (input: string | Uint8Array) => {
      // esbuild-wasm browser mode can't do sync. Rather than throw,
      // return the input verbatim — callers that rely on transform
      // output for .ts/.jsx will surface syntax errors later; callers
      // that just want any string back (Vite's banner injection) keep
      // working.
      const src = typeof input === 'string' ? input : new TextDecoder().decode(input);
      return passthroughTransform(src);
    },

    build: async (options: Record<string, unknown>) => {
      // Try a real esbuild-wasm bundle first. Vite's dep-optimizer
      // calls `esbuild.build({ entryPoints, bundle: true, outdir:
      // '.vite/deps', write: true, … })` and then expects the output
      // files to exist on disk so the browser can import them.
      // Without real bundling every `.vite/deps/<pkg>.js` 404s and
      // the iframe's React imports fail.
      const realResult = await runRealBuild(options).catch((err) => {
        const stderr = (globalThis as { __wc_host_process?: { stderr?: { write: (s: string) => void } } }).__wc_host_process?.stderr;
        stderr?.write(`[esbuild-stub] real build failed: ${(err as Error).message}\n`);
        return null;
      });
      if (realResult) return realResult;
      // Fallback: passthrough — keeps Vite's config bundling path
      // alive even when the wasm build fails.
      const outputFiles: Array<{ path: string; text: string; contents: Uint8Array; hash: string }> = [];
      const inputs: Record<string, { bytes: number; imports: unknown[]; format?: string }> = {};
      const outputs: Record<string, { imports: unknown[]; exports: unknown[]; inputs: Record<string, { bytesInOutput: number }>; bytes: number; entryPoint?: string }> = {};
      const entryPoints = (options as { entryPoints?: string[] | Record<string, string> }).entryPoints;
      const entryList = Array.isArray(entryPoints)
        ? entryPoints
        : entryPoints && typeof entryPoints === 'object'
          ? Object.values(entryPoints)
          : [];
      for (const entry of entryList) {
        let text = '';
        if (readFromVfs) {
          try { text = readFromVfs(entry); } catch { /* emit empty */ }
        }
        outputFiles.push({
          path: entry,
          text,
          contents: new TextEncoder().encode(text),
          hash: '0',
        });
        inputs[entry] = { bytes: text.length, imports: [], format: 'esm' };
        outputs[entry] = {
          imports: [],
          exports: [],
          entryPoint: entry,
          inputs: { [entry]: { bytesInOutput: text.length } },
          bytes: text.length,
        };
      }
      if (outputFiles.length === 0) {
        outputFiles.push({ path: '<stub>', text: '', contents: new Uint8Array(), hash: '0' });
      }
      return {
        errors: [],
        warnings: [{ text: '[webcontainer] esbuild.build passthrough — no real bundling.' }],
        outputFiles,
        metafile: { inputs: tolerantInputs(inputs), outputs: tolerantOutputs(outputs) },
      };
    },

    buildSync: () => {
      const err = new Error(
        '[webcontainer] esbuild.buildSync is not supported — esbuild-wasm browser mode is async-only.'
      ) as Error & { code?: string };
      err.code = 'ERR_WEBCONTAINER_NO_SYNC_ESBUILD';
      throw err;
    },

    context: async (options: Record<string, unknown>) => {
      // Fake context — rebuild() mirrors build() so Vite's dep
      // optimizer (which reads `metafile.inputs[path].imports` and
      // `metafile.outputs[path].inputs`) has enough structure to
      // walk without crashing on `undefined.imports`.
      const doRebuild = async () => {
        // Same real-build pipeline used by the top-level build().
        const real = await runRealBuild(options).catch(() => null);
        if (real) return real;
        // Fallback: passthrough shape so Vite's dep-optimizer at
        // least has something to walk.
        const entryPoints = (options as { entryPoints?: string[] | Record<string, string> }).entryPoints;
        const entryList = Array.isArray(entryPoints)
          ? entryPoints
          : entryPoints && typeof entryPoints === 'object'
            ? Object.values(entryPoints)
            : [];
        const inputs: Record<string, { bytes: number; imports: unknown[]; format?: string }> = {};
        const outputs: Record<string, { imports: unknown[]; exports: unknown[]; inputs: Record<string, { bytesInOutput: number }>; bytes: number; entryPoint?: string }> = {};
        const outputFiles: Array<{ path: string; text: string; contents: Uint8Array; hash: string }> = [];
        for (const entry of entryList) {
          let text = '';
          if (readFromVfs) {
            try { text = readFromVfs(entry); } catch { /* empty */ }
          }
          outputFiles.push({
            path: entry,
            text,
            contents: new TextEncoder().encode(text),
            hash: '0',
          });
          inputs[entry] = { bytes: text.length, imports: [], format: 'esm' };
          outputs[entry] = {
            imports: [],
            exports: [],
            entryPoint: entry,
            inputs: { [entry]: { bytesInOutput: text.length } },
            bytes: text.length,
          };
        }
        return {
          errors: [],
          warnings: [],
          outputFiles,
          metafile: { inputs: tolerantInputs(inputs), outputs: tolerantOutputs(outputs) },
        };
      };
      return {
        rebuild: doRebuild,
        watch: async () => {},
        serve: async () => ({ host: 'localhost', port: 0, errors: [], warnings: [] }),
        dispose: async () => {},
        cancel: async () => {},
      };
    },

    formatMessages: async (messages: unknown[]) => {
      return (messages ?? []).map((m) => {
        const msg = m as { text?: string; location?: { file?: string; line?: number } } | null;
        if (!msg) return '';
        const loc = msg.location ? `${msg.location.file ?? ''}:${msg.location.line ?? 0}: ` : '';
        return `${loc}${msg.text ?? ''}`;
      });
    },

    formatMessagesSync: (messages: unknown[]) => {
      return (messages ?? []).map((m) => {
        const msg = m as { text?: string } | null;
        return msg?.text ?? '';
      });
    },

    analyzeMetafile: async (_metafile: string | object) => '',

    analyzeMetafileSync: () => '',

    initialize: async () => { /* lazy — loadEsbuildWasm does this */ },

    stop: () => { /* async services aren't held open in our stub */ },

    // default export so `import esbuild from 'esbuild'` works the same
    // way as named imports.
    __esModule: true,
  };
  (mod as { default?: unknown }).default = mod;
  return mod;
}

/**
 * Phase 2 — CJS ↔ ESM interop battery.
 *
 * Each case pairs a producer module (either CJS `module.exports` or
 * ESM `export`) with a consumer (the mirror shape) and asserts the
 * consumer sees the producer's values through our require() /
 * __wc_importESM pipeline.
 *
 * The fixtures are written to the real VFS so require() walks the
 * actual node-runtime resolution + transform path. Using a scratch
 * cwd keeps each case independent of the others.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function loadRealKernel(workdir = 'interop'): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const mod = await WebAssembly.compile(bytes);
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath);
  await wasmModule.default(mod);
  return new wasmModule.Kernel(workdir) as KernelWasm;
}

async function readAllOutput(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch { /* closed */ }
  reader.releaseLock();
  return chunks.join('');
}

let kernel: KernelWasm;
let manager: WorkerManager;
let caseId = 0;

/**
 * Strip the common leading indentation from a template literal so
 * fixture code lands in the VFS as real source (no leading spaces
 * before `import`/`export` statements, which would defeat our
 * `looksLikeESM` line-start check).
 */
function dedent(s: string): string {
  const lines = s.replace(/^\n/, '').replace(/\n\s*$/, '').split('\n');
  const indents = lines
    .filter((l) => l.trim().length > 0)
    .map((l) => l.match(/^ */)![0].length);
  const min = indents.length === 0 ? 0 : Math.min(...indents);
  return lines.map((l) => l.slice(min)).join('\n');
}

/** Mount a tree of files under a fresh subdirectory and return its absolute path. */
function scratchDir(files: Record<string, string>): string {
  const dir = `${kernel.workdir}/c${++caseId}`;
  kernel.fs_mkdir(dir, true);
  for (const [rel, contents] of Object.entries(files)) {
    const abs = `${dir}/${rel}`;
    const parent = abs.slice(0, abs.lastIndexOf('/'));
    if (parent !== dir) kernel.fs_mkdir(parent, true);
    kernel.fs_write_file_str(abs, dedent(contents));
  }
  return dir;
}

async function runEntry(dir: string, entry = 'entry.mjs'): Promise<string> {
  const proc = manager.spawn('node', [`${dir}/${entry}`], dir);
  const out = await readAllOutput(proc);
  const code = await proc.exit;
  if (code !== 0) throw new Error(`exit=${code} output=${out}`);
  return out;
}

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

describe('Phase 2 — CJS ↔ ESM interop', () => {
  /*
   * P26a — a `{browser, default}` exports entry with NO `node` key.
   *
   * Measured against react-dom@18.3.1 (via remix's built server):
   *     "./server": { "deno": …browser, "worker": …browser,
   *                   "browser": "./server.browser.js",
   *                   "default": "./server.node.js" }
   * The NODE build lives under `default`; there is no `node` key to prefer.
   * Our order put `browser` ahead of `default`, so a guest node process got
   * server.browser.js — which ships renderToReadableStream and NOT
   * renderToPipeableStream, the API remix's document render calls. Real Node
   * never matches `browser` and takes `default`, so it works there.
   */
  it('resolves react-dom/server to the node build, not the browser build', async () => {
    const dir = scratchDir({
      'node_modules/react-dom/package.json': `{
        "name": "react-dom",
        "exports": { "./server": { "deno": "./server.browser.js", "worker": "./server.browser.js", "browser": "./server.browser.js", "default": "./server.node.js" } }
      }`,
      'node_modules/react-dom/server.browser.js': `exports.renderToReadableStream = () => 'BROWSER';`,
      'node_modules/react-dom/server.node.js': `exports.renderToPipeableStream = () => 'NODE';`,
      'consumer.cjs': `
        const s = require('react-dom/server');
        console.log('pick=' + (typeof s.renderToPipeableStream === 'function' ? s.renderToPipeableStream() : 'MISSING'));
      `,
      'entry.mjs': `import './consumer.cjs';`,
    });
    const out = await runEntry(dir);
    expect(out).toContain('pick=NODE');
  });

  /*
   * The grace case the browser condition exists for: a package shipping ONLY
   * a browser build (no default) must still resolve. This pins that the fix
   * above does not cost it.
   */
  it('still resolves a browser-only entry when no default exists', async () => {
    const dir = scratchDir({
      'node_modules/bonly/package.json': `{
        "name": "bonly",
        "exports": { "./x": { "browser": "./x.browser.js" } }
      }`,
      'node_modules/bonly/x.browser.js': `exports.tag = () => 'BROWSER-ONLY';`,
      'consumer.cjs': `console.log('tag=' + require('bonly/x').tag());`,
      'entry.mjs': `import './consumer.cjs';`,
    });
    const out = await runEntry(dir);
    expect(out).toContain('tag=BROWSER-ONLY');
  });

  /*
   * P22c — parent-relative DYNAMIC import between sibling directories.
   *
   * Measured against nuxt's built output (P18b/P22c): nitro's lazy route
   * loader in chunks/nitro/nitro.mjs does `import('../routes/renderer.mjs')`,
   * the target EXISTS (readdir shows it), and our runtime throws
   * `Cannot find module '../routes/renderer.mjs'` on every request.
   *
   * STATUS: these two rows PASS — they refute the two candidate mechanisms
   * (plain sibling-relative resolution; deferred call on a detached stack
   * after other modules shift state) and pin that both shapes WORK. The real
   * trigger in nitro's output is still unidentified; whatever it is, it is
   * narrower than either of these. Kept as working-behavior pins.
   */
  /*
   * v2 — the import fires on a DETACHED stack, at "request time": deferred via
   * setTimeout after OTHER modules from other directories have evaluated.
   * If the import() rewrite resolves against some mutable current-module state
   * instead of the defining file's dir, the base is whatever loaded last and
   * this fails exactly like nitro does.
   */
  /*
   * v3 — THE ACTUAL nitro emit, captured from the built output (P23a):
   *     const _lazy_tFbwAr = () => import('../routes/renderer.mjs')
   *       .then(function (n) { return n.r; });
   * Differences from the two passing pins: NO await, NO async wrapper — the
   * ImportExpression is the OBJECT of a .then() member-call chain and the
   * arrow returns the raw promise. If the rewrite only catches await-ed or
   * statement-position import(), this shape falls through.
   */
  /*
   * v4 — the NESTING: nitro.mjs is itself loaded via DYNAMIC import from
   * index.mjs, and the failing '../routes/renderer.mjs' is a nested dynamic
   * import inside that dynamically-imported module. If nested dynamic imports
   * resolve against the FIRST importer's dirname instead of the defining
   * file's, '../routes/…' escapes to the wrong directory — producing exactly
   * `Cannot find module '../routes/renderer.mjs'` with the target present.
   */
  /*
   * v5 — THE REAL TRIGGER (P23a, found by walking the H3Error cause chain):
   *     Cannot find module '…/.output/server/node_modules/vue-bundle-renderer/dist/runtime.cjs'
   * The package declares BOTH exports conditions, but nitro's dependency
   * tracer only ships the files the IMPORT graph references — runtime.mjs
   * exists, runtime.cjs does not. Our resolver picks the `require` condition
   * even for ESM import() and lands on the absent file. Real Node uses the
   * `import` condition and works. Mimics the traced output exactly:
   * both conditions declared, only the import target shipped.
   */
  it('falls back to the import condition when the require-condition target is absent', async () => {
    const dir = scratchDir({
      'node_modules/vbr/package.json': `{
        "name": "vbr", "type": "module",
        "exports": { "./runtime": { "import": "./dist/runtime.mjs", "require": "./dist/runtime.cjs" } }
      }`,
      'node_modules/vbr/dist/runtime.mjs': `export const ok = () => 'VBR-ESM';`,
      'chunks/routes/renderer.mjs': `
        import { ok } from 'vbr/runtime';
        export const r = () => ok();
      `,
      'chunks/nitro/loader.mjs': `
        const _lazy = () => import('../routes/renderer.mjs').then(function (n) { return n.r; });
        export async function run() { const r = await _lazy(); return r(); }
      `,
      'entry.mjs': `
        const mod = await import('./chunks/nitro/loader.mjs');
        console.log('out=' + await mod.run());
      `,
    });
    const out = await runEntry(dir);
    expect(out).toContain('out=VBR-ESM');
  });

  it('resolves a nested dynamic import inside a dynamically-imported module', async () => {
    const dir = scratchDir({
      'chunks/nitro/loader.mjs': `
        const _lazy = () => import('../routes/renderer.mjs').then(function (n) { return n.r; });
        export async function run() { const r = await _lazy(); return r(); }
      `,
      'chunks/routes/renderer.mjs': `export const r = () => 'NESTED-DYNAMIC';`,
      'entry.mjs': `
        const mod = await import('./chunks/nitro/loader.mjs');
        console.log('out=' + await mod.run());
      `,
    });
    const out = await runEntry(dir);
    expect(out).toContain('out=NESTED-DYNAMIC');
  });

  it('resolves a bare import().then() chain (the nitro lazy-route emit)', async () => {
    const dir = scratchDir({
      'chunks/nitro/loader.mjs': `
        const _lazy = () => import('../routes/renderer.mjs').then(function (n) { return n.r; });
        export async function run() { const r = await _lazy(); return r(); }
      `,
      'chunks/routes/renderer.mjs': `export const r = () => 'CHAINED-RENDERED';`,
      'entry.mjs': `
        import { run } from './chunks/nitro/loader.mjs';
        console.log('out=' + await run());
      `,
    });
    const out = await runEntry(dir);
    expect(out).toContain('out=CHAINED-RENDERED');
  });

  it('resolves a parent-relative dynamic import on a detached stack after other modules load', async () => {
    const dir = scratchDir({
      'chunks/nitro/loader.mjs': `
        export function makeHandler() {
          return async () => {
            const m = await import('../routes/renderer.mjs');
            return m.render();
          };
        }
      `,
      'chunks/routes/renderer.mjs': `export function render() { return 'DEFERRED-RENDERED'; }`,
      'elsewhere/deep/mod.mjs': `export const other = 1;`,
      'entry.mjs': `
        import { makeHandler } from './chunks/nitro/loader.mjs';
        const handler = makeHandler();
        // Shift whatever "current module" state exists before the deferred call.
        await import('./elsewhere/deep/mod.mjs');
        const out = await new Promise((resolve, reject) => {
          setTimeout(() => handler().then(resolve, reject), 10);
        });
        console.log('out=' + out);
      `,
    });
    const out = await runEntry(dir);
    expect(out).toContain('out=DEFERRED-RENDERED');
  });

  it('resolves a parent-relative dynamic import between sibling dirs', async () => {
    const dir = scratchDir({
      'chunks/nitro/loader.mjs': `
        export async function load() {
          const m = await import('../routes/renderer.mjs');
          return m.render();
        }
      `,
      'chunks/routes/renderer.mjs': `export function render() { return 'RENDERED'; }`,
      'entry.mjs': `
        import { load } from './chunks/nitro/loader.mjs';
        console.log('out=' + await load());
      `,
    });
    const out = await runEntry(dir);
    expect(out).toContain('out=RENDERED');
  });

  /*
   * P22d — Babel's regeneratorRuntime consumption shape.
   *
   * Measured against @21epub/antd-resource-lib (after the createSuper fix):
   *     TypeError: Cannot read properties of undefined (reading 'mark')
   * at rc-upload's `(0, _regeneratorRuntime2.default)().mark(...)`. Real Node
   * loads the same files fine (fn() returns an object with .mark).
   *
   * The real helpers file is the comma-assign export pattern plus sibling
   * requires; `_regeneratorRuntime2` is produced by OUR intercepted
   * interopRequireDefault. This row mirrors that exact chain package-free.
   */
  /*
   * The FIRST version of this row used a fake specifier and PASSED — refuting
   * the assumed comma-assign mechanism. The trigger is the SPECIFIER: a
   * catch-all intercept (node-runtime ~1877) returns an identity stub for any
   * '@babel/runtime/helpers/*' not in the explicit list — even when the REAL
   * helper file is right there on disk. identity() with no args is undefined,
   * hence "reading 'mark'" in rc-upload. The row now uses the real specifier
   * with the real file present, which is the shape that must work.
   */
  it('an unstubbed @babel/runtime helper present on disk is loaded, not shadowed by the identity catch-all', async () => {
    const dir = scratchDir({
      'node_modules/@babel/runtime/helpers/regeneratorRuntime.js': `
        function _rt() {
          var impl = { mark: function (f) { return f; } };
          module.exports = function () { return impl; };
          module.exports.__esModule = true;
          module.exports["default"] = module.exports;
          return impl;
        }
        module.exports = _rt, module.exports.__esModule = true, module.exports["default"] = module.exports;
      `,
      'consumer.cjs': `
        var _interop = require('@babel/runtime/helpers/interopRequireDefault').default;
        var _rt2 = _interop(require('@babel/runtime/helpers/regeneratorRuntime'));
        var runtime = (0, _rt2.default)();
        console.log('typeof=' + typeof runtime + ' mark=' + typeof runtime.mark);
      `,
      'entry.mjs': `import './consumer.cjs';`,
    });
    const out = await runEntry(dir);
    expect(out).toContain('typeof=object mark=function');
  });

  it('regeneratorRuntime-style comma-assign export survives interopRequireDefault().default()', async () => {
    const dir = scratchDir({
      'node_modules/@babel/runtime/helpers/interopRequireDefault.js': `
        // never loaded — the runtime intercepts this specifier; present so
        // resolution succeeds if interception is ever removed.
        module.exports = function (obj) { return obj && obj.__esModule ? obj : { default: obj }; };
      `,
      'node_modules/fake-regen/rt.js': `
        var sibling = require('./sib.js');
        function _rt() {
          var impl = { mark: function (f) { return f; }, tag: sibling.tag };
          module.exports = function () { return impl; };
          module.exports.__esModule = true;
          module.exports["default"] = module.exports;
          return impl;
        }
        module.exports = _rt, module.exports.__esModule = true, module.exports["default"] = module.exports;
      `,
      'node_modules/fake-regen/sib.js': `exports.tag = 'SIB';`,
      'consumer.cjs': `
        var _interop = require('@babel/runtime/helpers/interopRequireDefault').default;
        var _rt2 = _interop(require('fake-regen/rt.js'));
        var runtime = (0, _rt2.default)();
        console.log('typeof=' + typeof runtime + ' mark=' + typeof runtime.mark + ' tag=' + runtime.tag);
      `,
      'entry.mjs': `import './consumer.cjs';`,
    });
    const out = await runEntry(dir);
    expect(out).toContain('typeof=object mark=function tag=SIB');
  });

  /*
   * P21d — Babel's `createSuper` helper: a subclass constructor calling super().
   *
   * Measured 2026-08-12 against @21epub/antd-resource-lib, which loads fine in
   * real Node and dies here with `RangeError: Maximum call stack size exceeded`.
   * The trace names our own frames wrapping the failing constructor:
   *     node-runtime.ts:1809  (the classCallCheck stub)
   *     node-runtime.ts:1774  (babelHelper's `wrapped`)
   *     Color  @rc-component/color-picker/lib/color.js:44
   *
   * That file is the canonical Babel subclass emit:
   *     var _super = (0, _createSuper2.default)(Color);
   *     function Color(color) {
   *       (0, _classCallCheck2.default)(this, Color);
   *       return _super.call(this, convertHsb2Hsv(color));
   *     }
   *
   * We stub every PIECE of that pattern — getPrototypeOf, inherits,
   * possibleConstructorReturn, classCallCheck — but NOT `createSuper` itself,
   * so it alone falls through to the real @babel/runtime package. A subclass
   * built from a mix of our stubs and the real helper recurses.
   *
   * This row uses the emit shape, not the package, so it stays valid if the
   * package changes.
   */
  it('supports the Babel createSuper subclass emit', async () => {
    const dir = scratchDir({
      'sub.cjs': `
        var _classCallCheck = require('@babel/runtime/helpers/classCallCheck');
        var _inherits = require('@babel/runtime/helpers/inherits');
        var _createSuper = require('@babel/runtime/helpers/createSuper');
        function Base(v) { this.v = v; }
        function Sub(v) {
          _classCallCheck(this, Sub);
          return _super.call(this, v * 2);
        }
        _inherits(Sub, Base);
        var _super = _createSuper(Sub);
        module.exports = { Sub: Sub };
      `,
      'entry.mjs': `
        import mod from './sub.cjs';
        const s = new mod.Sub(21);
        console.log('v=' + s.v);
      `,
    });
    const out = await runEntry(dir);
    expect(out).toContain('v=42');
  });

  // --------------------------------------------------------------
  // P19c — the shape that breaks `remix-serve` on a built Remix app.
  //
  // @remix-run/web-stream's `lib.node.js` is:
  //     import streams from "./stream.cjs"
  //     export const { ReadableStream, ... } = streams
  // and @remix-run/web-blob then does `class BlobStream extends
  // ReadableStream`. Measured 2026-08-02, serving Remix's build:
  //     TypeError: Class extends value undefined is not a constructor or null
  //
  // Three separate things have to hold, and a plain "default import of
  // CJS" case tests only the first: the default binding must BE
  // module.exports, a re-export destructured from it must carry the
  // named values, and the result must be usable as a class heritage
  // (i.e. a real constructor, not a Proxy/getter that yields undefined).
  // --------------------------------------------------------------
  it('re-exports named values destructured from a CJS default import, usable as a class heritage', async () => {
    const dir = scratchDir({
      'stream.cjs': `
        class ReadableStream { constructor() { this.tag = 'RS'; } }
        module.exports = { ReadableStream, other: 1 };
      `,
      'lib.node.js': `
        import streams from './stream.cjs';
        export const { ReadableStream } = streams;
      `,
      'entry.mjs': `
        import { ReadableStream } from './lib.node.js';
        console.log('typeof=' + typeof ReadableStream);
        class BlobStream extends ReadableStream {}
        console.log('tag=' + new BlobStream().tag);
      `,
    });
    const out = await runEntry(dir);
    expect(out).toContain('typeof=function');
    expect(out).toContain('tag=RS');
  });

  // --------------------------------------------------------------
  // Producer: CJS `module.exports = fn`
  // Consumer: ESM `import fn from …`
  // This is the most common CJS-consumed-from-ESM shape. Node's
  // behaviour is to bind the default import to `module.exports` when
  // the CJS module has no `default` property of its own.
  // --------------------------------------------------------------
  it('default-imports a CJS `module.exports = fn` as the callable itself', async () => {
    const dir = scratchDir({
      'producer.cjs': `module.exports = function add(a, b) { return a + b; };`,
      'entry.mjs': `
        import add from './producer.cjs';
        process.stdout.write(String(add(2, 3)));
      `,
    });
    expect(await runEntry(dir)).toBe('5');
  });

  // --------------------------------------------------------------
  // Producer: CJS `module.exports = { fn, x }`
  // Consumer: ESM named import
  // Real Node gives you `fn` back directly because the `exports`
  // object has real keys. Our require() path sets up the CJS exports
  // object the same way; the ESM transform's `const { fn } = require(…)`
  // lands on the plain object.
  // --------------------------------------------------------------
  it('named-imports from CJS `module.exports = { … }`', async () => {
    const dir = scratchDir({
      'producer.cjs': `module.exports = { fn: () => 'cjs-fn', x: 42 };`,
      'entry.mjs': `
        import { fn, x } from './producer.cjs';
        process.stdout.write(fn() + ':' + x);
      `,
    });
    expect(await runEntry(dir)).toBe('cjs-fn:42');
  });

  // --------------------------------------------------------------
  // Producer: CJS transpiled from ESM — has both `.default` and
  // the `__esModule: true` marker. Some bundlers emit this shape.
  // Consumer: ESM `import fn from …` should land on `.default`,
  // not the whole module. Our transform prefers `.default` when it
  // exists, which matches Node's `__esModule` handling.
  // --------------------------------------------------------------
  it('default-imports `__esModule`-marked CJS through `.default`', async () => {
    const dir = scratchDir({
      'producer.cjs': `
        Object.defineProperty(exports, '__esModule', { value: true });
        exports.default = function greet(name) { return 'hi ' + name; };
        exports.extra = 'side';
      `,
      'entry.mjs': `
        import greet from './producer.cjs';
        import { extra } from './producer.cjs';
        process.stdout.write(greet('world') + '|' + extra);
      `,
    });
    expect(await runEntry(dir)).toBe('hi world|side');
  });

  // --------------------------------------------------------------
  // Producer: ESM with `export { foo } from './inner.js'` (re-export)
  // Consumer: ESM named import
  // Re-exports must forward bindings so the consumer sees the inner
  // module's value, not undefined.
  // --------------------------------------------------------------
  it('forwards `export { x } from …` re-exports', async () => {
    const dir = scratchDir({
      'inner.mjs': `export const x = 'inner-value';`,
      'reexport.mjs': `export { x } from './inner.mjs';`,
      'entry.mjs': `
        import { x } from './reexport.mjs';
        process.stdout.write(x);
      `,
    });
    expect(await runEntry(dir)).toBe('inner-value');
  });

  // --------------------------------------------------------------
  // Producer: ESM `export * from './inner.js'`
  // Consumer: ESM named imports
  // A star re-export has to hoist every inner named export onto the
  // re-exporter's namespace. This pins that the AST transform's
  // `rewriteStarExport` emits a forwarder that preserves all keys.
  // --------------------------------------------------------------
  it('star-re-exports preserve all inner names', async () => {
    const dir = scratchDir({
      'inner.mjs': `
        export const a = 1;
        export const b = 2;
      `,
      'reexport.mjs': `export * from './inner.mjs';`,
      'entry.mjs': `
        import { a, b } from './reexport.mjs';
        process.stdout.write(String(a + b));
      `,
    });
    expect(await runEntry(dir)).toBe('3');
  });

  // --------------------------------------------------------------
  // Producer: ESM with top-level await that actually awaits a value.
  // Consumer: ESM import of the resolved bindings.
  //
  // This is a genuine hard case we don't yet handle. Real Node ESM
  // semantics block the consumer's bindings until the producer's TLA
  // settles — but we compile `import { x } from 'mod'` down to a sync
  // `const __m = require('mod'); const { x } = __m;` pair. If `mod`
  // has TLA, its named exports aren't populated until the IIFE body
  // finishes, so `x` is `undefined` at the consumer's first statement.
  //
  // This is the SAME defect as docs/repros/P27d-tla-static-import.md —
  // this row described it long before the corpus run named it. Two fixes
  // have been attempted and reverted (P28a transform-local,
  // P29d loader wait-graph: docs/repros/P29d-loader-graph-blind-spot.md).
  //
  // P30d: converted from it.skip to it.fails. A skip never detects the fix
  // landing; an expected-fail reddens the gate the moment it does, forcing
  // the docs up to date. This is also the end-to-end acceptance row for any
  // future attempt: unlike the p28a unit rows (transform + a loader stand-in),
  // this runs through the REAL runtime — both module wrappers, every cache
  // site — which is exactly where P29d's two wiring misses hid.
  // --------------------------------------------------------------
  it.fails('TLA in an .mjs file exposes named exports after settling', async () => {
    const dir = scratchDir({
      'tla.mjs': `
        const delay = (ms) => new Promise((r) => setTimeout(r, ms));
        await delay(10);
        export const value = 'after-await';
      `,
      'entry.mjs': `
        import { value } from './tla.mjs';
        process.stdout.write(value);
      `,
    });
    expect(await runEntry(dir)).toBe('after-await');
  });

  // --------------------------------------------------------------
  // Producer: ESM exporting a function that the consumer invokes via
  // `import * as ns` then `ns.fn()`. Namespace imports must produce
  // an object whose keys match the module's exports.
  // --------------------------------------------------------------
  it('namespace import exposes all keys of an ESM module', async () => {
    const dir = scratchDir({
      'producer.mjs': `
        export const n = 7;
        export function double(x) { return x * 2; }
      `,
      'entry.mjs': `
        import * as ns from './producer.mjs';
        process.stdout.write(String(ns.double(ns.n)));
      `,
    });
    expect(await runEntry(dir)).toBe('14');
  });

  // --------------------------------------------------------------
  // Consumer uses CJS `require()` to pull in an ESM module that only
  // has named exports. The transform wraps it in an IIFE? No — the
  // ESM→CJS transform runs on the producer. The producer's exports
  // land on `module.exports`, so `require().foo` should work.
  // --------------------------------------------------------------
  it('CJS require() of an ESM module sees its named exports', async () => {
    const dir = scratchDir({
      'producer.mjs': `export const hello = 'from-esm';`,
      'consumer.cjs': `
        const mod = require('./producer.mjs');
        process.stdout.write(mod.hello);
      `,
      'entry.mjs': `import './consumer.cjs';`,
    });
    expect(await runEntry(dir)).toBe('from-esm');
  });

  // --------------------------------------------------------------
  // Dynamic import() at the top of an .mjs file. The transform
  // rewrites `import('…')` to `__wc_importESM(…)`, which registers
  // a dynamicImport handle and returns the module namespace.
  // --------------------------------------------------------------
  it('dynamic import() resolves to a module namespace', async () => {
    const dir = scratchDir({
      'target.mjs': `export const token = 'dynamic-ok';`,
      'entry.mjs': `
        const mod = await import('./target.mjs');
        process.stdout.write(mod.token);
      `,
    });
    expect(await runEntry(dir)).toBe('dynamic-ok');
  });

  // --------------------------------------------------------------
  // Mixed default + named from the same module. The consumer should
  // get both in one import.
  // --------------------------------------------------------------
  it('mixed default + named imports bind correctly', async () => {
    const dir = scratchDir({
      'producer.mjs': `
        export default function greet() { return 'hi'; }
        export const LANG = 'en';
      `,
      'entry.mjs': `
        import greet, { LANG } from './producer.mjs';
        process.stdout.write(greet() + '|' + LANG);
      `,
    });
    expect(await runEntry(dir)).toBe('hi|en');
  });
});

/**
 * DOM globals must not cost Node parity (P35).
 *
 * The runtime installs `window === globalThis` and a stub `document` so that
 * packages written for a browser still load. A package written for BOTH asks
 * first — `typeof window !== 'undefined'` — and, told "yes", takes its
 * browser branch inside what is a Node program. Six Node-loadable packages of
 * the P34 sample fail that way (brotli, sticky-n-scroll, sth-ui, xhub-kyc,
 * 37bytes-vkui, ufds).
 *
 * Every case under "matches real Node" is run twice — by the test runner's
 * own Node binary in a scratch directory, and inside the runtime — over the
 * same files, and the two JSON results must be identical. The expected values
 * are therefore Node's, not ours.
 *
 * The fixtures are the minimal shapes of the detection code in the packages
 * named above, not the packages themselves.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
// Read now: the cooperative runtime shares this realm, so once a guest has
// run, `process` here is the guest's.
const HOST_NODE = process.execPath;
const HOST_ENV = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp' };

/** Fixture tree, relative to the program's cwd. Written for Node and for the guest. */
const FILES: Record<string, string> = {
  // brotli/build/encode.js (closure-compiled emscripten preamble)
  'node_modules/shape-brotli/index.js': [
    'var t="object"===typeof window,u="function"===typeof importScripts,',
    '    v="object"===typeof process&&"function"===typeof require&&!t&&!u;',
    'module.exports={web:t,worker:u,node:v};',
  ].join('\n'),
  // jquery/dist/jquery.js (sticky-n-scroll): UMD that hands back a factory
  // when there is no window with a document.
  'node_modules/shape-jquery/index.js': [
    '(function (global, factory) {',
    '  if (typeof module === "object" && typeof module.exports === "object") {',
    '    module.exports = global.document ? factory(global, true) : function (w) {',
    '      if (!w.document) throw new Error("requires a window with a document");',
    '      return factory(w);',
    '    };',
    '  } else { factory(global); }',
    '})(typeof window !== "undefined" ? window : this, function (window, noGlobal) {',
    '  var document = window.document;',
    '  return { kind: "instance", el: typeof document.createElement("div") };',
    '});',
  ].join('\n'),
  // crc@0.2 lib/crc.js (ufds): `typeof(window)` with parentheses.
  'node_modules/shape-crc/index.js': [
    '(function () {',
    '  var target;',
    "  if (typeof(window) == 'undefined') { target = module.exports; target.where = 'exports'; }",
    "  else { target = window; module.exports.where = 'window'; }",
    '  target.__shapeCrc32 = function () { return 1; };',
    '})();',
  ].join('\n'),
  // @vkontakte/vk-bridge dist/index.js (37bytes-vkui): a browser global that
  // only exists in a real page, read once the window test said yes.
  'node_modules/shape-vkbridge/index.js': [
    "var isWeb = typeof window !== 'undefined';",
    'var frame = isWeb ? parent : void 0;',
    'module.exports = { isWeb: isWeb, frame: typeof frame };',
  ].join('\n'),
  // lottie-web build/player/lottie.js (xhub-kyc): `typeof document`, then DOM
  // calls a stub cannot answer.
  'node_modules/shape-lottie/index.js': [
    "var hasDom = typeof document !== 'undefined';",
    "var hasNav = typeof navigator !== 'undefined';",
    'function createTag(type) { return document.createElement(type); }',
    "var ctx = hasDom ? createTag('canvas').getContext('2d').getImageData(0, 0, 1, 1).data.length : -1;",
    'module.exports = { hasDom: hasDom, hasNav: hasNav, ctx: ctx };',
  ].join('\n'),
  // lodash/underscore root detection.
  'node_modules/shape-root/index.js': [
    "var freeSelf = typeof self == 'object' && self && self.Object === Object && self;",
    "var freeGlobal = typeof global == 'object' && global && global.Object === Object && global;",
    "var root = freeGlobal || freeSelf || Function('return this')();",
    'module.exports = { viaSelf: !!freeSelf, viaGlobal: !!freeGlobal, isGlobalThis: root === globalThis };',
  ].join('\n'),
  // One package answers, another acts on the answer.
  'node_modules/shape-is-browser/index.js':
    "module.exports = typeof window !== 'undefined' && typeof window.document !== 'undefined';\n",
  'node_modules/shape-consumer/index.js':
    "module.exports = require('shape-is-browser') ? 'dom:' + typeof window.document.body : 'node';\n",
  // Feature tests, one per global Node does not define — and four it does.
  'node_modules/shape-features/index.js': [
    'module.exports = {',
    '  window: typeof window, document: typeof document, self: typeof self,',
    '  importScripts: typeof importScripts, location: typeof location, history: typeof history,',
    '  localStorage: typeof localStorage, sessionStorage: typeof sessionStorage, screen: typeof screen,',
    '  XMLHttpRequest: typeof XMLHttpRequest, DOMParser: typeof DOMParser, HTMLElement: typeof HTMLElement,',
    '  Element: typeof Element, Node: typeof Node, Image: typeof Image,',
    '  MutationObserver: typeof MutationObserver, requestAnimationFrame: typeof requestAnimationFrame,',
    '  matchMedia: typeof matchMedia, getComputedStyle: typeof getComputedStyle,',
    '  addEventListener: typeof addEventListener, customElements: typeof customElements,',
    '  navigator: typeof navigator, fetch: typeof fetch, Event: typeof Event, EventTarget: typeof EventTarget,',
    '};',
  ].join('\n'),
  // An ES module asking the same question.
  'node_modules/shape-esm/package.json': '{"name":"shape-esm","version":"1.0.0","type":"module","main":"index.js"}',
  'node_modules/shape-esm/index.js': [
    "export const env = typeof window === 'undefined' ? 'node' : 'browser';",
    'export const doc = typeof document;',
    'export default typeof self;',
  ].join('\n'),
  // A module that asks and then uses the name for something of its own.
  'node_modules/shape-own-names/index.js': [
    "var before = typeof window;",
    'var window = { a: 1 };',
    'const document = 5;',
    'function self() { return 7; }',
    'module.exports = { before: before, w: typeof window, wa: window.a, d: document, dt: typeof document, s: self(), st: typeof self };',
  ].join('\n'),
  // The answer must not move the code. Two files with the same layout, one
  // that asks and one that does not, must report the same line.
  'node_modules/shape-lines/asks.js': [
    "var env = typeof window === 'undefined' ? 'node' : 'browser';",
    "function where() { return new Error('here'); }",
    "var m = /asks\\.js:(\\d+):\\d+/.exec(String(where().stack).split('\\n')[1] || '');",
    'module.exports = m ? Number(m[1]) : -1;',
  ].join('\n'),
  'node_modules/shape-lines/plain.js': [
    "var env = 'node';",
    "function where() { return new Error('here'); }",
    "var m = /plain\\.js:(\\d+):\\d+/.exec(String(where().stack).split('\\n')[1] || '');",
    'module.exports = m ? Number(m[1]) : -1;',
  ].join('\n'),
  // Asked from inside a function called later, not at module-init.
  'node_modules/shape-late/index.js':
    "module.exports = function () { return typeof window === 'undefined' ? 'node' : 'browser'; };\n",

  // tsup's CJS shim for import.meta.url, verbatim (babel-dead-code-elimination
  // and every other tsup-bundled package).
  'node_modules/shape-tsup/index.js': [
    'var getImportMetaUrl = () => typeof document === "undefined" ? new URL(`file:${__filename}`).href : document.currentScript && document.currentScript.src || new URL("main.js", document.baseURI).href;',
    'var importMetaUrl = /* @__PURE__ */ getImportMetaUrl();',
    "module.exports = { isFile: importMetaUrl.startsWith('file:'), own: importMetaUrl.endsWith('/node_modules/shape-tsup/index.js') };",
  ].join('\n'),

  // ── a module that asks AND decides some other way ───────────────────
  // vue3-gnap dist/vue3-gnap.umd.cjs: the UMD header asks `typeof window`;
  // further down the decision is made on the global object, and the branch
  // it guards uses the bare name. Node never enters the branch. Here the
  // global object does have a document — so the bare name must still work.
  'node_modules/shape-mixed-gnap/index.js': [
    '(function (root, factory) { typeof exports == "object" && typeof module < "u" ? factory(exports) : (root = typeof globalThis < "u" ? globalThis : root || self, factory(root.X = {})); })(typeof window < "u" ? window : this, function (exports) {',
    '  function prefersDark() { return window.matchMedia("(prefers-color-scheme: dark)").matches; }',
    '  function boot() { var t = globalThis, body = t == null || t.document == null ? void 0 : t.document.body; if (body) { prefersDark(); } }',
    '  boot();',
    '  exports.loaded = true;',
    '});',
  ].join('\n'),
  // lay-excel (vue3-gantt), core-js microtask: asks `typeof document` in one
  // bundled module, decides on `global.MutationObserver` in another, then
  // uses the bare name.
  'node_modules/shape-mixed-corejs/index.js': [
    "var hasDocument = typeof document != 'undefined';",
    "var g = typeof globalThis == 'object' ? globalThis : Function('return this')();",
    'var Observer = g.MutationObserver || g.WebKitMutationObserver;',
    "var isNode = Object.prototype.toString.call(g.process).slice(8, -1) == 'process';",
    "if (!isNode && Observer) { var node = document.createTextNode(''); new Observer(function () {}).observe(node, { characterData: true }); }",
    'module.exports = { loaded: true };',
  ].join('\n'),
  // A local binding with a global's name is the module's own business.
  'node_modules/shape-local-binding/index.js': [
    'function viaParam(window) { return typeof window; }',
    'var viaFactory = (function (self) { return typeof self; })(globalThis);',
    'function viaCatch() { try { throw 1; } catch (document) { return typeof document; } }',
    'function viaInner() { var XMLHttpRequest = function () {}; return (function () { return typeof XMLHttpRequest; })(); }',
    "module.exports = { param: viaParam({}), paramNone: viaParam(), factory: viaFactory, caught: viaCatch(), inner: viaInner(), free: typeof window };",
  ].join('\n'),
  // The words inside a string or a comment are not a question.
  'node_modules/shape-in-string/index.js': [
    "// typeof window !== 'undefined'",
    "var template = \"if (typeof window !== 'undefined') { boot(window); }\";",
    'var tpl = `typeof document === "object" ? ${1 + 1} : typeof self`;',
    'module.exports = { template: template, tpl: tpl, re: /typeof window/.source };',
  ].join('\n'),

  // ── a program that provides the global itself ───────────────────────
  // Node has no `window`; a program may define one, and then it exists.
  'node_modules/shape-asks-window/index.js':
    "module.exports = { w: typeof window, fake: typeof window !== 'undefined' && window.fake === true, xhr: typeof XMLHttpRequest, self: typeof self };\n",
  // xhr2 / node-localstorage idiom: ask, define on the global object, then
  // use the bare name.
  'node_modules/shape-polyfills-itself/index.js': [
    "if (typeof XMLHttpRequest === 'undefined') { global.XMLHttpRequest = function Poly() {}; }",
    'var x = new XMLHttpRequest();',
    'module.exports = { t: typeof XMLHttpRequest, x: typeof x };',
  ].join('\n'),

  // A `browser` field the runtime does not follow: `main` is loaded, as in Node.
  'node_modules/shape-browser-field/package.json': '{"name":"shape-browser-field","version":"1.0.0","main":"./node.js","browser":"./browser.js"}',
  'node_modules/shape-browser-field/node.js': "module.exports = { build: 'node', window: typeof window };\n",
  'node_modules/shape-browser-field/browser.js': "module.exports = { build: 'browser', window: typeof window };\n",
  // One file published under both `browser` and `default`: Node loads it too.
  'node_modules/shape-same-file/package.json': '{"name":"shape-same-file","version":"1.0.0","exports":{".":{"browser":"./index.js","default":"./index.js"}}}',
  'node_modules/shape-same-file/index.js': "module.exports = { window: typeof window, document: typeof document };\n",

  // ── browser builds: resolved through `browser`, so the DOM stays ────
  'node_modules/bb-exports/package.json': '{"name":"bb-exports","version":"1.0.0","exports":{".":{"browser":"./dist/browser.js","default":"./dist/node.js"}}}',
  'node_modules/bb-exports/dist/browser.js':
    "module.exports = { build: 'browser', window: typeof window, document: typeof document, self: typeof self, chunk: require('./chunk.js'), el: typeof document.createElement('div') };\n",
  'node_modules/bb-exports/dist/chunk.js': "module.exports = { window: typeof window, xhr: typeof XMLHttpRequest };\n",
  'node_modules/bb-exports/dist/node.js': "module.exports = { build: 'node', window: typeof window };\n",
  'node_modules/bb-nested/package.json': '{"name":"bb-nested","version":"1.0.0","exports":{".":{"import":{"browser":"./esm-browser.mjs","default":"./esm-node.mjs"},"require":{"browser":"./cjs-browser.js","default":"./cjs-node.js"}}}}',
  'node_modules/bb-nested/cjs-browser.js': "module.exports = { build: 'cjs-browser', window: typeof window };\n",
  'node_modules/bb-nested/cjs-node.js': "module.exports = { build: 'cjs-node', window: typeof window };\n",
  'node_modules/bb-nested/esm-browser.mjs': "export const build = 'esm-browser';\nexport const win = typeof window;\n",
  'node_modules/bb-nested/esm-node.mjs': "export const build = 'esm-node';\nexport const win = typeof window;\n",

  // ── still different from Node; asserted so a change is noticed ──────
  // @stitches/react dist/index.cjs (sth-ui): the question is put to the global
  // object, not to the scope.
  'node_modules/gap-property/index.js':
    'module.exports = { viaGlobalThis: typeof globalThis.document, viaGlobal: typeof global.window };\n',
  // No question asked: `document` is simply used.
  'node_modules/gap-unguarded/index.js':
    "var el = document.createElement('div');\nmodule.exports = { el: typeof el };\n",
  // The question is asked by catching the ReferenceError.
  'node_modules/gap-trycatch/index.js':
    'var w; try { w = window; } catch (e) { w = null; }\nmodule.exports = { w: w === null ? "none" : typeof w };\n',
  // Code compiled at run time sees the global object, not the module's scope.
  'node_modules/gap-function-ctor/index.js':
    "module.exports = { w: new Function('return typeof window')() };\n",
};

/** Each case is the body of an async function with `require` and `out` in scope. */
const CASES: Record<string, string> = {
  'the program itself (`node -e`)':
    "out.window = typeof window; out.document = typeof document; out.self = typeof self; out.importScripts = typeof importScripts;",
  'brotli shape: `\"object\"===typeof window` picks the Node build':
    "out.m = require('shape-brotli');",
  'jquery shape: UMD returns the factory, not an instance':
    "const m = require('shape-jquery'); out.type = typeof m; out.kind = m.kind;",
  'crc@0.2 shape: `typeof(window)` — exports land on module.exports':
    "const m = require('shape-crc'); out.where = m.where; out.fn = typeof m.__shapeCrc32; out.leaked = typeof globalThis.__shapeCrc32;",
  'vk-bridge shape: `parent` is never read':
    "out.m = require('shape-vkbridge');",
  'lottie shape: `typeof document` — no canvas calls':
    "out.m = require('shape-lottie');",
  'lodash shape: root comes from `global`, not `self`':
    "out.m = require('shape-root');",
  'the answer travels: is-browser → consumer':
    "out.is = require('shape-is-browser'); out.consumer = require('shape-consumer');",
  'feature tests, one per browser-only global':
    "out.m = require('shape-features');",
  'an ES module, via require() and via import()':
    "const m = require('shape-esm'); out.env = m.env; out.doc = m.doc; out.def = m.default; const n = await import('shape-esm'); out.envImport = n.env; out.defImport = n.default;",
  'a module that declares the names itself keeps its own':
    "out.m = require('shape-own-names');",
  'a `browser` field is not followed: `main` loads, as in Node':
    "out.m = require('shape-browser-field');",
  'one file under both `browser` and `default` is a Node-way module':
    "out.m = require('shape-same-file');",
  'the program defines `window` and `XMLHttpRequest`: modules loaded after see them':
    "const had = 'window' in globalThis, w = globalThis.window, hadX = 'XMLHttpRequest' in globalThis, x = globalThis.XMLHttpRequest;"
    + " try { global.window = { fake: true }; global.XMLHttpRequest = function Fake() {}; out.m = require('shape-asks-window'); }"
    + " finally { if (had) globalThis.window = w; else delete globalThis.window; if (hadX) globalThis.XMLHttpRequest = x; else delete globalThis.XMLHttpRequest; }",
  'the program does `global.self = global`: modules loaded after see `self`':
    "const had = 'self' in globalThis; try { global.self = global; out.self = require('shape-asks-window').self; } finally { if (!had) delete globalThis.self; }",
  'a module that asks, defines the global, then uses the bare name':
    "const hadX = 'XMLHttpRequest' in globalThis, x = globalThis.XMLHttpRequest;"
    + " try { out.m = require('shape-polyfills-itself'); } finally { if (hadX) globalThis.XMLHttpRequest = x; else delete globalThis.XMLHttpRequest; }",
  'tsup shim: import.meta.url is the file, not a page URL':
    "out.m = require('shape-tsup');",
  'vue3-gnap shape: asks in the header, decides on the global object, uses the bare name':
    "out.m = require('shape-mixed-gnap');",
  'core-js microtask shape (lay-excel): asks in one place, decides on a global property elsewhere':
    "out.m = require('shape-mixed-corejs');",
  'a local binding named like a browser global keeps its own value':
    "out.m = require('shape-local-binding');",
  'the words inside a string, a template or a comment are left alone':
    "out.m = require('shape-in-string');",
  // Node answers at the moment of asking.
  'asked before, and again after, the program defines the global':
    "const late = require('shape-late'); out.before = late(); const had = 'window' in globalThis, w = globalThis.window;"
    + " try { global.window = {}; out.after = late(); } finally { if (had) globalThis.window = w; else delete globalThis.window; }",
  'asked later, from a function':
    "out.now = require('shape-late')(); await new Promise((r) => setTimeout(r, 5)); out.later = require('shape-late')();",
};

/**
 * Cases whose result is KNOWN to differ from Node. Each is asserted to still
 * differ: when one starts matching, the test fails and the entry must move up.
 */
const KNOWN_DIFFERENCES: Record<string, string> = {
  'property-style detection (`globalThis.document`, `global.window`)':
    "out.m = require('gap-property');",
  'unguarded use: loads here, ReferenceError in Node':
    "out.m = require('gap-unguarded');",
  'detection by try/catch':
    "out.m = require('gap-trycatch');",
  'code compiled at run time (`new Function`)':
    "out.m = require('gap-function-ctor');",
};

function program(body: string): string {
  return [
    'const out = {};',
    '(async () => {',
    '  try { ' + body + ' } catch (e) { out.__err = String((e && e.name) || e); }',
    "  process.stdout.write('@@WC' + 'RES@@' + JSON.stringify(out) + '@@WC' + 'END@@');",
    '  process.exit(0);',
    '})();',
  ].join('\n');
}

function unframe(raw: string): Record<string, unknown> {
  const m = /@@WCRES@@([\s\S]*?)@@WCEND@@/.exec(raw);
  if (!m) throw new Error('no framed result; raw=' + raw.slice(0, 400));
  return JSON.parse(m[1]) as Record<string, unknown>;
}

let kernel: KernelWasm;
let manager: WorkerManager;
let guestCwd: string;
let hostCwd: string;

beforeAll(async () => {
  hostCwd = mkdtempSync(join(tmpdir(), 'wc-dom-parity-'));
  for (const [rel, src] of Object.entries(FILES)) {
    mkdirSync(dirname(join(hostCwd, rel)), { recursive: true });
    writeFileSync(join(hostCwd, rel), src);
  }
  const compiled = await WebAssembly.compile(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('dom-globals-node-parity');
  manager = new WorkerManager(kernel);
  guestCwd = kernel.workdir;
  for (const [rel, src] of Object.entries(FILES)) {
    const full = `${guestCwd}/${rel}`;
    kernel.fs_mkdir(full.slice(0, full.lastIndexOf('/')), true);
    kernel.fs_write_file_str(full, src);
  }
}, 60_000);

afterAll(() => {
  try { rmSync(hostCwd, { recursive: true, force: true }); } catch { /* best effort */ }
});

function onNode(body: string): Record<string, unknown> {
  return unframe(execFileSync(HOST_NODE, ['-e', program(body)], { cwd: hostCwd, env: HOST_ENV, encoding: 'utf8' }));
}

async function inGuest(body: string, env?: Record<string, string>): Promise<Record<string, unknown>> {
  const proc = manager.spawn('node', ['-e', program(body)], guestCwd, env);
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
  return unframe(chunks.join(''));
}

describe('a Node-way module that asks about a browser global gets Node\'s answer', () => {
  for (const [name, body] of Object.entries(CASES)) {
    it(name, async () => {
      const node = onNode(body);
      const guest = await inGuest(body);
      expect(guest).toEqual(node);
    }, 30_000);
  }
});

describe('still different from Node (each asserted to still differ)', () => {
  for (const [name, body] of Object.entries(KNOWN_DIFFERENCES)) {
    it(name, async () => {
      const node = onNode(body);
      const guest = await inGuest(body);
      expect(guest, 'now matches Node — move this case up into CASES').not.toEqual(node);
    }, 30_000);
  }
});

describe('the scope does not move the code', () => {
  it('a module that asks reports the same stack line as one that does not', async () => {
    const guest = await inGuest("out.asks = require('shape-lines/asks.js'); out.plain = require('shape-lines/plain.js');");
    expect(guest.__err).toBeUndefined();
    expect(guest.plain).toBeGreaterThan(0);
    expect(guest.asks).toBe(guest.plain);
  }, 30_000);
});

/**
 * Not compared with Node, which never matches `browser`. What is pinned here
 * is that a file its package publishes ONLY as a browser build still finds
 * the DOM globals it was written against.
 */
describe('a module resolved through `browser` keeps the DOM globals', () => {
  it('exports `browser` condition: the browser build, and the chunk it requires', async () => {
    const guest = await inGuest("out.m = require('bb-exports');");
    expect(guest).toEqual({ m: {
      build: 'browser', window: 'object', document: 'object', self: 'object',
      chunk: { window: 'object', xhr: 'function' }, el: 'object',
    } });
  }, 30_000);

  it('nested `require`/`import` → `browser`', async () => {
    const guest = await inGuest("out.m = require('bb-nested');");
    expect(guest.__err).toBeUndefined();
    const m = guest.m as { build: string; window?: string; win?: string };
    expect(m.build).toMatch(/browser$/);
    expect(m.window ?? m.win).toBe('object');
  }, 30_000);

  it('a file named by the `browser` field, required directly', async () => {
    const guest = await inGuest("out.m = require('shape-browser-field/browser.js');");
    expect(guest).toEqual({ m: { build: 'browser', window: 'object' } });
  }, 30_000);
});

describe('WC_DOM_GLOBALS=legacy', () => {
  it('shows every module the DOM globals again', async () => {
    const guest = await inGuest("out.own = typeof window; out.m = require('shape-brotli'); out.jq = typeof require('shape-jquery');", { WC_DOM_GLOBALS: 'legacy' });
    expect(guest).toEqual({ own: 'object', m: { web: true, worker: false, node: false }, jq: 'object' });
  }, 30_000);
});

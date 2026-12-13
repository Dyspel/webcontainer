/**
 * Unit tests for worker/dom-scope.ts — the pure pieces behind the per-module
 * scoping of browser-only globals (P35). The behaviour, compared with real
 * Node, is in dom-globals-node-parity.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  BROWSER_ONLY_GLOBALS, BrowserBuilds, DomScope, browserOnlyTargets, isBrowserOnlyGlobal,
  probedBrowserGlobals, wrapModuleSource, writtenBrowserGlobals,
} from '../worker/dom-scope.js';

const HOST_NODE = process.execPath;

describe('BROWSER_ONLY_GLOBALS', () => {
  it('names nothing that real Node defines', () => {
    // Asked of a clean child of the runner's own binary: this realm may
    // already carry a guest's DOM stubs.
    const src = `const names = ${JSON.stringify(BROWSER_ONLY_GLOBALS)};`
      + 'process.stdout.write(JSON.stringify(names.filter((n) => n in globalThis)));';
    const defined = JSON.parse(execFileSync(HOST_NODE, ['-e', src], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } })) as string[];
    expect(defined).toEqual([]);
  });

  it('the HTML…Element / SVG…Element families are not defined by real Node either', () => {
    const src = 'process.stdout.write(JSON.stringify(Object.getOwnPropertyNames(globalThis).filter((n) => /^(?:HTML|SVG)[A-Za-z]*Element$/.test(n))));';
    expect(JSON.parse(execFileSync(HOST_NODE, ['-e', src], { encoding: 'utf8', env: { PATH: process.env.PATH ?? '' } }))).toEqual([]);
    expect(isBrowserOnlyGlobal('HTMLTextAreaElement')).toBe(true);
    expect(isBrowserOnlyGlobal('SVGPathElement')).toBe(true);
    expect(isBrowserOnlyGlobal('HTMLElementish')).toBe(false);
    expect(isBrowserOnlyGlobal('navigator')).toBe(false);
  });

  it('are all plain identifiers, with no duplicates', () => {
    for (const n of BROWSER_ONLY_GLOBALS) expect(n).toMatch(/^[A-Za-z_$][\w$]*$/);
    expect(new Set(BROWSER_ONLY_GLOBALS).size).toBe(BROWSER_ONLY_GLOBALS.length);
  });
});

describe('probedBrowserGlobals', () => {
  const cases: Array<[string, string, string[]]> = [
    ['plain', "if (typeof window !== 'undefined') {}", ['window']],
    ['yoda, minified (brotli)', 'var t="object"===typeof window,u="function"===typeof importScripts', ['window', 'importScripts']],
    ['parenthesised (crc@0.2)', "if(typeof(window) == 'undefined')", ['window']],
    ['parenthesised with spaces', "typeof ( document ) === 'object'", ['document']],
    ['several, in list order', 'typeof self; typeof document; typeof window', ['window', 'document', 'self']],
    ['adjacent tests share no boundary character', 'typeof window,typeof document', ['window', 'document']],
    ['at the very start', 'typeof XMLHttpRequest', ['XMLHttpRequest']],
    ['a member test is a use, not a question', "typeof window.foo === 'function'", []],
    ['…also behind parentheses', "typeof(window.foo) === 'function'", []],
    ['…an index', "typeof document['body']", []],
    ['…a call', 'typeof self()', []],
    ['…optional chaining', 'typeof window?.foo', []],
    ['a longer identifier is another name', 'typeof windowSize; typeof documentRoot; typeof selfie', []],
    ['a $-prefixed or member `typeof` is not the operator', 'x.typeof window; $typeof document', []],
    ['names Node defines are never reported', 'typeof navigator; typeof fetch; typeof process; typeof global; typeof globalThis', []],
    ['no typeof at all', 'window.addEventListener("load", f); document.title', []],
    ['both a question and a member test', "typeof window !== 'undefined' && typeof window.document !== 'undefined'", ['window']],
  ];
  for (const [name, source, expected] of cases) {
    it(name, () => { expect(probedBrowserGlobals(source)).toEqual(expected); });
  }

  it('family names follow the listed ones, sorted', () => {
    expect(probedBrowserGlobals('typeof SVGPathElement; typeof HTMLTextAreaElement; typeof HTMLElement; typeof window'))
      .toEqual(['window', 'HTMLElement', 'HTMLTextAreaElement', 'SVGPathElement']);
  });

  it('is stable across calls (the regex is global and stateful)', () => {
    const src = 'a; typeof window';
    expect(probedBrowserGlobals(src)).toEqual(['window']);
    expect(probedBrowserGlobals(src)).toEqual(['window']);
    expect(probedBrowserGlobals('typeof document')).toEqual(['document']);
  });
});

describe('writtenBrowserGlobals', () => {
  const cases: Array<[string, string, string[]]> = [
    ['global.N =', 'global.window = dom.window;', ['window']],
    ['globalThis.N =', 'globalThis.self = globalThis', ['self']],
    ['GLOBAL / spacing', 'GLOBAL . document  = doc', ['document']],
    ["global['N'] =", "global['XMLHttpRequest'] = require('xhr2'); global[\"localStorage\"] = store", ['XMLHttpRequest', 'localStorage']],
    ['Object.defineProperty(global, N, …)', "Object.defineProperty(globalThis, 'location', { value: loc })", ['location']],
    ['a family name', 'global.HTMLCanvasElement = Canvas', ['HTMLCanvasElement']],
    ['a comparison is not a write', "if (global.window == null || globalThis.document === undefined) {}", []],
    ['a read is not a write', 'var w = global.window; use(globalThis.document)', []],
    ['a longer property is another name', 'global.windowSize = 1; global.selfie = 2', []],
    ['another receiver is browser code or a local object', 'window.location = url; self.window = self; this.document = document; opts.parent = parent', []],
    ['a property OF a global is not the global', 'my.global.window = 1', []],
    ['a bare assignment is not counted (locals dominate)', 'self = this; document = doc; window = getWindow();', []],
    ['names Node defines', 'global.navigator = {}; global.fetch = f', []],
  ];
  for (const [name, source, expected] of cases) {
    it(name, () => { expect(writtenBrowserGlobals(source).sort()).toEqual([...expected].sort()); });
  }
});

describe('wrapModuleSource', () => {
  it('without hidden names is the plain CommonJS wrapper', () => {
    expect(wrapModuleSource('exports, require', 'BODY', [])).toBe('(function(exports, require) {\nBODY\n})');
  });

  it('puts the body on line 2 either way', () => {
    const plain = wrapModuleSource('a', 'BODY', []);
    const scoped = wrapModuleSource('a', 'BODY', ['window', 'document']);
    expect(plain.split('\n').indexOf('BODY')).toBe(1);
    expect(scoped.split('\n').indexOf('BODY')).toBe(1);
  });

  it('hidden names are undefined in the body, and the body may declare them itself', () => {
    // Evaluated in this realm, which has no `__dom_scope_probe__` global.
    (globalThis as Record<string, unknown>).__dom_scope_probe__ = 'visible';
    try {
      const body = "const out = [typeof __dom_scope_probe__];\n{ const __dom_scope_probe__ = 1; out.push(typeof __dom_scope_probe__); }\nreturn out;";
      // eslint-disable-next-line no-eval
      const plain = (0, eval)(wrapModuleSource('', body, [])) as () => string[];
      // eslint-disable-next-line no-eval
      const scoped = (0, eval)(wrapModuleSource('', body, ['__dom_scope_probe__'])) as () => string[];
      expect(plain()).toEqual(['string', 'number']);
      expect(scoped()).toEqual(['undefined', 'number']);
      // A top-level `const` of a hidden name must parse: one scope further
      // in than the parameter it shadows.
      // eslint-disable-next-line no-eval
      const redeclared = (0, eval)(wrapModuleSource('', 'const __dom_scope_probe__ = 2; return __dom_scope_probe__;', ['__dom_scope_probe__'])) as () => number;
      expect(redeclared()).toBe(2);
    } finally {
      delete (globalThis as Record<string, unknown>).__dom_scope_probe__;
    }
  });
});

describe('browserOnlyTargets', () => {
  it('exports: a `browser` target that Node would not be given', () => {
    expect(browserOnlyTargets({ exports: { '.': { browser: './dist/browser.js', default: './dist/node.js' } } }))
      .toEqual(['dist/browser.js']);
  });

  it('exports: nested under import/require, and under subpaths', () => {
    expect(browserOnlyTargets({ exports: {
      '.': { import: { browser: './b.mjs', default: './n.mjs' }, require: { browser: './b.cjs', default: './n.cjs' } },
      './sub': { browser: { development: './sub.dev.js', default: './sub.js' }, node: './sub.node.js' },
    } }).sort()).toEqual(['b.cjs', 'b.mjs', 'sub.dev.js', 'sub.js']);
  });

  it('the same file under `browser` and `default` is what Node loads: not browser-only', () => {
    expect(browserOnlyTargets({ exports: { '.': { browser: './index.js', default: './index.js' } } })).toEqual([]);
  });

  it('axios shape', () => {
    expect(browserOnlyTargets({
      main: 'index.js',
      exports: { '.': { types: { require: './index.d.cts', default: './index.d.ts' }, browser: { require: './dist/browser/axios.cjs', default: './index.js' }, default: { require: './dist/node/axios.cjs', default: './index.js' } } },
    })).toEqual(['dist/browser/axios.cjs']);
  });

  it('a target only under a non-Node, non-browser condition is ignored', () => {
    expect(browserOnlyTargets({ exports: { '.': { worker: './worker.js', browser: './worker.js', default: './node.js' } } }))
      .toEqual(['worker.js']);
    expect(browserOnlyTargets({ exports: { '.': { deno: './deno.js', default: './node.js' } } })).toEqual([]);
  });

  it('`browser` field: a string, unless it is also `main`', () => {
    expect(browserOnlyTargets({ main: './node.js', browser: './browser.js' })).toEqual(['browser.js']);
    expect(browserOnlyTargets({ main: 'dist/umd', browser: 'dist/umd.js' })).toEqual([]);
    expect(browserOnlyTargets({ browser: './index.js' })).toEqual([]);
  });

  it('`browser` field: the replacement files of a map', () => {
    expect(browserOnlyTargets({ main: 'lib/index.js', browser: { './lib/node.js': './lib/browser.js', fs: false, ws: 'isomorphic-ws' } }))
      .toEqual(['lib/browser.js']);
  });

  it('pattern targets keep their `*`', () => {
    expect(browserOnlyTargets({ exports: { './*': { browser: './browser/*.js', default: './node/*.js' } } })).toEqual(['browser/*.js']);
  });

  it('no exports, no browser: nothing', () => {
    expect(browserOnlyTargets({ main: 'index.js' })).toEqual([]);
    expect(browserOnlyTargets({})).toEqual([]);
  });
});

describe('BrowserBuilds', () => {
  const files: Record<string, string> = {
    '/p/node_modules/pkg/package.json': JSON.stringify({ name: 'pkg', exports: { '.': { browser: './dist/browser.js', default: './dist/node.js' }, './x/*': { browser: './bx/*.js', default: './nx/*.js' } } }),
    '/p/node_modules/@s/scoped/package.json': JSON.stringify({ name: '@s/scoped', main: 'n.js', browser: 'b.js' }),
    '/p/node_modules/pkg/node_modules/inner/package.json': JSON.stringify({ name: 'inner', main: 'index.js' }),
    '/p/node_modules/pkg/dist/package.json': JSON.stringify({ type: 'commonjs' }),
    '/p/package.json': JSON.stringify({ name: 'app', browser: './web.js', main: './server.js' }),
  };
  let reads = 0;
  const builds = () => new BrowserBuilds((path) => {
    reads++;
    if (!(path in files)) throw new Error('ENOENT ' + path);
    return files[path];
  });

  it('a file its package publishes only for browsers', () => {
    const b = builds();
    expect(b.has('/p/node_modules/pkg/dist/browser.js')).toBe(true);
    expect(b.has('/p/node_modules/pkg/dist/node.js')).toBe(false);
    expect(b.has('/p/node_modules/pkg/bx/thing.js')).toBe(true);
    expect(b.has('/p/node_modules/pkg/nx/thing.js')).toBe(false);
    expect(b.has('/p/node_modules/@s/scoped/b.js')).toBe(true);
    expect(b.has('/p/node_modules/@s/scoped/n.js')).toBe(false);
  });

  it('judges a nested package by its own package.json', () => {
    expect(builds().has('/p/node_modules/pkg/node_modules/inner/index.js')).toBe(false);
  });

  it('project files use the nearest package.json that describes a package', () => {
    const b = builds();
    expect(b.has('/p/web.js')).toBe(true);
    expect(b.has('/p/server.js')).toBe(false);
    expect(b.has('/p/src/deep/file.js')).toBe(false);
    expect(b.has('/elsewhere/file.js')).toBe(false);
  });

  it('a relative chunk of a browser build is one too; of a Node-way module it is not', () => {
    const b = builds();
    b.inherit('/p/node_modules/pkg/dist/browser.js', '/p/node_modules/pkg/dist/chunk.js');
    b.inherit('/p/node_modules/pkg/dist/chunk.js', '/p/node_modules/pkg/dist/chunk2.js');
    b.inherit('/p/node_modules/pkg/dist/node.js', '/p/node_modules/pkg/dist/shared.js');
    expect(b.has('/p/node_modules/pkg/dist/chunk.js')).toBe(true);
    expect(b.has('/p/node_modules/pkg/dist/chunk2.js')).toBe(true);
    expect(b.has('/p/node_modules/pkg/dist/shared.js')).toBe(false);
  });

  it('reads each package.json once', () => {
    const b = builds();
    reads = 0;
    for (let i = 0; i < 50; i++) { b.has('/p/node_modules/pkg/dist/browser.js'); b.has(`/p/node_modules/pkg/dist/f${i}.js`); }
    expect(reads).toBe(1);
  });
});

describe('DomScope', () => {
  const files: Record<string, string> = {
    '/p/node_modules/bb/package.json': JSON.stringify({ name: 'bb', exports: { '.': { browser: './browser.js', default: './node.js' } } }),
  };
  const read = (path: string): string => {
    if (!(path in files)) throw new Error('ENOENT ' + path);
    return files[path];
  };
  const stubWindow = { stub: true };
  const fresh = () => {
    const g: Record<string, unknown> = { window: stubWindow, document: { stub: true }, self: null, HTMLDivElement: function HTMLDivElement() {} };
    g.self = g;
    const scope = new DomScope(read, g);
    scope.start();
    return { g, scope };
  };
  const ASKS = "typeof window; typeof document; typeof self; typeof XMLHttpRequest; typeof HTMLDivElement;";

  it('hides what a Node-way module asks about and the runtime provides', () => {
    const { scope } = fresh();
    // XMLHttpRequest is not on this global object: nothing to hide.
    expect(scope.hiddenFor('/p/a.js', ASKS)).toEqual(['window', 'document', 'self', 'HTMLDivElement']);
    expect(scope.hiddenFor('/p/b.js', 'typeof document')).toEqual(['document']);
    expect(scope.hiddenFor('/p/c.js', 'document.title')).toEqual([]);
  });

  it('hides nothing in a browser build', () => {
    const { scope } = fresh();
    expect(scope.hiddenFor('/p/node_modules/bb/browser.js', ASKS)).toEqual([]);
    expect(scope.hiddenFor('/p/node_modules/bb/node.js', ASKS)).toEqual(['window', 'document', 'self', 'HTMLDivElement']);
  });

  it('a name whose value the guest changed is the guest\'s, from then on', () => {
    const { g, scope } = fresh();
    g.window = { jsdom: true };
    expect(scope.hiddenFor('/p/a.js', ASKS)).toEqual(['document', 'self', 'HTMLDivElement']);
    g.window = stubWindow; // put back: still the guest's
    expect(scope.hiddenFor('/p/b.js', ASKS)).toEqual(['document', 'self', 'HTMLDivElement']);
  });

  it('a name the guest deleted, or added, is not hidden', () => {
    const { g, scope } = fresh();
    delete g.document;
    g.XMLHttpRequest = function Fake() {};
    expect(scope.hiddenFor('/p/a.js', ASKS)).toEqual(['window', 'self', 'HTMLDivElement']);
  });

  it('a module that writes the global makes the name visible — to itself and to later modules', () => {
    const { scope } = fresh();
    // Same value as the stub (`self` is the global object already): only the text shows it.
    expect(scope.hiddenFor('/p/setup.js', "if (typeof self === 'undefined') { global.self = global; } typeof window;")).toEqual(['window']);
    expect(scope.hiddenFor('/p/later.js', ASKS)).toEqual(['window', 'document', 'HTMLDivElement']);
  });

  it('a write in a module that does not ask, or in a browser build, counts too', () => {
    const { scope } = fresh();
    expect(scope.hiddenFor('/p/setup.js', 'globalThis.window = globalThis;')).toEqual([]);
    expect(scope.hiddenFor('/p/node_modules/bb/browser.js', "global['document'] = d;")).toEqual([]);
    expect(scope.hiddenFor('/p/later.js', ASKS)).toEqual(['self', 'HTMLDivElement']);
  });

  it('takes its baseline at first use when start() was not called', () => {
    const g: Record<string, unknown> = { window: stubWindow };
    const scope = new DomScope(read, g);
    expect(scope.hiddenFor('/p/a.js', 'typeof window')).toEqual(['window']);
  });

  it('survives a global whose getter throws (localStorage in an opaque-origin frame)', () => {
    const g: Record<string, unknown> = {};
    Object.defineProperty(g, 'localStorage', { get() { throw new Error('SecurityError'); }, enumerable: true, configurable: true });
    const scope = new DomScope(read, g);
    scope.start();
    expect(scope.hiddenFor('/p/a.js', 'typeof localStorage')).toEqual(['localStorage']);
  });
});

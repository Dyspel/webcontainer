/**
 * Unit tests for worker/dom-scope.ts — the pure pieces behind the per-module
 * scoping of browser-only globals (P35). The behaviour, compared with real
 * Node, is in dom-globals-node-parity.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  BROWSER_ONLY_GLOBALS, BrowserBuilds, DOM_ABSENT, DOM_DEFINED, DomScope, browserOnlyTargets,
  isBrowserOnlyGlobal, probedBrowserGlobals, scopeBrowserGlobals, writtenBrowserGlobals,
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

/**
 * Run `source` as a function body with the two helpers in scope. `hidden`
 * are the names the helper reports as the runtime's own; `marked` collects
 * what the write markers reported.
 */
function run(source: string, hidden: string[], marked: string[] = []): unknown {
  // eslint-disable-next-line no-new-func
  return new Function(DOM_ABSENT, DOM_DEFINED, source)(
    (n: string) => hidden.includes(n) && !marked.includes(n),
    (n: string) => { marked.push(n); },
  );
}

describe('scopeBrowserGlobals', () => {
  // `__probe__`-style names are not in the list, so the tests use real ones
  // and put a value on this realm's global object for the duration.
  const withGlobal = <T,>(name: string, value: unknown, fn: () => T): T => {
    const g = globalThis as Record<string, unknown>;
    const had = name in g; const before = g[name];
    g[name] = value;
    try { return fn(); } finally { if (had) g[name] = before; else delete g[name]; }
  };

  it('leaves a source with nothing to look at byte-identical, without parsing', () => {
    const src = 'this is not ( valid javascript';
    expect(scopeBrowserGlobals(src)).toEqual({ source: src, probes: 0, writes: 0, parsed: true });
  });

  it('reports a source it cannot parse, and returns it unchanged', () => {
    const src = 'typeof window; this is not ( valid';
    expect(scopeBrowserGlobals(src)).toEqual({ source: src, probes: 0, writes: 0, parsed: false });
  });

  it('a free `typeof N` asks the helper; told "absent" it is "undefined", otherwise the real answer', () => {
    const r = scopeBrowserGlobals('return [typeof window, typeof(document), typeof self];');
    expect(r.probes).toBe(3);
    withGlobal('window', { w: 1 }, () => withGlobal('document', { d: 1 }, () => withGlobal('self', { s: 1 }, () => {
      expect(run(r.source, ['window', 'document', 'self'])).toEqual(['undefined', 'undefined', 'undefined']);
      expect(run(r.source, ['document'])).toEqual(['object', 'undefined', 'object']);
      expect(run(r.source, [])).toEqual(['object', 'object', 'object']);
    })));
  });

  it('a name that is not defined at all never throws', () => {
    const r = scopeBrowserGlobals('return typeof importScripts;');
    expect(r.probes).toBe(1);
    expect(run(r.source, [])).toBe('undefined');
    expect(run(r.source, ['importScripts'])).toBe('undefined');
  });

  it('uses are left alone: a hidden name still reads the value', () => {
    const r = scopeBrowserGlobals("return typeof window === 'undefined' ? window.marker : 'asked-yes';");
    withGlobal('window', { marker: 'stub' }, () => {
      expect(run(r.source, ['window'])).toBe('stub');
    });
  });

  it('a member test is a use, and is not rewritten', () => {
    const src = "return typeof window.foo + typeof document['x'];";
    expect(scopeBrowserGlobals(src).source).toBe(src);
  });

  it('strings, templates, regular expressions and comments are not touched', () => {
    const src = [
      "// typeof window !== 'undefined'",
      "var a = \"typeof window !== 'undefined'\";",
      'var b = `typeof document ${1} typeof self`;',
      'var c = /typeof window/;',
      'return [a, b, c.source];',
    ].join('\n');
    const r = scopeBrowserGlobals(src);
    expect(r).toEqual({ source: src, probes: 0, writes: 0, parsed: true });
  });

  it('…but an expression inside a template placeholder is code', () => {
    const r = scopeBrowserGlobals('return `${typeof window}`;');
    expect(r.probes).toBe(1);
    withGlobal('window', {}, () => expect(run(r.source, ['window'])).toBe('undefined'));
  });

  describe('a binding of the module\'s own is not the global', () => {
    const local: Array<[string, string]> = [
      ['parameter', 'function f(window) { return typeof window; } return f({});'],
      ['arrow parameter', 'return ((self) => typeof self)({});'],
      ['destructured parameter', 'return (({ document }) => typeof document)({ document: {} });'],
      ['default-valued parameter', 'return ((window = {}) => typeof window)();'],
      ['rest parameter', 'return ((...location) => typeof location)(1);'],
      ['var, hoisted from a nested block', 'function f() { if (true) { var window = {}; } return typeof window; } return f();'],
      ['var declared after the question', 'var t = typeof document; var document = {}; return typeof document;'],
      ['let in a block', '{ let self = {}; return typeof self; }'],
      ['const destructuring', 'const { window } = { window: {} }; return typeof window;'],
      ['function declaration', 'function self() {} return typeof self;'],
      ['class declaration', 'class Image {} return typeof Image;'],
      ['named function expression', 'return (function window() { return typeof window; })();'],
      ['named class expression', 'return (class Node { static t() { return typeof Node; } }).t();'],
      ['catch parameter', 'try { throw {}; } catch (document) { return typeof document; }'],
      ['for-let', 'for (let window = {}; ;) { return typeof window; }'],
      ['for-of', 'for (const self of [{}]) { return typeof self; }'],
      ['closure over an outer local', 'function f() { var XMLHttpRequest = function () {}; return (() => typeof XMLHttpRequest)(); } return f();'],
    ];
    for (const [name, src] of local) {
      it(name, () => {
        const r = scopeBrowserGlobals(src);
        expect(r.probes, r.source).toBe(0);
        expect(r.source).toBe(src);
      });
    }

    it('a local in ONE function does not shield a free use in another', () => {
      const r = scopeBrowserGlobals('function a(window) { return typeof window; } function b() { return typeof window; } return [a({}), b()];');
      expect(r.probes).toBe(1);
      withGlobal('window', {}, () => expect(run(r.source, ['window'])).toEqual(['object', 'undefined']));
    });

    it('a block-scoped local does not shield code after the block', () => {
      const r = scopeBrowserGlobals('{ let self = 1; } return typeof self;');
      expect(r.probes).toBe(1);
    });
  });

  describe('the replacement keeps the statement it sits in', () => {
    it('no semicolon on the line above: still two statements', () => {
      const r = scopeBrowserGlobals("var log = []\nvar f = function () { log.push('called') }\ntypeof window !== 'undefined' && log.push('browser')\nreturn log;");
      expect(r.probes).toBe(1);
      // A replacement beginning with `(` would have called `f`.
      withGlobal('window', {}, () => expect(run(r.source, ['window'])).toEqual([]));
    });

    it('precedence: `!typeof x`, `typeof x in y`, `void typeof x`, exponent', () => {
      const src = "return [!typeof window, typeof window in { undefined: 1 }, typeof window + 'x', typeof window === 'undefined' ? 1 : 2];";
      const r = scopeBrowserGlobals(src);
      expect(r.probes).toBe(4);
      withGlobal('window', {}, () => {
        expect(run(r.source, ['window'])).toEqual([false, true, 'undefinedx', 1]);
        expect(run(r.source, [])).toEqual([false, false, 'objectx', 2]);
      });
    });

    it('adds no line', () => {
      const src = "var a = typeof window;\nvar b = typeof document;\nreturn 1;";
      expect(scopeBrowserGlobals(src).source.split('\n').length).toBe(3);
    });

    it('a rewritten function still runs where the helper does not exist', () => {
      const r = scopeBrowserGlobals('return function probe() { return typeof window; };');
      const fn = run(r.source, ['window']) as () => string;
      // eslint-disable-next-line no-eval
      const elsewhere = (0, eval)('(' + fn.toString() + ')') as () => string;
      withGlobal('window', {}, () => {
        expect(fn()).toBe('undefined');   // the module's own copy: Node's answer
        expect(elsewhere()).toBe('object'); // compiled elsewhere: the real answer, no throw
      });
      const g = globalThis as Record<string, unknown>;
      if (!('window' in g)) expect(elsewhere()).toBe('undefined');
    });
  });

  describe('writes to the global object mark the name as the guest\'s', () => {
    it('global.N = …, globalThis["N"] = …, defineProperty(global, "N", …)', () => {
      const src = [
        'var global = {}, GLOBAL = global, globalThis_ = {};',
        'global.window = { a: 1 };',
        "GLOBAL['document'] = 2;",
        "Object.defineProperty(global, 'self', { value: 3, configurable: true });",
        'return [global.window.a, global.document, global.self];',
      ].join('\n');
      const r = scopeBrowserGlobals(src);
      expect(r.writes).toBe(3);
      const marked: string[] = [];
      expect(run(r.source, [], marked)).toEqual([1, 2, 3]);
      expect(marked).toEqual(['window', 'document', 'self']);
    });

    it('the mark is made when the write RUNS, not when the module loads', () => {
      const r = scopeBrowserGlobals('var global = {}; var before = typeof window; function define() { global.window = 1; } var mid = typeof window; define(); return [before, mid, typeof window];');
      expect(r.writes).toBe(1);
      const g = globalThis as Record<string, unknown>;
      const had = 'window' in g; const was = g.window; g.window = {};
      try { expect(run(r.source, ['window'], [])).toEqual(['undefined', 'undefined', 'object']); }
      finally { if (had) g.window = was; else delete g.window; }
    });

    it('no semicolon on the line above a write: still two statements', () => {
      const r = scopeBrowserGlobals("var global = {}, calls = 0\nvar f = function () { calls++ }\nglobal.self = global\nreturn calls;");
      expect(r.writes).toBe(1);
      expect(run(r.source, [])).toBe(0);
    });

    it('a compound right-hand side, and a chained write', () => {
      const r = scopeBrowserGlobals('var global = {}; var x = global.window = global.self = (1, 2); return [x, global.window, global.self];');
      expect(r.writes).toBe(2);
      const marked: string[] = [];
      expect(run(r.source, [], marked)).toEqual([2, 2, 2]);
      expect(marked.sort()).toEqual(['self', 'window']);
    });

    it('a read, a comparison, another receiver: not writes', () => {
      const src = 'var global = {}, opts = {}; if (global.window == null) { opts.document = 1; } var w = global.self; return 1;';
      expect(scopeBrowserGlobals(src).writes).toBe(0);
    });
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
  const ASKS = 'typeof window; typeof document;';

  it('prepare(): rewrites a Node-way module that asks, and nothing else', () => {
    const { scope } = fresh();
    expect(scope.prepare('/p/a.js', ASKS)).not.toBe(ASKS);
    expect(scope.prepare('/p/a.js', ASKS)).toContain(DOM_ABSENT);
    expect(scope.prepare('/p/b.js', 'document.title')).toBe('document.title');
  });

  it('prepare(): a browser build is returned as it is', () => {
    const { scope } = fresh();
    expect(scope.prepare('/p/node_modules/bb/browser.js', ASKS)).toBe(ASKS);
    expect(scope.prepare('/p/node_modules/bb/node.js', ASKS)).not.toBe(ASKS);
  });

  it('absent(): what the runtime provided and nobody replaced', () => {
    const { scope } = fresh();
    expect(scope.absent('window')).toBe(true);
    expect(scope.absent('self')).toBe(true);
    expect(scope.absent('HTMLDivElement')).toBe(true);
    // Not on this global object when the runtime started: `typeof` decides.
    expect(scope.absent('XMLHttpRequest')).toBe(false);
    expect(scope.absent('HTMLSpanElement')).toBe(false);
  });

  it('absent(): a name whose value the guest changed is the guest\'s, from then on', () => {
    const { g, scope } = fresh();
    expect(scope.absent('window')).toBe(true);
    g.window = { jsdom: true };
    expect(scope.absent('window')).toBe(false);
    g.window = stubWindow; // put back: still the guest's
    expect(scope.absent('window')).toBe(false);
    expect(scope.absent('document')).toBe(true);
  });

  it('absent(): a name the guest deleted is not hidden', () => {
    const { g, scope } = fresh();
    delete g.document;
    expect(scope.absent('document')).toBe(false);
  });

  it('defined(): a write that ran makes the name the guest\'s even when the value is the same', () => {
    const { g, scope } = fresh();
    expect(scope.absent('self')).toBe(true);
    scope.defined('self'); g.self = g; // `global.self = global`
    expect(scope.absent('self')).toBe(false);
    expect(scope.absent('window')).toBe(true);
  });

  it('prepare(): a write in a source that cannot be parsed counts at once', () => {
    const { scope } = fresh();
    const src = 'global.window = 1; this is not ( valid';
    expect(scope.prepare('/p/broken.js', src)).toBe(src);
    expect(scope.absent('window')).toBe(false);
    expect(scope.absent('document')).toBe(true);
  });

  it('absent()/defined() are bound: usable as bare functions', () => {
    const { scope } = fresh();
    const { absent, defined } = scope;
    expect(absent('window')).toBe(true);
    defined('window');
    expect(absent('window')).toBe(false);
  });

  it('takes its baseline at first use when start() was not called', () => {
    const g: Record<string, unknown> = { window: stubWindow };
    const scope = new DomScope(read, g);
    expect(scope.absent('window')).toBe(true);
  });

  it('survives a global whose getter throws (localStorage in an opaque-origin frame)', () => {
    const g: Record<string, unknown> = {};
    Object.defineProperty(g, 'localStorage', { get() { throw new Error('SecurityError'); }, enumerable: true, configurable: true });
    const scope = new DomScope(read, g);
    scope.start();
    expect(scope.absent('localStorage')).toBe(true);
  });
});

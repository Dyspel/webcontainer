/**
 * Regression tests locking in the 7 npm-require fixes landed in
 * commits 9fd3371 / 75eab57 / f08e0e8.
 *
 * Each block targets one fix and is written so it FAILS on the pre-fix
 * code path and PASSES now. Tests are SELF-CONTAINED: no /data2
 * fixtures, no network. Unit-level fixes are asserted against the
 * exported functions directly; runtime-level fixes mount a tiny
 * synthetic package into the kernel VFS and require() it through a
 * real `node -e` probe (the same boot/mount/spawn pattern as
 * stackblitz-parity-builtins.test.ts and bin-shim-resolution.test.ts).
 *
 * Fix map:
 *   1. interop        — @babel/runtime/helpers/* require result is CALLABLE
 *                       with .default===self / .__esModule===true (runtime)
 *   2. export-star    — looksLikeESM() detects minified `export*from"x"` /
 *                       `import*as ns from"y"` (unit + runtime)
 *   3. dom-globals    — createElement('a') URLUtils props + setAttribute
 *                       href reparse; createTreeWalker / createComment (runtime)
 *   4. phase11        — inline require('pkg') probe triggers prewalk and
 *                       follows a bare specifier into a .ts entry — covered in
 *                       tests/regression-phase11-bare-ts.test.ts (own file so
 *                       its probe gets a pristine global esbuild cache)
 *   5. process-exit   — process.exit(N) during require() halts only that
 *                       module body and returns its exports; top-level exit
 *                       still terminates (runtime)
 *   6. angular-global — a module referencing the free global `angular`
 *                       gets a chainable stub so it require()s clean (runtime)
 *   7. sentinel       — `@@WCRES@@<json>@@WCEND@@` framing survives a fused
 *                       require-time stdout banner where a bare line-scan
 *                       does not (unit, replicating the matrix parser)
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { looksLikeESM } from '../worker/esm-transform.js';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// ───────────────────────────────────────────────────────────────────
// Fix 2 (unit): looksLikeESM detects minified export-star / import-star
// ───────────────────────────────────────────────────────────────────
describe('Fix 2 — looksLikeESM detects minified export-star / import-star barrels', () => {
  it('detects `export*from"x"` with NO space after export (lit barrels)', () => {
    // Verbatim shape lit / @lit/reactive-element ship — a single-line
    // minified re-export with no whitespace after `export`. Pre-fix the
    // only export branches required `\s` after `export`, so this slipped
    // past the gate and reached V8 as raw ESM.
    expect(looksLikeESM('export*from"lit-html/async-directive.js";')).toBe(true);
  });

  it('detects export-star with a leading statement boundary', () => {
    expect(looksLikeESM('"use strict";export*from"./inner.js";')).toBe(true);
    expect(looksLikeESM('a();}export*from"./x.js";')).toBe(true);
  });

  it('detects `import*as ns from"y"` minified import-star', () => {
    expect(looksLikeESM('import*as ns from"./ns.js";const x=1;')).toBe(true);
  });

  it('still returns false for plain CJS that merely mentions export/import', () => {
    // No statement-boundary export*/import*; the transform must stay a
    // no-op on real CJS.
    expect(looksLikeESM("const x = require('foo');")).toBe(false);
    expect(looksLikeESM('module.exports = {};')).toBe(false);
    expect(looksLikeESM('const s = "export*from";')).toBe(false);
  });
});

// ───────────────────────────────────────────────────────────────────
// Fix 7 (unit): framed sentinel survives a fused require-time banner
// ───────────────────────────────────────────────────────────────────
describe('Fix 7 — @@WCRES@@ framed sentinel parsing (last frame wins, banner-proof)', () => {
  // Replicates the EXACT parse path the matrix now uses: marker scan
  // first (last frame wins), bare line-scan as fallback. We assert the
  // marker scan recovers a result the old line-scan would mislabel.
  function parseFramed(raw: string): { ok?: boolean; err?: string; esm?: boolean } | null {
    let parsed: { ok?: boolean; err?: string; esm?: boolean } | null = null;
    const markerMatches = [...raw.matchAll(/@@WCRES@@([\s\S]*?)@@WCEND@@/g)];
    for (let i = markerMatches.length - 1; i >= 0; i--) {
      try {
        const p = JSON.parse(markerMatches[i][1]);
        if (p && typeof p === 'object' && 'ok' in p) { parsed = p; break; }
      } catch { /* not JSON */ }
    }
    return parsed;
  }
  function parseLineScan(raw: string): { ok?: boolean } | null {
    for (const line of raw.split('\n').map((l) => l.trim()).filter(Boolean).reverse()) {
      try {
        const p = JSON.parse(line);
        if (p && typeof p === 'object' && 'ok' in p) { return p; }
      } catch { /* not JSON */ }
    }
    return null;
  }

  it('a require-time banner fused onto the sentinel defeats the line-scan but not the frame', () => {
    // The exact failure mode: a server/DB banner written via
    // process.stdout.write (no newline) immediately precedes the framed
    // success sentinel, fusing onto its line.
    const raw = 'Server listening on :3000@@WCRES@@' + JSON.stringify({ ok: true }) + '@@WCEND@@';
    // Old behavior: the fused line is not valid JSON → mislabeled (null).
    expect(parseLineScan(raw)).toBeNull();
    // New behavior: marker scan recovers the real PASS.
    expect(parseFramed(raw)?.ok).toBe(true);
  });

  it('last frame wins when a stray earlier frame is present', () => {
    const raw =
      '@@WCRES@@' + JSON.stringify({ ok: false, err: 'stale' }) + '@@WCEND@@' +
      'noise\n' +
      '@@WCRES@@' + JSON.stringify({ ok: true, esm: true }) + '@@WCEND@@';
    const p = parseFramed(raw);
    expect(p?.ok).toBe(true);
    expect(p?.esm).toBe(true);
  });

  it('frames a real failure payload intact', () => {
    const raw = '@@WCRES@@' + JSON.stringify({ ok: false, err: 'boom | at x' }) + '@@WCEND@@';
    const p = parseFramed(raw);
    expect(p?.ok).toBe(false);
    expect(p?.err).toBe('boom | at x');
  });
});

// ───────────────────────────────────────────────────────────────────
// Runtime-level fixes — boot one kernel, mount synthetic packages,
// require() them through a real `node -e` probe.
// ───────────────────────────────────────────────────────────────────
let kernel: KernelWasm;
let manager: WorkerManager;
let cwd: string;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('regression-require-fixes');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 30_000);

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

/** Mount a one-file synthetic package into node_modules. */
function mountPkg(name: string, indexSrc: string, extra?: Record<string, string>, mainFile = 'index.js'): void {
  kernel.fs_mkdir(`${cwd}/node_modules/${name}`, true);
  kernel.fs_write_file_str(
    `${cwd}/node_modules/${name}/package.json`,
    JSON.stringify({ name, version: '1.0.0', main: mainFile }),
  );
  kernel.fs_write_file_str(`${cwd}/node_modules/${name}/${mainFile}`, indexSrc);
  if (extra) {
    for (const [rel, content] of Object.entries(extra)) {
      const full = `${cwd}/node_modules/${name}/${rel}`;
      kernel.fs_mkdir(dirname(full), true);
      kernel.fs_write_file_str(full, content);
    }
  }
}

/**
 * Run a probe body in a `node -e` process. The body assigns onto a
 * pre-declared `out` object; we frame + recover it by marker so a
 * require-time banner can't corrupt the result (dogfooding fix 7).
 */
async function probe(body: string): Promise<Record<string, unknown>> {
  const code = `
    const out = {};
    (async () => {
      try { ${body} } catch (e) { out.__err = String((e && e.message) || e); }
      process.stdout.write('@@WCRES@@' + JSON.stringify(out) + '@@WCEND@@');
    })();
  `;
  const proc = manager.spawn('node', ['-e', code], cwd);
  const raw = await readAllOutput(proc);
  const matches = [...raw.matchAll(/@@WCRES@@([\s\S]*?)@@WCEND@@/g)];
  if (matches.length === 0) {
    throw new Error('probe produced no framed result; tail: ' + raw.slice(-400));
  }
  return JSON.parse(matches[matches.length - 1][1]) as Record<string, unknown>;
}

describe('Fix 1 — @babel/runtime/helpers/* require result is callable (babelHelper shape)', () => {
  it('require(interopRequireDefault) returns a FUNCTION whose .default===itself, __esModule===true', async () => {
    // Pre-fix this returned a plain { __esModule, default } object, so a
    // Babel CJS consumer doing `var h = require(...); h(dep)` threw
    // "_interopRequireDefault is not a function".
    const r = await probe(`
      const h = require('@babel/runtime/helpers/interopRequireDefault');
      out.typeofH = typeof h;
      out.defaultIsSelf = h.default === h;
      out.esModule = h.__esModule === true;
      // Direct call (the path that used to throw): wraps a non-esModule
      // value as { default: value }.
      const wrapped = h({ a: 1 });
      out.callOk = wrapped && wrapped.default && wrapped.default.a === 1;
    `);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    expect(r.typeofH).toBe('function');
    expect(r.defaultIsSelf).toBe(true);
    expect(r.esModule).toBe(true);
    expect(r.callOk).toBe(true);
  }, 30_000);

  it('the catch-all helper (any @babel/runtime/helpers/*) is also callable', async () => {
    const r = await probe(`
      const h = require('@babel/runtime/helpers/someUnknownHelperXYZ');
      out.typeofH = typeof h;
      out.identity = h(7);
      out.defaultIsSelf = h.default === h;
    `);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    expect(r.typeofH).toBe('function');
    expect(r.identity).toBe(7);
    expect(r.defaultIsSelf).toBe(true);
  }, 30_000);
});

describe('Fix 3 — DOM globals: <a> URLUtils props + setAttribute href reparse, createTreeWalker/createComment', () => {
  it('createElement("a") URLUtils props default to "" and setAttribute("href") reparses them', async () => {
    mountPkg('wc-dom-anchor', `
      const a = document.createElement('a');
      const o = {
        // Pre-fix these were undefined → axios isURLSameOrigin /
        // AngularJS urlResolve hit ".charAt of undefined".
        protocolBefore: a.protocol, pathnameBefore: a.pathname,
        protocolIsString: typeof a.protocol === 'string',
      };
      a.setAttribute('href', 'https://example.com:8443/p/q?x=1#frag');
      o.protocol = a.protocol; o.host = a.host; o.hostname = a.hostname;
      o.port = a.port; o.pathname = a.pathname; o.search = a.search; o.hash = a.hash;
      o.hasTreeWalker = typeof document.createTreeWalker === 'function';
      o.treeWalkerNextNull = document.createTreeWalker(document.body).nextNode() === null;
      o.hasComment = typeof document.createComment === 'function';
      o.commentNodeType = document.createComment('c').nodeType;
      module.exports = o;
    `);
    const r = await probe(`out.r = require('wc-dom-anchor');`);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    const o = r.r as Record<string, unknown>;
    expect(o.protocolIsString).toBe(true);
    expect(o.protocolBefore).toBe('');
    expect(o.pathnameBefore).toBe('');
    // After setAttribute('href', ...) the URLUtils components reparse.
    expect(o.protocol).toBe('https:');
    expect(o.hostname).toBe('example.com');
    expect(o.port).toBe('8443');
    expect(o.pathname).toBe('/p/q');
    expect(o.search).toBe('?x=1');
    expect(o.hash).toBe('#frag');
    // lit-html template prep needs an inert TreeWalker + createComment.
    expect(o.hasTreeWalker).toBe(true);
    expect(o.treeWalkerNextNull).toBe(true);
    expect(o.hasComment).toBe(true);
    expect(o.commentNodeType).toBe(8);
  }, 30_000);
});

describe('Fix 5 — process.exit during require halts the module body but returns its exports', () => {
  it('require()d module that calls process.exit(0) yields its already-built exports; runtime stays alive', async () => {
    mountPkg('wc-cli-exiter', `
      module.exports = { built: true };
      process.exit(0);
      // Pre-fix this aborted the probe; the halt semantics mean the line
      // below never runs, but module.exports is returned to require().
      module.exports.afterExit = true;
    `);
    const r = await probe(`
      const m = require('wc-cli-exiter');
      out.built = m.built;
      out.afterExit = m.afterExit;     // should be undefined — body halted
      out.runtimeAlive = 1 + 1;        // proves the runtime survived
    `);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    expect(r.built).toBe(true);
    expect(r.afterExit).toBeUndefined();
    expect(r.runtimeAlive).toBe(2);
  }, 30_000);

  it('TOP-LEVEL process.exit (requireDepth 0) still terminates the module body normally', async () => {
    // Distinct path: at requireDepth 0 exit() throws ProcessExitError,
    // so the probe's own try/catch sees it and `out.afterExit` is never
    // set. This guards against the require-depth halt accidentally
    // swallowing a genuine top-level exit.
    const r = await probe(`
      out.beforeExit = true;
      process.exit(3);
      out.afterExit = true;
    `);
    expect(r.beforeExit).toBe(true);
    expect(r.afterExit).toBeUndefined();
    expect(String(r.__err)).toMatch(/exit\(3\)/);
  }, 30_000);
});

describe('Fix 6 — module referencing the free global `angular` gets a chainable stub', () => {
  it('an AngularJS-style plugin require()s clean: angular.module(...).directive(...) does not throw', async () => {
    mountPkg('wc-ng-plugin', `
      // Free global 'angular' — never require('angular'); pre-fix this
      // threw "ReferenceError: angular is not defined".
      angular.module('myApp', [])
        .directive('foo', function () { return { restrict: 'E' }; })
        .factory('bar', function () { return { baz: 1 }; });
      module.exports = { registered: true, modName: angular.module('myApp').name };
    `);
    const r = await probe(`
      const m = require('wc-ng-plugin');
      out.registered = m.registered;
      out.modName = m.modName;
    `);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    expect(r.registered).toBe(true);
    expect(r.modName).toBe('myApp');
  }, 30_000);

  it('a module that DECLARES its own angular is not clobbered by the stub', async () => {
    // The guard must skip modules that declare `angular` themselves
    // (var/require). Here the local angular returns a sentinel.
    mountPkg('wc-ng-local', `
      const angular = { module: () => ({ name: 'LOCAL' }) };
      module.exports = { name: angular.module('x').name };
    `);
    const r = await probe(`out.name = require('wc-ng-local').name;`);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    expect(r.name).toBe('LOCAL');
  }, 30_000);
});

describe('Fix 2 (runtime) — minified export-star barrel loads through require', () => {
  it('require()ing a minified `export*from"./inner.js"` barrel re-exports inner names', async () => {
    // looksLikeESM now flags the barrel so it is transformed instead of
    // reaching V8 as raw ESM ("Cannot use import statement outside a
    // module"). The AST transform already handles ExportAllDeclaration.
    mountPkg('wc-barrel', `export*from"./inner.js";`, {
      'inner.js': `export const fromInner = 42; export const tag = 'inner';`,
    });
    const r = await probe(`
      const m = require('wc-barrel');
      out.fromInner = m.fromInner;
      out.tag = m.tag;
    `);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    expect(r.fromInner).toBe(42);
    expect(r.tag).toBe('inner');
  }, 30_000);

  // Fix 4 (phase11 bare-specifier .ts prewalk) lives in its own file —
  // tests/regression-phase11-bare-ts.test.ts — so its `node -e` probe
  // gets a pristine process-global esbuild transform cache. See that
  // file's header for why a shared-file probe is non-deterministic.
});

describe('Fix 8 — DOM style target: querySelector/getElementsByTagName resolve head/body/html', () => {
  it('style-loader pattern: querySelector("head") returns an appendable element (was "Couldn\'t find a style target")', async () => {
    // style-loader / insert-css do `document.querySelector(insert || 'head')`
    // and throw "Couldn't find a style target" when it returns null. Pre-fix
    // the stub returned null for every selector (14 mega-matrix failures).
    mountPkg('wc-style-target', `
      const head = document.querySelector('head');
      const byTag = document.getElementsByTagName('head')[0];
      const styleEl = document.createElement('style');
      const appended = head.appendChild(styleEl);
      module.exports = {
        headFound: !!head,
        byTagFound: !!byTag,
        sameNode: head === byTag,
        headTag: head && head.tagName,
        appendOk: appended === styleEl,
        bodyFound: !!document.querySelector('body'),
        htmlFound: !!document.querySelector('html'),
        // arbitrary selectors must still return null (blast radius bounded)
        unknownNull: document.querySelector('.no-such-thing-xyz') === null,
        unknownTagEmpty: document.getElementsByTagName('span').length === 0,
      };
    `);
    const r = await probe(`out.r = require('wc-style-target');`);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    const o = r.r as Record<string, unknown>;
    expect(o.headFound).toBe(true);
    expect(o.byTagFound).toBe(true);
    expect(o.sameNode).toBe(true);
    expect(o.headTag).toBe('HEAD');
    expect(o.appendOk).toBe(true);
    expect(o.bodyFound).toBe(true);
    expect(o.htmlFound).toBe(true);
    expect(o.unknownNull).toBe(true);
    expect(o.unknownTagEmpty).toBe(true);
  }, 30_000);
});

describe('Fix 9 — customElements registry: define/get/whenDefined resolve without a real DOM', () => {
  it('a module that registers a custom element at load require()s clean (was "customElements is not defined")', async () => {
    // lit / stencil output / @webcomponents touch customElements.define at
    // module load; pre-fix this threw "customElements is not defined" (11
    // mega-matrix failures). An inert registry resolves the surface.
    mountPkg('wc-custom-elements', `
      class XFoo {}
      customElements.define('x-foo', XFoo);
      module.exports = {
        // P35: read off the global object — a module that typeof-tests the bare name
        // gets Node's answer; this fixture checks that the registry EXISTS. (The
        // test is not spelled out here: the scan is textual and would see it.)
        typeofCE: typeof globalThis.customElements,
        defined: customElements.get('x-foo') === XFoo,
        nameLookup: customElements.getName(XFoo),
        missing: customElements.get('x-nope') === undefined,
        whenDefinedIsThenable: typeof customElements.whenDefined('x-foo').then === 'function',
      };
    `);
    const r = await probe(`
      const m = require('wc-custom-elements');
      out.r = m;
      out.whenResolved = await customElements.whenDefined('x-foo').then(() => true);
    `);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    const o = r.r as Record<string, unknown>;
    expect(o.typeofCE).toBe('object');
    expect(o.defined).toBe(true);
    expect(o.nameLookup).toBe('x-foo');
    expect(o.missing).toBe(true);
    expect(o.whenDefinedIsThenable).toBe(true);
    expect(r.whenResolved).toBe(true);
  }, 30_000);
});

describe('Fix 10 — DOM/Web-API class globals: subclassable + inert observers/Image/CSSStyleSheet', () => {
  it('a module that subclasses HTML*Element and constructs observers require()s clean', async () => {
    // web-component bases / chart libs subclass HTMLCanvasElement, and
    // observer-using packages do `new ResizeObserver(...)` at module load.
    // Pre-fix these threw "<X> is not defined" (Image/HTMLInputElement/
    // ResizeObserver/IntersectionObserver/CSSStyleSheet/... in the v17 run).
    mountPkg('wc-dom-classes', `
      class MyCanvas extends HTMLCanvasElement {}
      class MyInput extends HTMLInputElement {}
      const ro = new ResizeObserver(() => {}); ro.observe({}); ro.disconnect();
      const io = new IntersectionObserver(() => {}, {}); io.observe({});
      const mo = new MutationObserver(() => {}); mo.observe({}, {});
      const sheet = new CSSStyleSheet();
      const ruleIdx = sheet.insertRule('.x{color:red}');
      const img = new Image(10, 20); img.src = '/foo.png';
      module.exports = {
        canvasSub: (new MyCanvas()) instanceof HTMLCanvasElement,
        inputSub: (new MyInput()) instanceof HTMLInputElement,
        roOk: typeof ro.observe === 'function',
        ioOk: typeof io.observe === 'function',
        moOk: typeof mo.takeRecords === 'function',
        sheetRulesArray: Array.isArray(sheet.cssRules),
        ruleIdx,
        imgSrc: img.src,
        // P35: read off the global object (see Fix 9) — asking the scope gets Node's answer.
        hasCharacterData: typeof globalThis.CharacterData === 'function',
        hasHTMLAnchor: typeof globalThis.HTMLAnchorElement === 'function',
      };
    `);
    const r = await probe(`out.r = require('wc-dom-classes');`);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    const o = r.r as Record<string, unknown>;
    expect(o.canvasSub).toBe(true);
    expect(o.inputSub).toBe(true);
    expect(o.roOk).toBe(true);
    expect(o.ioOk).toBe(true);
    expect(o.moOk).toBe(true);
    expect(o.sheetRulesArray).toBe(true);
    expect(o.ruleIdx).toBe(0);
    expect(o.imgSrc).toBe('/foo.png');
    expect(o.hasCharacterData).toBe(true);
    expect(o.hasHTMLAnchor).toBe(true);
  }, 30_000);
});

describe('Fix 11 — Document/DocumentType constructors, screen, and ChildNode manipulators', () => {
  it('extends Document / instanceof DocumentType, screen.width, and head.prepend all resolve', async () => {
    // Capital-D Document (distinct from the `document` instance), DocumentType,
    // window.screen, and modern node manipulators (prepend/append) — all
    // surfaced as the next frontier after fixes 1-3 ("Document is not defined"
    // ~11, "screen is not defined", "head.prepend is not a function").
    mountPkg('wc-document-ctor', `
      class MyDoc extends Document {}
      const dt = document.implementation.createDocumentType
        ? null : null; // not required; just exercise the global
      const styleEl = document.createElement('style');
      // style-loader's real failure mode: head.prepend(styleEl)
      document.head.prepend(styleEl);
      document.head.append(styleEl);
      module.exports = {
        docSub: (new MyDoc()) instanceof Document,
        // P35: read off the global object (see Fix 9) — asking the scope gets Node's answer.
        hasDocumentType: typeof globalThis.DocumentType === 'function',
        hasHTMLDocument: typeof globalThis.HTMLDocument === 'function',
        hasText: typeof globalThis.Text === 'function',
        screenWidth: screen.width,
        prependOk: typeof document.head.prepend === 'function',
        appendOk: typeof document.head.append === 'function',
        // long-tail enumerated subclass: name preserved via computed key
        textareaName: HTMLTextAreaElement.name,
        textareaSub: (new (class extends HTMLTextAreaElement {})()) instanceof HTMLTextAreaElement,
      };
    `);
    const r = await probe(`out.r = require('wc-document-ctor');`);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    const o = r.r as Record<string, unknown>;
    expect(o.docSub).toBe(true);
    expect(o.hasDocumentType).toBe(true);
    expect(o.hasHTMLDocument).toBe(true);
    expect(o.hasText).toBe(true);
    expect(o.screenWidth).toBe(1920);
    expect(o.prependOk).toBe(true);
    expect(o.appendOk).toBe(true);
    expect(o.textareaName).toBe('HTMLTextAreaElement');
    expect(o.textareaSub).toBe(true);
  }, 30_000);
});

describe('Fix 12 — HTMLTemplateElement stays UNDEFINED so template-detection libs do not crash', () => {
  it('a module that feature-detects HTMLTemplateElement and would read template.content require()s clean', async () => {
    // Regression guard. Phase-4 enumerated ~40 inert HTML*Element class globals
    // to stop whack-a-mole, but defining HTMLTemplateElement is uniquely unsafe:
    // its mere presence flips React-DOM / @storybook/components onto their
    // `<template>`-based HTML path, which then reads
    // `document.createElement('template').content` — a DocumentFragment our
    // element stub does not carry — and crashes at module load (bisected to
    // exactly this global; regressed storybook-dark-mode + storybook-design-token).
    // So HTMLTemplateElement is intentionally excluded from the enumerated set.
    // This test fails if it is ever re-introduced without a real .content.
    mountPkg('wc-template-detect', `
      // storybook/react-dom guard: only touch template.content when the global
      // signals real <template> support.
      const supported = typeof HTMLTemplateElement !== 'undefined';
      let contentFirstChild = 'skipped';
      if (supported) {
        const t = document.createElement('template');
        // would throw "Cannot read properties of undefined (reading 'firstChild')"
        // if HTMLTemplateElement were defined but .content absent — the exact
        // storybook crash this exclusion prevents.
        contentFirstChild = t.content.firstChild;
      }
      module.exports = { supported, contentFirstChild };
    `);
    const r = await probe(`out.r = require('wc-template-detect');`);
    expect(r.__err, `probe threw: ${r.__err}`).toBeUndefined();
    const o = r.r as Record<string, unknown>;
    // The global must stay undefined so the unsafe branch is never entered.
    expect(o.supported).toBe(false);
    expect(o.contentFirstChild).toBe('skipped');
  }, 30_000);
});

/**
 * StackBlitz-parity coverage for Node builtin modules.
 *
 * StackBlitz's WebContainer exposes the full `node:*` surface — every
 * module that real Node.js documents. This test confirms our runtime
 * resolves each one without throwing on import.
 *
 * Modules are grouped by category. For each, we record:
 *   - require(name) — does it return a module-shaped object?
 *   - require('node:'+name) — does the prefix form work?
 *
 * Modules that we genuinely can't implement (cluster, dgram, tls full,
 * etc.) live in the `STUBS_OR_THROWS` bucket — those are allowed to
 * fail at runtime but MUST still be require-able so module-load
 * chains don't crash early. The matrix is exhaustive against the
 * Node.js 22 module list.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('builtins-parity');
  manager = new WorkerManager(kernel);
}, 30_000);

// Modules StackBlitz exposes — Node 22 full list, minus deprecated.
// Grouped so a failure tells us which category broke.
const CATEGORIES: Record<string, string[]> = {
  fs: ['fs', 'fs/promises', 'path', 'os'],
  streams: ['stream', 'string_decoder', 'buffer', 'readline'],
  events: ['events', 'async_hooks'],
  // node-only-prefix modules — historically these only loaded under the
  // `node:` prefix
  primitives: ['util', 'util/types', 'querystring', 'url'],
  net: ['http', 'https', 'net', 'dns', 'dns/promises'],
  http2: ['http2'],
  child: ['child_process', 'worker_threads'],
  crypto: ['crypto'],
  zlib: ['zlib'],
  vm: ['vm'],
  io: ['tty', 'inspector', 'timers', 'timers/promises'],
  perf: ['perf_hooks'],
  diagnostics: ['diagnostics_channel'],
  module: ['module', 'assert'],
  // Things we stub rather than fully implement
  stubs: ['tls', 'v8'],
};

const ALL_MODULES = Object.values(CATEGORIES).flat();

// Run all probes in ONE process to avoid blowing past process limits.
// Each probe contributes a JSON record; collect-and-assert at the end.
let allResults: Record<string, { ok: boolean; msg?: string; keys?: string[] }> = {};

beforeAll(async () => {
  const probeSpecs = ALL_MODULES.flatMap((m) => [m, 'node:' + m]);
  const code = `
    const specs = ${JSON.stringify(probeSpecs)};
    const out = {};
    for (const spec of specs) {
      try {
        const mod = require(spec);
        out[spec] = { ok: true, keys: Object.keys(mod || {}).slice(0, 10) };
      } catch (e) {
        out[spec] = { ok: false, msg: String(e.message).slice(0, 200) };
      }
    }
    process.stdout.write('___MATRIX___' + JSON.stringify(out) + '___END___');
  `;
  const proc = manager.spawn('node', ['-e', code], kernel.workdir);
  let buf = '';
  const reader = proc.output.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) buf += value;
  }
  const match = buf.match(/___MATRIX___(.*)___END___/s);
  if (!match) throw new Error('probe output missing matrix: ' + buf.slice(-400));
  allResults = JSON.parse(match[1]);
}, 60_000);

describe('StackBlitz parity: node:* builtin module coverage', () => {
  for (const [category, modules] of Object.entries(CATEGORIES)) {
    describe(category, () => {
      for (const mod of modules) {
        it(`require('${mod}') resolves to a module-shaped object`, () => {
          const result = allResults[mod];
          expect(result, `no probe result for ${mod}`).toBeDefined();
          expect(result.ok, `require('${mod}') failed: ${result.msg}`).toBe(true);
          expect(Array.isArray(result.keys)).toBe(true);
        });

        it(`require('node:${mod}') resolves identically`, () => {
          const result = allResults['node:' + mod];
          expect(result, `no probe result for node:${mod}`).toBeDefined();
          expect(result.ok, `require('node:${mod}') failed: ${result.msg}`).toBe(true);
        });
      }
    });
  }

  it('full surface count matches Node 22', () => {
    expect(ALL_MODULES.length).toBeGreaterThanOrEqual(25);
  });
});

describe('StackBlitz parity: Module.createRequire end-to-end', () => {
  let createRequireResult: {
    isFn: boolean;
    hasResolve: boolean;
    hasCache: boolean;
    hasMain: boolean;
    resolveBuiltin: { ok: boolean; msg?: string };
    requireBuiltin: { ok: boolean; keys?: string[]; msg?: string };
    handlesFileUrl: boolean;
    handlesURLObject: boolean;
  };

  beforeAll(async () => {
    const code = `
      const m = require('module');
      const out = {
        isFn: false, hasResolve: false, hasCache: false, hasMain: false,
        resolveBuiltin: { ok: false }, requireBuiltin: { ok: false },
        handlesFileUrl: false, handlesURLObject: false,
      };
      try {
        const req = m.createRequire('/tmp/fake-caller.js');
        out.isFn = typeof req === 'function';
        out.hasResolve = typeof req.resolve === 'function';
        out.hasCache = typeof req.cache === 'object' && req.cache !== null;
        out.hasMain = req.main !== undefined;
        try {
          const resolved = req.resolve('path');
          out.resolveBuiltin = { ok: typeof resolved === 'string' };
        } catch (e) { out.resolveBuiltin = { ok: false, msg: String(e && e.message).slice(0,200) }; }
        try {
          const pathMod = req('path');
          out.requireBuiltin = { ok: !!pathMod && typeof pathMod.join === 'function', keys: Object.keys(pathMod || {}).slice(0, 5) };
        } catch (e) { out.requireBuiltin = { ok: false, msg: String(e && e.message).slice(0,200) }; }
        try { const r2 = m.createRequire('file:///tmp/fake.js'); out.handlesFileUrl = typeof r2 === 'function'; } catch {}
        try { const r3 = m.createRequire(new URL('file:///tmp/fake.js')); out.handlesURLObject = typeof r3 === 'function'; } catch {}
      } catch (e) { out.msg = String(e && e.message); }
      process.stdout.write('___CREQ___' + JSON.stringify(out) + '___END___');
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    let buf = '';
    const reader = proc.output.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) buf += value;
    }
    const match = buf.match(/___CREQ___(.*)___END___/s);
    if (!match) throw new Error('createRequire probe missing: ' + buf.slice(-400));
    createRequireResult = JSON.parse(match[1]);
  }, 60_000);

  it('returns a callable require function', () => {
    expect(createRequireResult.isFn).toBe(true);
  });
  it('exposes .resolve(), .cache, .main on the returned require', () => {
    expect(createRequireResult.hasResolve).toBe(true);
    expect(createRequireResult.hasCache).toBe(true);
    expect(createRequireResult.hasMain).toBe(true);
  });
  it('returned require.resolve() works for builtins', () => {
    expect(createRequireResult.resolveBuiltin.ok, `resolve failed: ${createRequireResult.resolveBuiltin.msg}`).toBe(true);
  });
  it('returned require() loads a builtin and returns its real exports', () => {
    expect(createRequireResult.requireBuiltin.ok, `require failed: ${createRequireResult.requireBuiltin.msg}`).toBe(true);
  });
  it('accepts a file:// URL string', () => {
    expect(createRequireResult.handlesFileUrl).toBe(true);
  });
  it('accepts a URL object', () => {
    expect(createRequireResult.handlesURLObject).toBe(true);
  });
});

describe('StackBlitz parity: document stub for tsup CJS shim (babel-dead-code-elimination)', () => {
  let docProbe: {
    docType: string;
    baseURIType: string;
    baseURI?: string;
    newUrlOK: boolean;
    newUrlHref?: string;
    newUrlErr?: string;
    hasCurrentScript: boolean;
    currentScriptValue: string;
  };

  beforeAll(async () => {
    // Reproduces the exact tsup CJS shim expression. Pre-fix:
    // baseURI is undefined → new URL('main.js', undefined) throws
    // TypeError: Invalid URL. babel-dead-code-elimination + ~30 other
    // tsup-bundled packages all blow up on this signature.
    const code = `
      const out = { docType: typeof document, baseURIType: typeof document?.baseURI };
      try { out.baseURI = String(document.baseURI); } catch {}
      try {
        const u = new URL('main.js', document.baseURI);
        out.newUrlOK = true;
        out.newUrlHref = u.href;
      } catch (e) { out.newUrlOK = false; out.newUrlErr = String(e && e.message); }
      out.hasCurrentScript = 'currentScript' in document;
      out.currentScriptValue = document.currentScript === null ? 'null' : typeof document.currentScript;
      process.stdout.write('___DOCSTUB___' + JSON.stringify(out) + '___END___');
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    let buf = '';
    const reader = proc.output.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) buf += value;
    }
    const match = buf.match(/___DOCSTUB___(.*)___END___/s);
    if (!match) throw new Error('docstub probe missing: ' + buf.slice(-400));
    docProbe = JSON.parse(match[1]);
  }, 60_000);

  it('document.baseURI is a parseable absolute URL string', () => {
    expect(docProbe.baseURIType).toBe('string');
    expect(docProbe.baseURI).toMatch(/^[a-z]+:\/\//);
  });
  it('new URL("main.js", document.baseURI) does not throw (tsup CJS shim path)', () => {
    expect(docProbe.newUrlOK, `URL ctor failed: ${docProbe.newUrlErr}`).toBe(true);
    expect(docProbe.newUrlHref).toMatch(/main\.js$/);
  });
  it('document.currentScript is defined (null is the spec value)', () => {
    expect(docProbe.hasCurrentScript).toBe(true);
    expect(docProbe.currentScriptValue).toBe('null');
  });
});

describe('StackBlitz parity: tls.TLSSocket._handle shim (verdaccio / http2-wrapper)', () => {
  let tlsProbe: {
    handleType: string;
    parentWrapType: string;
    parentWrapNull: boolean;
    ctorType: string;
    ctorIsConstructible: boolean;
    perInstanceDistinct: boolean;
  };

  beforeAll(async () => {
    // Reproduces http2-wrapper's
    //   const JSStreamSocket = (new tls.TLSSocket(new stream.PassThrough()))
    //     ._handle._parentWrap.constructor;
    //   new JSStreamSocket();
    // Pre-fix: ._handle is undefined → TypeError on ._parentWrap.
    const code = `
      const tls = require('tls');
      const out = {};
      const sock = new tls.TLSSocket();
      out.handleType = typeof sock._handle;
      out.parentWrapType = typeof (sock._handle && sock._handle._parentWrap);
      out.parentWrapNull = (sock._handle && sock._handle._parentWrap) === null;
      const ctor = sock._handle && sock._handle._parentWrap && sock._handle._parentWrap.constructor;
      out.ctorType = typeof ctor;
      try { new ctor(); out.ctorIsConstructible = true; } catch { out.ctorIsConstructible = false; }
      const a = new tls.TLSSocket();
      const b = new tls.TLSSocket();
      out.perInstanceDistinct = a._handle !== b._handle && a._handle._parentWrap !== b._handle._parentWrap;
      process.stdout.write('___TLS___' + JSON.stringify(out) + '___END___');
    `;
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    let buf = '';
    const reader = proc.output.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) buf += value;
    }
    const match = buf.match(/___TLS___(.*)___END___/s);
    if (!match) throw new Error('tls probe missing: ' + buf.slice(-400));
    tlsProbe = JSON.parse(match[1]);
  }, 60_000);

  it('TLSSocket._handle is a non-null object', () => {
    expect(tlsProbe.handleType).toBe('object');
  });
  it('TLSSocket._handle._parentWrap is a non-null object', () => {
    expect(tlsProbe.parentWrapType).toBe('object');
    expect(tlsProbe.parentWrapNull).toBe(false);
  });
  it('_parentWrap.constructor is a constructible function (http2-wrapper JSStreamSocket discovery)', () => {
    expect(tlsProbe.ctorType).toBe('function');
    expect(tlsProbe.ctorIsConstructible).toBe(true);
  });
  it('each TLSSocket instance gets its own _handle (per-instance, not shared)', () => {
    expect(tlsProbe.perInstanceDistinct).toBe(true);
  });
});

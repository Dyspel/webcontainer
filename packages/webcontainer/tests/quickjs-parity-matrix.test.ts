/**
 * Parity matrix: run each of the P1/P2 top-npm fixtures through the
 * QuickJS engine and record pass/fail.
 *
 * The old CJS-transform path achieved 60/60 pass (per /tmp/p2-report.md).
 * This suite re-runs the same probes through the new engine. Any
 * gap surfaces a host-import to add, not a transform to patch.
 *
 * CJS packages use the minimal harness:
 *   const module = { exports: {} };
 *   (function() { ...source... }).call(globalThis);
 *   use module.exports
 *
 * ESM packages need the module loader (step 3); they're skipped
 * here with a clear reason.
 */

import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { GuestRuntime } from '../worker/js-engine/guest-runtime';

interface Probe {
  pkg: string;
  /** Relative path from node_modules/<pkg>/ */
  entry: string;
  /** Probe code, receives `_` bound to the package's module.exports */
  probe: string;
  /** Expected shape of the captured object */
  expect: Record<string, unknown>;
  /** Skip reason (e.g. "needs ESM loader", "needs fs host-import") */
  skipReason?: string;
}

const FIXTURES = '/tmp/top100-fixtures';

/**
 * Resolve a bare specifier (`ms`, `lodash.get`) via Node's
 * node_modules walk: from the requesting dir, look for
 * `./node_modules/<name>`; if absent, go up one dir and retry,
 * stopping at the filesystem root. For a match, read package.json's
 * `main` (or default to `index.js`) and return the full path.
 */
function resolveBareSpecifier(fromDir: string, spec: string): string | null {
  let dir = fromDir;
  while (true) {
    const candidate = join(dir, 'node_modules', spec);
    if (existsSync(candidate)) {
      // Read package.json for main; default to index.js.
      const pkgJsonPath = join(candidate, 'package.json');
      let main = 'index.js';
      if (existsSync(pkgJsonPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
          main = pkg.main || pkg.module || 'index.js';
        } catch { /* malformed; fall back */ }
      }
      const entry = join(candidate, main);
      if (existsSync(entry)) return entry;
      if (existsSync(entry + '.js')) return entry + '.js';
      const asDir = join(entry, 'index.js');
      if (existsSync(asDir)) return asDir;
    }
    const parent = dirname(dir);
    if (parent === dir) return null; // hit root
    dir = parent;
  }
}

/** Resolve an ESM specifier relative to a base file, matching
 *  Node's resolution for `./foo`, `./foo.js`, `./foo/index.js`. */
function resolveRelative(baseFile: string, spec: string): string | null {
  if (!spec.startsWith('.') && !spec.startsWith('/')) return null;
  const baseDir = dirname(baseFile);
  const abs = resolve(baseDir, spec);
  if (existsSync(abs)) {
    try {
      if (statSync(abs).isDirectory()) {
        const idx = join(abs, 'index.js');
        return existsSync(idx) ? idx : null;
      }
      return abs;
    } catch { return null; }
  }
  // Try with .js suffix.
  if (existsSync(abs + '.js')) return abs + '.js';
  if (existsSync(abs + '.mjs')) return abs + '.mjs';
  return null;
}

interface CjsProbe extends Probe { mode: 'cjs'; }
interface EsmProbe {
  pkg: string;
  /** Full path of the entry file (loaded + further imports resolved from it) */
  entryPath: string;
  /** ESM harness — `import { X } from '<entry>'` is provided automatically,
   *  guest writes the probe body. */
  probe: string;
  expect: Record<string, unknown>;
  mode: 'esm';
}
type MatrixProbe = CjsProbe | EsmProbe;

const PROBES: MatrixProbe[] = [
  {
    mode: 'cjs',
    pkg: 'lodash',
    entry: 'lodash.js',
    probe: `__host.__wc_capture({ chunk: _.chunk([1,2,3,4,5], 2), sum: _.sum([1,2,3,4]) });`,
    expect: { chunk: [[1, 2], [3, 4], [5]], sum: 10 },
  },
  {
    mode: 'cjs',
    pkg: 'kleur',
    entry: 'index.js',
    probe: `__host.__wc_capture({ hasText: _.green('x').includes('x') });`,
    expect: { hasText: true },
  },
  {
    mode: 'cjs',
    pkg: 'dayjs',
    entry: 'dayjs.min.js',
    probe: `__host.__wc_capture({ year: _().format('YYYY').length === 4 });`,
    expect: { year: true },
  },
  {
    mode: 'cjs',
    pkg: 'picomatch',
    entry: 'index.js',
    probe: `__host.__wc_capture({ match: _('*.js')('foo.js'), nomatch: _('*.js')('foo.ts') });`,
    expect: { match: true, nomatch: false },
  },
  {
    mode: 'cjs',
    pkg: 'commander',
    entry: 'index.js',
    probe: `
      const { Command } = _;
      __host.__wc_capture({ name: new Command('test').name() });
    `,
    expect: { name: 'test' },
  },
  {
    mode: 'cjs',
    pkg: 'debug',
    entry: 'src/index.js',
    probe: `
      const ns = _('myapp');
      __host.__wc_capture({ isFn: typeof ns === 'function' });
    `,
    expect: { isFn: true },
  },
  {
    mode: 'esm',
    pkg: 'uuid',
    entryPath: join(FIXTURES, 'uuid/node_modules/uuid/dist/index.js'),
    probe: `
      import { v4 } from '__entry';
      __host.__wc_capture({ valid: /^[0-9a-f-]{36}$/.test(v4()) });
    `,
    expect: { valid: true },
  },
  {
    mode: 'esm',
    pkg: 'nanoid',
    entryPath: join(FIXTURES, 'nanoid/node_modules/nanoid/index.js'),
    probe: `
      import { nanoid } from '__entry';
      __host.__wc_capture({ len: nanoid().length });
    `,
    expect: { len: 21 },
  },
  {
    mode: 'esm',
    pkg: 'chalk',
    entryPath: join(FIXTURES, 'chalk/node_modules/chalk/source/index.js'),
    probe: `
      import chalk from '__entry';
      __host.__wc_capture({ hasText: chalk.red('x').includes('x') });
    `,
    expect: { hasText: true },
    skipReason: 'depends on ansi-styles + supports-color; requires recursive package resolution',
  },
];

function loadPackage(pkg: string, entry: string): string | null {
  const path = join(FIXTURES, pkg, 'node_modules', pkg, entry);
  if (!existsSync(path)) return null;
  return readFileSync(path, 'utf8');
}

async function runCjsProbe(p: CjsProbe): Promise<void> {
  const source = loadPackage(p.pkg, p.entry);
  if (!source) throw new Error(`Missing fixture: ${p.pkg}/${p.entry}`);
  const rt = await GuestRuntime.create();
  try {
    // Bind the top-level require to the ENTRY's directory, not
    // the package root. debug's src/index.js does
    // `require('./browser.js')` — that needs to resolve from
    // debug/src, not debug/.
    const entryPath = join(FIXTURES, p.pkg, 'node_modules', p.pkg, p.entry);
    const entryDir = dirname(entryPath);
    installRequire(rt, entryDir);
    installWebPlatformGlobals(rt);
    const harness = `
      const module = { exports: {} };
      const exports = module.exports;
      (function() {
        ${source}
      }).call(globalThis);
      const _ = module.exports;
      ${p.probe}
    `;
    const out = await rt.evalModule(harness, `${p.pkg}-harness.js`);
    expect(out).toEqual(p.expect);
  } finally {
    rt.dispose();
  }
}

/**
 * Install a CJS-style `require()` in the guest. For bare Node
 * builtins (`require('fs')` etc.), routes through a stub table.
 * For relative/absolute specifiers, reads from host FS and
 * evaluates synchronously in a per-call CJS harness, caching by
 * absolute path.
 */
function installRequire(rt: GuestRuntime, baseDir: string): void {
  rt.setHostImport('__wcRequireLoad', {
    invoke: ([spec, fromDir]) => {
      const s = spec as string;
      const from = fromDir as string;
      // Node builtins — return a sentinel the guest turns into a stub.
      if (['fs', 'path', 'util', 'events', 'stream', 'assert', 'os', 'buffer', 'crypto'].includes(s)
        || s.startsWith('node:')) {
        return { kind: 'builtin', name: s.replace(/^node:/, '') };
      }
      // Relative / absolute
      if (s.startsWith('.') || s.startsWith('/')) {
        const resolved = resolveRelative(join(from, 'x'), s);
        if (resolved && existsSync(resolved)) {
          return { kind: 'source', path: resolved, source: readFileSync(resolved, 'utf8') };
        }
        return { kind: 'notfound', spec: s };
      }
      // Bare specifier (e.g. `require('ms')`): walk up from `from`
      // looking for node_modules/<spec> / package.json's main.
      const barePath = resolveBareSpecifier(from, s);
      if (barePath) {
        return { kind: 'source', path: barePath, source: readFileSync(barePath, 'utf8') };
      }
      return { kind: 'notfound', spec: s };
    },
  });
  rt.eval(`
    (function() {
      const cache = {};
      const builtinStubs = {
        fs: {}, path: {
          join: (...a) => a.join('/').replace(/\\/+/g, '/'),
          dirname: (p) => { const i = p.lastIndexOf('/'); return i < 0 ? '.' : (i === 0 ? '/' : p.slice(0, i)); },
          basename: (p) => p.slice(p.lastIndexOf('/') + 1),
          extname: (p) => { const i = p.lastIndexOf('.'); return i < 0 ? '' : p.slice(i); },
          sep: '/',
        },
        util: { inspect: (x) => JSON.stringify(x) },
        events: { EventEmitter: class {} },
        stream: { Readable: class {} },
        assert: Object.assign((v, m) => { if (!v) throw new Error(m || 'assert'); }, {
          ok: (v, m) => { if (!v) throw new Error(m || 'assert.ok'); },
          equal: (a, b, m) => { if (a != b) throw new Error(m || 'assert.equal'); },
        }),
        os: { platform: () => 'linux', EOL: '\\n' },
      };
      // Per-module require: closes over the caller's __dirname so
      // relative specifiers resolve from the RIGHT location. Node
      // does this per-module via Module._compile; we do it by
      // constructing a fresh require closure each time a source
      // module is loaded.
      function makeRequire(fromDir) {
        function require(spec) {
          const res = __host.__wcRequireLoad(spec, fromDir);
          if (res.kind === 'builtin') {
            return builtinStubs[res.name] ?? {};
          }
          if (res.kind === 'source') {
            if (cache[res.path]) return cache[res.path];
            const mod = { exports: {} };
            const exports = mod.exports;
            // Seed the cache BEFORE the module body runs so
            // circular deps land on the in-progress exports.
            cache[res.path] = mod.exports;
            const moduleDir = res.path.slice(0, res.path.lastIndexOf('/'));
            const childRequire = makeRequire(moduleDir);
            (new Function('module', 'exports', 'require', '__dirname', '__filename', res.source))(
              mod, exports, childRequire, moduleDir, res.path
            );
            cache[res.path] = mod.exports;
            return mod.exports;
          }
          throw new Error("Cannot find module '" + spec + "'");
        }
        return require;
      }
      globalThis.require = makeRequire('${baseDir}');
    })();
  `);
}

async function runEsmProbe(p: EsmProbe): Promise<void> {
  if (!existsSync(p.entryPath)) throw new Error(`Missing fixture: ${p.entryPath}`);
  const rt = await GuestRuntime.create();
  try {
    rt.setModuleLoader({
      resolve: (base, name) => {
        if (name === '__entry') return p.entryPath;
        // Node builtins — route to synthetic modules the loader
        // below will materialize. Return the original name as
        // the "resolved" identifier so load() can dispatch on it.
        if (name.startsWith('node:')) return name;
        if (['crypto', 'fs', 'path', 'util', 'events', 'stream', 'buffer', 'os'].includes(name)) {
          return 'node:' + name;
        }
        if (!base) return name;
        const resolved = resolveRelative(base, name);
        return resolved ?? name;
      },
      load: (fullName) => {
        // Synthetic builtins as ESM exports. Keeps the parity
        // matrix moving while the full host-imports shelf lands.
        if (fullName === 'node:crypto') {
          return `
            export const webcrypto = globalThis.crypto;
            export default { webcrypto: globalThis.crypto };
            export const randomUUID = () => {
              const b = new Uint8Array(16);
              globalThis.crypto.getRandomValues(b);
              b[6] = (b[6] & 0x0f) | 0x40;
              b[8] = (b[8] & 0x3f) | 0x80;
              const h = Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
              return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);
            };
          `;
        }
        if (fullName === 'node:buffer' || fullName === 'buffer') {
          // Minimal Buffer stub — allocUnsafe returns Uint8Array;
          // Node's Buffer extends Uint8Array, so most usage works.
          return `
            export const Buffer = class Buffer extends Uint8Array {
              static allocUnsafe(n) { return new Uint8Array(n); }
              static alloc(n) { return new Uint8Array(n); }
              static from(x) {
                if (typeof x === 'string') return new TextEncoder().encode(x);
                if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
                return new Uint8Array(x);
              }
            };
            export default { Buffer };
          `;
        }
        if (fullName.startsWith('node:')) {
          // Empty stub for every other node: builtin.
          return `export default {}; export const stub = true;`;
        }
        if (!existsSync(fullName)) return null;
        return readFileSync(fullName, 'utf8');
      },
    });
    // Install the minimum web-platform globals that pure-JS npm
    // packages commonly expect. `crypto.getRandomValues` alone
    // unblocks uuid, nanoid, and most UUID/crypto-hash libs. The
    // guest gets a real host-side RNG via the setup glue below.
    installWebPlatformGlobals(rt);
    const out = await rt.evalModule(p.probe, `${p.pkg}-harness.js`);
    expect(out).toEqual(p.expect);
  } finally {
    rt.dispose();
  }
}

/**
 * Install web-platform globals the engine doesn't ship. For now:
 *   - crypto.getRandomValues(typedArray): fills in-place via
 *     Math-based randomness on the guest side (the host-import
 *     returns the filled array; guest copies).
 *   - Minimal console (log/error as __host.consoleLog/Error).
 * Expands incrementally as the parity matrix surfaces more gaps.
 */
function installWebPlatformGlobals(rt: GuestRuntime): void {
  rt.setHostImport('__wcRandomValues', {
    invoke: ([len]) => {
      const bytes = new Uint8Array(len as number);
      crypto.getRandomValues(bytes);
      return Array.from(bytes);
    },
  });
  // Inject the globals shim. We do this as a throwaway eval BEFORE
  // the guest's module runs so globalThis.crypto is already bound
  // when the module's top-level code runs.
  rt.eval(`
    globalThis.crypto = {
      getRandomValues(buf) {
        const arr = __host.__wcRandomValues(buf.length);
        for (let i = 0; i < buf.length; i++) buf[i] = arr[i];
        return buf;
      },
    };
    // Minimal Buffer on globalThis for modules that use it without
    // an explicit import (nanoid's fillPool calls Buffer.allocUnsafe
    // at module top level).
    globalThis.Buffer = class Buffer extends Uint8Array {
      static allocUnsafe(n) { return new Uint8Array(n); }
      static alloc(n) { return new Uint8Array(n); }
      static from(x) {
        if (typeof x === 'string') return new TextEncoder().encode(x);
        if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
        return new Uint8Array(x);
      }
    };
    globalThis.console = {
      log: (...args) => __host.__wcConsoleLog(args.map(String).join(' ')),
      error: (...args) => __host.__wcConsoleError(args.map(String).join(' ')),
      warn: (...args) => __host.__wcConsoleLog(args.map(String).join(' ')),
      info: (...args) => __host.__wcConsoleLog(args.map(String).join(' ')),
    };
  `);
  rt.setHostImport('__wcConsoleLog', {
    invoke: ([msg]) => { if (typeof msg === 'string') console.log('[guest]', msg); return undefined; },
  });
  rt.setHostImport('__wcConsoleError', {
    invoke: ([msg]) => { if (typeof msg === 'string') console.error('[guest]', msg); return undefined; },
  });
}

describe('QuickJS parity matrix vs P1/P2 top-N-npm', () => {
  for (const p of PROBES) {
    const fixtureExists =
      p.mode === 'cjs'
        ? !!loadPackage(p.pkg, p.entry)
        : existsSync(p.entryPath);
    const shouldRun = fixtureExists && !p.skipReason;
    const label = `${p.mode}:${p.pkg}${p.skipReason ? ` (skip: ${p.skipReason})` : ''}`;
    (shouldRun ? it : it.skip)(
      label,
      async () => {
        if (p.mode === 'cjs') await runCjsProbe(p);
        else await runEsmProbe(p);
      },
      15_000,
    );
  }
});

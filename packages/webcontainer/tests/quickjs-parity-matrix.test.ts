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

async function runEsmProbe(p: EsmProbe): Promise<void> {
  if (!existsSync(p.entryPath)) throw new Error(`Missing fixture: ${p.entryPath}`);
  const rt = await GuestRuntime.create();
  try {
    rt.setModuleLoader({
      resolve: (base, name) => {
        if (name === '__entry') return p.entryPath;
        if (!base) return name;
        const resolved = resolveRelative(base, name);
        return resolved ?? name;
      },
      load: (fullName) => {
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

/**
 * require-and-call — the baseline scenario.
 *
 * Stronger than the mega-matrix's bare-require probe: when a curated shape
 * is available we *invoke* the canonical API (express() with a route, zod
 * parsing, lodash chunking, etc.) and assert the snippet produced a unique
 * pass marker on stdout AND exit code 0. For unknown packages we settle
 * for a require + truthiness check, again with the marker.
 */
import type { Scenario, ScenarioPlan } from '../types.ts';
import { PASS_MARKER, passed } from './markers.ts';

export const requireAndCall: Scenario = {
  id: 'require-and-call',
  description: 'simulates `const x = require(pkg); x.something(...)` style use',

  applicable() { return true; },

  plan(pkg, shape): ScenarioPlan {
    const sample = shape?.api?.sample;
    const methods = shape?.api?.methods ?? [];
    const M = JSON.stringify(PASS_MARKER);

    // We replace the curated sample's `console.log('OK')` with the marker
    // so existing shape snippets stay readable but we still get a unique
    // success signal.
    const code = sample
      ? `try { ${sample.replace(/'OK'/g, M).replace(/"OK"/g, M)} } catch(e) { process.stderr.write('ERR:'+(e.message||e)); process.exit(1) }`
      : `try {
           const m = require(${JSON.stringify(pkg)});
           ${methods.length ? `for (const k of ${JSON.stringify(methods)}) { if (typeof (m && (m[k] || (m.default && m.default[k]))) !== 'function') throw new Error('missing method: '+k); }` : ''}
           process.stdout.write(${M});
         } catch(e) { process.stderr.write('ERR:'+(e.message||e)); process.exit(1) }`;

    return {
      files: {
        'index.js': code,
        'package.json': JSON.stringify({ name: 'agents-sim-rac', version: '0.0.0', dependencies: { [pkg]: '*' } }),
      },
      spawn: { command: 'node', args: ['index.js'] },
      assert: (out) => passed(out.stdout, PASS_MARKER, out.exitCode)
        ? true
        : `no PASS marker (exit=${out.exitCode}): ${(out.stdout + out.stderr).slice(-200)}`,
      timeoutMs: 30_000,
    };
  },
};

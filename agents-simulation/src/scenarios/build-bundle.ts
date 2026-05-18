/**
 * build-bundle — invoke esbuild against a tiny entry that imports the package.
 *
 * The "build a library that ships X" scenario. Falls back to a plain require
 * check if esbuild isn't in the fixture's deps.
 */
import type { Scenario, ScenarioPlan } from '../types.ts';
import { BUNDLED_MARKER, passed } from './markers.ts';

export const buildBundle: Scenario = {
  id: 'build-bundle',
  description: 'imports the package from a tiny entry, runs it through esbuild',

  applicable(_pkg, shape) {
    if (!shape) return true;
    if (shape.needsDom) return false;
    return ['string-util', 'date', 'validator', 'fs-util', 'parser',
            'http-server', 'http-client', 'crypto', 'logger', 'template',
            'cli', 'misc', 'bundler', 'transformer'].includes(shape.category);
  },

  plan(pkg): ScenarioPlan {
    const M = JSON.stringify(BUNDLED_MARKER);
    const driver = `
      const fs = require('fs');
      fs.writeFileSync('./entry.js', 'const m = require(${JSON.stringify(JSON.stringify(pkg))}); module.exports = m;');
      let ok = false;
      try {
        const esb = require('esbuild');
        const r = esb.buildSync({ entryPoints: ['./entry.js'], bundle: true, platform: 'node', write: false, logLevel: 'silent' });
        ok = r.outputFiles && r.outputFiles.length > 0 && r.outputFiles[0].text.length > 0;
      } catch (eb) {
        try {
          const m = require(${JSON.stringify(pkg)});
          ok = m !== undefined;
        } catch (re) {
          process.stderr.write('ERR:'+(re.message||re));
          process.exit(1);
        }
      }
      if (ok) process.stdout.write(${M}); else { process.stderr.write('empty output'); process.exit(1); }
    `;
    return {
      files: {
        'build.js': driver,
        'package.json': JSON.stringify({ name: 'agents-sim-bundle', version: '0.0.0', dependencies: { [pkg]: '*' } }),
      },
      spawn: { command: 'node', args: ['build.js'] },
      assert: (out) => passed(out.stdout, BUNDLED_MARKER, out.exitCode)
        ? true
        : `no BUNDLED marker (exit=${out.exitCode}): ${(out.stdout + out.stderr).slice(-200)}`,
      timeoutMs: 30_000,
    };
  },
};

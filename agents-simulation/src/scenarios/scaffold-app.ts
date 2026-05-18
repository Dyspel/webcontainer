/**
 * scaffold-app — drop a multi-file mini-project and run it.
 *
 * Simulates the "I just scaffolded a tiny app — does it work" moment.
 * Catches cross-module require + symbol resolution issues that the
 * one-file scenarios miss.
 */
import type { Scenario, ScenarioPlan } from '../types.ts';
import { APP_MARKER, passed } from './markers.ts';

export const scaffoldApp: Scenario = {
  id: 'scaffold-app',
  description: 'builds a 3-file mini app that re-exports through an internal module',

  applicable(_pkg, shape) {
    return !shape?.needsDom;
  },

  plan(pkg): ScenarioPlan {
    const M = JSON.stringify(APP_MARKER);
    return {
      files: {
        'package.json': JSON.stringify({
          name: 'agents-sim-app',
          version: '0.0.0',
          main: 'src/index.js',
          dependencies: { [pkg]: '*' },
        }),
        'src/lib/loader.js': `module.exports.load = () => require(${JSON.stringify(pkg)});`,
        'src/config.js':    `module.exports = { pkg: ${JSON.stringify(pkg)} };`,
        'src/index.js':     `const cfg = require('./config'); const { load } = require('./lib/loader'); const m = load(); if (m === undefined) { process.stderr.write('ERR: undefined'); process.exit(1) } process.stdout.write(${M} + ' ' + cfg.pkg);`,
      },
      spawn: { command: 'node', args: ['src/index.js'] },
      assert: (out) => passed(out.stdout, APP_MARKER, out.exitCode)
        ? true
        : `no APP marker (exit=${out.exitCode}): ${(out.stdout + out.stderr).slice(-200)}`,
      timeoutMs: 25_000,
    };
  },
};

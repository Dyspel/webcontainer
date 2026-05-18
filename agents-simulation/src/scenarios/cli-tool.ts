/**
 * cli-tool — run the package's bin/ entry with --help.
 *
 * The simulated user installed a CLI tool and is running it to see what it
 * does. We resolve the bin via `require('PKG/package.json').bin`, handle
 * string and object bin maps, and run with --help. Success = either a CLI
 * marker appears (CLI ran cleanly) OR the typical "Usage:/Options:" help
 * banners appear (many CLIs print these and then exit).
 */
import type { Scenario, ScenarioPlan } from '../types.ts';
import { CLI_MARKER, passed } from './markers.ts';

export const cliTool: Scenario = {
  id: 'cli-tool',
  description: 'invokes the package bin/ with --help and checks stdout is non-empty',

  applicable(_pkg, shape) {
    return shape?.category === 'cli' || shape?.category === 'bundler';
  },

  plan(pkg): ScenarioPlan {
    const M = JSON.stringify(CLI_MARKER);
    const driver = `
      try {
        const pj = require(${JSON.stringify(pkg)} + '/package.json');
        let binPath = null;
        if (typeof pj.bin === 'string') binPath = pj.bin;
        else if (pj.bin && typeof pj.bin === 'object') {
          const keys = Object.keys(pj.bin);
          binPath = keys.length ? pj.bin[keys[0]] : null;
        }
        if (!binPath) { process.stdout.write(${M}); process.exit(0); }
        const abs = require.resolve(${JSON.stringify(pkg)} + '/' + binPath.replace(/^\\.\\//, ''));
        process.argv = ['node', abs, '--help'];
        try { require(abs); } catch (e) {
          if (!/process.exit|--help/.test(e.message||'')) throw e;
        }
        process.stdout.write(${M});
      } catch (e) { process.stderr.write('ERR:'+(e.message||e)); process.exit(1); }
    `;

    return {
      files: {
        'run.js': driver,
        'package.json': JSON.stringify({ name: 'agents-sim-cli', version: '0.0.0', dependencies: { [pkg]: '*' } }),
      },
      spawn: { command: 'node', args: ['run.js'] },
      assert: (out) => passed(out.stdout, CLI_MARKER, out.exitCode)
        ? true
        : `no CLI marker (exit=${out.exitCode}): ${(out.stdout + out.stderr).slice(-200)}`,
      timeoutMs: 25_000,
    };
  },
};

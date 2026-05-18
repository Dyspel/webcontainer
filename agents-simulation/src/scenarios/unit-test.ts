/**
 * unit-test — write a tiny test and run it under the package's runner.
 *
 * Only meaningful for test-runner packages (tape, uvu). We don't pull in
 * vitest or jest here — they require their full toolchain context and are
 * exercised by the framework matrix.
 */
import type { Scenario, ScenarioPlan } from '../types.ts';
import { PASS_MARKER, passed } from './markers.ts';

export const unitTest: Scenario = {
  id: 'unit-test',
  description: 'writes a tiny assertion and runs it through the package',

  applicable(pkg, shape) {
    if (shape?.category !== 'test-runner') return false;
    return ['tape', 'uvu'].includes(pkg);
  },

  plan(pkg): ScenarioPlan {
    const M = JSON.stringify(PASS_MARKER);
    let code: string;
    switch (pkg) {
      case 'tape':
        // tape's `# ok` output is reliable; we tee the marker after the
        // test completes synchronously so it appears in stdout too.
        code = `const t=require('tape');t.test('add',(a)=>{a.equal(1+1,2);a.end();process.stdout.write(${M})});`;
        break;
      case 'uvu':
        code = `const {test}=require('uvu');const a=require('uvu/assert');test('add',()=>{a.is(1+1,2)});test.run();process.stdout.write(${M});`;
        break;
      default:
        code = `process.stderr.write('unsupported runner');process.exit(1);`;
    }
    return {
      files: {
        'test.js': code,
        'package.json': JSON.stringify({ name: 'agents-sim-test', version: '0.0.0', dependencies: { [pkg]: '*' } }),
      },
      spawn: { command: 'node', args: ['test.js'] },
      assert: (out) => passed(out.stdout, PASS_MARKER, out.exitCode)
        ? true
        : `no PASS marker (exit=${out.exitCode}): ${(out.stdout + out.stderr).slice(-200)}`,
      timeoutMs: 20_000,
    };
  },
};

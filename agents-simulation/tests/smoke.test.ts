/**
 * Smoke test — runs the harness end-to-end against a small plan. Catches
 * "the kernel loader is wired wrong", "scenarios threw at planning time",
 * and "passing assertions are too loose" without spending the full
 * sharded-run budget.
 *
 * Run directly with `tsx tests/smoke.test.ts` (no vitest needed).
 *
 * IMPORTANT: uses HOST_PROCESS / HOST_CONSOLE because the runtime hijacks
 * `globalThis.process` and `globalThis.console` to wire guest stdout into
 * the ContainerProcess pipe. Output via the default globals would land in
 * a guest's pipe and be invisible.
 */
import { strict as assert } from 'node:assert';

import {
  PERSONAS, ALL_SCENARIO_IDS, loadManifest,
  buildRunPlan, runAll, buildJsonReport, bootKernelModule,
  HOST_PROCESS, HOST_CONSOLE,
} from '../src/index.ts';
import type { RunConfig } from '../src/index.ts';

async function main(): Promise<void> {
  HOST_PROCESS.stdout.write('[smoke] step 1: boot kernel module... ');
  const t0 = Date.now();
  await bootKernelModule();
  HOST_PROCESS.stdout.write(`ok (${Date.now() - t0} ms)\n`);

  HOST_PROCESS.stdout.write('[smoke] step 2: load manifest... ');
  const manifest = loadManifest();
  assert(manifest.length > 0, 'manifest empty');
  HOST_PROCESS.stdout.write(`ok (${manifest.length} entries)\n`);

  const config: RunConfig = {
    personas: ['frontend-dev', 'backend-api', 'ai-codegen'],
    scenarios: ALL_SCENARIO_IDS,
    packageBudget: 12,
    concurrency: 2,
    shard: null,
    fixturesRoot: null,
    jsonOut: null,
    htmlOut: null,
    seed: 42,
    verbose: false,
  };

  HOST_PROCESS.stdout.write('[smoke] step 3: build run plan... ');
  const slots = buildRunPlan(manifest, config);
  HOST_PROCESS.stdout.write(`ok (${slots.length} slots across ${PERSONAS.length} personas)\n`);
  assert(slots.length > 0, 'no slots planned');

  HOST_PROCESS.stdout.write('[smoke] step 4: execute slots... ');
  const tRun = Date.now();
  const outcomes = await runAll(slots, config, () => undefined);
  HOST_PROCESS.stdout.write(`ok (${outcomes.length} outcomes in ${Date.now() - tRun} ms)\n`);
  assert.equal(outcomes.length, slots.length, 'outcomes != slots');

  const pass = outcomes.filter((o) => o.status === 'pass').length;
  const fail = outcomes.filter((o) => o.status === 'fail').length;
  const skip = outcomes.filter((o) => o.status === 'skip').length;
  HOST_PROCESS.stdout.write(`[smoke] result: ${pass} pass · ${fail} fail · ${skip} skip\n`);

  // We don't require all green — fixtures may be missing on this host. The
  // important signal is "at least some scenarios completed" and "assertions
  // correctly distinguish pass from fail" (no silent 0-ms false-passes).
  assert(pass + fail + skip === outcomes.length, 'outcome math off');
  for (const o of outcomes) {
    if (o.status === 'pass') {
      // A genuine pass must have spent enough wall time to actually load + run
      // a script. Sub-50-ms passes were the symptom of the original
      // diagnostic-echo regression — guard against it returning.
      assert(o.durationMs >= 50,
        `suspicious sub-50ms pass for ${o.persona}/${o.scenario}/${o.pkg} (${o.durationMs}ms) — assertions may be too loose`,
      );
    }
  }

  const report = buildJsonReport(config, outcomes);
  assert.equal(report.summary.total, outcomes.length);

  HOST_PROCESS.stdout.write('[smoke] OK\n');
  HOST_PROCESS.exit(0);
}

main().catch((e) => {
  HOST_CONSOLE.error('[smoke] FAIL:', e);
  HOST_PROCESS.exit(1);
});

/**
 * CLI entry — turns command-line flags into a RunConfig and executes.
 *
 * Flags (all optional):
 *   --personas=a,b,c       subset of personas (default: all)
 *   --scenarios=a,b,c      subset of scenarios (default: all)
 *   --packages=N           total package budget (default: 200)
 *   --concurrency=N        kernel slots (default: 4)
 *   --shard=i/n            this process runs every nth slot (1-indexed)
 *   --fixtures=PATH        override WC_FIXTURES_ROOT
 *   --seed=N               PRNG seed (default: 1)
 *   --json=PATH            write JSON report (default: /tmp/agents-sim-results.json)
 *   --html=PATH            write HTML report (default: /tmp/agents-sim-results.html)
 *   --no-html              skip the HTML report
 *   --no-json              skip the JSON report
 *   --verbose              extra per-test logging
 *
 * Exit code: 0 if no failures, 1 if any.
 */
import { resolve } from 'node:path';

import { PERSONAS } from './catalog/personas.ts';
import { ALL_SCENARIO_IDS, SCENARIOS } from './scenarios/index.ts';
import { loadManifest, findFixturesRoot } from './manifest.ts';
import { buildRunPlan } from './selectors.ts';
import { runAll } from './runner.ts';
import { bootKernelModule, HOST_PROCESS, HOST_CONSOLE } from './env.ts';
import {
  bootBanner, newStats, ingestOutcome, liveLine, finalReport, dim, cyan,
} from './report/terminal.ts';
import { buildJsonReport, writeJsonReport } from './report/json.ts';
import { writeHtmlReport } from './report/html.ts';
import type { PersonaId, RunConfig, ScenarioId } from './types.ts';

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (const a of argv) {
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq === -1) out[a.slice(2)] = true;
    else out[a.slice(2, eq)] = a.slice(eq + 1);
  }
  return out;
}

function parseList<T extends string>(v: string | boolean | undefined, all: readonly T[]): readonly T[] {
  if (v === undefined || v === true) return all;
  if (v === 'all') return all;
  return v.split(',').map((s) => s.trim()).filter(Boolean) as T[];
}

function parseShard(v: string | boolean | undefined): RunConfig['shard'] {
  if (typeof v !== 'string') return null;
  const m = v.match(/^(\d+)\/(\d+)$/);
  if (!m) return null;
  return { i: Number(m[1]), n: Number(m[2]) };
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const allPersonas = PERSONAS.map((p) => p.id);
  const allScenarios = ALL_SCENARIO_IDS;

  const config: RunConfig = {
    personas: parseList<PersonaId>(args.personas as string | undefined, allPersonas),
    scenarios: parseList<ScenarioId>(args.scenarios as string | undefined, allScenarios),
    packageBudget: Number(args.packages ?? 200),
    concurrency: Number(args.concurrency ?? 4),
    shard: parseShard(args.shard as string | undefined)
        ?? parseShard(process.env.WC_AGENTS_SHARD),
    fixturesRoot: (args.fixtures as string | undefined) ?? null,
    jsonOut: args['no-json'] ? null : ((args.json as string | undefined) ?? '/tmp/agents-sim-results.json'),
    htmlOut: args['no-html'] ? null : ((args.html as string | undefined) ?? '/tmp/agents-sim-results.html'),
    seed: Number(args.seed ?? 1),
    verbose: Boolean(args.verbose),
  };

  // Validate scenarios up-front so a typo produces a fast error.
  for (const s of config.scenarios) {
    if (!SCENARIOS.has(s)) {
      // eslint-disable-next-line no-console
      HOST_CONSOLE.error(`unknown scenario: ${s}\navailable: ${allScenarios.join(', ')}`);
      HOST_PROCESS.exit(2);
    }
  }

  const t0 = Date.now();
  HOST_PROCESS.stdout.write(dim('[agents-sim] booting kernel module... '));
  await bootKernelModule();
  HOST_PROCESS.stdout.write(`ok (${Date.now() - t0} ms)\n`);

  const manifest = loadManifest();
  const fxRoot = config.fixturesRoot ?? findFixturesRoot();
  HOST_PROCESS.stdout.write(dim(`[agents-sim] manifest=${manifest.length} entries · fixtures=${fxRoot ?? '(none on disk — kernel polyfills only)'}\n`));

  const slots = buildRunPlan(manifest, config);
  if (slots.length === 0) {
    // eslint-disable-next-line no-console
    HOST_CONSOLE.log('[agents-sim] empty run plan — nothing to do (check --personas/--scenarios filters)');
    HOST_PROCESS.exit(0);
  }
  bootBanner(config, slots);

  const stats = newStats(slots);
  const outcomes = await runAll(slots, config, (e) => {
    if (e.type === 'start') {
      liveLine(stats, e.slot);
    } else if (e.type === 'finish' && e.outcome) {
      ingestOutcome(stats, e.outcome);
      liveLine(stats, e.slot, e.outcome);
    }
  });

  finalReport(stats, outcomes);
  // eslint-disable-next-line no-console
  HOST_CONSOLE.log(dim(`\n[agents-sim] wall time: ${((Date.now() - t0) / 1000).toFixed(1)}s`));

  const report = buildJsonReport(config, outcomes);
  if (config.jsonOut) {
    writeJsonReport(resolve(config.jsonOut), report);
    // eslint-disable-next-line no-console
    HOST_CONSOLE.log(dim('[agents-sim] JSON: ') + cyan(resolve(config.jsonOut)));
  }
  if (config.htmlOut) {
    writeHtmlReport(resolve(config.htmlOut), report);
    // eslint-disable-next-line no-console
    HOST_CONSOLE.log(dim('[agents-sim] HTML: ') + cyan(resolve(config.htmlOut)));
  }

  const anyFail = outcomes.some((o) => o.status === 'fail');
  HOST_PROCESS.exit(anyFail ? 1 : 0);
}

main().catch((e) => {
  // eslint-disable-next-line no-console
  HOST_CONSOLE.error('[agents-sim] fatal:', e);
  HOST_PROCESS.exit(2);
});

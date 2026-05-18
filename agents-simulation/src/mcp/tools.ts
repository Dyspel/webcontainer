/**
 * MCP tool definitions.
 *
 * Each tool is small and composable — Claude composes them rather than us
 * shipping one mega-tool that takes a kitchen-sink config. The server in
 * `server.ts` registers each via `McpServer.registerTool`.
 *
 * Conventions:
 *   - All tools accept zod-validated input shapes (or none).
 *   - All tools return plain text content blocks via the `text()` helper.
 *   - Errors go through `error()` so the client surfaces `isError: true`.
 *   - Long-running tools log progress to stderr (visible in the MCP host's
 *     server logs) so debugging a stuck call is straightforward.
 */
import { z } from 'zod';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';

import {
  PERSONAS, ALL_SCENARIO_IDS, SCENARIOS, SHAPES,
  loadManifest, findFixturesRoot, shapeFor,
  buildRunPlan, runAll, buildJsonReport,
  bootKernelModule, HOST_PROCESS,
} from '../index.ts';
import { writeHtmlReport } from '../report/html.ts';
import type { Outcome, PersonaId, RunConfig, ScenarioId } from '../types.ts';
import type { RunSlot } from '../selectors.ts';

import { text, error, col, summarizeOutcomes, tableOutcomes, failureClusters } from './format.ts';
import { RunsStore } from './runs-store.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
// agents-simulation/src/mcp → ../../ = agents-simulation/
const PKG_ROOT = resolve(__dirname, '../..');

const runsStore = new RunsStore();

// -- shared lazy state --

let kernelBooted = false;
async function ensureBooted(): Promise<void> {
  if (kernelBooted) return;
  await bootKernelModule();
  kernelBooted = true;
}

// -- input schemas --

const personaEnum = z.enum(PERSONAS.map((p) => p.id) as [PersonaId, ...PersonaId[]]);
const scenarioEnum = z.enum(ALL_SCENARIO_IDS as [ScenarioId, ...ScenarioId[]]);

// -- tool implementations --

export const tools = {
  /* ───────────────────────── status / introspection ───────────────────── */

  sim_status: {
    description:
      'Report the state of the simulation harness: whether the kernel is booted, ' +
      'how many manifest entries are available, which fixtures root is detected, ' +
      'and the path to the built webcontainer dist.',
    inputSchema: {} as const,
    async handler() {
      const manifest = (() => { try { return loadManifest(); } catch { return null; } })();
      const fxRoot = findFixturesRoot();
      const distSrc = resolve(PKG_ROOT, '../packages/webcontainer/dist/src/worker-manager.js');
      const wasm = resolve(PKG_ROOT, '../packages/webcontainer/wasm/webcontainer_kernel_bg.wasm');
      const lines = [
        `kernel:    ${kernelBooted ? 'booted' : 'not booted'}`,
        `manifest:  ${manifest ? `${manifest.length} entries` : 'NOT FOUND'}`,
        `fixtures:  ${fxRoot ?? '(none — kernel polyfills only)'}`,
        `dist:      ${existsSync(distSrc) ? 'present' : 'MISSING — run npm run build in packages/webcontainer'} (${distSrc})`,
        `wasm:      ${existsSync(wasm) ? 'present' : 'MISSING — run scripts/build-wasm.sh'} (${wasm})`,
        `personas:  ${PERSONAS.map((p) => p.id).join(', ')}`,
        `scenarios: ${ALL_SCENARIO_IDS.join(', ')}`,
        `shapes:    ${SHAPES.size} curated packages`,
      ];
      return text(lines.join('\n'));
    },
  },

  /* ──────────────────────────── boot ──────────────────────────────────── */

  sim_boot: {
    description:
      'Boot the WebContainer kernel module. Idempotent. Call this once at the ' +
      'start of a session if you want to amortize the ~100 ms WASM init cost; ' +
      'otherwise the first run/health-check tool boots it automatically.',
    inputSchema: {} as const,
    async handler() {
      const t0 = Date.now();
      if (kernelBooted) return text(`kernel already booted (no-op)`);
      try {
        await ensureBooted();
        return text(`booted in ${Date.now() - t0} ms`);
      } catch (e) {
        return error(`boot failed: ${(e as Error).message}`);
      }
    },
  },

  /* ──────────────────────── personas / scenarios ──────────────────────── */

  sim_list_personas: {
    description: 'List all personas with their scenario weights and category preferences.',
    inputSchema: {} as const,
    async handler() {
      const lines = PERSONAS.map((p) => {
        const weights = p.scenarios.map((s) => `${s.id}:${s.weight}`).join(' ');
        return `${col(p.id, 14)} ${col(p.description, 60)}\n    scenarios: ${weights}\n    prefers:   ${p.prefers.join(', ')}`;
      });
      return text(lines.join('\n\n'));
    },
  },

  sim_list_scenarios: {
    description: 'List all scenarios with their descriptions.',
    inputSchema: {} as const,
    async handler() {
      const lines: string[] = [];
      for (const id of ALL_SCENARIO_IDS) {
        const sc = SCENARIOS.get(id)!;
        lines.push(`${col(id, 18)} ${sc.description}`);
      }
      return text(lines.join('\n'));
    },
  },

  /* ──────────────────────── package introspection ─────────────────────── */

  sim_describe_package: {
    description:
      'Show what the harness knows about a package: its detected category, ' +
      'whether it has a curated shape (canonical-usage recipe), what methods ' +
      'the scenarios will probe for, and whether a fixture is installed.',
    inputSchema: { pkg: z.string().min(1).describe('npm package name, e.g. "express" or "@fastify/compress"') },
    async handler({ pkg }: { pkg: string }) {
      const shape = shapeFor(pkg);
      const fxRoot = findFixturesRoot();
      const slug = pkg.replace(/[/@]/g, '-');
      const fixtureNm = fxRoot ? `${fxRoot}/${slug}/node_modules/${pkg}/package.json` : null;
      const fixtureExists = fixtureNm ? existsSync(fixtureNm) : false;

      const lines: string[] = [
        `pkg:       ${pkg}`,
        `category:  ${shape?.category ?? 'misc (heuristic; no curated shape)'}`,
        `curated:   ${SHAPES.has(pkg) ? 'yes' : 'no — uses heuristic + generic require probe'}`,
      ];
      if (shape?.api?.methods) lines.push(`methods:   ${shape.api.methods.join(', ')}`);
      if (shape?.api?.sample) lines.push(`sample:    ${shape.api.sample}`);
      if (shape?.needsDom) lines.push('needsDom:  true (Node-only scenarios will skip it)');
      lines.push(`fixture:   ${fixtureExists ? 'installed at ' + fixtureNm : 'NOT installed (' + (fixtureNm ?? 'no fixtures root') + ')'}`);

      // Which scenarios would apply to this pkg?
      const applicable: string[] = [];
      for (const id of ALL_SCENARIO_IDS) {
        const sc = SCENARIOS.get(id)!;
        if (sc.applicable(pkg, shape)) applicable.push(id);
      }
      lines.push(`applicable scenarios: ${applicable.join(', ')}`);
      return text(lines.join('\n'));
    },
  },

  /* ─────────────────────────── single run ─────────────────────────────── */

  sim_run_one: {
    description:
      'Run a single (scenario, package) pair and report pass/fail with full ' +
      'reason. Best tool for "does X work?" questions during dev. The optional ' +
      'persona arg only affects the recorded label; the scenario+package fully ' +
      'determine the work done.',
    inputSchema: {
      pkg: z.string().min(1).describe('npm package name'),
      scenario: scenarioEnum.describe('which scenario to run'),
      persona: personaEnum.optional().describe('persona label for the outcome (default: ai-codegen)'),
    },
    async handler({ pkg, scenario, persona }: { pkg: string; scenario: ScenarioId; persona?: PersonaId }) {
      await ensureBooted();
      const sc = SCENARIOS.get(scenario)!;
      const shape = shapeFor(pkg);
      if (!sc.applicable(pkg, shape)) {
        return error(
          `scenario "${scenario}" is not applicable to ${pkg} (category=${shape?.category ?? 'unknown'}). ` +
          `Try sim_describe_package to see applicable scenarios.`,
        );
      }
      const config: RunConfig = {
        personas: [persona ?? 'ai-codegen'],
        scenarios: [scenario],
        packageBudget: 1, concurrency: 1, shard: null,
        fixturesRoot: null, jsonOut: null, htmlOut: null, seed: 1, verbose: false,
      };
      const slots: RunSlot[] = [{
        persona: PERSONAS.find((p) => p.id === (persona ?? 'ai-codegen'))!,
        pkg, scenario: sc,
      }];
      const outcomes = await runAll(slots, config, () => undefined);
      const o = outcomes[0]!;
      const head = `${o.status === 'pass' ? '✓ PASS' : o.status === 'fail' ? '✗ FAIL' : '· SKIP'}  ${o.scenario} · ${o.pkg}  (${o.durationMs}ms)`;
      const body = [
        head,
        o.reason ? `reason: ${o.reason}` : '',
        o.tail ? `tail:   ${o.tail.slice(0, 600)}` : '',
      ].filter(Boolean).join('\n');
      return text(body);
    },
  },

  /* ──────────────────────────── batch run ─────────────────────────────── */

  sim_run_batch: {
    description:
      'Run a sampled batch of scenarios across packages. Use this for ' +
      '"how broad is the regression?" sweeps. The result JSON is persisted to ' +
      'the runs store so you can reference it later with sim_recent_runs / sim_diff.',
    inputSchema: {
      packages: z.number().int().positive().max(2000).default(50)
        .describe('total package budget; sampled across personas by category fit'),
      concurrency: z.number().int().positive().max(16).default(4),
      personas: z.array(personaEnum).optional().describe('subset of personas to run (default: all)'),
      scenarios: z.array(scenarioEnum).optional().describe('subset of scenarios to run (default: all)'),
      seed: z.number().int().default(1),
      tag: z.string().optional().describe('label saved alongside the run for later identification (e.g. "pre-refactor")'),
      writeHtml: z.boolean().default(false).describe('also write an HTML report to /tmp'),
    },
    async handler(args: {
      packages: number; concurrency: number;
      personas?: PersonaId[]; scenarios?: ScenarioId[];
      seed: number; tag?: string; writeHtml: boolean;
    }) {
      await ensureBooted();
      const config: RunConfig = {
        personas: args.personas ?? PERSONAS.map((p) => p.id),
        scenarios: args.scenarios ?? [...ALL_SCENARIO_IDS],
        packageBudget: args.packages,
        concurrency: args.concurrency,
        shard: null, fixturesRoot: null,
        jsonOut: null, htmlOut: null,
        seed: args.seed, verbose: false,
      };
      const manifest = loadManifest();
      const slots = buildRunPlan(manifest, config);
      const tStart = Date.now();
      const outcomes = await runAll(slots, config, () => undefined);
      const wall = ((Date.now() - tStart) / 1000).toFixed(1);
      const report = buildJsonReport(config, outcomes);
      const savedAt = runsStore.save(report, args.tag);
      let htmlPath: string | null = null;
      if (args.writeHtml) {
        htmlPath = `/tmp/agents-sim-${Date.now()}.html`;
        writeHtmlReport(htmlPath, report);
      }
      const lines = [
        summarizeOutcomes(outcomes) + ` (wall ${wall}s)`,
        '',
        tableOutcomes(outcomes, 30),
        '',
        outcomes.some((o) => o.status === 'fail') ? 'failure clusters:\n' + failureClusters(outcomes) : '',
        '',
        `saved JSON: ${savedAt}` + (htmlPath ? `\nsaved HTML: ${htmlPath}` : ''),
      ].filter(Boolean).join('\n');
      return text(lines);
    },
  },

  /* ────────────────────────── health check ────────────────────────────── */

  sim_health_check: {
    description:
      'Fast (<3s) sanity sweep: boots the kernel and runs five known-good ' +
      'curated scenarios. Use this as a regression smoke after rebuilding ' +
      'packages/webcontainer/dist — if it fails, the runtime has a regression ' +
      'before more expensive matrices fire.',
    inputSchema: {} as const,
    async handler() {
      await ensureBooted();
      const SMOKE: Array<{ pkg: string; scenario: ScenarioId; persona: PersonaId }> = [
        { pkg: 'express',  scenario: 'http-server',      persona: 'backend-api' },
        { pkg: 'fastify',  scenario: 'http-server',      persona: 'backend-api' },
        { pkg: 'lodash',   scenario: 'require-and-call', persona: 'frontend-dev' },
        { pkg: 'dayjs',    scenario: 'ai-codegen',       persona: 'ai-codegen' },
        { pkg: 'zod',      scenario: 'require-and-call', persona: 'backend-api' },
      ];
      const config: RunConfig = {
        personas: PERSONAS.map((p) => p.id),
        scenarios: [...ALL_SCENARIO_IDS],
        packageBudget: SMOKE.length, concurrency: 2, shard: null,
        fixturesRoot: null, jsonOut: null, htmlOut: null, seed: 1, verbose: false,
      };
      const slots: RunSlot[] = SMOKE.map((s) => ({
        persona: PERSONAS.find((p) => p.id === s.persona)!,
        pkg: s.pkg, scenario: SCENARIOS.get(s.scenario)!,
      }));
      const outcomes = await runAll(slots, config, () => undefined);
      const fails = outcomes.filter((o) => o.status === 'fail');
      const head = fails.length === 0
        ? `✓ health OK — ${outcomes.length}/${outcomes.length} passed`
        : `✗ health REGRESSED — ${fails.length}/${outcomes.length} failed`;
      const body = tableOutcomes(outcomes, 20);
      return fails.length === 0 ? text(head + '\n\n' + body) : error(head + '\n\n' + body);
    },
  },

  /* ─────────────────────── explain failure (deep) ─────────────────────── */

  sim_explain_failure: {
    description:
      'Run a single (scenario, package) and dump the full stdout/stderr tail ' +
      'plus the synthesized source code. The triage tool when sim_run_one says ' +
      'fail with a truncated reason.',
    inputSchema: {
      pkg: z.string().min(1),
      scenario: scenarioEnum,
    },
    async handler({ pkg, scenario }: { pkg: string; scenario: ScenarioId }) {
      await ensureBooted();
      const sc = SCENARIOS.get(scenario)!;
      const shape = shapeFor(pkg);
      const plan = sc.plan(pkg, shape);

      const config: RunConfig = {
        personas: ['ai-codegen'], scenarios: [scenario],
        packageBudget: 1, concurrency: 1, shard: null,
        fixturesRoot: null, jsonOut: null, htmlOut: null, seed: 1, verbose: false,
      };
      const slot: RunSlot = {
        persona: PERSONAS.find((p) => p.id === 'ai-codegen')!,
        pkg, scenario: sc,
      };
      const outcomes = await runAll([slot], config, () => undefined);
      const o = outcomes[0]!;
      const head = `${o.status.toUpperCase()}  ${o.scenario} · ${o.pkg}  (${o.durationMs}ms)`;
      const body = [
        head,
        `reason: ${o.reason ?? '(none)'}`,
        '',
        'tail (stdout+stderr, last 800 chars):',
        '  ' + (o.tail ?? '(empty)').replace(/\n/g, '\n  '),
        '',
        'spawn:',
        `  ${plan.spawn.command} ${plan.spawn.args.map((a) => a.length > 200 ? a.slice(0, 200) + '…' : a).join(' ')}`,
        '',
        'synthesized files:',
        ...Object.entries(plan.files).map(([p, c]) => `  ── ${p} (${c.length} bytes) ──\n  ${c.slice(0, 600).replace(/\n/g, '\n  ')}${c.length > 600 ? '\n  …' : ''}`),
      ].join('\n');
      return text(body);
    },
  },

  /* ────────────────────────── recent / diff ───────────────────────────── */

  sim_recent_runs: {
    description: 'List recent saved runs from the local store. Returns id, path, generatedAt, and totals.',
    inputSchema: {
      limit: z.number().int().positive().max(100).default(10),
    },
    async handler({ limit }: { limit: number }) {
      const runs = runsStore.recent(limit);
      if (runs.length === 0) return text('(no saved runs yet — sim_run_batch persists them)');
      const lines = runs.map((r) =>
        `${col(r.id, 26)} ${col(r.generatedAt, 24)} pass=${r.summary.pass} fail=${r.summary.fail} skip=${r.summary.skip} (${r.path})`,
      );
      return text(lines.join('\n'));
    },
  },

  sim_diff: {
    description:
      'Compare two saved runs (by id or absolute path). Reports which packages ' +
      'newly pass, newly fail, or churned status across the two snapshots. The ' +
      'triage tool for "did this change regress anything?"',
    inputSchema: {
      a: z.string().describe('older run id or path'),
      b: z.string().describe('newer run id or path'),
    },
    async handler({ a, b }: { a: string; b: string }) {
      let runA, runB;
      try { runA = runsStore.load(a); } catch (e) { return error(`failed to load run a (${a}): ${(e as Error).message}`); }
      try { runB = runsStore.load(b); } catch (e) { return error(`failed to load run b (${b}): ${(e as Error).message}`); }

      const key = (o: Outcome) => `${o.persona}/${o.scenario}/${o.pkg}`;
      const mapA = new Map(runA.outcomes.map((o) => [key(o), o] as const));
      const mapB = new Map(runB.outcomes.map((o) => [key(o), o] as const));
      const allKeys = new Set([...mapA.keys(), ...mapB.keys()]);

      const newlyFailing: string[] = [];
      const newlyPassing: string[] = [];
      const stillFailing: string[] = [];
      const stillPassing: string[] = [];
      const droppedKeys: string[] = [];
      const addedKeys: string[] = [];

      for (const k of allKeys) {
        const oa = mapA.get(k); const ob = mapB.get(k);
        if (!oa && ob)        addedKeys.push(`+ ${k} = ${ob.status}`);
        else if (oa && !ob)   droppedKeys.push(`- ${k} = ${oa.status}`);
        else if (oa && ob) {
          if (oa.status === ob.status) {
            if (oa.status === 'pass') stillPassing.push(k);
            else if (oa.status === 'fail') stillFailing.push(`= ${k} — ${ob.reason ?? '?'}`);
          } else if (oa.status === 'pass' && ob.status === 'fail') {
            newlyFailing.push(`✗ ${k} — was pass, now FAIL: ${ob.reason ?? '?'}`);
          } else if (oa.status === 'fail' && ob.status === 'pass') {
            newlyPassing.push(`✓ ${k} — was fail, now pass`);
          }
        }
      }
      const lines = [
        `diff: ${a} → ${b}`,
        `  newly failing: ${newlyFailing.length}`,
        `  newly passing: ${newlyPassing.length}`,
        `  still passing: ${stillPassing.length}`,
        `  still failing: ${stillFailing.length}`,
        `  added:         ${addedKeys.length}`,
        `  dropped:       ${droppedKeys.length}`,
        '',
        ...(newlyFailing.length ? ['newly failing:', ...newlyFailing.slice(0, 30)] : []),
        ...(newlyFailing.length > 30 ? [`… (${newlyFailing.length - 30} more)`] : []),
        '',
        ...(newlyPassing.length ? ['newly passing:', ...newlyPassing.slice(0, 30)] : []),
      ];
      return text(lines.filter((s) => s !== undefined).join('\n'));
    },
  },

  /* ───────────────────────── prune store ──────────────────────────────── */

  sim_prune_runs: {
    description: 'Keep only the most recent N runs in the local store; delete the rest.',
    inputSchema: { keep: z.number().int().positive().max(1000).default(50) },
    async handler({ keep }: { keep: number }) {
      const removed = runsStore.prune(keep);
      return text(`pruned ${removed} run(s); kept ${Math.min(keep, runsStore.recent(10_000).length)} most recent`);
    },
  },
};

// Re-export the host-process snapshot for the server entry, since it pins
// Buffer + needs the un-trampled stdio for transport bytes.
export { HOST_PROCESS };

/**
 * Persona-aware package selection.
 *
 * The flow:
 *   1. Optional shard filter (WC_AGENTS_SHARD i/n) on the full manifest.
 *   2. Score each manifest entry per persona by category fit.
 *   3. Round-robin sample N packages per persona, deduplicated overall.
 *   4. For each (persona, package) pair, draw a scenario by persona weight,
 *      keeping only scenarios that report `.applicable(pkg, shape)`.
 *
 * Determinism: uses a seeded PRNG so the same `--seed=N` produces the same
 * run plan, which is essential for regression triage.
 */
import type {
  ManifestEntry, Outcome, Persona, RunConfig, Scenario, ScenarioId,
} from './types.ts';
import { shapeFor } from './manifest.ts';
import { SCENARIOS } from './scenarios/index.ts';
import { PERSONAS } from './catalog/personas.ts';

/** Mulberry32 — small fast deterministic PRNG. */
export function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Apply shard filter: keep entries where `idx % n === i-1`. */
export function applyShard(entries: ManifestEntry[], shard: RunConfig['shard']): ManifestEntry[] {
  if (!shard) return entries;
  const { i, n } = shard;
  return entries.filter((_, idx) => idx % n === i - 1);
}

/**
 * Score a package for a persona — higher is better. Curated shape with a
 * preferred category beats heuristic match; unknown category gets a small
 * baseline so the long tail still gets sampled.
 */
function scoreForPersona(pkg: string, persona: Persona): number {
  const shape = shapeFor(pkg);
  if (!shape) return 0.1;
  const idx = persona.prefers.indexOf(shape.category);
  if (idx < 0) return 0.5;
  // Earlier in prefers = better fit. Curated shape (has api.sample) is +1.
  return (persona.prefers.length - idx) + (shape.api?.sample ? 1 : 0);
}

/** Pick `count` entries with the highest score; ties broken by RNG. */
function topNByScore(
  entries: ManifestEntry[],
  persona: Persona,
  count: number,
  rng: () => number,
): ManifestEntry[] {
  const scored = entries.map((e) => ({ e, s: scoreForPersona(e.pkg, persona) + rng() * 0.01 }));
  scored.sort((a, b) => b.s - a.s);
  return scored.slice(0, count).map((x) => x.e);
}

/** Weighted draw — returns the chosen scenarioId or null if none applicable. */
function pickScenario(
  persona: Persona,
  pkg: string,
  scenarioFilter: ReadonlyArray<ScenarioId>,
  rng: () => number,
): ScenarioId | null {
  const shape = shapeFor(pkg);
  const enabled = persona.scenarios.filter((s) => {
    if (!scenarioFilter.includes(s.id)) return false;
    const sc = SCENARIOS.get(s.id);
    return sc?.applicable(pkg, shape);
  });
  if (enabled.length === 0) return null;
  const total = enabled.reduce((a, b) => a + b.weight, 0);
  let r = rng() * total;
  for (const s of enabled) {
    r -= s.weight;
    if (r <= 0) return s.id;
  }
  return enabled[enabled.length - 1]!.id;
}

export interface RunSlot {
  persona: Persona;
  pkg: string;
  scenario: Scenario;
}

/**
 * Build the run plan: a flat list of (persona, package, scenario) triples
 * that the runner will execute (in any order, bounded by --concurrency).
 *
 * Per-persona budget = ceil(packageBudget / activePersonas) — keeps the
 * total work proportional to --packages even when --personas is a subset.
 */
export function buildRunPlan(
  manifest: ManifestEntry[],
  config: RunConfig,
): RunSlot[] {
  const activePersonas = PERSONAS.filter((p) => config.personas.includes(p.id));
  if (activePersonas.length === 0) return [];

  const sharded = applyShard(manifest, config.shard);
  const rng = makeRng(config.seed);

  const perPersonaBudget = Math.max(1, Math.ceil(config.packageBudget / activePersonas.length));
  const slots: RunSlot[] = [];

  for (const persona of activePersonas) {
    const sample = topNByScore(sharded, persona, perPersonaBudget, rng);
    for (const entry of sample) {
      const sid = pickScenario(persona, entry.pkg, config.scenarios, rng);
      if (!sid) continue;
      const scenario = SCENARIOS.get(sid)!;
      slots.push({ persona, pkg: entry.pkg, scenario });
    }
  }
  return slots;
}

export function emptyOutcome(slot: RunSlot, status: 'skip', reason: string): Outcome {
  return {
    persona: slot.persona.id,
    scenario: slot.scenario.id,
    pkg: slot.pkg,
    status,
    reason,
    durationMs: 0,
  };
}

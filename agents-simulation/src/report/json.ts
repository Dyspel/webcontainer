/**
 * JSON reporter — single self-describing object for downstream tools.
 */
import { writeFileSync } from 'node:fs';

import type { Outcome, RunConfig } from '../types.ts';

export interface JsonReport {
  version: 1;
  generatedAt: string;
  config: RunConfig;
  summary: {
    total: number;
    pass: number;
    fail: number;
    skip: number;
    byPersona: Record<string, { total: number; pass: number; fail: number; skip: number }>;
    byScenario: Record<string, { total: number; pass: number; fail: number; skip: number }>;
  };
  outcomes: Outcome[];
}

export function buildJsonReport(config: RunConfig, outcomes: Outcome[]): JsonReport {
  const summary: JsonReport['summary'] = {
    total: outcomes.length,
    pass: outcomes.filter((o) => o.status === 'pass').length,
    fail: outcomes.filter((o) => o.status === 'fail').length,
    skip: outcomes.filter((o) => o.status === 'skip').length,
    byPersona: {},
    byScenario: {},
  };
  for (const o of outcomes) {
    const p = summary.byPersona[o.persona] ??= { total: 0, pass: 0, fail: 0, skip: 0 };
    const s = summary.byScenario[o.scenario] ??= { total: 0, pass: 0, fail: 0, skip: 0 };
    p.total++; s.total++;
    p[o.status]++; s[o.status]++;
  }
  return { version: 1, generatedAt: new Date().toISOString(), config, summary, outcomes };
}

export function writeJsonReport(path: string, report: JsonReport): void {
  writeFileSync(path, JSON.stringify(report, null, 2));
}

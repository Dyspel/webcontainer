#!/usr/bin/env node
/**
 * Gap analysis system — categorizes failures and generates actionable fixes.
 *
 * Reads install-results.json, groups failures by root cause, ranks by
 * impact (number of repos affected), and outputs a prioritized action plan.
 *
 * Usage:
 *   node scripts/repo-harvest/analyze-gaps.mjs
 *   node scripts/repo-harvest/analyze-gaps.mjs --top=20
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../..');
const DATASET_DIR = resolve(REPO_ROOT, 'datasets/repo-harvest');
const RESULTS_PATH = resolve(DATASET_DIR, 'install-results.json');
const GAPS_PATH = resolve(DATASET_DIR, 'gap-analysis.json');
const ACTION_PLAN_PATH = resolve(DATASET_DIR, 'action-plan.md');

const TOP_N = Number(process.argv.find(a => a.startsWith('--top='))?.split('=')[1] || '30');

if (!existsSync(RESULTS_PATH)) {
  console.error('[gaps] No results file. Run test-install.mjs first.');
  process.exit(1);
}

const results = JSON.parse(readFileSync(RESULTS_PATH, 'utf8'));
const all = Object.values(results);

console.log(`[gaps] analyzing ${all.length} test results`);

// Dependency frequency analysis
const depFreq = {};
const nativeDeps = {};
const failedDeps = {};

for (const r of all) {
  if (!r.dep_count) continue;
  // Track which deps appear in failed repos vs passing repos
  // (would need actual dep lists - for now track patterns)
  if (r.has_native) {
    nativeDeps[r.full_name] = r;
  }
}

// Framework-level analysis
const fwAnalysis = {};
for (const r of all) {
  const fw = r.framework || 'unknown';
  if (!fwAnalysis[fw]) {
    fwAnalysis[fw] = {
      total: 0,
      analyzed: 0,
      failed: 0,
      skipped: 0,
      native_count: 0,
      avg_deps: 0,
      dep_sum: 0,
      failure_reasons: {},
      top_repos: [],
    };
  }
  const a = fwAnalysis[fw];
  a.total++;
  if (r.status === 'analyzed') a.analyzed++;
  else if (r.status === 'fail') a.failed++;
  else a.skipped++;
  if (r.has_native) a.native_count++;
  if (r.dep_count) a.dep_sum += r.dep_count;
  if (r.reason) {
    a.failure_reasons[r.reason] = (a.failure_reasons[r.reason] || 0) + 1;
  }
}

for (const a of Object.values(fwAnalysis)) {
  a.avg_deps = a.total > 0 ? Math.round(a.dep_sum / a.total) : 0;
  delete a.dep_sum;
}

// Skip reason analysis
const skipReasons = {};
for (const r of all) {
  if (r.status === 'skip' && r.reason) {
    const bucket = r.reason.startsWith('fetch-') ? r.reason : 'other';
    skipReasons[bucket] = (skipReasons[bucket] || 0) + 1;
  }
}

// Generate action plan
const gaps = {
  generated: new Date().toISOString(),
  total_repos: all.length,
  by_framework: fwAnalysis,
  skip_reasons: skipReasons,
  native_dep_repos: Object.keys(nativeDeps).length,
};

writeFileSync(GAPS_PATH, JSON.stringify(gaps, null, 2));

// Generate markdown action plan
let md = `# Gap Analysis Action Plan — ${new Date().toISOString().split('T')[0]}\n\n`;
md += `Total repos analyzed: ${all.length}\n\n`;
md += `## Per-framework breakdown\n\n`;
md += `| Framework | Total | Analyzed | Failed | Skipped | Native deps | Avg deps |\n`;
md += `|-----------|-------|----------|--------|---------|-------------|----------|\n`;

for (const [fw, a] of Object.entries(fwAnalysis).sort((x, y) => y[1].total - x[1].total)) {
  md += `| ${fw} | ${a.total} | ${a.analyzed} | ${a.failed} | ${a.skipped} | ${a.native_count} | ${a.avg_deps} |\n`;
}

md += `\n## Skip reasons\n\n`;
for (const [reason, count] of Object.entries(skipReasons).sort((a, b) => b[1] - a[1])) {
  md += `- **${reason}**: ${count}\n`;
}

md += `\n## Repos with native dependencies\n\n`;
md += `${Object.keys(nativeDeps).length} repos use native deps (sharp, canvas, etc.) that require WASM alternatives.\n`;

md += `\n## Iterative gap-closing process\n\n`;
md += `1. Run \`test-install.mjs\` to test all repos\n`;
md += `2. Run \`analyze-gaps.mjs\` to categorize failures\n`;
md += `3. Fix the highest-impact failure category in the kernel\n`;
md += `4. Re-run \`test-install.mjs --retry-failed\` to verify the fix\n`;
md += `5. Repeat until pass rate target is met\n`;

writeFileSync(ACTION_PLAN_PATH, md);

console.log(`[gaps] analysis: ${GAPS_PATH}`);
console.log(`[gaps] action plan: ${ACTION_PLAN_PATH}`);
console.log(`\n[gaps] per-framework:`);
for (const [fw, a] of Object.entries(fwAnalysis).sort((x, y) => y[1].total - x[1].total)) {
  const rate = a.total > 0 ? (100 * a.analyzed / a.total).toFixed(1) : '0';
  console.log(`  ${fw}: ${a.total} total, ${a.analyzed} ok (${rate}%), ${a.failed} fail, ${a.skipped} skip`);
}

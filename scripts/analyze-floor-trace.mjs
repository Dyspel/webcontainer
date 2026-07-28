#!/usr/bin/env node
/**
 * Analyse a WC_MEGA_MATRIX_OUT trace and report the require() floor with the
 * one confound that has already invalidated a run kept in view.
 *
 * A `Cannot find module 'X'` failure means two completely different things:
 *   X === the package under test  -> this runtime could not load it (a floor
 *                                    data point, or a harness mount problem)
 *   X !== the package under test  -> a DEPENDENCY is absent from the fixture,
 *                                    which measures how the corpus was built
 *                                    and says nothing about this runtime.
 *
 * A pack-only corpus scored 20/99 on 2026-07-27 with 68 of 79 failures in the
 * second class. Reporting a single blended percentage hid that completely, so
 * this script always prints the split.
 *
 *   node scripts/analyze-floor-trace.mjs /tmp/floor.jsonl
 */
import { readFileSync } from 'node:fs';

const path = process.argv[2] ?? '/tmp/floor.jsonl';
const rows = readFileSync(path, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const pass = rows.filter((r) => r.ok);
const fails = rows.filter((r) => !r.ok);

const missingOf = (r) => (String(r.err ?? '').match(/Cannot find module ['"]([^'"]+)['"]/) ?? [])[1];
const depMissing = fails.filter((r) => { const m = missingOf(r); return m && m !== r.pkg; });
const selfMissing = fails.filter((r) => missingOf(r) === r.pkg);
const realFails = fails.filter((r) => !depMissing.includes(r));

const buckets = {};
for (const r of realFails) {
  const k = r.category ?? (missingOf(r) === r.pkg ? 'MODULE_NOT_FOUND(self)' : 'OTHER');
  buckets[k] = (buckets[k] ?? 0) + 1;
}

const pct = (n, d) => (d ? ((n / d) * 100).toFixed(1) : '0.0');
console.log(`trace: ${path}`);
console.log(`attempted:        ${rows.length}`);
console.log(`passed:           ${pass.length}`);
console.log(`failed:           ${fails.length}`);
console.log('');
console.log(`RAW pass rate (all attempts):              ${pass.length}/${rows.length} = ${pct(pass.length, rows.length)}%`);
console.log(`  of the failures, missing a DEPENDENCY:   ${depMissing.length}  <- corpus artefact, not this runtime`);
console.log(`  of the failures, package itself missing: ${selfMissing.length}`);
console.log('');
const denom = rows.length - depMissing.length;
console.log(`Pass rate EXCLUDING dependency-absent cases: ${pass.length}/${denom} = ${pct(pass.length, denom)}%`);
console.log(`failure buckets (dependency-absent removed): ${JSON.stringify(buckets)}`);
if (depMissing.length > rows.length * 0.2) {
  console.log('');
  console.log(`WARNING: ${pct(depMissing.length, rows.length)}% of attempts failed on an absent dependency.`);
  console.log('Neither number above is a floor for this runtime. Rebuild the corpus');
  console.log('with `--mode install` before quoting anything from this trace.');
}

#!/usr/bin/env node
// Fold a no-exclusions re-run of the SKIPPED packages back into a run.
// usage: node noexcl.mjs <sample.json> <run dir> <nx dir>
//   <run dir>  a summarized run (merged.json)
//   <nx dir>   output of run.sh over that run's skipped indices, each alone,
//              with WC_MEGA_MATRIX_NO_EXCLUSIONS=1
// Prints the skip list's contents by outcome and the headline metrics with
// nothing hidden behind it. Writes <run dir>/merged-noexcl.json.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const [samplePath, run, nx] = process.argv.slice(2);
const meta = JSON.parse(readFileSync(samplePath.replace(/\.json$/, '.meta.json'), 'utf8'));
const recs = JSON.parse(readFileSync(join(run, 'merged.json'), 'utf8'));
const outcome = {};
for (const r of recs) {
  if (r.status !== 'skip') continue;
  const trace = join(nx, `trace-s${r.i}.jsonl`); let row = null;
  if (existsSync(trace)) for (const line of readFileSync(trace, 'utf8').split('\n')) { try { const j = JSON.parse(line); if (j.pkg === r.pkg) row = j; } catch { /* partial line */ } }
  let still = null;
  try {
    const rep = JSON.parse(readFileSync(join(nx, `report-s${r.i}.json`), 'utf8'));
    for (const tr of rep.testResults ?? []) for (const a of tr.assertionResults ?? []) { const m = /^(.*?): skipped — (.*)$/.exec(a.title ?? ''); if (m && m[1] === r.pkg) still = m[2]; }
  } catch { /* no report: killed */ }
  r.listReason = r.skip;
  if (row) { r.status = row.ok ? 'pass' : 'fail'; r.single = { ok: !!row.ok, category: row.category, err: row.err ? String(row.err).slice(0, 400) : undefined, ms: row.durationMs }; }
  else if (still) { r.status = 'skip'; r.skip = still; }                    // nothing to load (type-only, no entry, no fixture)
  else if (existsSync(join(nx, `log-s${r.i}.txt`))) r.status = 'hang';
  else r.status = 'skip';                                                    // not re-run
  const k = `was skipped -> ${r.status}${r.status === 'skip' ? ' (nothing to load)' : ''}  [real Node: ${r.node}]`;
  outcome[k] = (outcome[k] ?? 0) + 1;
}
console.log('what the exclusion lists were hiding:'); console.table(outcome);
const pct = (n, d) => (d ? (100 * n / d).toFixed(1) + '%' : 'n/a');
const M = {
  rawProbed: (rs) => [rs.filter((r) => r.status === 'pass').length, rs.filter((r) => r.status !== 'skip').length],
  rawAll: (rs) => [rs.filter((r) => r.status === 'pass').length, rs.length],
  ofNodeLoadable: (rs) => { const d = rs.filter((r) => r.node === 'ok'); return [d.filter((r) => r.status === 'pass').length, d.length]; },
};
const rows = [];
for (const b of meta.bands) { const rs = recs.filter((r) => r.band === b.band); const row = { band: `rank ${b.rankFrom}-${b.rankTo}` }; for (const [k, f] of Object.entries(M)) { const [x, n] = f(rs); row[k] = `${x}/${n} ${pct(x, n)}`; } rows.push(row); }
console.table(rows);
const W = meta.bands.reduce((s, b) => s + b.onDisk, 0); const overall = {};
for (const [k, f] of Object.entries(M)) {
  let est = 0, v = 0;
  for (const b of meta.bands) { const [x, n] = f(recs.filter((r) => r.band === b.band)); if (!n) continue; const p = x / n, w = b.onDisk / W; est += w * p; v += w * w * p * (1 - p) / n; }
  overall[k] = `${(100 * est).toFixed(1)}%  +/- ${(196 * Math.sqrt(v)).toFixed(1)}pp`;
}
console.log('exclusion lists bypassed — population-weighted over', W, 'hydrated packages:'); console.table(overall);
const att = recs.filter((r) => r.status !== 'pass' && r.node === 'ok');
console.log(`real Node loads, we do not: ${att.length}`);
for (const r of att) console.log(`  ${r.status.padEnd(4)} band ${r.band}  ${r.pkg}  ${(r.single?.category ?? '')} ${String(r.single?.err ?? r.skip ?? '').slice(0, 110)}`);
writeFileSync(join(run, 'merged-noexcl.json'), JSON.stringify(recs));

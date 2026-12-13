#!/usr/bin/env node
// usage: node summarize.mjs <sample.json> <outdir>
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const [samplePath, out] = process.argv.slice(2);
const meta = JSON.parse(readFileSync(samplePath.replace(/\.json$/, '.meta.json'), 'utf8'));
const recs = JSON.parse(readFileSync(join(out, 'status.json'), 'utf8'));
const nd = new Map(JSON.parse(readFileSync(join(out, 'node-differential.json'), 'utf8')).map((r) => [r.pkg, r]));
for (const r of recs) Object.assign(r, { node: nd.get(r.pkg)?.node ?? 'missing', nodeErr: nd.get(r.pkg)?.nodeErr, nodeVia: nd.get(r.pkg)?.via });
const pct = (n, d) => (d ? (100 * n / d).toFixed(1) + '%' : 'n/a');
const wilson = (k, n) => { if (!n) return [0, 0]; const z = 1.96, p = k / n, den = 1 + z * z / n, c = (p + z * z / (2 * n)) / den, h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den; return [c - h, c + h]; };
const M = {
  // README definition: of the packages the harness probed, how many loaded.
  rawProbed: (rs) => [rs.filter((r) => r.status === 'pass').length, rs.filter((r) => r.status !== 'skip').length],
  // Strict: everything sampled counts; a harness skip is a non-pass.
  rawAll: (rs) => [rs.filter((r) => r.status === 'pass').length, rs.length],
  // Of the packages REAL NODE loads from the same fixture, how many do we load (skips count against us).
  ofNodeLoadable: (rs) => { const d = rs.filter((r) => r.node === 'ok'); return [d.filter((r) => r.status === 'pass').length, d.length]; },
  // What real Node itself scores on this corpus.
  nodeItself: (rs) => [rs.filter((r) => r.node === 'ok').length, rs.length],
};
const rows = [];
for (const b of meta.bands) {
  const rs = recs.filter((r) => r.band === b.band); const row = { band: `rank ${b.rankFrom}-${b.rankTo}`, onDisk: b.onDisk, n: rs.length };
  for (const [k, f] of Object.entries(M)) { const [x, n] = f(rs); row[k] = `${x}/${n} ${pct(x, n)}`; }
  rows.push(row);
}
console.table(rows);
// population-weighted overall (weights = on-disk population per band), normal-approx CI on the stratified estimator
const W = meta.bands.reduce((s, b) => s + b.onDisk, 0); const overall = {};
for (const [k, f] of Object.entries(M)) {
  let est = 0, v = 0;
  for (const b of meta.bands) { const [x, n] = f(recs.filter((r) => r.band === b.band)); if (!n) continue; const p = x / n, w = b.onDisk / W; est += w * p; v += w * w * p * (1 - p) / n; }
  overall[k] = `${(100 * est).toFixed(1)}%  +/- ${(196 * Math.sqrt(v)).toFixed(1)}pp`;
}
console.log('population-weighted over', W, 'hydrated packages:'); console.table(overall);
const [ap, an] = M.rawProbed(recs); const w = wilson(ap, an);
console.log(`unweighted pooled rawProbed: ${ap}/${an} = ${pct(ap, an)} (Wilson 95% ${(100 * w[0]).toFixed(1)}-${(100 * w[1]).toFixed(1)})`);
const x = {}; for (const r of recs) { const k = `ours=${r.status} node=${r.node}`; x[k] = (x[k] ?? 0) + 1; }
console.log('cross-tab:'); console.table(x);
const att = recs.filter((r) => r.status !== 'pass' && r.node === 'ok');
writeFileSync(join(out, 'attributable.json'), JSON.stringify(att, null, 1));
writeFileSync(join(out, 'merged.json'), JSON.stringify(recs));
console.log(`attributable (real Node loads, we do not): ${att.length} -> attributable.json`);
const cat = {}; for (const r of att) { const k = r.status === 'skip' ? 'SKIPPED-BY-HARNESS' : r.status === 'hang' ? 'HANG' : (r.single ?? r.chunk)?.category ?? 'UNCATEGORISED'; cat[k] = (cat[k] ?? 0) + 1; }
console.table(cat);

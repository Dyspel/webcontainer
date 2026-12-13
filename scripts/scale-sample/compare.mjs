#!/usr/bin/env node
// Paired comparison of two runs over the SAME sample (run after summarize.mjs
// has written merged.json in both). usage: node compare.mjs <sample.json> <before dir> <after dir>
//
// Before/after rates each carry a +/- of a few points, but the two runs probe
// the same packages, so what changed is counted exactly: which packages moved
// between pass / fail / hang / skip. McNemar's exact test is on those moves.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const [samplePath, beforeDir, afterDir] = process.argv.slice(2);
const meta = JSON.parse(readFileSync(samplePath.replace(/\.json$/, '.meta.json'), 'utf8'));
const load = (d) => new Map(JSON.parse(readFileSync(join(d, 'merged.json'), 'utf8')).map((r) => [r.pkg, r]));
const before = load(beforeDir); const after = load(afterDir);
const pct = (n, d) => (d ? (100 * n / d).toFixed(1) + '%' : 'n/a');
const moves = {}; const lists = { gained: [], lost: [] };
for (const [pkg, b] of before) {
  const a = after.get(pkg); if (!a) continue;
  const k = `${b.status} -> ${a.status}`; moves[k] = (moves[k] ?? 0) + 1;
  if (b.status !== 'pass' && a.status === 'pass') lists.gained.push({ pkg, band: b.band, node: b.node, was: b.status });
  if (b.status === 'pass' && a.status !== 'pass') lists.lost.push({ pkg, band: b.band, node: b.node, now: a.status, err: String((a.single ?? a.chunk)?.error ?? (a.single ?? a.chunk)?.category ?? '').slice(0, 140) });
}
console.log('status moves (before -> after):'); console.table(moves);
const g = lists.gained.length, l = lists.lost.length;
// McNemar exact (two-sided binomial on the discordant pairs)
const logC = (n, k) => { let s = 0; for (let i = 0; i < k; i++) s += Math.log(n - i) - Math.log(i + 1); return s; };
let p = 0; const n = g + l; for (let k = 0; k <= Math.min(g, l); k++) p += Math.exp(logC(n, k) - n * Math.LN2); p = Math.min(1, 2 * p);
console.log(`newly passing: ${g}; newly NOT passing: ${l}; net ${g - l >= 0 ? '+' : ''}${g - l}; McNemar exact two-sided p = ${p.toExponential(2)}`);
console.log(`  of the newly passing, real Node loads ${lists.gained.filter((r) => r.node === 'ok').length}; of the newly not passing, real Node loads ${lists.lost.filter((r) => r.node === 'ok').length}`);
const rows = [];
for (const band of meta.bands) {
  const bs = [...before.values()].filter((r) => r.band === band.band); const as = [...after.values()].filter((r) => r.band === band.band);
  const rp = (rs) => [rs.filter((r) => r.status === 'pass').length, rs.filter((r) => r.status !== 'skip').length];
  const on = (rs) => { const d = rs.filter((r) => r.node === 'ok'); return [d.filter((r) => r.status === 'pass').length, d.length]; };
  const f = ([x, d]) => `${x}/${d} ${pct(x, d)}`;
  rows.push({ band: `rank ${band.rankFrom}-${band.rankTo}`, hydrated: band.onDisk, beforeProbed: f(rp(bs)), afterProbed: f(rp(as)), beforeOfNode: f(on(bs)), afterOfNode: f(on(as)) });
}
console.table(rows);
console.log('newly NOT passing (every one):'); for (const r of lists.lost) console.log(`  band ${r.band} node=${r.node} now=${r.now}  ${r.pkg}  ${r.err}`);
console.log('newly passing that real Node also loads:'); console.log('  ' + lists.gained.filter((r) => r.node === 'ok').map((r) => r.pkg).join(', '));
console.log(`newly passing that real Node does NOT load (${lists.gained.filter((r) => r.node !== 'ok').length}):`); console.log('  ' + lists.gained.filter((r) => r.node !== 'ok').map((r) => r.pkg).join(', '));

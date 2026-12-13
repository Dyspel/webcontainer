#!/usr/bin/env node
// Fold chunk traces, single-process re-run traces and vitest JSON reports into
// one status per sampled package. usage: node aggregate.mjs <sample.json> <outdir>
import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const [samplePath, out] = process.argv.slice(2);
const sample = JSON.parse(readFileSync(samplePath, 'utf8'));
const recs = sample.map((e, i) => ({ ...e, i }));
const byPkg = new Map(recs.map((r) => [r.pkg, r]));
const files = readdirSync(out);
for (const f of files.filter((f) => /^trace-[cs]\d+\.jsonl$/.test(f))) {
  const kind = f.startsWith('trace-c') ? 'chunk' : 'single';
  for (const line of readFileSync(join(out, f), 'utf8').split('\n')) {
    if (!line.trim()) continue; let row; try { row = JSON.parse(line); } catch { continue; }
    const r = byPkg.get(row.pkg); if (!r) continue;
    r[kind] = { ok: !!row.ok, esm: row.esm, category: row.category, err: row.err ? String(row.err).slice(0, 400) : undefined, ms: row.durationMs };
  }
}
for (const f of files.filter((f) => /^report-[cs]\d+\.json$/.test(f))) {
  let rep; try { rep = JSON.parse(readFileSync(join(out, f), 'utf8')); } catch { continue; }
  for (const tr of rep.testResults ?? []) for (const a of tr.assertionResults ?? []) {
    const m = /^(.*?): skipped — (.*)$/.exec(a.title ?? ''); if (!m) continue;
    const r = byPkg.get(m[1]); if (r) r.skip = m[2];
  }
}
const rerun = [];
for (const r of recs) {
  const singleTried = existsSync(join(out, `log-s${r.i}.txt`));
  if (r.single) r.status = r.single.ok ? 'pass' : 'fail';
  else if (r.skip) r.status = 'skip';
  else if (singleTried) r.status = 'hang';            // alone in a fresh process, still no result
  else if (r.chunk) { r.status = r.chunk.ok ? 'pass' : 'fail-unisolated'; if (!r.chunk.ok) rerun.push(r.i); }
  else { r.status = 'unresolved'; rerun.push(r.i); }
}
writeFileSync(join(out, 'status.json'), JSON.stringify(recs));
writeFileSync(join(out, 'rerun-indices.txt'), rerun.join('\n') + (rerun.length ? '\n' : ''));
const c = {}; for (const r of recs) c[r.status] = (c[r.status] ?? 0) + 1;
console.log(JSON.stringify({ n: recs.length, ...c, rerun: rerun.length }));

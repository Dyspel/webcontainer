#!/usr/bin/env node
/**
 * Read shard/chunk trace JSON produced by tests/npm-mega-matrix.test.ts
 * (written via WC_MEGA_MATRIX_OUT) and rank kernel-actionable failure
 * categories.
 *
 * Each shard JSON looks like:
 *   {
 *     shard, range, manifest, total, passed, failed,
 *     outcomes: [{ slug, pkg, ok, err, category, signature, durationMs }]
 *   }
 *
 * Output:
 *   - by-category report (12 buckets): count, % of failures, sample pkgs
 *   - within each category, top signatures (e.g. MISSING_MODULE
 *     "react" 88×, "tslib" 22×)
 *   - rank-weighted impact: each failure is weighted by the inverse of
 *     its position in the manifest (rank 1 = highest weight) so a fix
 *     that unblocks the top-100 is worth more than one that unblocks
 *     rank 50k-60k.
 *   - per-fixture top-10 slowest passes — useful for finding tests to
 *     warm-cache or skip.
 *
 * Usage:
 *   node scripts/analyze-mega-traces.mjs                      # default dir
 *   node scripts/analyze-mega-traces.mjs --dir=/tmp/mega-out  # custom
 *   node scripts/analyze-mega-traces.mjs --json               # machine-readable
 *   node scripts/analyze-mega-traces.mjs --top=20             # more rows
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(__filename), '..');

const args = process.argv.slice(2);
const flagVal = (n, d) => { const m = args.find((a) => a.startsWith(`--${n}=`)); return m ? m.slice(n.length + 3) : d; };
const has = (n) => args.includes(`--${n}`);

const DIR = flagVal('dir', '/tmp/mega-matrix-shards');
const TOP = Number(flagVal('top', '10'));
const JSON_OUT = has('json');

if (!existsSync(DIR)) {
  console.error(`[analyze] no shard dir at ${DIR}`);
  process.exit(1);
}

// Two formats coexist:
//   - <name>.header.json  one per shard/chunk run, has shard/range/manifest
//   - <name>             JSONL (one outcome per line), grows during the run
// Plus the legacy aggregated <name>.json from an earlier afterAll attempt
// (kept for backwards-compat — read either).
const allFiles = readdirSync(DIR);
const headers = allFiles.filter((f) => f.endsWith('.header.json'));
const aggregatedJson = allFiles.filter((f) => f.endsWith('.json') && !f.endsWith('.header.json') && !f.endsWith('.marker'));
const jsonlFiles = allFiles.filter((f) => !f.endsWith('.json') && !f.endsWith('.marker'));
if (headers.length === 0 && aggregatedJson.length === 0 && jsonlFiles.length === 0) {
  console.error(`[analyze] no trace files in ${DIR}`);
  process.exit(1);
}

// Manifest-rank lookup so we can rank-weight failures.
let manifestRank = new Map();
let manifestLen = 0;
for (const f of [...headers, ...aggregatedJson]) {
  try {
    const blob = JSON.parse(readFileSync(join(DIR, f), 'utf8'));
    const mpath = blob.manifest;
    if (!mpath || !existsSync(mpath)) continue;
    const entries = JSON.parse(readFileSync(mpath, 'utf8'));
    manifestLen = entries.length;
    for (let i = 0; i < entries.length; i++) manifestRank.set(entries[i].pkg, i);
    break;
  } catch { /* keep looking */ }
}

// Aggregate.
let totalPass = 0, totalFail = 0;
const byCat = new Map();      // cat -> { count, weighted, sigs: Map<sig, {count, samples}> }
const slowest = [];           // [{ pkg, durationMs }]
const allFailures = [];       // for the catch-all "top failing pkgs" list

function ingest(o) {
  if (o.ok) {
    totalPass++;
    if (o.durationMs != null) slowest.push({ pkg: o.pkg, durationMs: o.durationMs });
    return;
  }
  totalFail++;
  const cat = o.category || 'OTHER';
  const sig = o.signature || '-';
  const rank = manifestRank.get(o.pkg) ?? manifestLen;
  const weight = manifestLen > 0 ? 1 / (1 + rank / 1000) : 1;
  if (!byCat.has(cat)) byCat.set(cat, { count: 0, weighted: 0, sigs: new Map() });
  const bucket = byCat.get(cat);
  bucket.count++;
  bucket.weighted += weight;
  if (!bucket.sigs.has(sig)) bucket.sigs.set(sig, { count: 0, weighted: 0, samples: [] });
  const sb = bucket.sigs.get(sig);
  sb.count++;
  sb.weighted += weight;
  if (sb.samples.length < 5) sb.samples.push({ pkg: o.pkg, rank });
  allFailures.push({ pkg: o.pkg, rank, category: cat, signature: sig, err: o.err });
}

// JSONL — one outcome per line, durable per-test write.
for (const f of jsonlFiles) {
  const text = readFileSync(join(DIR, f), 'utf8');
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { ingest(JSON.parse(line)); } catch { /* skip malformed line */ }
  }
}
// Aggregated JSON — legacy whole-shard blob (used if afterAll fires).
for (const f of aggregatedJson) {
  try {
    const shard = JSON.parse(readFileSync(join(DIR, f), 'utf8'));
    for (const o of shard.outcomes ?? []) ingest(o);
  } catch { /* skip */ }
}

if (JSON_OUT) {
  const cats = [...byCat.entries()].map(([cat, v]) => ({
    category: cat,
    count: v.count,
    weighted: v.weighted,
    signatures: [...v.sigs.entries()].map(([sig, sv]) => ({
      signature: sig,
      count: sv.count,
      weighted: sv.weighted,
      samples: sv.samples,
    })).sort((a, b) => b.count - a.count),
  })).sort((a, b) => b.weighted - a.weighted);
  console.log(JSON.stringify({
    totalPass, totalFail, passRate: totalPass / (totalPass + totalFail || 1),
    files: files.length, manifestLen, categories: cats,
    slowest: slowest.sort((a, b) => b.durationMs - a.durationMs).slice(0, 20),
  }, null, 2));
  process.exit(0);
}

// Human-readable.
const total = totalPass + totalFail;
const passRate = total > 0 ? (totalPass / total * 100).toFixed(2) : '0';
console.log(`\n=== mega-matrix trace analysis ===`);
console.log(`Trace files:  ${jsonlFiles.length} jsonl + ${aggregatedJson.length} aggregated`);
console.log(`Manifest:     ${manifestLen} entries (rank-weighting active)`);
console.log(`Passed:       ${totalPass}`);
console.log(`Failed:       ${totalFail}`);
console.log(`Pass-rate:    ${passRate}%`);
console.log(`\n--- Failures by category (weighted by manifest rank) ---`);

const cats = [...byCat.entries()].sort((a, b) => b[1].weighted - a[1].weighted);
for (const [cat, v] of cats) {
  const pct = ((v.count / totalFail) * 100).toFixed(1);
  console.log(`\n  ${cat.padEnd(20)} ${String(v.count).padStart(5)}×  (${pct}% of fails) — weighted ${v.weighted.toFixed(1)}`);
  const sigs = [...v.sigs.entries()].sort((a, b) => b[1].weighted - a[1].weighted).slice(0, TOP);
  for (const [sig, sv] of sigs) {
    const top = sv.samples.map((s) => `${s.pkg}@${s.rank}`).join(', ');
    console.log(`     ${sig.padEnd(40)} ${String(sv.count).padStart(4)}×  → ${top}`);
  }
}

console.log(`\n--- Top 10 slowest passes ---`);
slowest.sort((a, b) => b.durationMs - a.durationMs);
for (const s of slowest.slice(0, 10)) {
  console.log(`  ${(s.durationMs / 1000).toFixed(1)}s  ${s.pkg}`);
}

console.log(`\n--- Highest-leverage kernel work (top weighted signatures) ---`);
const allSigs = [];
for (const [cat, v] of byCat) {
  for (const [sig, sv] of v.sigs) {
    allSigs.push({ category: cat, signature: sig, count: sv.count, weighted: sv.weighted, samples: sv.samples });
  }
}
allSigs.sort((a, b) => b.weighted - a.weighted);
for (const s of allSigs.slice(0, TOP)) {
  const top = s.samples.map((x) => `${x.pkg}@${x.rank}`).join(', ');
  console.log(`  ${s.weighted.toFixed(1).padStart(7)}  ${s.category.padEnd(20)} ${s.signature.padEnd(30)} ${String(s.count).padStart(4)}×  ${top}`);
}
console.log('');

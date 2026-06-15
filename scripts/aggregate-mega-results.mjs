#!/usr/bin/env node
// Aggregate mega-matrix probe results.
//
//   node scripts/aggregate-mega-results.mjs <dir>                  # single-run tally + failure buckets
//   node scripts/aggregate-mega-results.mjs --diff <oldDir> <newDir>  # matched old-vs-new diff
//
// Each <dir> holds shard-*.jsonl files of one-line records:
//   {"slug","pkg","ok":bool,"category","signature","err?","durationMs"}
// Records are deduped by slug (last write wins) so re-runs don't double-count.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

function loadDir(dirs) {
  // Accepts a single dir or comma/space-joined list of dirs; merges (last wins).
  const list = Array.isArray(dirs) ? dirs : String(dirs).split(',');
  const bySlug = new Map();
  for (const dir of list) {
    let files;
    try { files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')); }
    catch { console.error(`cannot read dir: ${dir}`); process.exit(1); }
    for (const f of files) {
      const txt = readFileSync(join(dir, f), 'utf8');
      for (const line of txt.split('\n')) {
        if (!line.trim()) continue;
        let o;
        try { o = JSON.parse(line); } catch { continue; }
        if (!o || !o.slug) continue;
        bySlug.set(o.slug, o); // last wins
      }
    }
  }
  return bySlug;
}

function tally(bySlug) {
  let pass = 0, fail = 0;
  const cat = new Map();
  const sig = new Map();
  for (const o of bySlug.values()) {
    if (o.ok) { pass++; continue; }
    fail++;
    cat.set(o.category || 'UNKNOWN', (cat.get(o.category || 'UNKNOWN') || 0) + 1);
    const s = (o.signature || '-').slice(0, 70);
    sig.set(s, (sig.get(s) || 0) + 1);
  }
  return { pass, fail, total: pass + fail, cat, sig };
}

function topN(map, n) {
  return [...map.entries()].sort((a, b) => b[1] - a[1]).slice(0, n);
}

const args = process.argv.slice(2);

if (args[0] === '--diff') {
  const [, oldDir, newDir] = args;
  const oldM = loadDir(oldDir);
  const newM = loadDir(newDir);
  const shared = [...newM.keys()].filter((s) => oldM.has(s));
  let fixed = 0, regressed = 0, bothPass = 0, bothFail = 0;
  const fixedList = [], regressedList = [];
  for (const slug of shared) {
    const o = oldM.get(slug).ok, n = newM.get(slug).ok;
    if (!o && n) { fixed++; fixedList.push(slug); }
    else if (o && !n) { regressed++; regressedList.push(slug); }
    else if (o && n) bothPass++;
    else bothFail++;
  }
  const oldT = tally(oldM), newT = tally(newM);
  console.log(`=== MATCHED OLD-vs-NEW DIFF ===`);
  console.log(`old dir: ${oldDir}  (${oldM.size} slugs, ${(oldT.pass / oldT.total * 100).toFixed(2)}% pass)`);
  console.log(`new dir: ${newDir}  (${newM.size} slugs, ${(newT.pass / newT.total * 100).toFixed(2)}% pass)`);
  console.log(`matched slugs: ${shared.length}`);
  console.log(`  fix    (fail→pass): ${fixed}`);
  console.log(`  REGRESS(pass→fail): ${regressed}`);
  console.log(`  both pass: ${bothPass}   both fail: ${bothFail}`);
  console.log(`  NET: ${fixed - regressed >= 0 ? '+' : ''}${fixed - regressed}`);
  if (regressedList.length) console.log(`  regressed slugs: ${regressedList.slice(0, 50).join(', ')}`);
  if (fixedList.length) console.log(`  sample fixed: ${fixedList.slice(0, 20).join(', ')}`);
} else {
  const dirs = args;
  if (!dirs.length) { console.error('usage: aggregate-mega-results.mjs <dir> [dir2...] | --diff <old> <new>'); process.exit(1); }
  const m = loadDir(dirs);
  const t = tally(m);
  console.log(`=== ${dirs.join(' + ')} ===`);
  console.log(`unique slugs: ${t.total}`);
  console.log(`PASS: ${t.pass}   FAIL: ${t.fail}   RATE: ${(t.pass / t.total * 100).toFixed(2)}%`);
  console.log(`\n--- failure categories ---`);
  for (const [c, n] of topN(t.cat, 20)) console.log(`  ${String(n).padStart(5)}  ${c}`);
  console.log(`\n--- top failure signatures ---`);
  for (const [s, n] of topN(t.sig, 25)) console.log(`  ${String(n).padStart(5)}  ${s}`);
}

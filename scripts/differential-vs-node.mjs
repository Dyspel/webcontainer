#!/usr/bin/env node
/**
 * Differential a require()-floor trace against REAL Node on the SAME fixtures.
 *
 * WHY: a raw pass rate over an npm sample is mostly a measure of npm. The
 * 2026-07-27 bounded run failed 20 of 99 packages — but 17 of those 20 fail on
 * real Node too, given the identical fixture directory: packages published
 * with no runtime entry at all, an `exports` map with no main export, or a
 * dependency their own package.json never declared. Counting those against
 * this runtime would understate parity badly; 79/99 = 79.8% raw became
 * 79/82 = 96.3% once they were excluded, with just 3 failures actually
 * attributable to this runtime.
 *
 * Only a package that real Node LOADS and this runtime does not is a defect
 * here. That is the number worth acting on, and the three it isolated were
 * all real (one of them, process.getBuiltinModule, was fixed as a result).
 *
 *   node scripts/differential-vs-node.mjs /tmp/floor.jsonl
 *
 * Requires the fixtures still on disk at /tmp/wc-fx with the manifest that
 * produced the trace, since it re-runs each failure through the host's node.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
const manifest = JSON.parse(readFileSync('/tmp/wc-fx-manifest.json', 'utf8'));
const rows = readFileSync(process.argv[2], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const fails = rows.filter((r) => !r.ok);
const ours = [], parity = [], missing = [];
for (const r of fails) {
  const e = manifest.find((m) => m.pkg === r.pkg);
  if (!e) { missing.push(r.pkg); continue; }
  const cwd = join('/tmp/wc-fx', e.slug);
  try {
    execFileSync(process.execPath, ['-e', `require(${JSON.stringify(r.pkg)})`], { cwd, timeout: 30000, stdio: ['ignore','pipe','pipe'] });
    ours.push({ pkg: r.pkg, cat: r.category, err: String(r.err).split('|')[0].trim().slice(0, 90) });
  } catch (err) {
    const msg = String(err.stderr ?? '').split('\n').find((l) => /Error|Cannot/.test(l)) ?? '';
    parity.push({ pkg: r.pkg, node: msg.trim().slice(0, 70) });
  }
}
console.log(`=== REAL DEFECTS (real Node loads it, we do not): ${ours.length} ===`);
for (const o of ours) console.log(`  [${o.cat}] ${o.pkg}\n        ours: ${o.err}`);
console.log(`\n=== PARITY (real Node fails too): ${parity.length} ===`);
for (const p of parity) console.log(`  ${p.pkg}  ::  ${p.node}`);
if (missing.length) console.log(`\nnot in manifest: ${missing.join(', ')}`);
const pass = rows.filter((r) => r.ok).length;
const denom = rows.length - parity.length;
console.log(`\nRAW:              ${pass}/${rows.length} = ${((pass/rows.length)*100).toFixed(1)}%`);
console.log(`PARITY-ADJUSTED:  ${pass}/${denom} = ${((pass/denom)*100).toFixed(1)}%   (excludes ${parity.length} that real Node also cannot load)`);
console.log(`attributable to this runtime: ${ours.length}`);

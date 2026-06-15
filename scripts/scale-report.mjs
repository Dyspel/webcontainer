#!/usr/bin/env node
// Tiered parity report for a mega-matrix run dir.
//
//   raw rate            = pass / all
//   determinate rate    = pass / (all - EMPTY)          # excludes hangs (infra)
//   kernel-capability   = pass / (all - EMPTY - NO_CJS_ENTRY)
//                                                       # also excludes packages
//                                                       # that have no CJS entry to
//                                                       # require() at all (ESM-only /
//                                                       # bin-only / types-only) — not
//                                                       # a kernel failure to fix.
//
// MISSING_MODULE decomposition (per the Phase-3 finding that the bucket
// conflates two very different things):
//   NO_CJS_ENTRY = the missing module IS the package's own slug, or a relative
//                  path inside it → the package itself can't be resolved as CJS.
//   EXT_PEER     = the missing module is a *different* package → a genuine
//                  missing external/peer dep (hydration gap or real missing dep).
import fs from 'node:fs';
import path from 'node:path';

const dirs = process.argv.slice(2);
if (!dirs.length) { console.error('usage: scale-report.mjs <dir> [dir2 ...]'); process.exit(1); }

const rec = new Map(); // slug -> last record
for (const dir of dirs) {
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.jsonl')) continue;
    for (const line of fs.readFileSync(path.join(dir, f), 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let r; try { r = JSON.parse(line); } catch { continue; }
      const slug = r.slug || r.pkg || r.name; if (!slug) continue;
      rec.set(slug, r);
    }
  }
}

const MISS_RE = /Cannot find module ['"]([^'"]+)['"]/;
let pass = 0, fail = 0;
const cats = new Map();
let noCjs = 0, extPeer = 0;
const extPeerEx = [], noCjsEx = [], catEx = new Map();

for (const [slug, r] of rec) {
  const ok = r.ok === true || (r.result && r.result.ok === true);
  if (ok) { pass++; continue; }
  fail++;
  const cat = r.category || r.cat || 'OTHER';
  cats.set(cat, (cats.get(cat) || 0) + 1);
  if (catEx.get(cat)?.length ?? 0 < 3) {
    const a = catEx.get(cat) || []; if (a.length < 3) a.push(slug); catEx.set(cat, a);
  }
  if (cat === 'MISSING_MODULE') {
    const err = r.err || r.error || r.signature || '';
    const m = err.match(MISS_RE);
    const mod = m ? m[1] : '';
    const sl = slug.toLowerCase();
    const mo = mod.toLowerCase();
    // NO_CJS_ENTRY: missing module is the package's own name, or a relative/self path
    const isSelf = mo === sl || mo.startsWith('./') || mo.startsWith('../') ||
                   mo === sl.replace(/^@[^/]+\//, '') || (mod && sl.endsWith(mo)) ||
                   mo.startsWith(sl + '/');
    if (isSelf) { noCjs++; if (noCjsEx.length < 8) noCjsEx.push(`${slug} -> ${mod}`); }
    else { extPeer++; if (extPeerEx.length < 8) extPeerEx.push(`${slug} -> ${mod}`); }
  }
}

const total = pass + fail;
const empty = cats.get('EMPTY') || 0;
const determDenom = total - empty;
const kernDenom = total - empty - noCjs;
const pct = (n, d) => d > 0 ? (100 * n / d).toFixed(2) + '%' : 'n/a';

console.log(`=== SCALE REPORT  (${dirs.join(', ')}) ===`);
console.log(`unique slugs: ${total}`);
console.log(`PASS ${pass}   FAIL ${fail}`);
console.log('');
console.log(`raw rate              ${pct(pass, total)}   (pass / all ${total})`);
console.log(`determinate rate      ${pct(pass, determDenom)}   (excl ${empty} EMPTY/hang; denom ${determDenom})`);
console.log(`kernel-capability     ${pct(pass, kernDenom)}   (excl EMPTY + ${noCjs} NO_CJS_ENTRY; denom ${kernDenom})`);
console.log('');
console.log(`MISSING_MODULE decomposition: ${(cats.get('MISSING_MODULE') || 0)} total`);
console.log(`  NO_CJS_ENTRY (own entry unresolvable): ${noCjs}`);
console.log(`  EXT_PEER     (genuine missing peer):   ${extPeer}`);
console.log('  sample NO_CJS_ENTRY:'); noCjsEx.forEach(s => console.log('    ' + s));
console.log('  sample EXT_PEER:');     extPeerEx.forEach(s => console.log('    ' + s));
console.log('');
console.log('top-10 failure categories:');
for (const [c, n] of [...cats.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)) {
  console.log(`  ${String(n).padStart(5)}  ${c.padEnd(18)} e.g. ${(catEx.get(c) || []).slice(0, 3).join(', ')}`);
}

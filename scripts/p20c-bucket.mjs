#!/usr/bin/env node
/**
 * P20c — bucket mega-matrix failures by SHAPE, not by package.
 *
 * The question this answers is NOT "which packages fail" (the existing
 * aggregator already ranks those). It is: are the failures a modest number of
 * shape-level defects, each affecting many packages — the pattern both P19
 * kernel bugs followed — or a long tail of unrelated ones?
 *
 * Those two possibilities imply very different strategies, so the output is
 * deliberately shaped to tell them apart: bucket counts, how many distinct
 * packages each bucket spans, and what share of all failures the top buckets
 * carry. A handful of buckets covering most failures supports the first; a flat
 * distribution refutes it.
 *
 * The trace already carries `category` from the matrix's own classifyError.
 * These SHAPE rules sit on top of it and are intentionally about the *form* of
 * the defect (how a value was constructed, exported, resolved) rather than its
 * subject.
 */
import { readFileSync, existsSync } from 'node:fs';

const path = process.argv[2];
if (!path || !existsSync(path)) {
  console.error(`p20c-bucket: no trace at ${path ?? '<missing arg>'}`);
  process.exit(1);
}

const rows = readFileSync(path, 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } })
  .filter(Boolean);

const failures = rows.filter((r) => !r.ok);

/**
 * Ordered because the first match wins: the more specific shapes are listed
 * before the generic ones, so "reading 'register' on undefined" is a
 * constructor-form hit rather than falling through to undefined-property.
 */
const SHAPES = [
  ['constructor-form', /is not a constructor|Class extends value|reading 'register'|cannot read propert(y|ies) of undefined \(reading '(register|listen|bind)'\)/i],
  ['export-form', /Class extends value undefined|has no exported member|does not provide an export|is not exported|__esModule/i],
  ['missing-global', /(\w+) is not defined|globalThis\.\w+ is not|is not a function \(reading '\w+'\)/i],
  ['module-resolution', /Cannot find module|ERR_MODULE_NOT_FOUND|Failed to resolve|ERR_PACKAGE_PATH_NOT_EXPORTED|ERR_UNSUPPORTED_DIR_IMPORT/i],
  ['syntax-transform', /SyntaxError|Unexpected token|Unexpected identifier|Invalid or unexpected/i],
  ['fs-shape', /ENOENT|EISDIR|ENOTDIR|EACCES|not a directory/i],
  ['async-timing', /timed out|timeout|Promise|deadlock|did not answer/i],
];

const buckets = new Map();
for (const f of failures) {
  const text = `${f.err ?? ''} ${f.category ?? ''}`;
  const hit = SHAPES.find(([, re]) => re.test(text));
  const name = hit ? hit[0] : `unclassified:${f.category ?? 'none'}`;
  if (!buckets.has(name)) buckets.set(name, { count: 0, pkgs: new Set(), sample: '' });
  const b = buckets.get(name);
  b.count++;
  b.pkgs.add(f.pkg ?? f.slug);
  if (!b.sample && f.err) b.sample = String(f.err).replace(/\s+/g, ' ').slice(0, 150);
}

const ranked = [...buckets.entries()].sort((a, b) => b[1].count - a[1].count);
const totalFail = failures.length;
const top2 = ranked.slice(0, 2).reduce((n, [, b]) => n + b.count, 0);

console.log(`\nP20C SHAPE BUCKETS — ${rows.length} entries run, ${totalFail} failed (${rows.length ? ((totalFail / rows.length) * 100).toFixed(1) : '0'}%)\n`);
if (totalFail === 0) {
  console.log('No failures in this sample. The hypothesis is untested, NOT confirmed —');
  console.log('a clean sample of popular packages says nothing about the tail.');
} else {
  console.log('shape                        count  pkgs  share  sample');
  console.log('-'.repeat(100));
  for (const [name, b] of ranked) {
    const share = ((b.count / totalFail) * 100).toFixed(1).padStart(5);
    console.log(`${name.padEnd(28)} ${String(b.count).padStart(5)} ${String(b.pkgs.size).padStart(5)} ${share}%  ${b.sample}`);
  }
  console.log('-'.repeat(100));
  console.log(`\ntop-2 buckets carry ${((top2 / totalFail) * 100).toFixed(1)}% of failures.`);
  // State the reading explicitly so the number is not left to interpretation.
  console.log(
    top2 / totalFail >= 0.5
      ? 'READING: concentrated — consistent with a modest number of shape-level defects.'
      : 'READING: NOT concentrated — the shape-defect hypothesis is not supported by this sample.'
  );
  console.log('\nNOTE: the manifest is ordered ALPHABETICALLY, not by popularity — its');
  console.log('head is 0x…/1kh…/1xbet… and is heavy with SEO spam packages that declare');
  console.log('main:"index.js" and ship no index.js. Those fail in real Node too, so a');
  console.log('head sample OVERSTATES the failure rate and its top bucket is mostly not');
  console.log('our defect. ALWAYS run the differential-vs-real-Node check before reading');
  console.log('any bucket as a defect. Use a random or popularity-ranked sample to');
  console.log('estimate a rate.');
}

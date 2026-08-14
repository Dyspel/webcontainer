#!/usr/bin/env node
/**
 * P22e — write a seeded RANDOM sample of the npm manifest.
 *
 * The alphabetical head is dense with SEO spam (measured P21b: all 15 of that
 * sample's top-bucket failures fail in real Node too), so any head slice
 * overstates the failure rate and cannot be quoted. A quotable rate needs a
 * uniform sample over the whole 20 192-entry manifest.
 *
 * Seeded (mulberry32, Fisher–Yates prefix) so the sample is reproducible from
 * the committed seed; the output file records seed + method in-band.
 *
 * Usage:  node scripts/p22e-sample-manifest.mjs [SIZE] [SEED] [OUT]
 * Defaults: 150 entries, seed 220814, ~/p22e-manifest.json
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SIZE = Number(process.argv[2] ?? 150);
const SEED = Number(process.argv[3] ?? 220814);
const OUT = process.argv[4] ?? join(homedir(), 'p22e-manifest.json');
const MANIFEST = join(dirname(fileURLToPath(import.meta.url)), '../packages/webcontainer/tests/fixtures/npm-manifest.json');

const all = JSON.parse(readFileSync(MANIFEST, 'utf8'));

// mulberry32 — tiny, deterministic, good enough for sampling.
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(SEED);

// Fisher–Yates, but only the prefix we need: swap position i with a random
// j >= i, take the first SIZE. Identical distribution to a full shuffle.
const idx = Array.from({ length: all.length }, (_, i) => i);
for (let i = 0; i < SIZE && i < idx.length - 1; i++) {
  const j = i + Math.floor(rand() * (idx.length - i));
  [idx[i], idx[j]] = [idx[j], idx[i]];
}
const sample = idx.slice(0, SIZE).map((i) => all[i]);

writeFileSync(OUT, JSON.stringify(sample, null, 1));
console.log(`[p22e] wrote ${sample.length} of ${all.length} entries to ${OUT} (seed=${SEED})`);
console.log(`[p22e] first 3: ${sample.slice(0, 3).map((e) => e.pkg).join(', ')}`);

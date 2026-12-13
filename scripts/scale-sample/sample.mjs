#!/usr/bin/env node
// Stratified seeded sample of a download-ranked manifest, restricted to
// entries whose fixture is on disk. One stratum per rank band.
// usage: node sample.mjs <manifest.json> <fixturesRoot> <perBand> <seed> <out.json>
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
const [manifestPath, root, perBandS, seedS, out] = process.argv.slice(2);
const perBand = Number(perBandS), seed = Number(seedS);
const all = JSON.parse(readFileSync(manifestPath, 'utf8'));
const BANDS = [[0, 1000], [1000, 5000], [5000, 10000], [10000, 20000], [20000, 100000]];
function mulberry32(a) { return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const sample = [], meta = [];
BANDS.forEach(([s, e], b) => {
  const pool = [];
  for (let i = s; i < Math.min(e, all.length); i++) if (existsSync(join(root, all[i].slug, 'node_modules'))) pool.push(i);
  const rand = mulberry32(seed + b);
  const take = Math.min(perBand, pool.length);
  for (let i = 0; i < take && i < pool.length - 1; i++) { const j = i + Math.floor(rand() * (pool.length - i)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
  const picked = pool.slice(0, take).sort((x, y) => x - y);
  for (const i of picked) sample.push({ slug: all[i].slug, pkg: all[i].pkg, downloads: all[i].downloads ?? null, rank: i + 1, band: b });
  meta.push({ band: b, rankFrom: s + 1, rankTo: e, onDisk: pool.length, inBand: Math.min(e, all.length) - s, sampled: take });
});
writeFileSync(out, JSON.stringify(sample));
writeFileSync(out.replace(/\.json$/, '.meta.json'), JSON.stringify({ manifest: manifestPath, root, seed, perBand, method: 'mulberry32(seed+band) Fisher-Yates prefix over on-disk entries per rank band', bands: meta }, null, 1));
console.log(JSON.stringify(meta));

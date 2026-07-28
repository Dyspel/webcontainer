#!/usr/bin/env node
/**
 * Hydrate a BOUNDED slice of the npm corpus for require()-floor measurement.
 *
 * Why bounded: unbounded mega-matrix sweeps OOM'd this host (see
 * docs/MEGA-MATRIX-*), so this script takes a hard package cap, a per-package
 * size cap, and a deterministic slice — the same corpus every run, so a
 * before/after comparison means something.
 *
 * It uses `npm pack` (tarball only, no install, no lifecycle scripts), which
 * is the same "definition of pass" the existing matrix uses: whether
 * `require(pkg)` throws, with postinstall never run.
 *
 *   node scripts/hydrate-bounded-corpus.mjs --count 120 --out /tmp/wc-corpus
 *
 * MODES:
 *   --mode pack     (default) `npm pack` — tarball only, NO dependency tree.
 *   --mode install  `npm install <pkg> --ignore-scripts` into the fixture
 *                   layout the mega-matrix test drives.
 *
 * USE `--mode install` FOR FLOOR MEASUREMENT. A pack-only corpus makes
 * require() fail on the package's own dependencies: a 2026-07-27 run scored
 * 20/99, and 68 of the 79 failures were a missing DEPENDENCY (axios,
 * @angular/core, lru-cache) rather than any defect in this runtime. That
 * number measured the hydrator. `--ignore-scripts` is kept because it matches
 * the definition of pass used by the published rates (postinstall never runs).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const argOf = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
};

const COUNT = Number(argOf('--count', '120'));
const OUT = argOf('--out', '/tmp/wc-corpus');
const MAX_TARBALL_MB = Number(argOf('--max-mb', '12'));
const MODE = argOf('--mode', 'pack');
const MANIFEST_OUT = argOf('--manifest', '');
const MANIFEST = join(__dirname, '..', 'packages', 'webcontainer', 'tests', 'fixtures', 'npm-manifest.json');

/**
 * Deterministic slice: every Nth entry across the whole manifest rather than
 * the first N. The manifest is alphabetical, so the head is not a sample of
 * anything — striding gives a spread of ecosystems while staying reproducible.
 */
function pickPackages(all, count) {
  const stride = Math.max(1, Math.floor(all.length / count));
  const out = [];
  for (let i = 0; i < all.length && out.length < count; i += stride) out.push(all[i]);
  return out;
}

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));
const picked = pickPackages(manifest, COUNT);
mkdirSync(OUT, { recursive: true });

console.log(`[corpus] hydrating ${picked.length} packages -> ${OUT} (mode=${MODE}, cap ${MAX_TARBALL_MB} MB each)`);
const ok = [];
const failed = [];

for (const [i, entry] of picked.entries()) {
  const pkg = entry.pkg ?? entry.slug;
  const dest = join(OUT, entry.slug);
  if (existsSync(join(dest, 'package', 'package.json'))) { ok.push(entry); continue; }
  mkdirSync(dest, { recursive: true });

  if (MODE === 'install') {
    // Fixture layout: <dest>/node_modules/<pkg> plus the real dependency tree.
    try {
      execFileSync('npm', ['init', '-y'], { cwd: dest, timeout: 60_000, stdio: 'ignore' });
      execFileSync('npm', ['install', pkg, '--ignore-scripts', '--no-audit', '--no-fund', '--silent'],
        { cwd: dest, timeout: 180_000, stdio: 'ignore' });
      if (!existsSync(join(dest, 'node_modules'))) throw new Error('install produced no node_modules');
      ok.push(entry);
    } catch (err) {
      rmSync(dest, { recursive: true, force: true });
      failed.push({ pkg, why: String(err.message).split('\n')[0].slice(0, 120) });
    }
    if ((i + 1) % 10 === 0) console.log(`[corpus]   ${i + 1}/${picked.length} …`);
    continue;
  }

  try {
    const tgz = execFileSync('npm', ['pack', pkg, '--silent', '--pack-destination', dest], {
      encoding: 'utf8', timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim().split('\n').pop();
    const tarPath = join(dest, tgz);
    const mb = statSync(tarPath).size / 1024 / 1024;
    if (mb > MAX_TARBALL_MB) {
      rmSync(dest, { recursive: true, force: true });
      failed.push({ pkg, why: `tarball ${mb.toFixed(1)}MB over cap` });
      continue;
    }
    execFileSync('tar', ['xzf', tarPath, '-C', dest], { timeout: 60_000 });
    rmSync(tarPath, { force: true });
    ok.push(entry);
  } catch (err) {
    rmSync(dest, { recursive: true, force: true });
    failed.push({ pkg, why: String(err.message).split('\n')[0].slice(0, 120) });
  }
  if ((i + 1) % 20 === 0) console.log(`[corpus]   ${i + 1}/${picked.length} …`);
}

const summary = { requested: picked.length, hydrated: ok.length, failed: failed.length, failures: failed.slice(0, 20) };
writeFileSync(join(OUT, '_corpus.json'), JSON.stringify({ packages: ok, summary }, null, 2));
console.log(`[corpus] hydrated=${ok.length} failed=${failed.length} (manifest of ${manifest.length})`);
console.log(`[corpus] wrote ${join(OUT, '_corpus.json')}`);

if (MANIFEST_OUT) {
  // The mega-matrix test requires by the manifest's `pkg`, so it must be the
  // name npm actually installed, not the slug.
  const rows = ok.map((e) => ({ slug: e.slug, pkg: e.pkg ?? e.slug }))
    .filter((r) => existsSync(join(OUT, r.slug, 'node_modules', r.pkg)));
  writeFileSync(MANIFEST_OUT, JSON.stringify(rows, null, 2));
  console.log(`[corpus] wrote manifest ${MANIFEST_OUT} (${rows.length} entries with a mounted package dir)`);
}

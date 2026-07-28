#!/usr/bin/env node
/**
 * Convert a hydrated bounded corpus into the fixture layout that the existing
 * mega-matrix test already knows how to drive (P6b).
 *
 * WHY THIS EXISTS: an earlier attempt drove containers from a bespoke
 * Node-host script. That script proved unreliable at driving containers at
 * all — the host process vanished mid-run without running its own exit
 * handlers, on trivial guests as well as real packages — so no number it
 * produced could be trusted. Rather than repair a second, unproven driver,
 * this converter reshapes the corpus for tests/npm-mega-matrix.test.ts, which
 * runs under the same vitest harness as the rest of the suite and whose
 * definition of pass is the one the published rates already use. That makes
 * the resulting number COMPARABLE to those rates instead of a new dialect.
 *
 *   node scripts/corpus-to-fixtures.mjs --corpus /tmp/wc-corpus \
 *        --out /tmp/wc-bounded-fixtures --manifest /tmp/wc-bounded-manifest.json
 *
 * Then measure with the existing suite:
 *   WC_FIXTURES_ROOT=/tmp/wc-bounded-fixtures \
 *   WC_MANIFEST_PATH=/tmp/wc-bounded-manifest.json \
 *   npx vitest run tests/npm-mega-matrix.test.ts
 */
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const argOf = (n, d) => { const i = process.argv.indexOf(n); return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : d; };
const CORPUS = argOf('--corpus', '/tmp/wc-corpus');
const OUT = argOf('--out', '/tmp/wc-bounded-fixtures');
const MANIFEST_OUT = argOf('--manifest', '/tmp/wc-bounded-manifest.json');

const corpus = JSON.parse(readFileSync(join(CORPUS, '_corpus.json'), 'utf8'));
mkdirSync(OUT, { recursive: true });

const manifest = [];
const skipped = [];

for (const entry of corpus.packages) {
  const src = join(CORPUS, entry.slug, 'package');
  const pkgJsonPath = join(src, 'package.json');
  if (!existsSync(pkgJsonPath)) { skipped.push({ pkg: entry.pkg, why: 'no package.json on disk' }); continue; }

  // Trust package.json's own name over the manifest slug: the mega-matrix
  // test requires by this name, so a mismatch would be a fake "not found".
  let name;
  try { name = JSON.parse(readFileSync(pkgJsonPath, 'utf8')).name ?? entry.pkg; }
  catch (err) { skipped.push({ pkg: entry.pkg, why: `unparseable package.json: ${String(err.message).slice(0, 60)}` }); continue; }

  // <root>/<slug>/node_modules/<pkg>  — scoped names nest, hence dirname().
  const dest = join(OUT, entry.slug, 'node_modules', name);
  mkdirSync(dirname(dest), { recursive: true });
  if (!existsSync(dest)) cpSync(src, dest, { recursive: true });

  manifest.push({ slug: entry.slug, pkg: name });
}

writeFileSync(MANIFEST_OUT, JSON.stringify(manifest, null, 2));
console.log(`[fixtures] converted=${manifest.length} skipped=${skipped.length} -> ${OUT}`);
if (skipped.length) console.log('[fixtures] skipped:', JSON.stringify(skipped.slice(0, 10)));
console.log(`[fixtures] wrote manifest ${MANIFEST_OUT}`);

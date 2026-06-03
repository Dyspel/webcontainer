#!/usr/bin/env node
/**
 * Build npm-manifest-peer-top100k.json by filtering the top-100k
 * manifest down to entries that are already hydrated under the
 * peer-dep fixture root.
 *
 * The mega-matrix runner needs a manifest that exactly matches what's
 * on disk; the existing npm-manifest-1m-top100k.json includes packages
 * we haven't installed yet, which would inflate the failure count with
 * MISSING_MODULE noise instead of measuring kernel quality.
 *
 * Usage:
 *   node scripts/build-peer-top100k-manifest.mjs
 *     [--source=packages/webcontainer/tests/fixtures/npm-manifest-1m-top100k.json]
 *     [--root=/data2/top100-fixtures-peer]
 *     [--out=packages/webcontainer/tests/fixtures/npm-manifest-peer-top100k.json]
 */
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(__filename), '..');

const args = process.argv.slice(2);
const flagVal = (n, d) => {
  const m = args.find((a) => a.startsWith(`--${n}=`));
  return m ? m.slice(n.length + 3) : d;
};

const SOURCE = resolve(REPO, flagVal('source', 'packages/webcontainer/tests/fixtures/npm-manifest-1m-top100k.json'));
const ROOT = flagVal('root', '/data2/top100-fixtures-peer');
const OUT = resolve(REPO, flagVal('out', 'packages/webcontainer/tests/fixtures/npm-manifest-peer-top100k.json'));

console.log(`[peer-manifest] source=${SOURCE}`);
console.log(`[peer-manifest] root=${ROOT}`);
console.log(`[peer-manifest] out=${OUT}`);

const entries = JSON.parse(readFileSync(SOURCE, 'utf8'));
console.log(`[peer-manifest] source has ${entries.length} entries`);

let kept = 0, missing = 0;
const out = [];
for (const entry of entries) {
  const probe = `${ROOT}/${entry.slug}/node_modules/${entry.pkg}/package.json`;
  try {
    if (statSync(probe).isFile()) {
      out.push(entry);
      kept++;
    } else {
      missing++;
    }
  } catch {
    missing++;
  }
}

writeFileSync(OUT, JSON.stringify(out));
console.log(`[peer-manifest] wrote ${kept}/${entries.length} entries (${missing} not hydrated yet)`);
console.log(`[peer-manifest] coverage: ${((kept / entries.length) * 100).toFixed(1)}%`);

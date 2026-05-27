#!/usr/bin/env node
/**
 * Fetch top 1M npm packages by weekly downloads.
 *
 * Strategy: npm doesn't have a "top N" API, but we can:
 * 1. Use the replicate DB to get all package names (~2.5M)
 * 2. Batch-query download counts via the bulk API
 * 3. Sort by downloads, take top 1M
 *
 * The npm bulk downloads API accepts up to 128 packages per request:
 *   https://api.npmjs.org/downloads/point/last-week/pkg1,pkg2,...
 *
 * For 2.5M packages at 128/batch = ~20k requests. At 10 req/s = ~33 min.
 *
 * Usage:
 *   node scripts/repo-harvest/fetch-top-1m.mjs
 *   node scripts/repo-harvest/fetch-top-1m.mjs --resume
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync, createWriteStream } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const OUT_DIR = resolve(REPO_ROOT, 'datasets/npm-1m');
const ALL_PKGS_PATH = resolve(OUT_DIR, 'all-packages.json');
const DOWNLOADS_PATH = resolve(OUT_DIR, 'downloads.json');
const MANIFEST_PATH = resolve(REPO_ROOT, 'packages/webcontainer/tests/fixtures/npm-manifest-1m.json');
const PROGRESS_PATH = resolve(OUT_DIR, 'progress.json');

mkdirSync(OUT_DIR, { recursive: true });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Step 1: Get all package names from npm replicate
async function fetchAllPackageNames() {
  if (existsSync(ALL_PKGS_PATH)) {
    console.log('[1m] loading cached package names...');
    return JSON.parse(readFileSync(ALL_PKGS_PATH, 'utf8'));
  }

  console.log('[1m] fetching all package names from npm registry...');
  // Use the /-/all endpoint which returns a compact list
  // This is large (~300MB) so we stream it
  const url = 'https://replicate.npmjs.com/_all_docs?include_docs=false';
  const resp = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!resp.ok) {
    // Fallback: use the search API to get packages in batches
    console.log('[1m] replicate unavailable, using search API fallback...');
    return await fetchViaSearch();
  }
  const data = await resp.json();
  const names = data.rows
    .map(r => r.id)
    .filter(n => n && !n.startsWith('_design/') && !n.startsWith('@types/'));
  console.log(`[1m] got ${names.length} package names`);
  writeFileSync(ALL_PKGS_PATH, JSON.stringify(names));
  return names;
}

// Fallback: get packages via npm search with pagination
async function fetchViaSearch() {
  console.log('[1m] fetching package names via search API (slower)...');
  const names = new Set();

  // Use the all-packages endpoint
  const url = 'https://registry.npmjs.org/-/all';
  console.log('[1m] trying /-/all endpoint...');
  try {
    const resp = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(120000),
    });
    if (resp.ok) {
      const text = await resp.text();
      // Parse the keys (package names)
      const data = JSON.parse(text);
      for (const key of Object.keys(data)) {
        if (key !== '_updated' && !key.startsWith('@types/')) {
          names.add(key);
        }
      }
      console.log(`[1m] got ${names.size} from /-/all`);
    }
  } catch (e) {
    console.log(`[1m] /-/all failed: ${e.message}`);
  }

  // If that didn't work, use the changes feed
  if (names.size < 100000) {
    console.log('[1m] using _changes feed...');
    let since = 0;
    const BATCH = 10000;
    while (names.size < 2500000) {
      try {
        const url = `https://replicate.npmjs.com/_changes?since=${since}&limit=${BATCH}&include_docs=false`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(30000) });
        if (!resp.ok) break;
        const data = await resp.json();
        if (!data.results || data.results.length === 0) break;
        for (const r of data.results) {
          if (r.id && !r.id.startsWith('_design/') && !r.id.startsWith('@types/') && !r.deleted) {
            names.add(r.id);
          }
        }
        since = data.last_seq || (since + BATCH);
        if (names.size % 100000 < BATCH) {
          console.log(`[1m] ${names.size} names, since=${since}`);
        }
        await sleep(100);
      } catch (e) {
        console.log(`[1m] changes feed error at since=${since}: ${e.message}`);
        break;
      }
    }
  }

  const result = [...names];
  console.log(`[1m] total: ${result.length} package names`);
  writeFileSync(ALL_PKGS_PATH, JSON.stringify(result));
  return result;
}

// Step 2: Batch-query download counts
async function fetchDownloads(names) {
  let downloads = {};
  let startIdx = 0;

  if (existsSync(PROGRESS_PATH)) {
    const prog = JSON.parse(readFileSync(PROGRESS_PATH, 'utf8'));
    startIdx = prog.idx || 0;
    if (existsSync(DOWNLOADS_PATH)) {
      downloads = JSON.parse(readFileSync(DOWNLOADS_PATH, 'utf8'));
    }
    console.log(`[1m] resuming downloads from idx=${startIdx}, ${Object.keys(downloads).length} cached`);
  }

  const BATCH = 128;
  const WORKERS = 16;
  let idx = startIdx;

  async function fetchBatch(batch) {
    const url = `https://api.npmjs.org/downloads/point/last-week/${batch.map(encodeURIComponent).join(',')}`;
    try {
      const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
      if (!resp.ok) return {};
      const data = await resp.json();
      const result = {};
      for (const [pkg, info] of Object.entries(data)) {
        if (info && info.downloads !== undefined) {
          result[pkg] = info.downloads;
        }
      }
      return result;
    } catch {
      return {};
    }
  }

  console.log(`[1m] fetching download counts for ${names.length - startIdx} packages...`);

  while (idx < names.length) {
    const promises = [];
    for (let w = 0; w < WORKERS && idx < names.length; w++) {
      const batch = names.slice(idx, idx + BATCH);
      idx += BATCH;
      promises.push(fetchBatch(batch));
    }

    const results = await Promise.all(promises);
    for (const r of results) {
      Object.assign(downloads, r);
    }

    if (idx % (BATCH * WORKERS * 10) < BATCH * WORKERS) {
      console.log(`[1m] ${idx}/${names.length} (${Object.keys(downloads).length} with downloads)`);
      writeFileSync(DOWNLOADS_PATH, JSON.stringify(downloads));
      writeFileSync(PROGRESS_PATH, JSON.stringify({ idx }));
    }

    await sleep(50); // ~20 batches/s × 128 = ~2560 pkgs/s
  }

  writeFileSync(DOWNLOADS_PATH, JSON.stringify(downloads));
  writeFileSync(PROGRESS_PATH, JSON.stringify({ idx, done: true }));
  console.log(`[1m] done: ${Object.keys(downloads).length} packages with download counts`);
  return downloads;
}

// Step 3: Sort by downloads, build manifest
function buildManifest(downloads, targetSize = 1000000) {
  const entries = Object.entries(downloads)
    .filter(([pkg]) => !pkg.startsWith('@types/'))
    .sort((a, b) => b[1] - a[1])
    .slice(0, targetSize)
    .map(([pkg, dl]) => ({
      slug: pkg.replace(/\//g, '-').replace(/@/g, ''),
      pkg,
      downloads: dl,
    }));

  console.log(`[1m] manifest: ${entries.length} packages`);
  console.log(`[1m] top 10: ${entries.slice(0, 10).map(e => `${e.pkg}(${e.downloads})`).join(', ')}`);
  console.log(`[1m] #100k: ${entries[99999]?.pkg} (${entries[99999]?.downloads} dl/wk)`);
  console.log(`[1m] #1M: ${entries[entries.length - 1]?.pkg} (${entries[entries.length - 1]?.downloads} dl/wk)`);

  writeFileSync(MANIFEST_PATH, JSON.stringify(entries, null, 0));
  console.log(`[1m] written to ${MANIFEST_PATH}`);
  return entries;
}

// Main
console.log('[1m] === Fetching top 1M npm packages ===');
const names = await fetchAllPackageNames();
const downloads = await fetchDownloads(names);
const manifest = buildManifest(downloads);
console.log(`[1m] DONE: ${manifest.length} packages in manifest`);

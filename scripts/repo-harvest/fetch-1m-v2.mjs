#!/usr/bin/env node
/**
 * Fetch top 1M npm packages — v2.
 *
 * Uses npm CLI `npm search` + npm registry search API with pagination.
 * Also uses the bulk downloads API to get counts for known packages.
 *
 * Strategy:
 * 1. Get package names from npm search (250 per page, many queries)
 * 2. Get names from the existing 20k manifest
 * 3. Get names by scanning popular scoped org prefixes
 * 4. Query download counts in bulk
 * 5. Sort by downloads, take top 1M
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const OUT_DIR = resolve(REPO_ROOT, 'datasets/npm-1m');
const NAMES_PATH = resolve(OUT_DIR, 'package-names.json');
const DOWNLOADS_PATH = resolve(OUT_DIR, 'downloads.json');
const MANIFEST_PATH = resolve(REPO_ROOT, 'packages/webcontainer/tests/fixtures/npm-manifest-1m.json');
const PROGRESS_PATH = resolve(OUT_DIR, 'progress-v2.json');

mkdirSync(OUT_DIR, { recursive: true });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Collect package names from multiple sources
async function collectNames() {
  if (existsSync(NAMES_PATH)) {
    const cached = JSON.parse(readFileSync(NAMES_PATH, 'utf8'));
    if (cached.length > 500000) {
      console.log(`[1m] loaded ${cached.length} cached names`);
      return cached;
    }
  }

  const names = new Set();

  // Source 1: existing 20k manifest
  try {
    const manifest = JSON.parse(readFileSync(resolve(REPO_ROOT, 'packages/webcontainer/tests/fixtures/npm-manifest.json'), 'utf8'));
    for (const e of manifest) names.add(e.pkg);
    console.log(`[1m] from existing manifest: ${names.size}`);
  } catch {}

  // Source 2: npm search with letters + common terms
  const searchTerms = [
    ...Array.from('abcdefghijklmnopqrstuvwxyz'),
    ...Array.from('0123456789'),
    'react', 'vue', 'angular', 'svelte', 'next', 'nuxt', 'express',
    'webpack', 'babel', 'eslint', 'typescript', 'jest', 'mocha',
    'lodash', 'axios', 'node', 'npm', 'cli', 'api', 'server',
    'plugin', 'loader', 'middleware', 'util', 'helper', 'core',
    'config', 'test', 'build', 'dev', 'tool', 'lib', 'sdk',
    'ui', 'component', 'widget', 'form', 'table', 'chart',
    'auth', 'db', 'orm', 'cache', 'queue', 'worker', 'stream',
  ];

  console.log(`[1m] searching npm registry (${searchTerms.length} terms)...`);
  for (const term of searchTerms) {
    for (let from = 0; from < 5000; from += 250) {
      try {
        const url = `https://registry.npmjs.org/-/v1/search?text=${encodeURIComponent(term)}&size=250&from=${from}&quality=0.0&popularity=1.0&maintenance=0.0`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!resp.ok) break;
        const data = await resp.json();
        if (!data.objects || data.objects.length === 0) break;
        for (const obj of data.objects) {
          const name = obj.package?.name;
          if (name && !name.startsWith('@types/')) names.add(name);
        }
        if (data.objects.length < 250) break;
        await sleep(100);
      } catch { break; }
    }
    if (names.size % 10000 < 250) {
      console.log(`[1m] term='${term}': ${names.size} names`);
      writeFileSync(NAMES_PATH, JSON.stringify([...names]));
    }
  }

  // Source 3: scan popular scoped packages
  const scopes = [
    '@babel', '@types', '@angular', '@vue', '@react', '@sveltejs',
    '@nestjs', '@aws-sdk', '@azure', '@google-cloud', '@firebase',
    '@mui', '@chakra-ui', '@emotion', '@tanstack', '@trpc',
    '@prisma', '@next', '@remix-run', '@builder.io', '@vercel',
    '@microsoft', '@octokit', '@graphql', '@apollo', '@reduxjs',
    '@testing-library', '@storybook', '@rollup', '@vitejs', '@esbuild',
    '@swc', '@parcel', '@turbo', '@nx', '@nrwl',
    '@hapi', '@fastify', '@koa', '@strapi', '@supabase',
    '@sentry', '@datadog', '@opentelemetry',
  ];

  console.log(`[1m] scanning ${scopes.length} scoped prefixes...`);
  for (const scope of scopes) {
    for (let from = 0; from < 2000; from += 250) {
      try {
        const url = `https://registry.npmjs.org/-/v1/search?text=scope:${scope.slice(1)}&size=250&from=${from}`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (!resp.ok) break;
        const data = await resp.json();
        if (!data.objects || data.objects.length === 0) break;
        for (const obj of data.objects) {
          const name = obj.package?.name;
          if (name && !name.startsWith('@types/')) names.add(name);
        }
        if (data.objects.length < 250) break;
        await sleep(100);
      } catch { break; }
    }
  }

  console.log(`[1m] total unique names: ${names.size}`);
  const result = [...names];
  writeFileSync(NAMES_PATH, JSON.stringify(result));
  return result;
}

// Batch-query download counts
async function fetchDownloads(names) {
  let downloads = {};
  let startIdx = 0;

  if (existsSync(PROGRESS_PATH)) {
    const prog = JSON.parse(readFileSync(PROGRESS_PATH, 'utf8'));
    startIdx = prog.idx || 0;
  }
  if (existsSync(DOWNLOADS_PATH) && startIdx > 0) {
    downloads = JSON.parse(readFileSync(DOWNLOADS_PATH, 'utf8'));
    console.log(`[1m] resuming from idx=${startIdx}, ${Object.keys(downloads).length} cached`);
  }

  const BATCH = 128;
  const WORKERS = 32; // aggressive — npm downloads API is generous

  async function fetchBatch(batch) {
    const scoped = batch.filter(p => p.includes('/'));
    const unscoped = batch.filter(p => !p.includes('/'));
    const result = {};

    // Unscoped: bulk query
    if (unscoped.length > 0) {
      try {
        const url = `https://api.npmjs.org/downloads/point/last-week/${unscoped.join(',')}`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(10000) });
        if (resp.ok) {
          const data = await resp.json();
          for (const [pkg, info] of Object.entries(data)) {
            if (info?.downloads !== undefined) result[pkg] = info.downloads;
          }
        }
      } catch {}
    }

    // Scoped: individual queries (bulk doesn't work for scoped)
    for (const pkg of scoped) {
      try {
        const url = `https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(pkg)}`;
        const resp = await fetch(url, { signal: AbortSignal.timeout(5000) });
        if (resp.ok) {
          const data = await resp.json();
          if (data?.downloads !== undefined) result[pkg] = data.downloads;
        }
      } catch {}
    }

    return result;
  }

  console.log(`[1m] fetching downloads for ${names.length - startIdx} packages (${WORKERS} workers)...`);
  let idx = startIdx;

  while (idx < names.length) {
    const promises = [];
    for (let w = 0; w < WORKERS && idx < names.length; w++) {
      const batch = names.slice(idx, idx + BATCH);
      idx += BATCH;
      promises.push(fetchBatch(batch));
    }

    const results = await Promise.all(promises);
    for (const r of results) Object.assign(downloads, r);

    if (idx % (BATCH * WORKERS * 5) < BATCH * WORKERS) {
      const dlCount = Object.keys(downloads).length;
      console.log(`[1m] ${idx}/${names.length} — ${dlCount} with downloads`);
      writeFileSync(DOWNLOADS_PATH, JSON.stringify(downloads));
      writeFileSync(PROGRESS_PATH, JSON.stringify({ idx }));
    }

    await sleep(20);
  }

  writeFileSync(DOWNLOADS_PATH, JSON.stringify(downloads));
  writeFileSync(PROGRESS_PATH, JSON.stringify({ idx, done: true }));
  console.log(`[1m] done: ${Object.keys(downloads).length} packages with downloads`);
  return downloads;
}

// Build manifest sorted by downloads
function buildManifest(downloads, target = 1000000) {
  const entries = Object.entries(downloads)
    .filter(([pkg]) => !pkg.startsWith('@types/'))
    .sort((a, b) => b[1] - a[1])
    .slice(0, target)
    .map(([pkg, dl]) => ({ slug: pkg.replace(/\//g, '-').replace(/@/g, ''), pkg, downloads: dl }));

  console.log(`\n[1m] === MANIFEST ===`);
  console.log(`[1m] total: ${entries.length} packages`);
  console.log(`[1m] top 10: ${entries.slice(0, 10).map(e => `${e.pkg}(${(e.downloads/1e6).toFixed(1)}M)`).join(', ')}`);
  if (entries.length >= 1000) console.log(`[1m] #1k: ${entries[999].pkg} (${entries[999].downloads.toLocaleString()} dl/wk)`);
  if (entries.length >= 10000) console.log(`[1m] #10k: ${entries[9999].pkg} (${entries[9999].downloads.toLocaleString()} dl/wk)`);
  if (entries.length >= 100000) console.log(`[1m] #100k: ${entries[99999].pkg} (${entries[99999].downloads.toLocaleString()} dl/wk)`);

  writeFileSync(MANIFEST_PATH, JSON.stringify(entries, null, 0));
  console.log(`[1m] written: ${MANIFEST_PATH}`);
  return entries;
}

// Main
console.log('[1m] === Top 1M npm packages ===');
const names = await collectNames();
const downloads = await fetchDownloads(names);
buildManifest(downloads);

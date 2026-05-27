#!/usr/bin/env node
/**
 * Wave 4: GitHub public repos scan + filter.
 *
 * Uses GET /repositories?since=ID to iterate ALL public repos,
 * then filters for JS/TS projects with framework indicators.
 * This endpoint has no search-cap (5000 req/hr authenticated)
 * and returns 100 repos per request.
 *
 * Strategy: scan repos, fetch package.json for JS/TS repos,
 * classify by framework dependency. Much higher throughput than
 * search API.
 *
 * GITHUB_TOKEN=ghp_xxx node scripts/repo-harvest/harvest-scan.mjs
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const OUT_DIR = resolve(REPO_ROOT, 'datasets/repo-harvest');
const MANIFEST_PATH = resolve(OUT_DIR, 'repos.json');
const SCAN_STATE_PATH = resolve(OUT_DIR, 'scan-state.json');
mkdirSync(OUT_DIR, { recursive: true });

const TOKEN = process.env.GITHUB_TOKEN || '';
if (!TOKEN) { console.error('[scan] GITHUB_TOKEN required'); process.exit(1); }
const TARGET = 200000;
const BATCH_DELAY = 750; // ~5000 req/hr = ~1.4 req/s

// Framework detection from package.json dependencies
const FRAMEWORK_PATTERNS = {
  nextjs: ['next'],
  react: ['react', 'react-dom'],
  vue: ['vue'],
  nuxt: ['nuxt', 'nuxt3'],
  svelte: ['svelte'],
  sveltekit: ['@sveltejs/kit'],
  astro: ['astro'],
  vite: ['vite'],
  remix: ['@remix-run/react', '@remix-run/node'],
  qwik: ['@builder.io/qwik'],
};

function detectFramework(deps) {
  const allDeps = Object.keys(deps);
  // Priority order: more specific first
  for (const [fw, markers] of [
    ['qwik', FRAMEWORK_PATTERNS.qwik],
    ['sveltekit', FRAMEWORK_PATTERNS.sveltekit],
    ['remix', FRAMEWORK_PATTERNS.remix],
    ['nuxt', FRAMEWORK_PATTERNS.nuxt],
    ['nextjs', FRAMEWORK_PATTERNS.nextjs],
    ['astro', FRAMEWORK_PATTERNS.astro],
    ['svelte', FRAMEWORK_PATTERNS.svelte],
    ['vue', FRAMEWORK_PATTERNS.vue],
    ['vite', FRAMEWORK_PATTERNS.vite],
    ['react', FRAMEWORK_PATTERNS.react],
  ]) {
    if (markers.some(m => allDeps.includes(m))) return fw;
  }
  return null;
}

let allRepos = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
const seenIds = new Set(allRepos.map(r => r.id));
let scanState = { since: 0, scanned: 0, matched: 0 };
if (existsSync(SCAN_STATE_PATH)) try { scanState = JSON.parse(readFileSync(SCAN_STATE_PATH, 'utf8')); } catch {}

console.log(`[scan] starting at ${allRepos.length} repos, since=${scanState.since}, target=${TARGET}`);

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function fetchJSON(url) {
  const headers = { Accept: 'application/vnd.github.v3+json', 'User-Agent': 'wc-scan/1', Authorization: `Bearer ${TOKEN}` };
  const resp = await fetch(url, { headers });
  if (resp.status === 403 || resp.status === 429) {
    const reset = resp.headers.get('x-ratelimit-reset');
    const waitMs = reset ? (parseInt(reset) * 1000 - Date.now() + 1000) : 60000;
    console.log(`[scan] rate limited, waiting ${Math.ceil(waitMs/1000)}s`);
    await sleep(Math.min(waitMs, 120000));
    return fetchJSON(url);
  }
  if (!resp.ok) return null;
  return resp.json();
}

async function checkRepo(repo) {
  // Quick filter: must be JS/TS/Vue/Svelte/Astro
  const lang = repo.language;
  if (!lang || !['JavaScript','TypeScript','Vue','Svelte','Astro'].includes(lang)) return null;
  if (repo.fork || repo.archived || repo.size < 5) return null;
  if (seenIds.has(repo.id)) return null;

  // Fetch package.json
  const pkgUrl = `https://raw.githubusercontent.com/${repo.full_name}/${repo.default_branch || 'main'}/package.json`;
  try {
    const resp = await fetch(pkgUrl, { headers: { 'User-Agent': 'wc-scan/1', Authorization: `Bearer ${TOKEN}` } });
    if (!resp.ok) return null;
    const pkg = JSON.parse(await resp.text());
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const fw = detectFramework(deps);
    if (!fw) return null;
    return {
      id: repo.id,
      full_name: repo.full_name,
      url: repo.html_url,
      clone_url: repo.clone_url,
      framework: fw,
      stars: repo.stargazers_count,
      forks: repo.forks_count,
      size_kb: repo.size,
      language: repo.language,
      default_branch: repo.default_branch,
      created_at: repo.created_at,
      updated_at: repo.updated_at,
      archived: false,
      topics: repo.topics || [],
    };
  } catch { return null; }
}

function save() {
  writeFileSync(MANIFEST_PATH, JSON.stringify(allRepos, null, 0));
  writeFileSync(SCAN_STATE_PATH, JSON.stringify(scanState, null, 2));
}

// Scan loop: iterate public repos by ID
let since = scanState.since;
while (allRepos.length < TARGET) {
  await sleep(BATCH_DELAY);
  const batch = await fetchJSON(`https://api.github.com/repositories?since=${since}&per_page=100`);
  if (!batch || batch.length === 0) {
    console.log('[scan] no more repos');
    break;
  }

  since = batch[batch.length - 1].id;
  scanState.since = since;
  scanState.scanned += batch.length;

  // Filter to JS/TS repos and check package.json in parallel (batch of 10)
  const candidates = batch.filter(r =>
    ['JavaScript','TypeScript','Vue','Svelte','Astro'].includes(r.language) &&
    !r.fork && !r.archived && r.size >= 5 && !seenIds.has(r.id)
  );

  for (let i = 0; i < candidates.length; i += 10) {
    const chunk = candidates.slice(i, i + 10);
    const results = await Promise.all(chunk.map(r => checkRepo(r)));
    for (const entry of results) {
      if (entry) {
        seenIds.add(entry.id);
        allRepos.push(entry);
        scanState.matched++;
      }
    }
    await sleep(200);
  }

  if (scanState.scanned % 5000 < 100) {
    console.log(`[scan] scanned=${scanState.scanned} matched=${scanState.matched} total=${allRepos.length} since=${since}`);
    save();
  }
}

save();
console.log(`[scan] DONE: scanned=${scanState.scanned} matched=${scanState.matched} total=${allRepos.length}`);

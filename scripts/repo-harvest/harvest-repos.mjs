#!/usr/bin/env node
/**
 * GitHub repo harvester — collects 200k+ repos across 10 frameworks.
 *
 * Strategy: GitHub search API returns max 1000 results per query.
 * To get 20k+ per framework, we partition queries by:
 *   - Stars ranges (0-1, 2-5, 6-10, 11-50, 51-100, 101-500, 500+)
 *   - Created date ranges (yearly buckets from 2018-2026)
 *   - Size ranges
 *   - Language (JavaScript, TypeScript)
 *
 * Each combination is a separate search query, each yielding up to
 * 1000 results. With ~60 partitions per framework × 10 frameworks
 * = ~600 queries × 1000 results = 600k potential (deduped to ~200k+).
 *
 * Rate limit: 10 req/min unauthenticated, 30 req/min authenticated.
 * Set GITHUB_TOKEN env var for authenticated access.
 *
 * Usage:
 *   node scripts/repo-harvest/harvest-repos.mjs
 *   node scripts/repo-harvest/harvest-repos.mjs --framework=react --limit=5000
 *   GITHUB_TOKEN=ghp_xxx node scripts/repo-harvest/harvest-repos.mjs
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../..');
const OUT_DIR = resolve(REPO_ROOT, 'datasets/repo-harvest');
const MANIFEST_PATH = resolve(OUT_DIR, 'repos.json');
const PROGRESS_PATH = resolve(OUT_DIR, 'progress.json');

mkdirSync(OUT_DIR, { recursive: true });

const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const RATE_DELAY = TOKEN ? 2200 : 6500; // ms between requests
const PER_PAGE = 100;
const MAX_PAGES = 10; // GitHub caps at 1000 results (10 pages × 100)

const FRAMEWORKS = [
  {
    name: 'nextjs',
    queries: [
      'next in:name,description topic:nextjs',
      'filename:next.config dependency:next',
      '"next/app" OR "next/pages" language:TypeScript',
      '"@next/env" OR "next-auth" in:file filename:package.json',
    ],
  },
  {
    name: 'react',
    queries: [
      'react topic:react language:JavaScript',
      'react topic:react language:TypeScript',
      'react-dom in:file filename:package.json',
      '"create-react-app" OR "react-scripts" in:file filename:package.json',
    ],
  },
  {
    name: 'vue',
    queries: [
      'vue topic:vue language:JavaScript',
      'vue topic:vue language:TypeScript',
      'filename:vue.config dependency:vue',
      '"@vue/cli" OR "vue-router" in:file filename:package.json',
    ],
  },
  {
    name: 'nuxt',
    queries: [
      'nuxt topic:nuxt',
      'filename:nuxt.config dependency:nuxt',
      '"@nuxt/kit" OR "nuxt3" in:file filename:package.json',
      'nuxt in:name language:Vue',
    ],
  },
  {
    name: 'svelte',
    queries: [
      'svelte topic:svelte',
      'svelte in:name language:Svelte',
      'dependency:svelte filename:package.json',
      '"svelte-kit" OR "sveltejs" in:file filename:package.json',
    ],
  },
  {
    name: 'sveltekit',
    queries: [
      'sveltekit topic:sveltekit',
      '"@sveltejs/kit" in:file filename:package.json',
      'filename:svelte.config dependency:@sveltejs/kit',
      'sveltekit in:name,description language:Svelte',
    ],
  },
  {
    name: 'astro',
    queries: [
      'astro topic:astro',
      'filename:astro.config dependency:astro',
      '"astro" in:file filename:package.json language:Astro',
      'astro in:name,description topic:astro',
    ],
  },
  {
    name: 'vite',
    queries: [
      'vite topic:vite language:TypeScript',
      'vite topic:vite language:JavaScript',
      'filename:vite.config dependency:vite',
      '"@vitejs/plugin" in:file filename:package.json',
    ],
  },
  {
    name: 'remix',
    queries: [
      'remix topic:remix-run',
      '"@remix-run" in:file filename:package.json',
      'filename:remix.config dependency:@remix-run/react',
      'remix-run in:name,description',
    ],
  },
  {
    name: 'qwik',
    queries: [
      'qwik topic:qwik',
      '"@builder.io/qwik" in:file filename:package.json',
      'filename:qwik dependency:@builder.io/qwik',
      'qwik in:name,description',
    ],
  },
];

const STAR_RANGES = [
  '0..1', '2..5', '6..10', '11..50', '51..100', '101..500', '501..5000', '>5000',
];

const YEAR_RANGES = [
  '2019-01-01..2020-12-31',
  '2021-01-01..2022-06-30',
  '2022-07-01..2023-12-31',
  '2024-01-01..2025-06-30',
  '2025-07-01..2026-12-31',
];

// Load existing progress
let progress = {};
if (existsSync(PROGRESS_PATH)) {
  try { progress = JSON.parse(readFileSync(PROGRESS_PATH, 'utf8')); } catch {}
}

let allRepos = [];
if (existsSync(MANIFEST_PATH)) {
  try { allRepos = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')); } catch {}
}
const seenIds = new Set(allRepos.map(r => r.id));
console.log(`[harvest] resuming with ${allRepos.length} existing repos`);

async function searchGitHub(query, page = 1) {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=updated&per_page=${PER_PAGE}&page=${page}`;
  const headers = { 'Accept': 'application/vnd.github.v3+json', 'User-Agent': 'webcontainer-harvest/1.0' };
  if (TOKEN) headers['Authorization'] = `Bearer ${TOKEN}`;

  const resp = await fetch(url, { headers });
  if (resp.status === 403 || resp.status === 429) {
    const reset = resp.headers.get('x-ratelimit-reset');
    const waitMs = reset ? (parseInt(reset) * 1000 - Date.now() + 1000) : 60000;
    console.log(`[harvest] rate limited, waiting ${Math.ceil(waitMs / 1000)}s`);
    await sleep(Math.min(waitMs, 120000));
    return searchGitHub(query, page);
  }
  if (!resp.ok) {
    console.error(`[harvest] search error ${resp.status}: ${await resp.text().catch(() => '')}`);
    return { total_count: 0, items: [] };
  }
  return resp.json();
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function repoToEntry(item, framework) {
  return {
    id: item.id,
    full_name: item.full_name,
    url: item.html_url,
    clone_url: item.clone_url,
    framework,
    stars: item.stargazers_count,
    forks: item.forks_count,
    size_kb: item.size,
    language: item.language,
    default_branch: item.default_branch,
    created_at: item.created_at,
    updated_at: item.updated_at,
    archived: item.archived,
    topics: item.topics || [],
  };
}

function saveProgress() {
  writeFileSync(MANIFEST_PATH, JSON.stringify(allRepos, null, 0));
  writeFileSync(PROGRESS_PATH, JSON.stringify(progress, null, 2));
}

async function harvestFramework(fw) {
  console.log(`\n[harvest] === ${fw.name} === (${fw.queries.length} base queries)`);
  let fwCount = 0;

  for (const baseQuery of fw.queries) {
    for (const stars of STAR_RANGES) {
      for (const created of YEAR_RANGES) {
        const query = `${baseQuery} stars:${stars} created:${created}`;
        const progressKey = `${fw.name}:${query}`;

        if (progress[progressKey]?.done) continue;

        let pagesFetched = progress[progressKey]?.pages || 0;
        let totalForQuery = 0;

        for (let page = pagesFetched + 1; page <= MAX_PAGES; page++) {
          await sleep(RATE_DELAY);
          const result = await searchGitHub(query, page);
          const items = result.items || [];

          if (items.length === 0) break;

          let newCount = 0;
          for (const item of items) {
            if (!seenIds.has(item.id) && !item.archived) {
              seenIds.add(item.id);
              allRepos.push(repoToEntry(item, fw.name));
              newCount++;
              fwCount++;
            }
          }
          totalForQuery += items.length;

          progress[progressKey] = { pages: page, total: result.total_count };

          if (allRepos.length % 500 < PER_PAGE) {
            console.log(`[harvest] ${fw.name}: ${fwCount} new, ${allRepos.length} total, q="${query.slice(0, 60)}..." p${page}`);
            saveProgress();
          }

          if (items.length < PER_PAGE) break;
        }

        progress[progressKey] = { ...progress[progressKey], done: true };
      }
    }
  }

  saveProgress();
  console.log(`[harvest] ${fw.name}: ${fwCount} new repos harvested`);
  return fwCount;
}

// Main
const args = process.argv.slice(2);
const fwFilter = args.find(a => a.startsWith('--framework='))?.split('=')[1];

console.log(`[harvest] target: 200,000+ repos across 10 frameworks`);
console.log(`[harvest] auth: ${TOKEN ? 'authenticated' : 'unauthenticated'} (${TOKEN ? '30' : '10'} req/min)`);
console.log(`[harvest] output: ${MANIFEST_PATH}`);

const frameworks = fwFilter ? FRAMEWORKS.filter(f => f.name === fwFilter) : FRAMEWORKS;
let totalNew = 0;

for (const fw of frameworks) {
  const n = await harvestFramework(fw);
  totalNew += n;
}

saveProgress();
console.log(`\n[harvest] DONE: ${totalNew} new repos, ${allRepos.length} total`);

// Per-framework breakdown
const byFw = {};
for (const r of allRepos) {
  byFw[r.framework] = (byFw[r.framework] || 0) + 1;
}
console.log('[harvest] per-framework:');
for (const [fw, count] of Object.entries(byFw).sort((a, b) => b[1] - a[1])) {
  console.log(`  ${fw}: ${count}`);
}

#!/usr/bin/env node
/**
 * Wave 5: GitHub code search for package.json containing framework deps.
 * Uses the code search API which finds repos by file content — directly
 * targets repos with specific framework dependencies without needing
 * to fetch individual files.
 *
 * GITHUB_TOKEN=ghp_xxx node scripts/repo-harvest/harvest-code-search.mjs
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const OUT_DIR = resolve(REPO_ROOT, 'datasets/repo-harvest');
const MANIFEST_PATH = resolve(OUT_DIR, 'repos.json');
const PROGRESS_PATH = resolve(OUT_DIR, 'progress-code-search.json');
mkdirSync(OUT_DIR, { recursive: true });

const TOKEN = process.env.GITHUB_TOKEN || '';
if (!TOKEN) { console.error('[code-search] GITHUB_TOKEN required'); process.exit(1); }
const RATE_DELAY = 6500; // code search: 10 req/min
const PER_PAGE = 100;
const MAX_PAGES = 10;
const TARGET = 200000;

let progress = {};
if (existsSync(PROGRESS_PATH)) try { progress = JSON.parse(readFileSync(PROGRESS_PATH, 'utf8')); } catch {}
let allRepos = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
const seenIds = new Set(allRepos.map(r => r.id));
console.log(`[code-search] starting at ${allRepos.length} repos, target=${TARGET}`);

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function codeSearch(query, page = 1) {
  const url = `https://api.github.com/search/code?q=${encodeURIComponent(query)}&per_page=${PER_PAGE}&page=${page}`;
  const headers = { Accept: 'application/vnd.github.v3+json', 'User-Agent': 'wc-code-search/1', Authorization: `Bearer ${TOKEN}` };
  const resp = await fetch(url, { headers });
  if (resp.status === 403 || resp.status === 429) {
    const reset = resp.headers.get('x-ratelimit-reset');
    const waitMs = reset ? (parseInt(reset) * 1000 - Date.now() + 1000) : 60000;
    console.log(`[code-search] rate limited, waiting ${Math.ceil(waitMs/1000)}s`);
    await sleep(Math.min(waitMs, 120000));
    return codeSearch(query, page);
  }
  if (!resp.ok) {
    console.log(`[code-search] error ${resp.status}`);
    return { total_count: 0, items: [] };
  }
  return resp.json();
}

function toEntry(repo, fw) {
  return {
    id: repo.id, full_name: repo.full_name, url: repo.html_url,
    clone_url: repo.clone_url, framework: fw, stars: repo.stargazers_count,
    forks: repo.forks_count, size_kb: repo.size, language: repo.language,
    default_branch: repo.default_branch, created_at: repo.created_at,
    updated_at: repo.updated_at, archived: repo.archived, topics: repo.topics || [],
  };
}

function save() {
  writeFileSync(MANIFEST_PATH, JSON.stringify(allRepos, null, 0));
  writeFileSync(PROGRESS_PATH, JSON.stringify(progress, null, 2));
}

// Code search queries: find package.json files containing framework deps
// Each size range partitions results to get past the 1000-result cap
const QUERIES = [
  { fw: 'react', dep: '"react-dom"', sizes: ['0..1000', '1001..5000', '5001..50000'] },
  { fw: 'nextjs', dep: '"next"', extra: '"next-auth" OR "next/font"', sizes: ['0..2000', '2001..10000', '10001..50000'] },
  { fw: 'vue', dep: '"vue-router" OR "pinia"', sizes: ['0..2000', '2001..50000'] },
  { fw: 'nuxt', dep: '"nuxt"', extra: 'NOT "create-nuxt"', sizes: ['0..5000', '5001..50000'] },
  { fw: 'svelte', dep: '"svelte"', extra: 'NOT "@types/svelte"', sizes: ['0..2000', '2001..50000'] },
  { fw: 'sveltekit', dep: '"@sveltejs/kit"', sizes: ['0..5000', '5001..50000'] },
  { fw: 'astro', dep: '"astro"', extra: '"@astrojs"', sizes: ['0..5000', '5001..50000'] },
  { fw: 'vite', dep: '"@vitejs/plugin"', sizes: ['0..3000', '3001..50000'] },
  { fw: 'remix', dep: '"@remix-run/react"', sizes: ['0..5000', '5001..50000'] },
  { fw: 'qwik', dep: '"@builder.io/qwik"', sizes: ['0..50000'] },
];

let totalNew = 0;
for (const { fw, dep, extra, sizes } of QUERIES) {
  if (allRepos.length >= TARGET) break;
  for (const size of sizes) {
    if (allRepos.length >= TARGET) break;
    const query = `${dep} ${extra || ''} filename:package.json size:${size}`.trim();
    const key = `cs:${fw}:${size}`;
    if (progress[key]?.done) continue;

    for (let page = (progress[key]?.pages || 0) + 1; page <= MAX_PAGES; page++) {
      await sleep(RATE_DELAY);
      const result = await codeSearch(query, page);
      const items = result.items || [];
      if (items.length === 0) break;

      for (const item of items) {
        const repo = item.repository;
        if (repo && !seenIds.has(repo.id) && !repo.archived && !repo.fork) {
          seenIds.add(repo.id);
          allRepos.push(toEntry(repo, fw));
          totalNew++;
        }
      }
      progress[key] = { pages: page, total: result.total_count };

      if (totalNew % 200 < PER_PAGE) {
        console.log(`[code-search] +${totalNew} new, ${allRepos.length} total (${fw} size:${size} p${page})`);
        save();
      }
      if (items.length < PER_PAGE) break;
    }
    progress[key] = { ...progress[key], done: true };
  }
}

save();
console.log(`[code-search] DONE: +${totalNew} new, ${allRepos.length} total`);
const byFw = {};
for (const r of allRepos) byFw[r.framework] = (byFw[r.framework] || 0) + 1;
for (const [fw, n] of Object.entries(byFw).sort((a, b) => b[1] - a[1])) console.log(`  ${fw}: ${n}`);

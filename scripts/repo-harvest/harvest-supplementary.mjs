#!/usr/bin/env node
/**
 * Supplementary repo harvester — fills the gap to 200k+ by searching
 * broader JS/TS ecosystem queries beyond the 10 core frameworks.
 *
 * Searches by: popular dependencies, project templates/starters,
 * language:TypeScript/JavaScript with various topics, and specific
 * tooling ecosystems that map to the 10 frameworks.
 *
 * Reuses the same manifest (datasets/repo-harvest/repos.json) and
 * dedup set, so no duplicates with the main harvester.
 *
 * Usage:
 *   GITHUB_TOKEN=ghp_xxx node scripts/repo-harvest/harvest-supplementary.mjs
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../..');
const OUT_DIR = resolve(REPO_ROOT, 'datasets/repo-harvest');
const MANIFEST_PATH = resolve(OUT_DIR, 'repos.json');
const PROGRESS_PATH = resolve(OUT_DIR, 'progress-supplementary.json');

mkdirSync(OUT_DIR, { recursive: true });

const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';
const RATE_DELAY = TOKEN ? 2200 : 6500;
const PER_PAGE = 100;
const MAX_PAGES = 10;
const TARGET = 200000;

const SUPPLEMENTARY_QUERIES = [
  // Template/starter repos (high signal for installable projects)
  { framework: 'react', queries: [
    'react template topic:template language:TypeScript',
    'react starter topic:starter language:TypeScript',
    'react boilerplate topic:boilerplate',
    'create-react-app in:name language:TypeScript',
    '"react-router" "react-dom" in:file filename:package.json',
  ]},
  { framework: 'nextjs', queries: [
    'nextjs template topic:template',
    'nextjs starter topic:starter',
    'next-auth in:file filename:package.json',
    '"@next/font" OR "@next/image" in:file filename:package.json',
    'vercel next topic:vercel',
  ]},
  { framework: 'vue', queries: [
    'vue template topic:template language:Vue',
    'vue starter language:Vue',
    'vuetify OR quasar OR element-plus in:file filename:package.json',
    '"pinia" OR "vuex" in:file filename:package.json',
  ]},
  { framework: 'nuxt', queries: [
    'nuxt template topic:template language:Vue',
    'nuxt starter language:Vue',
    'nuxt module topic:nuxt-module',
    '"@nuxtjs/tailwindcss" OR "@nuxt/content" in:file filename:package.json',
  ]},
  { framework: 'svelte', queries: [
    'svelte template topic:template language:Svelte',
    'svelte starter language:Svelte',
    'svelte component topic:svelte-component',
  ]},
  { framework: 'sveltekit', queries: [
    'sveltekit template topic:template language:Svelte',
    'sveltekit starter language:Svelte',
    '"@sveltejs/adapter" in:file filename:package.json',
  ]},
  { framework: 'astro', queries: [
    'astro template topic:template',
    'astro starter topic:starter',
    'astro theme topic:astro-theme',
    '"@astrojs/react" OR "@astrojs/vue" OR "@astrojs/svelte" in:file filename:package.json',
  ]},
  { framework: 'vite', queries: [
    'vite template topic:template',
    'vite starter topic:starter',
    'vite plugin topic:vite-plugin',
    '"vite-plugin" in:name language:TypeScript',
    '"vitest" in:file filename:package.json language:TypeScript',
  ]},
  { framework: 'remix', queries: [
    'remix template topic:template',
    'remix starter topic:starter',
    '"@remix-run/node" OR "@remix-run/serve" in:file filename:package.json',
    'remix-run in:name language:TypeScript',
  ]},
  { framework: 'qwik', queries: [
    'qwik template topic:template',
    'qwik starter',
    '"@builder.io/qwik-city" in:file filename:package.json',
  ]},
  // Cross-framework tooling (assign to closest framework)
  { framework: 'vite', queries: [
    'tailwindcss vite in:file filename:package.json',
    'prisma next OR prisma nuxt in:file filename:package.json',
    'trpc next OR trpc nuxt in:file filename:package.json',
  ]},
  // Broader JS/TS with framework indicators
  { framework: 'react', queries: [
    'fullstack react language:TypeScript stars:>1',
    'dashboard react language:TypeScript',
    'ecommerce react OR shop react language:TypeScript',
    'blog react OR cms react language:TypeScript',
    'saas react language:TypeScript',
  ]},
  { framework: 'nextjs', queries: [
    'fullstack nextjs language:TypeScript',
    'dashboard next language:TypeScript',
    'ecommerce next OR shop next language:TypeScript',
    'blog next OR cms next language:TypeScript',
    'saas next language:TypeScript',
  ]},
  { framework: 'vue', queries: [
    'fullstack vue language:Vue',
    'dashboard vue language:Vue',
    'admin vue language:Vue',
  ]},
];

const STAR_RANGES = ['0..5', '6..50', '51..500', '>500'];
const YEAR_RANGES = ['2020-01-01..2023-12-31', '2024-01-01..2026-12-31'];

let progress = {};
if (existsSync(PROGRESS_PATH)) {
  try { progress = JSON.parse(readFileSync(PROGRESS_PATH, 'utf8')); } catch {}
}

let allRepos = [];
if (existsSync(MANIFEST_PATH)) {
  try { allRepos = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')); } catch {}
}
const seenIds = new Set(allRepos.map(r => r.id));
console.log(`[supplement] starting with ${allRepos.length} existing repos, target=${TARGET}`);

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function searchGitHub(query, page = 1) {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=updated&per_page=${PER_PAGE}&page=${page}`;
  const headers = { 'Accept': 'application/vnd.github.v3+json', 'User-Agent': 'webcontainer-harvest/1.0' };
  if (TOKEN) headers['Authorization'] = `Bearer ${TOKEN}`;
  const resp = await fetch(url, { headers });
  if (resp.status === 403 || resp.status === 429) {
    const reset = resp.headers.get('x-ratelimit-reset');
    const waitMs = reset ? (parseInt(reset) * 1000 - Date.now() + 1000) : 60000;
    console.log(`[supplement] rate limited, waiting ${Math.ceil(waitMs / 1000)}s`);
    await sleep(Math.min(waitMs, 120000));
    return searchGitHub(query, page);
  }
  if (!resp.ok) return { total_count: 0, items: [] };
  return resp.json();
}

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

function save() {
  writeFileSync(MANIFEST_PATH, JSON.stringify(allRepos, null, 0));
  writeFileSync(PROGRESS_PATH, JSON.stringify(progress, null, 2));
}

let totalNew = 0;
for (const group of SUPPLEMENTARY_QUERIES) {
  if (allRepos.length >= TARGET) break;

  for (const baseQuery of group.queries) {
    if (allRepos.length >= TARGET) break;

    for (const stars of STAR_RANGES) {
      for (const created of YEAR_RANGES) {
        if (allRepos.length >= TARGET) break;

        const query = `${baseQuery} stars:${stars} created:${created}`;
        const key = `sup:${query}`;
        if (progress[key]?.done) continue;

        for (let page = (progress[key]?.pages || 0) + 1; page <= MAX_PAGES; page++) {
          await sleep(RATE_DELAY);
          const result = await searchGitHub(query, page);
          const items = result.items || [];
          if (items.length === 0) break;

          for (const item of items) {
            if (!seenIds.has(item.id) && !item.archived) {
              seenIds.add(item.id);
              allRepos.push(repoToEntry(item, group.framework));
              totalNew++;
            }
          }
          progress[key] = { pages: page, total: result.total_count };

          if (totalNew % 500 < PER_PAGE) {
            console.log(`[supplement] +${totalNew} new, ${allRepos.length} total`);
            save();
          }
          if (items.length < PER_PAGE) break;
        }
        progress[key] = { ...progress[key], done: true };
      }
    }
  }
}

save();
console.log(`\n[supplement] DONE: +${totalNew} new repos, ${allRepos.length} total`);
const byFw = {};
for (const r of allRepos) byFw[r.framework] = (byFw[r.framework] || 0) + 1;
for (const [fw, n] of Object.entries(byFw).sort((a, b) => b[1] - a[1])) console.log(`  ${fw}: ${n}`);

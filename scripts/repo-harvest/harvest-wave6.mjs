#!/usr/bin/env node
/**
 * Wave 6: More code search queries with alternative dependency strings
 * and finer size partitions to get past the 1000-result cap.
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const OUT_DIR = resolve(REPO_ROOT, 'datasets/repo-harvest');
const MANIFEST_PATH = resolve(OUT_DIR, 'repos.json');
const PROGRESS_PATH = resolve(OUT_DIR, 'progress-wave6.json');
mkdirSync(OUT_DIR, { recursive: true });

const TOKEN = process.env.GITHUB_TOKEN || '';
if (!TOKEN) { console.error('GITHUB_TOKEN required'); process.exit(1); }
const RATE_DELAY = 6500;
const PER_PAGE = 100;
const MAX_PAGES = 10;
const TARGET = 200000;

let progress = {};
if (existsSync(PROGRESS_PATH)) try { progress = JSON.parse(readFileSync(PROGRESS_PATH, 'utf8')); } catch {}
let allRepos = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
const seenIds = new Set(allRepos.map(r => r.id));
console.log(`[wave6] starting at ${allRepos.length} repos, target=${TARGET}`);

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function codeSearch(query, page = 1) {
  const url = `https://api.github.com/search/code?q=${encodeURIComponent(query)}&per_page=${PER_PAGE}&page=${page}`;
  const headers = { Accept: 'application/vnd.github.v3+json', 'User-Agent': 'wc-wave6/1', Authorization: `Bearer ${TOKEN}` };
  const resp = await fetch(url, { headers });
  if (resp.status === 403 || resp.status === 429) {
    const reset = resp.headers.get('x-ratelimit-reset');
    const waitMs = reset ? (parseInt(reset) * 1000 - Date.now() + 1000) : 60000;
    console.log(`[wave6] rate limited, waiting ${Math.ceil(waitMs/1000)}s`);
    await sleep(Math.min(waitMs, 120000));
    return codeSearch(query, page);
  }
  if (!resp.ok) return { total_count: 0, items: [] };
  return resp.json();
}

function toEntry(repo, fw) {
  return { id: repo.id, full_name: repo.full_name, url: repo.html_url, clone_url: repo.clone_url, framework: fw, stars: repo.stargazers_count, forks: repo.forks_count, size_kb: repo.size, language: repo.language, default_branch: repo.default_branch, created_at: repo.created_at, updated_at: repo.updated_at, archived: repo.archived, topics: repo.topics || [] };
}

function save() {
  writeFileSync(MANIFEST_PATH, JSON.stringify(allRepos, null, 0));
  writeFileSync(PROGRESS_PATH, JSON.stringify(progress, null, 2));
}

// Alternative dependency strings + finer size partitions
const QUERIES = [
  // React ecosystem — alternative dep strings
  { fw: 'react', q: '"react-scripts" filename:package.json' },
  { fw: 'react', q: '"@testing-library/react" filename:package.json' },
  { fw: 'react', q: '"react-router-dom" filename:package.json' },
  { fw: 'react', q: '"@reduxjs/toolkit" filename:package.json' },
  { fw: 'react', q: '"styled-components" "react" filename:package.json' },
  { fw: 'react', q: '"@emotion/react" filename:package.json' },
  { fw: 'react', q: '"@mui/material" filename:package.json' },
  { fw: 'react', q: '"@chakra-ui/react" filename:package.json' },
  { fw: 'react', q: '"react-query" filename:package.json' },
  { fw: 'react', q: '"@tanstack/react-query" filename:package.json' },
  { fw: 'react', q: '"react-hook-form" filename:package.json' },
  { fw: 'react', q: '"framer-motion" filename:package.json' },
  // Next.js ecosystem
  { fw: 'nextjs', q: '"next-auth" filename:package.json' },
  { fw: 'nextjs', q: '"@next/mdx" filename:package.json' },
  { fw: 'nextjs', q: '"next-i18next" filename:package.json' },
  { fw: 'nextjs', q: '"next-seo" filename:package.json' },
  { fw: 'nextjs', q: '"@t3-oss/env-nextjs" filename:package.json' },
  { fw: 'nextjs', q: '"next-themes" filename:package.json' },
  // Vue ecosystem
  { fw: 'vue', q: '"element-plus" filename:package.json' },
  { fw: 'vue', q: '"vuetify" filename:package.json' },
  { fw: 'vue', q: '"naive-ui" filename:package.json' },
  { fw: 'vue', q: '"vueuse" filename:package.json' },
  { fw: 'vue', q: '"ant-design-vue" filename:package.json' },
  { fw: 'vue', q: '"vue-i18n" filename:package.json' },
  { fw: 'vue', q: '"quasar" filename:package.json' },
  // Nuxt ecosystem
  { fw: 'nuxt', q: '"@nuxtjs/tailwindcss" filename:package.json' },
  { fw: 'nuxt', q: '"@nuxt/content" filename:package.json' },
  { fw: 'nuxt', q: '"@nuxtjs/i18n" filename:package.json' },
  { fw: 'nuxt', q: '"@pinia/nuxt" filename:package.json' },
  // Svelte
  { fw: 'svelte', q: '"svelte-preprocess" filename:package.json' },
  { fw: 'svelte', q: '"@sveltejs/adapter-auto" filename:package.json' },
  { fw: 'svelte', q: '"svelte-check" filename:package.json' },
  // Astro
  { fw: 'astro', q: '"@astrojs/tailwind" filename:package.json' },
  { fw: 'astro', q: '"@astrojs/react" filename:package.json' },
  { fw: 'astro', q: '"@astrojs/mdx" filename:package.json' },
  { fw: 'astro', q: '"@astrojs/sitemap" filename:package.json' },
  // Vite
  { fw: 'vite', q: '"@vitejs/plugin-react" filename:package.json' },
  { fw: 'vite', q: '"@vitejs/plugin-vue" filename:package.json' },
  { fw: 'vite', q: '"vite-plugin-pwa" filename:package.json' },
  { fw: 'vite', q: '"vite-tsconfig-paths" filename:package.json' },
  // Remix
  { fw: 'remix', q: '"@remix-run/serve" filename:package.json' },
  { fw: 'remix', q: '"@remix-run/dev" filename:package.json' },
  { fw: 'remix', q: '"@remix-run/cloudflare" filename:package.json' },
  // Qwik
  { fw: 'qwik', q: '"@builder.io/qwik-city" filename:package.json' },
  { fw: 'qwik', q: '"@qwik.dev/core" filename:package.json' },
];

const SIZES = ['0..500', '501..1500', '1501..5000', '5001..20000', '20001..100000'];

let totalNew = 0;
for (const { fw, q } of QUERIES) {
  if (allRepos.length >= TARGET) break;
  for (const size of SIZES) {
    if (allRepos.length >= TARGET) break;
    const query = `${q} size:${size}`;
    const key = `w6:${query}`;
    if (progress[key]?.done) continue;
    for (let page = (progress[key]?.pages||0)+1; page <= MAX_PAGES; page++) {
      await sleep(RATE_DELAY);
      const r = await codeSearch(query, page);
      if (!r.items?.length) break;
      for (const item of r.items) {
        const repo = item.repository;
        if (repo && !seenIds.has(repo.id) && !repo.archived && !repo.fork) {
          seenIds.add(repo.id);
          allRepos.push(toEntry(repo, fw));
          totalNew++;
        }
      }
      progress[key] = { pages: page };
      if (totalNew % 500 < PER_PAGE) { console.log(`[wave6] +${totalNew} new, ${allRepos.length} total (${fw})`); save(); }
      if (r.items.length < PER_PAGE) break;
    }
    progress[key] = { ...progress[key], done: true };
  }
}
save();
console.log(`[wave6] DONE: +${totalNew} new, ${allRepos.length} total`);
const byFw = {};
for (const r of allRepos) byFw[r.framework] = (byFw[r.framework] || 0) + 1;
for (const [fw, n] of Object.entries(byFw).sort((a, b) => b[1] - a[1])) console.log(`  ${fw}: ${n}`);

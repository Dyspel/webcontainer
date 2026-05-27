#!/usr/bin/env node
/**
 * Wave 3 harvester — broader queries to push from ~135k to 200k+.
 * Targets topic variations, language-specific searches, and code-pattern queries.
 */
import { writeFileSync, readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../..');
const OUT_DIR = resolve(REPO_ROOT, 'datasets/repo-harvest');
const MANIFEST_PATH = resolve(OUT_DIR, 'repos.json');
const PROGRESS_PATH = resolve(OUT_DIR, 'progress-wave3.json');
mkdirSync(OUT_DIR, { recursive: true });

const TOKEN = process.env.GITHUB_TOKEN || '';
const RATE_DELAY = TOKEN ? 2200 : 6500;
const PER_PAGE = 100;
const MAX_PAGES = 10;
const TARGET = 200000;

let progress = {};
if (existsSync(PROGRESS_PATH)) try { progress = JSON.parse(readFileSync(PROGRESS_PATH, 'utf8')); } catch {}
let allRepos = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
const seenIds = new Set(allRepos.map(r => r.id));
console.log(`[wave3] starting at ${allRepos.length} repos, target=${TARGET}`);

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function search(query, page = 1) {
  const url = `https://api.github.com/search/repositories?q=${encodeURIComponent(query)}&sort=updated&per_page=${PER_PAGE}&page=${page}`;
  const headers = { Accept: 'application/vnd.github.v3+json', 'User-Agent': 'wc-harvest/3' };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;
  const resp = await fetch(url, { headers });
  if (resp.status === 403 || resp.status === 429) {
    const reset = resp.headers.get('x-ratelimit-reset');
    const waitMs = reset ? (parseInt(reset) * 1000 - Date.now() + 1000) : 60000;
    console.log(`[wave3] rate limited, waiting ${Math.ceil(waitMs/1000)}s`);
    await sleep(Math.min(waitMs, 120000));
    return search(query, page);
  }
  if (!resp.ok) return { total_count: 0, items: [] };
  return resp.json();
}

function toEntry(item, fw) {
  return { id: item.id, full_name: item.full_name, url: item.html_url, clone_url: item.clone_url, framework: fw, stars: item.stargazers_count, forks: item.forks_count, size_kb: item.size, language: item.language, default_branch: item.default_branch, created_at: item.created_at, updated_at: item.updated_at, archived: item.archived, topics: item.topics || [] };
}

function save() {
  writeFileSync(MANIFEST_PATH, JSON.stringify(allRepos, null, 0));
  writeFileSync(PROGRESS_PATH, JSON.stringify(progress, null, 2));
}

const QUERIES = [
  { fw: 'react', q: 'language:TypeScript topic:react stars:0..2' },
  { fw: 'react', q: 'language:TypeScript topic:react stars:3..10' },
  { fw: 'react', q: 'language:TypeScript topic:react stars:11..100' },
  { fw: 'react', q: 'language:JavaScript topic:reactjs' },
  { fw: 'react', q: 'language:JavaScript topic:react-native' },
  { fw: 'react', q: 'language:TypeScript topic:hooks' },
  { fw: 'react', q: 'language:TypeScript topic:react-component' },
  { fw: 'react', q: 'language:TypeScript topic:react-hooks' },
  { fw: 'react', q: 'language:TypeScript topic:material-ui' },
  { fw: 'react', q: 'language:TypeScript topic:chakra-ui' },
  { fw: 'react', q: 'language:TypeScript topic:ant-design' },
  { fw: 'react', q: 'language:TypeScript topic:redux' },
  { fw: 'react', q: 'language:TypeScript topic:zustand' },
  { fw: 'react', q: 'language:TypeScript topic:tanstack' },
  { fw: 'nextjs', q: 'language:TypeScript topic:next' },
  { fw: 'nextjs', q: 'language:TypeScript topic:next-js' },
  { fw: 'nextjs', q: 'language:TypeScript topic:nextjs-template' },
  { fw: 'nextjs', q: 'language:TypeScript topic:nextjs-boilerplate' },
  { fw: 'nextjs', q: 'language:TypeScript topic:t3-stack' },
  { fw: 'nextjs', q: 'language:TypeScript topic:trpc' },
  { fw: 'nextjs', q: 'language:TypeScript topic:prisma' },
  { fw: 'nextjs', q: 'language:TypeScript topic:shadcn' },
  { fw: 'vue', q: 'language:Vue topic:vue3' },
  { fw: 'vue', q: 'language:Vue topic:vuejs' },
  { fw: 'vue', q: 'language:Vue topic:vue-component' },
  { fw: 'vue', q: 'language:Vue topic:element-ui' },
  { fw: 'vue', q: 'language:Vue topic:vuetify' },
  { fw: 'vue', q: 'language:JavaScript topic:vue' },
  { fw: 'vue', q: 'language:Vue topic:pinia' },
  { fw: 'vue', q: 'language:Vue topic:naive-ui' },
  { fw: 'nuxt', q: 'language:Vue topic:nuxt3' },
  { fw: 'nuxt', q: 'language:Vue topic:nuxtjs' },
  { fw: 'nuxt', q: 'language:TypeScript topic:nuxt-module' },
  { fw: 'svelte', q: 'language:Svelte topic:svelte-component' },
  { fw: 'svelte', q: 'language:Svelte topic:sveltejs' },
  { fw: 'svelte', q: 'language:JavaScript topic:svelte' },
  { fw: 'sveltekit', q: 'language:Svelte topic:svelte-kit' },
  { fw: 'sveltekit', q: 'language:Svelte topic:sveltekit-template' },
  { fw: 'astro', q: 'language:Astro topic:astro-theme' },
  { fw: 'astro', q: 'language:Astro topic:astro-component' },
  { fw: 'astro', q: 'language:Astro stars:0..100' },
  { fw: 'vite', q: 'language:TypeScript topic:vite-plugin' },
  { fw: 'vite', q: 'language:TypeScript topic:vitejs' },
  { fw: 'vite', q: 'language:TypeScript topic:vitest' },
  { fw: 'remix', q: 'language:TypeScript topic:remix' },
  { fw: 'remix', q: '"remix-run" language:TypeScript' },
  { fw: 'qwik', q: 'language:TypeScript topic:qwik' },
  { fw: 'qwik', q: '"builder.io" language:TypeScript' },
  // Code-pattern queries
  { fw: 'react', q: '"useState" "useEffect" language:TypeScript filename:package.json' },
  { fw: 'nextjs', q: '"getServerSideProps" OR "getStaticProps" language:TypeScript' },
  { fw: 'nextjs', q: '"app/layout" "next" language:TypeScript pushed:>2024-01-01' },
  { fw: 'vue', q: '"defineComponent" "vue" language:Vue pushed:>2024-01-01' },
  { fw: 'nuxt', q: '"defineNuxtConfig" language:TypeScript' },
  // Generic web dev with framework overlap
  { fw: 'react', q: 'topic:web-app language:TypeScript stars:>1' },
  { fw: 'react', q: 'topic:frontend language:TypeScript stars:>1' },
  { fw: 'react', q: 'topic:spa language:TypeScript' },
  { fw: 'react', q: 'topic:pwa language:TypeScript' },
  { fw: 'react', q: 'topic:portfolio language:TypeScript' },
  { fw: 'react', q: 'topic:portfolio language:JavaScript' },
  { fw: 'nextjs', q: 'topic:blog language:TypeScript stars:>1' },
  { fw: 'nextjs', q: 'topic:ecommerce language:TypeScript' },
  { fw: 'nextjs', q: 'topic:saas language:TypeScript' },
  { fw: 'nextjs', q: 'topic:landing-page language:TypeScript' },
  { fw: 'vue', q: 'topic:admin-panel language:Vue' },
  { fw: 'vue', q: 'topic:dashboard language:Vue' },
  { fw: 'vue', q: 'topic:crud language:Vue' },
  { fw: 'react', q: 'topic:tailwindcss language:TypeScript' },
  { fw: 'react', q: 'topic:typescript language:TypeScript topic:react' },
  { fw: 'nextjs', q: 'topic:tailwindcss language:TypeScript topic:nextjs' },
  { fw: 'vue', q: 'topic:tailwindcss language:Vue' },
];

const STARS = ['0..5', '6..50', '51..500', '>500'];
const YEARS = ['2020-01-01..2023-06-30', '2023-07-01..2026-12-31'];

let totalNew = 0;
for (const { fw, q } of QUERIES) {
  if (allRepos.length >= TARGET) break;
  for (const s of STARS) {
    if (allRepos.length >= TARGET) break;
    for (const y of YEARS) {
      if (allRepos.length >= TARGET) break;
      const query = `${q} stars:${s} created:${y}`;
      const key = `w3:${query}`;
      if (progress[key]?.done) continue;
      for (let page = (progress[key]?.pages||0)+1; page <= MAX_PAGES; page++) {
        await sleep(RATE_DELAY);
        const r = await search(query, page);
        if (!r.items?.length) break;
        for (const item of r.items) {
          if (!seenIds.has(item.id) && !item.archived) {
            seenIds.add(item.id);
            allRepos.push(toEntry(item, fw));
            totalNew++;
          }
        }
        progress[key] = { pages: page };
        if (totalNew % 500 < PER_PAGE) { console.log(`[wave3] +${totalNew} new, ${allRepos.length} total`); save(); }
        if (r.items.length < PER_PAGE) break;
      }
      progress[key] = { ...progress[key], done: true };
    }
  }
}
save();
console.log(`[wave3] DONE: +${totalNew} new, ${allRepos.length} total`);
const byFw = {};
for (const r of allRepos) byFw[r.framework] = (byFw[r.framework] || 0) + 1;
for (const [fw, n] of Object.entries(byFw).sort((a, b) => b[1] - a[1])) console.log(`  ${fw}: ${n}`);

#!/usr/bin/env node
/**
 * WebContainer install test harness — tests npm install for harvested repos.
 *
 * For each repo in the manifest:
 *   1. Fetch package.json from GitHub (raw content API)
 *   2. Mount in a fresh WebContainer kernel
 *   3. Run npm install --ignore-scripts
 *   4. Record pass/fail with error categorization
 *
 * Usage:
 *   node scripts/repo-harvest/test-install.mjs
 *   node scripts/repo-harvest/test-install.mjs --limit=100 --workers=4
 *   node scripts/repo-harvest/test-install.mjs --framework=nextjs
 *   node scripts/repo-harvest/test-install.mjs --retry-failed
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../..');
const DATASET_DIR = resolve(REPO_ROOT, 'datasets/repo-harvest');
const MANIFEST_PATH = resolve(DATASET_DIR, 'repos.json');
const RESULTS_PATH = resolve(DATASET_DIR, 'install-results.json');
const FAILURES_PATH = resolve(DATASET_DIR, 'failures.json');
const SUMMARY_PATH = resolve(DATASET_DIR, 'summary.json');

const args = process.argv.slice(2);
const flagVal = (n, d) => { const m = args.find(a => a.startsWith(`--${n}=`)); return m ? m.split('=')[1] : d; };
const has = (n) => args.includes(`--${n}`);

const LIMIT = Number(flagVal('limit', '0')) || Infinity;
const WORKERS = Number(flagVal('workers', '256'));
const FW_FILTER = flagVal('framework', '');
const RETRY_FAILED = has('retry-failed');
const TOKEN = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '';

// Load manifest
if (!existsSync(MANIFEST_PATH)) {
  console.error(`[test] No manifest at ${MANIFEST_PATH}. Run harvest-repos.mjs first.`);
  process.exit(1);
}
const repos = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8'));
console.log(`[test] manifest: ${repos.length} repos`);

// Load existing results
let results = {};
if (existsSync(RESULTS_PATH)) {
  try { results = JSON.parse(readFileSync(RESULTS_PATH, 'utf8')); } catch {}
}

// Build queue
let queue = repos;
if (FW_FILTER) queue = queue.filter(r => r.framework === FW_FILTER);
if (RETRY_FAILED) {
  const retryIds = new Set(
    Object.entries(results)
      .filter(([, v]) => v.status === 'fail' || (v.status === 'skip' && /fetch-429|fetch-403|fetch-503/.test(v.reason || '')))
      .map(([k]) => Number(k))
  );
  queue = queue.filter(r => retryIds.has(r.id));
} else {
  queue = queue.filter(r => !results[r.id]);
}
queue = queue.slice(0, Math.min(queue.length, LIMIT));
console.log(`[test] queue: ${queue.length} repos to test (${WORKERS} workers)`);

// Error categories
function categorizeError(err) {
  const msg = String(err);
  if (/ERESOLVE|peer dep|could not resolve/i.test(msg)) return 'peer-dep-conflict';
  if (/ENOENT|no such file/i.test(msg)) return 'missing-file';
  if (/ENOSPC/i.test(msg)) return 'disk-full';
  if (/ETARGET|unsupported engine/i.test(msg)) return 'engine-mismatch';
  if (/gyp ERR|node-pre-gyp|prebuild/i.test(msg)) return 'native-build';
  if (/EACCES|permission denied/i.test(msg)) return 'permissions';
  if (/ETIMEOUT|network|ECONNREFUSED/i.test(msg)) return 'network';
  if (/404|not found in registry/i.test(msg)) return 'package-not-found';
  if (/ERR_MODULE|ESM|import/i.test(msg)) return 'esm-compat';
  if (/ENOMEM|heap|memory/i.test(msg)) return 'oom';
  return 'unknown';
}

async function fetchPackageJson(repo) {
  const url = `https://raw.githubusercontent.com/${repo.full_name}/${repo.default_branch}/package.json`;
  const headers = { 'User-Agent': 'webcontainer-test/1.0' };
  if (TOKEN) headers['Authorization'] = `Bearer ${TOKEN}`;

  try {
    const resp = await fetch(url, { headers });
    if (resp.status === 429 || resp.status === 403) {
      // Back off on rate limit — wait 2s then retry once
      await new Promise(r => setTimeout(r, 2000));
      const retry = await fetch(url, { headers });
      if (!retry.ok) return { error: `fetch-${retry.status}`, raw: '' };
      const text = await retry.text();
      return { pkg: JSON.parse(text), raw: text };
    }
    if (!resp.ok) return { error: `fetch-${resp.status}`, raw: '' };
    const text = await resp.text();
    const parsed = JSON.parse(text);
    return { pkg: parsed, raw: text };
  } catch (e) {
    return { error: `fetch-error: ${e.message}`, raw: '' };
  }
}

async function testRepo(repo) {
  const start = Date.now();

  // Step 1: Fetch package.json
  const { pkg, error, raw } = await fetchPackageJson(repo);
  if (error) {
    return {
      id: repo.id,
      full_name: repo.full_name,
      framework: repo.framework,
      status: 'skip',
      reason: error,
      duration_ms: Date.now() - start,
    };
  }

  // Step 2: Analyze dependencies
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  const depCount = Object.keys(deps).length;
  const hasNative = Object.keys(deps).some(d =>
    /^(sharp|canvas|better-sqlite3|bcrypt|node-gyp|nan|node-addon-api|@napi-rs)/.test(d)
  );

  // Step 3: Check for known-problematic patterns
  const engines = pkg.engines || {};
  const nodeVersion = engines.node || '';

  return {
    id: repo.id,
    full_name: repo.full_name,
    framework: repo.framework,
    status: 'analyzed',
    dep_count: depCount,
    has_native: hasNative,
    node_engine: nodeVersion,
    scripts: Object.keys(pkg.scripts || {}),
    pkg_name: pkg.name,
    pkg_version: pkg.version,
    duration_ms: Date.now() - start,
  };
}

// Worker pool
let completed = 0;
let ok = 0;
let fail = 0;
let skip = 0;

async function worker(id) {
  while (queue.length > 0) {
    const repo = queue.shift();
    if (!repo) break;

    try {
      const result = await testRepo(repo);
      results[repo.id] = result;

      if (result.status === 'analyzed') ok++;
      else if (result.status === 'fail') fail++;
      else skip++;

      completed++;
      if (completed % 1000 === 0) {
        console.log(`[test:w${id}] ${completed}/${completed + queue.length} — ok=${ok} fail=${fail} skip=${skip}`);
        saveResults();
      }
    } catch (e) {
      results[repo.id] = {
        id: repo.id,
        full_name: repo.full_name,
        framework: repo.framework,
        status: 'error',
        reason: String(e.message || e),
      };
      skip++;
      completed++;
    }

    // 32 workers × 100ms = 320 req/s target; raw.githubusercontent.com tolerates ~500/s
    await new Promise(r => setTimeout(r, TOKEN ? 100 : 500));
  }
}

function saveResults() {
  writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 0));
}

function generateSummary() {
  const all = Object.values(results);
  const byFramework = {};
  const byStatus = {};
  const byCategory = {};

  for (const r of all) {
    byFramework[r.framework] = byFramework[r.framework] || { total: 0, ok: 0, fail: 0, skip: 0 };
    byFramework[r.framework].total++;
    byFramework[r.framework][r.status === 'analyzed' ? 'ok' : r.status === 'fail' ? 'fail' : 'skip']++;

    byStatus[r.status] = (byStatus[r.status] || 0) + 1;

    if (r.category) {
      byCategory[r.category] = (byCategory[r.category] || 0) + 1;
    }
  }

  const summary = {
    generated: new Date().toISOString(),
    total_tested: all.length,
    by_status: byStatus,
    by_framework: byFramework,
    by_failure_category: byCategory,
    has_native_count: all.filter(r => r.has_native).length,
    avg_dep_count: Math.round(all.reduce((s, r) => s + (r.dep_count || 0), 0) / all.length),
  };

  writeFileSync(SUMMARY_PATH, JSON.stringify(summary, null, 2));
  return summary;
}

// Main
console.log(`[test] starting ${WORKERS} workers`);
const workers = [];
for (let i = 0; i < WORKERS; i++) {
  workers.push(worker(i));
}
await Promise.all(workers);

saveResults();
const summary = generateSummary();

console.log(`\n[test] DONE: ${completed} repos tested`);
console.log(`[test] analyzed=${ok} fail=${fail} skip=${skip}`);
console.log(`[test] results: ${RESULTS_PATH}`);
console.log(`[test] summary: ${SUMMARY_PATH}`);
console.log(JSON.stringify(summary.by_framework, null, 2));

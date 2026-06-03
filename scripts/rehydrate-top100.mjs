#!/usr/bin/env node
/**
 * Rebuild the top100-fixtures corpus on NVMe by `pnpm install`ing each
 * manifest entry into a fresh directory. Avoids the multi-hour HDD-read
 * cost of copying the original /mnt/data/top100-fixtures (~3 million
 * tiny files = ~56 hours of HDD seeks).
 *
 * pnpm flags:
 *   --node-linker=hoisted  flat node_modules layout (npm-compatible,
 *                          what our VFS resolver + mega-matrix expect)
 *   --ignore-scripts       skip postinstall (we only need the static
 *                          require() shape, not runtime hooks)
 *   --prefer-offline       reuse pnpm store entries when possible
 *   --reporter=silent      no per-install spam (we print our own progress)
 *
 * Resumable: skips slugs that already have node_modules/<pkg>/package.json.
 *
 * Usage:
 *   node scripts/rehydrate-top100.mjs                       # full run, 32 workers
 *   node scripts/rehydrate-top100.mjs --workers=64          # tune parallelism
 *   node scripts/rehydrate-top100.mjs --dest=/data5/foo     # custom dest
 *   node scripts/rehydrate-top100.mjs --limit=100           # smoke test
 *   node scripts/rehydrate-top100.mjs --retry-failed        # only retry .failed.json entries
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const REPO = resolve(dirname(__filename), '..');

const args = process.argv.slice(2);
const flagVal = (n, d) => { const m = args.find((a) => a.startsWith(`--${n}=`)); return m ? m.slice(n.length + 3) : d; };
const has = (n) => args.includes(`--${n}`);

const MANIFEST = resolve(REPO, flagVal('manifest', 'packages/webcontainer/tests/fixtures/npm-manifest.json'));
const DEST = flagVal('dest', '/data5/top100-fixtures-fresh');
const WORKERS = Number(flagVal('workers', '32'));
const LIMIT = Number(flagVal('limit', '0')) || Infinity;
const RETRY_FAILED = has('retry-failed');
const FAILED_LOG = resolve(REPO, '/tmp/rehydrate-failed.json');
const PROGRESS_LOG = resolve(REPO, '/tmp/rehydrate-progress.txt');

const entries = JSON.parse(readFileSync(MANIFEST, 'utf8'));
console.log(`[rehydrate] manifest=${entries.length} entries · dest=${DEST} · workers=${WORKERS}`);
mkdirSync(DEST, { recursive: true });

// Resume-safe: a fixture is "done" iff its node_modules/<pkg>/package.json
// exists. Anything else (missing dir, partial install) gets retried.
function isDone(entry) {
  const probe = `${DEST}/${entry.slug}/node_modules/${entry.pkg}/package.json`;
  try { return statSync(probe).isFile(); } catch { return false; }
}

let queue = entries.slice(0, Math.min(entries.length, LIMIT));
if (RETRY_FAILED && existsSync(FAILED_LOG)) {
  const failed = new Set(JSON.parse(readFileSync(FAILED_LOG, 'utf8')).map((e) => e.slug));
  queue = queue.filter((e) => failed.has(e.slug));
  console.log(`[rehydrate] --retry-failed: ${queue.length} previously-failed entries`);
}

let done = 0, failed = 0, skipped = 0;
const failedEntries = [];
const startTime = Date.now();

function fmtElapsed() {
  const s = (Date.now() - startTime) / 1000;
  if (s < 60) return `${s.toFixed(0)}s`;
  if (s < 3600) return `${(s / 60).toFixed(1)}m`;
  return `${(s / 3600).toFixed(2)}h`;
}

function progress() {
  const total = queue.length;
  const finished = done + failed + skipped;
  const pct = ((finished / total) * 100).toFixed(1);
  const rate = finished / ((Date.now() - startTime) / 1000);
  const eta = rate > 0 ? ((total - finished) / rate / 60).toFixed(1) + 'm' : '?';
  process.stdout.write(`\r[rehydrate] ${finished}/${total} (${pct}%) · ${done} ok · ${failed} fail · ${skipped} skip · ${rate.toFixed(1)}/s · ETA ${eta}    `);
}

function runPnpm(dir) {
  return new Promise((res) => {
    const child = spawn(
      'pnpm',
      // --prefer-offline removed: it caused 100% failures at rank >9k
      // because those packages aren't in the pnpm store yet. Fresh fetch
      // costs registry roundtrip but actually completes. --network-concurrency
      // caps in-flight requests so 16+ workers don't trigger npm rate-limits.
      ['install', '--node-linker=hoisted', '--ignore-scripts', '--reporter=silent', '--no-frozen-lockfile', '--shamefully-hoist', '--no-strict-peer-dependencies', '--network-concurrency=4'],
      { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (b) => { stderr += b.toString(); });
    const killer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, 300_000);
    child.on('exit', (code) => { clearTimeout(killer); res({ code, stderr }); });
  });
}

function readPeerDeps(dir, pkg) {
  // After first install, the package's manifest is on disk. Read its
  // peerDependencies — including optional peers, which pnpm's
  // auto-install-peers skips by default but real-world consumers
  // routinely have installed because they're listed in their own
  // package.json. Without these, the mega-matrix probe trips on
  // "Cannot find module 'ajv'" / 'lodash' / 'react' etc.
  try {
    const manifest = JSON.parse(readFileSync(`${dir}/node_modules/${pkg}/package.json`, 'utf8'));
    const peers = manifest.peerDependencies || {};
    const peerMeta = manifest.peerDependenciesMeta || {};
    // Keep ALL peers (optional or not) — they're what the package
    // expects to be importable at runtime. Drop only @types/* since
    // those are pure dev artifacts.
    const extras = Object.keys(peers).filter((p) => !p.startsWith('@types/'));
    // Vite/Rollup/SWC ship platform-specific native parser binaries
    // as arch-suffixed optionalDependencies (e.g.,
    //   @rollup/rollup-linux-x64-gnu
    //   @swc/core-linux-x64-gnu
    //   @esbuild/linux-x64
    // ). pnpm with --ignore-scripts skips the postinstall hooks that
    // pick the right arch, and these aren't peer deps so the regular
    // peer pass misses them too. Mega-matrix on @vitejs/plugin-react
    // surfaced "Cannot find native binding" errors as a result.
    // Walk optionalDependencies and add the linux-x64-gnu entries
    // matching the host triple. Other arches fall through silently.
    const opt = manifest.optionalDependencies || {};
    const archSuffixes = ['linux-x64-gnu', 'linux-x64', 'linux-x64-musl'];
    for (const key of Object.keys(opt)) {
      if (archSuffixes.some((s) => key.endsWith(s))) extras.push(key);
    }
    return extras;
  } catch { return []; }
}

async function installOne(entry) {
  if (isDone(entry)) { skipped++; progress(); return; }
  const dir = `${DEST}/${entry.slug}`;
  mkdirSync(dir, { recursive: true });
  // Pass 1: install just the package itself
  writeFileSync(
    `${dir}/package.json`,
    JSON.stringify({
      name: entry.slug,
      version: '1.0.0',
      private: true,
      dependencies: { [entry.pkg]: '*' },
    }, null, 2),
  );
  const t0 = Date.now();
  const r1 = await runPnpm(dir);
  if (r1.code === 0 && isDone(entry)) {
    // Pass 2: if the package declares any peers, add them as regular
    // deps and re-install. Skips when the package has no peers, so the
    // common case takes one install. The added second pass is mostly
    // cache hits because the first install already populated the pnpm
    // store with shared deps.
    const peers = readPeerDeps(dir, entry.pkg);
    if (peers.length > 0) {
      const newDeps = { [entry.pkg]: '*' };
      for (const peer of peers) newDeps[peer] = '*';
      writeFileSync(
        `${dir}/package.json`,
        JSON.stringify({ name: entry.slug, version: '1.0.0', private: true, dependencies: newDeps }, null, 2),
      );
      await runPnpm(dir); // best-effort; don't fail entry on peer install failure
    }
  }
  const dt = Date.now() - t0;
  if (r1.code === 0 && isDone(entry)) {
    done++;
  } else {
    failed++;
    failedEntries.push({ ...entry, exitCode: r1.code, dtMs: dt, stderr: r1.stderr.slice(0, 400) });
  }
  progress();
}

(async () => {
  const cursor = { i: 0 };
  async function worker() {
    while (cursor.i < queue.length) {
      const entry = queue[cursor.i++];
      await installOne(entry);
    }
  }
  await Promise.all(Array.from({ length: WORKERS }, worker));

  process.stdout.write('\n');
  console.log(`[rehydrate] done in ${fmtElapsed()} · ${done} ok · ${failed} fail · ${skipped} skip`);
  if (failedEntries.length > 0) {
    writeFileSync(FAILED_LOG, JSON.stringify(failedEntries, null, 2));
    console.log(`[rehydrate] failures logged to ${FAILED_LOG}`);
    console.log(`[rehydrate] retry with: node scripts/rehydrate-top100.mjs --retry-failed`);
  }
  writeFileSync(PROGRESS_LOG, `${done}/${failed}/${skipped} in ${fmtElapsed()}\n`);
})().catch((e) => { console.error(e); process.exit(1); });

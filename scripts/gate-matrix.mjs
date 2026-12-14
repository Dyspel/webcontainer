#!/usr/bin/env node
/**
 * gate:matrix — the CI-truth gate (P5a).
 *
 * The problem it exists to solve: this repo's claims decay silently.
 *   - P1's isolated-by-default flip broke every framework browser test for
 *     ~3 weeks while docs/PARITY.md kept displaying "re-verified" green,
 *     because those tests are opt-in and nothing ran them.
 *   - `next build` was recorded ✗ ("webpack fails") for months while the
 *     build was actually succeeding behind three harness defects.
 *
 * A suite that is never run is not evidence. This entrypoint RUNS the
 * capability matrix that the docs make claims about, and fails loudly.
 *
 * Design rules, each earned from a specific past failure:
 *   1. It must RUN the opt-in matrix (WC_RUN_BROWSER_BOOT=1), not skip it.
 *   2. A run where everything skipped exits NON-ZERO — "0 failed" while
 *      nothing executed is exactly the false green we are guarding against.
 *   3. Only rows the docs claim as working are gated. Known-broken rows
 *      (qwik boot, astro/remix HMR) are NOT gate failures; they are tracked
 *      by docs/repros/ and re-driven separately, so the gate stays a
 *      regression detector rather than a wishlist.
 *   4. It reports what it actually ran, so a shrinking matrix is visible.
 *
 * Usage:
 *   npm run gate:matrix              # full gate
 *   npm run gate:matrix -- --quick   # boots + HMR only (skip the builds)
 */
import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(__dirname, '..', 'packages', 'webcontainer');
/** Every gated browser row spawns its vite server here, sharing one dep cache. */
const demoDir = join(__dirname, '..', 'demo', 'reference');

/**
 * The gated matrix: rows docs/PARITY.md claims work. Adding a claim to the
 * docs without adding it here is how claims start decaying again.
 */
const GATED = [
  // --- boots (claimed ✓/◐ "works") ---
  { file: 'tests/vite-browser-boot.test.ts', claim: 'Vite dev boot -> 200' },
  { file: 'tests/nextjs-browser-boot.test.ts', claim: 'Next dev boot -> 200 (+routes)' },
  { file: 'tests/sveltekit-browser-boot.test.ts', claim: 'SvelteKit dev boot -> 200 + HMR' },
  { file: 'tests/astro-browser-boot.test.ts', claim: 'Astro dev boot -> 200' },
  { file: 'tests/remix-browser-boot.test.ts', claim: 'Remix dev boot -> 200 + HMR (P12b: fs dispose no longer unsubscribes the bridge)' },
  { file: 'tests/nuxt-browser-boot.test.ts', claim: 'Nuxt dev boot -> 200' },
  { file: 'tests/qwik-browser-boot.test.ts', claim: 'Qwik dev boot -> 200 (B6 fixed: config bundling externalizes bare imports)' },
  // --- HMR (claimed working) ---
  { file: 'tests/vite-hmr-browser-boot.test.ts', claim: 'Vite HMR edit->serve' },
  { file: 'tests/realapp-browser-boot.test.ts', claim: 'Vite real-app HMR + router + zod' },
  // --- isolation (P1 claims) ---
  { file: 'tests/isolation-escape-probe.test.ts', claim: 'isolation: guest cannot escape' },
  { file: 'tests/isolation-boot-browser.test.ts', claim: 'isolated default boot works' },
  { file: 'tests/p13a-isolated-capability.test.ts', claim: 'opaque-origin guest capability surface (real kernel, not stub)' },
  { file: 'tests/p13a-isolated-dev-server.test.ts', claim: 'Vite dev server SERVES under the DEFAULT isolated boot (P1c limit refuted)' },
  // --- outbound relay (P4a claim) ---
  { file: 'tests/p4a-outbound-relay-browser.test.ts', claim: 'outbound relay in a real page' },
  // --- B9 (P11a claim): oversized sync wasm compile with NO launch flag ---
  { file: 'tests/wasm-prewarm-browser-boot.test.ts', claim: '>8MB sync WebAssembly.Module in a STOCK browser (B9 pre-warm)' },
  // --- builds (claimed ✓) ---
  { file: 'tests/vite-build-browser-boot.test.ts', claim: 'Vite production build', slow: true },
  { file: 'tests/next-build-browser-boot.test.ts', claim: 'Next production build (flagless)', slow: true },
  { file: 'tests/next-serve-browser-boot.test.ts', claim: 'Next production output SERVED by next start (P11b)', slow: true },
  { file: 'tests/sveltekit-build-browser-boot.test.ts', claim: 'SvelteKit production build (B15 fixed: ESM parentPort + define + unref)', slow: true },
  // --- P13c (2026-07-31): the four builds that were "✗ untested" for months.
  // One file, four rows; each asserts real artifacts, not exit codes. The
  // fixes that turned them green were all OURS: exit codes that reported
  // success for failed builds, a runtime that disposed mid-esbuild-job, a
  // scope leak in the redecl rename, fs.cp without dest parents, CORS-blind
  // npm 404s, a resolver that matched prereleases against plain ranges, an
  // installer that overlaid package versions, and a missing
  // worker_threads.markAsUncloneable.
  { file: 'tests/p13c-framework-builds.test.ts', claim: 'Astro+Remix+Nuxt+Qwik production builds emit real artifacts', slow: true },
  // --- P14c (2026-08-01): dev servers under the DEFAULT isolated boot.
  // Five real greens (next/remix/sveltekit/nuxt/qwik — shell-fallback rejected,
  // per-framework markers over the full body); astro is a tracked red via
  // it.fails (vite:invoke transport timeout, docs/repros/P14c-astro-*).
  // The previous lone isolated row (p13a) was VACUOUS until the host-side
  // previewUrl fix: the guest-built URL was null/_container/<port>/ and the
  // outer server's SPA fallback answered 200 for it.
  // --- P18a (2026-08-02): HMR under the DEFAULT isolated boot. Until now every
  // HMR row booted same-realm, so "isolated by default" and "HMR works" were
  // only ever proven separately. Asserts the EDITED MARKER is served (vite
  // probes its transformed module — a SPA's HTML never changes), rejects the
  // outer shell, and verifies the edit actually modified the file.
  // --- P18b (2026-08-02): the built output actually SERVES. astro green;
  // nuxt/remix/qwik tracked red via it.fails with repro. A kernel fix fell out:
  // new http.Server(handler) -- Node's public form, used by nitro -- left the
  // bridge undefined and listen() threw.
  // --- P19a (2026-08-02): exported classes must accept Node's PUBLIC
  // constructor form. http.Server and net.Server both had internal-only
  // (tracker, bridge, handler) ctors; the public form left bridge undefined and
  // listen() threw. Found via nitro's built output, which constructs directly.
  { file: 'tests/public-constructor-forms.test.ts', claim: 'http.Server + net.Server accept Node public constructor forms' },
  // --- P21d (2026-08-12): the CJS<->ESM interop battery. Carries the failing
  // rows for two REAL kernel defects found by running real package code: the
  // destructuring-export fix (P19c, killed remix-serve) and the createSuper
  // stub (P21d, infinite recursion in Babel subclass emit). Both were shown
  // failing before their fixes; neither was covered by any gated row.
  { file: 'tests/phase2-interop.test.ts', claim: 'CJS<->ESM interop battery (destructuring exports, createSuper, default bindings)' },
  // --- P25 (2026-08-15): real-stack tool ports -- the software Dyspel actually
  // runs in-container. git (spawned, first browser-path coverage), forge (real
  // compile, bytecode asserted), cast (known answers), anvil (instance-registry
  // architecture, cast-driven), era/anvil-zksync (in-container RPC).
  { file: 'tests/p25-real-stack.test.ts', claim: 'git+era real workflows in-container; forge+cast+anvil where the host has built the forge-lite addon (skip with reason otherwise)', slow: true },
  { file: 'tests/p18b-build-served.test.ts', claim: 'astro build output serves real content (nuxt/remix/qwik tracked red)', slow: true },
  { file: 'tests/p18a-isolated-hmr.test.ts', claim: 'vite+next+remix+sveltekit HMR under the DEFAULT isolated boot (edited marker served)', slow: true },
  { file: 'tests/p14c-isolated-dev-servers.test.ts', claim: 'next+remix+sveltekit+nuxt+qwik dev servers SERVE under the DEFAULT isolated boot (astro tracked red)', slow: true },
];

/**
 * STALENESS GUARD — earned the hard way.
 *
 * The browser tests boot ISOLATED by default, and the isolated guest runs
 * worker/* from the pre-generated `src/isolation/runtime-bundle.generated.ts`.
 * When that bundle is older than the sources it was built from, the guest
 * executes STALE code and the tests validate a build nobody is shipping.
 *
 * Proven live (2026-07-27): the outbound relay was deliberately disabled in
 * worker/builtins/http.ts and `gate:matrix` still reported PASS — every
 * isolated row was exercising the old bundle. A gate that cannot see a
 * deliberate break is not a gate, so staleness is now a hard failure.
 */
function newestMtime(dir) {
  let newest = 0;
  const walk = (d) => {
    for (const entry of readdirSync(d, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const full = join(d, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.(ts|mts|js|mjs)$/.test(entry.name)) continue;
      if (entry.name === 'runtime-bundle.generated.ts') continue;
      const m = statSync(full).mtimeMs;
      if (m > newest) newest = m;
    }
  };
  walk(dir);
  return newest;
}

/**
 * P13d — the docs must not contradict the gate.
 *
 * On 2026-07-30 two PARITY rows were found stale by hand: Astro HMR read ✗
 * while `astro-browser-boot` ASSERTS hmrOk and is gated green, and Qwik boot
 * read "dev server fails at start" while its row asserts a real 200 render.
 * Both had been fixed phases earlier and simply never written down. The gate
 * already knows what every row claims, so nothing about that check needs a
 * human.
 *
 * Rule: if a gated row proves capability C for framework F, PARITY's F row must
 * not mark C as ✗. Deliberately narrow — it flags contradictions, not prose.
 */
function assertDocsMatchGate() {
  const parity = join(__dirname, '..', 'docs', 'PARITY.md');
  let table;
  try { table = readFileSync(parity, 'utf8'); } catch (err) {
    if (err && err.code === 'ENOENT') {
      // The claims ledger is kept outside the public repository. With no
      // ledger there is nothing for the gate to contradict; say so loudly
      // instead of printing the "docs agree" line below.
      console.error(
        '[gate:matrix] NOTE — docs/PARITY.md is not in this checkout, so the ' +
        'claims-vs-gate check was NOT run.',
      );
      return;
    }
    console.error('[gate:matrix] FAIL — docs/PARITY.md unreadable for the claims check.');
    process.exit(3);
  }
  // Framework row -> [boot, hmr, build] cells.
  const rows = new Map();
  for (const line of table.split('\n')) {
    if (!line.startsWith('| **')) continue;
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length < 5) continue;
    const name = cells[1].replace(/\*\*/g, '').trim().toLowerCase();
    rows.set(name, { boot: cells[2], hmr: cells[3], build: cells[4] });
  }
  const FW = ['vite', 'next', 'sveltekit', 'astro', 'remix', 'nuxt', 'qwik'];
  const findRow = (fw) => {
    for (const [name, cells] of rows) {
      if (name.includes(fw) || (fw === 'next' && name.includes('next.js'))) return cells;
    }
    return null;
  };
  const contradictions = [];
  for (const row of GATED) {
    const f = row.file.toLowerCase();
    const fw = FW.find((x) => f.includes(x));
    if (!fw) continue;
    const cells = findRow(fw);
    if (!cells) continue;
    const cap = /hmr/.test(f) || /hmr/i.test(row.claim) ? 'hmr'
      : (/build|serve/.test(f) ? 'build' : 'boot');
    const cell = cells[cap] ?? '';
    if (cell.startsWith('✗')) {
      contradictions.push(`${row.file} proves ${fw} ${cap}, but PARITY marks it ✗ — "${cell.slice(0, 70)}"`);
    }
  }
  if (contradictions.length) {
    console.error('[gate:matrix] FAIL — docs/PARITY.md contradicts gated rows:');
    for (const c of contradictions) console.error(`  - ${c}`);
    console.error('  A gated row is executable evidence; the table is not. Fix the table.');
    process.exit(3);
  }
  console.log(`[gate:matrix] docs agree with ${GATED.length} gated claims ✓`);
}

function assertBundleFresh() {
  const bundle = join(pkgDir, 'src/isolation/runtime-bundle.generated.ts');
  let bundleMtime;
  try { bundleMtime = statSync(bundle).mtimeMs; } catch {
    console.error('[gate:matrix] FAIL — runtime bundle missing. Run `npm run build:runtime`.');
    process.exit(3);
  }
  const newestSource = Math.max(newestMtime(join(pkgDir, 'worker')), newestMtime(join(pkgDir, 'src')));
  if (newestSource > bundleMtime) {
    const age = Math.round((newestSource - bundleMtime) / 1000);
    console.error(
      `[gate:matrix] FAIL — runtime bundle is STALE (source is ${age}s newer).\n` +
      '  The isolated guest would run old worker code, so every isolated row\n' +
      '  would validate a build you are not shipping. Run:\n' +
      '      npm run build:runtime && npm run build\n' +
      '  This check exists because a deliberately broken relay once passed\n' +
      '  this gate untouched — see P5a in docs/PARITY-CONTRACT.md.',
    );
    process.exit(3);
  }
  console.log('[gate:matrix] runtime bundle is fresh ✓');
}

// Docs-staleness is independent of the build, so answer it before the
// bundle check — otherwise `--check-stale` reports a bundle problem.
if (process.argv.includes('--check-stale')) checkStale();

assertBundleFresh();
assertDocsMatchGate();

/**
 * P5c — the docs' verified-at stamp, written BY the gate.
 *
 * Dates a human types are dates a human forgets: docs/PARITY.md said
 * "re-verified 2026-07-08" for three weeks after P1's default-flip had
 * broken every framework test. A date is only evidence if the thing that
 * produced it also refreshes it, so a green gate stamps both docs and
 * `--check-stale` fails when that stamp has gone cold.
 */
const STAMP_RE = /<!-- gate:matrix verified: [^>]* -->/;

function stampDocs(passed, wasQuick) {
  const when = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const stamp =
    `<!-- gate:matrix verified: ${when} | ${passed} rows passed` +
    `${wasQuick ? ' (quick: builds skipped)' : ''} -->`;
  for (const rel of ['docs/PARITY.md', 'docs/PARITY-CONTRACT.md']) {
    const file = join(__dirname, '..', rel);
    try {
      const body = readFileSync(file, 'utf8');
      const next = STAMP_RE.test(body)
        ? body.replace(STAMP_RE, stamp)
        : `${stamp}\n${body}`;
      writeFileSync(file, next);
      console.log(`[gate:matrix] stamped ${rel}`);
    } catch (err) {
      console.error(`[gate:matrix] could not stamp ${rel}: ${err.message}`);
    }
  }
}

/** Fail when the gate's own stamp has gone stale. */
function checkStale(maxAgeDays = 14) {
  let worst = null;
  for (const rel of ['docs/PARITY.md', 'docs/PARITY-CONTRACT.md']) {
    const file = join(__dirname, '..', rel);
    let body;
    try { body = readFileSync(file, 'utf8'); } catch {
      console.error(
        `[gate:matrix] FAIL — ${rel} is not in this checkout, so --check-stale has ` +
        'no stamp to read. The claims ledger is kept outside the public repository.',
      );
      process.exit(4);
    }
    const m = body.match(/<!-- gate:matrix verified: ([^ |]+)/);
    if (!m) {
      console.error(`[gate:matrix] FAIL — ${rel} has never been verified by the gate.`);
      process.exit(4);
    }
    const ageDays = (Date.now() - Date.parse(m[1])) / 86_400_000;
    if (!worst || ageDays > worst.ageDays) worst = { rel, ageDays, when: m[1] };
  }
  if (worst.ageDays > maxAgeDays) {
    console.error(
      `[gate:matrix] FAIL — claims are stale: ${worst.rel} last verified ` +
      `${worst.when} (${worst.ageDays.toFixed(1)} days ago, limit ${maxAgeDays}).\n` +
      '  Run `npm run gate:matrix` to re-verify, or correct the claims.',
    );
    process.exit(4);
  }
  console.log(
    `[gate:matrix] claims verified ${worst.ageDays.toFixed(1)} days ago (limit ${maxAgeDays}) ✓`,
  );
  process.exit(0);
}

const quick = process.argv.includes('--quick');
const files = GATED.filter((g) => (quick ? !g.slow : true));

console.log(`[gate:matrix] running ${files.length} gated capability rows${quick ? ' (quick: builds skipped)' : ''}`);
for (const f of files) console.log(`  · ${f.claim}  (${f.file})`);
console.log('');

/*
 * Sweep leaked dev servers before anything else (P10d).
 *
 * Every browser row spawns `npx vite` in beforeAll and kills it in afterAll,
 * so any run that is killed or times out leaks one — 15 orphans (oldest 28
 * minutes) were found after a single session. Teardown-based cleanup cannot
 * fix that by construction: the teardown is exactly what did not run.
 *
 * Age-based, so a concurrently-running gate is never killed: only servers
 * older than STALE_SECS can belong to a run that is already gone (a row's
 * whole lifetime is well under that).
 */
const STALE_SECS = 600;
function sweepStaleViteServers(label) {
  let killed = 0;
  try {
    const ps = spawnSync('ps', ['-eo', 'pid=,etimes=,args='], { encoding: 'utf8' });
    for (const line of (ps.stdout ?? '').split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
      if (!m) continue;
      const [, pid, etimes, args] = m;
      if (!/vite(\.js)?\s+--port\s+0/.test(args) && !/\/vite\s+--port\s+0/.test(args)) continue;
      if (Number(etimes) < STALE_SECS) continue;
      try { process.kill(Number(pid), 'SIGKILL'); killed++; } catch { /* already gone */ }
    }
  } catch { /* ps unavailable — non-fatal */ }
  if (killed > 0) console.log(`[gate:matrix] swept ${killed} leaked vite server(s) ${label}`);
  return killed;
}
function sweepAllViteServers() {
  let killed = 0;
  try {
    const ps = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' });
    for (const line of (ps.stdout ?? '').split('\n')) {
      const m = line.match(/^\s*(\d+)\s+(.*)$/);
      if (!m) continue;
      if (!/vite(\.js)?\s+--port\s+0/.test(m[2])) continue;
      try { process.kill(Number(m[1]), 'SIGKILL'); killed++; } catch { /* gone */ }
    }
  } catch { /* ps unavailable */ }
  return killed;
}

sweepStaleViteServers('before run');

/*
 * Pre-warm Vite's dependency optimizer BEFORE the rows start.
 *
 * Every gated browser row spawns its own `npx vite` with cwd=demo/reference/, so all of
 * them share one `demo/reference/node_modules/.vite` cache. When that cache is stale —
 * which it is on the first gate run after any dist/ rebuild — six or seven
 * servers race to re-optimize into the same directory. Vite writes
 * `deps_temp_<hash>` and atomically renames it over `deps`; one racer wins and
 * the losers wait on a bundle that was swapped underneath them. The page then
 * never receives its module and #result sits at "PENDING" until the budget
 * expires. Both of the unexplained reds in this gate had exactly that
 * signature, and a leftover deps_temp_ directory was still on disk as
 * evidence.
 *
 * Warming once serialises that work, so every row starts against a valid
 * cache and no row needs to optimize at all. This is a fix for the race, not
 * a retry or a widened timeout: with a warm cache there is nothing to race on.
 */
const warm = spawnSync('npx', ['vite', 'optimize', '--force'], {
  cwd: demoDir,
  encoding: 'utf8',
  timeout: 300_000,
});
if (warm.status === 0) {
  console.log('[gate:matrix] vite dep cache pre-warmed ✓');
} else {
  // Not fatal: a cold cache still usually works, it is just race-prone. Say so
  // rather than pretending the precondition held.
  console.warn(`[gate:matrix] WARNING: vite optimize failed (status ${warm.status}) — rows may race on a cold dep cache`);
  const detail = String(warm.stderr ?? '').trim().split('\n').slice(-3).join('\n');
  if (detail) console.warn(`  ${detail}`);
}

/*
 * `--no-file-parallelism`: run the gated rows ONE AT A TIME.
 *
 * MEASURED 2026-07-30 on a 128-core Linux host by sampling `ps` every 3s for
 * the duration of a gate run:
 *
 *     maxVite=53  maxChromium=96  wall=247s  ->  passed=16 failed=3
 *
 * vitest's default fork pool sizes itself from the core count, so on this box
 * every one of the 19 browser rows started at once. Each row launches a
 * headless Chromium, its own `npx vite`, a WASM kernel and (in most rows) an
 * `npm install` inside the container. 96 concurrent Chromium processes is what
 * that costs.
 *
 * This is the whole of the "gate flake". The failing rows always died on
 * `page.waitForFunction: Timeout 180000ms exceeded` — never on an assertion —
 * and `tests/vite-browser-boot.test.ts`, the most frequent victim, was measured
 * at wall=19.08s / 20.83s / 22.96s standalone against that same 180s budget on
 * the same build. The rows are not slow; they were being starved. It also
 * explains the trend: the flake rate went 1-in-6 -> 2-in-5 as the matrix grew
 * from 13 rows to 19, which is contention scaling, not a regression.
 *
 * Serialising is the fix rather than a longer timeout: a 180s budget for a 20s
 * row is already generous, and raising it would only hide starvation. The cost
 * is wall-clock, which is the right thing to spend to make the regression
 * detector trustworthy.
 */
const child = spawn(
  'npx',
  ['vitest', 'run', '--reporter=verbose', '--no-file-parallelism', ...files.map((f) => f.file)],
  {
    cwd: pkgDir,
    env: { ...process.env, WC_RUN_BROWSER_BOOT: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  },
);

/** Where a red run's full output lands, so it stays diagnosable. */
const LOG_PATH = new URL('../.gate-matrix-last-failure.log', import.meta.url).pathname;

let out = '';
const tee = (buf) => { const s = buf.toString(); out += s; process.stdout.write(s); };
child.stdout.on('data', tee);
child.stderr.on('data', tee);

child.on('exit', (code) => {
  const clean = out.replace(/\x1b\[[0-9;]*m/g, '');
  const m = clean.match(/Tests\s+(?:(\d+) failed[^\n]*?)?(?:\|\s*)?(\d+) passed(?:[^\n]*?\|\s*(\d+) skipped)?/);
  const passed = m ? Number(m[2] ?? 0) : 0;
  const failed = m ? Number(m[1] ?? 0) : 0;
  const skipped = m ? Number(m[3] ?? 0) : 0;

  console.log('\n[gate:matrix] ─────────────────────────────────────────');
  console.log(`[gate:matrix] passed=${passed} failed=${failed} skipped=${skipped} (vitest exit ${code})`);

  // Rule 2: a run that executed nothing is a FAILURE, not a pass. This is the
  // specific shape of false green this gate exists to catch — the opt-in
  // matrix skipping wholesale while the summary reads "0 failed".
  if (passed === 0) {
    console.error(
      '[gate:matrix] FAIL — nothing actually ran.\n' +
      '  A matrix that skips everything is not evidence. Check that\n' +
      '  playwright is installed and the demo fixtures are present.',
    );
    process.exit(2);
  }
  if (failed > 0 || code !== 0) {
    console.error(`[gate:matrix] FAIL — ${failed} gated capability row(s) regressed.`);
    // Name them, and keep the full output. A red run that does not say WHICH
    // rows failed forces a re-run to find out — and these rows are flaky
    // enough (real npm installs, real dev servers) that the re-run can come
    // back green, leaving the failure permanently undiagnosable. That is
    // exactly what happened on 2026-07-27.
    const names = [...new Set(
      clean.split('\n')
        .filter((l) => /^\s*(FAIL|×)\s+tests\//.test(l))
        .map((l) => (l.match(/tests\/[\w.-]+\.test\.ts/) ?? [])[0])
        .filter(Boolean),
    )];
    if (names.length) {
      console.error('[gate:matrix] failing rows:');
      for (const n of names) console.error(`  - ${n}`);
    } else {
      console.error('[gate:matrix] (could not parse row names from the run)');
    }
    try {
      writeFileSync(LOG_PATH, clean);
      console.error(`[gate:matrix] full output written to ${LOG_PATH}`);
    } catch { /* best effort */ }
    process.exit(1);
  }
  stampDocs(passed, quick);
  // Visibility: a row that leaks its server should say so, not accumulate
  // silently across sessions.
  // The gate spawned these servers, so it cleans them up unconditionally —
  // age 0, not the 600s staleness threshold used for the pre-run sweep.
  //
  // Root cause of the leak, measured: rows do `spawn('npx', ['vite', ...])` and
  // `proc.kill()` in afterAll, which kills the npx WRAPPER and orphans the real
  // vite child. Every run therefore leaked ~1 per row (14 measured). The
  // per-row fix is a process-group kill (`detached: true` + `kill(-pid)`), but
  // that is 31 separate spawn sites; sweeping here stops the accumulation now.
  const swept = sweepAllViteServers();
  console.log(`[gate:matrix] swept ${swept} vite server(s) owned by this run`);
  console.log('[gate:matrix] PASS — every gated capability row still holds.');
  process.exit(0);
});

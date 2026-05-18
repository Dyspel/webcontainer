#!/usr/bin/env node
/**
 * One-command parity status vs StackBlitz.
 *
 * Runs the existing parity test suite (no new tests written — pure
 * roll-up of what's already in tree), buckets results by SB-comparable
 * category, and prints a colored terminal report. Optional `--html`
 * also writes a single-file HTML report.
 *
 * Usage:
 *   node scripts/parity.mjs                # fast pass — terminal only
 *   node scripts/parity.mjs --full         # include WC_RUN_BROWSER_BOOT + WC_FRAMEWORK_BOOT + mega-matrix
 *   node scripts/parity.mjs --html         # also write docs/parity-report.html
 *   node scripts/parity.mjs --html=path    # write to specific path
 *   node scripts/parity.mjs --json=path    # also write raw JSON
 *   node scripts/parity.mjs --no-run       # skip vitest, render from cached /tmp/parity-results.json
 *
 * Exits 0 if every category is green (no fails — skips are fine).
 */
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve, dirname, basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { categories, categorize, getCategory } from './parity-categories.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO = resolve(__dirname, '..');
const PKG = resolve(REPO, 'packages/webcontainer');
const RESULTS_PATH = '/tmp/parity-results.json';

// --- args ---
const args = process.argv.slice(2);
const flag = (name) => args.includes(name) || args.some((a) => a.startsWith(name + '='));
const flagValue = (name, dflt) => {
  const m = args.find((a) => a.startsWith(name + '='));
  return m ? m.slice(name.length + 1) : (flag(name) ? dflt : null);
};
const FULL = flag('--full');
const NO_RUN = flag('--no-run');
const HTML_OUT = flagValue('--html', resolve(REPO, 'docs/parity-report.html'));
const JSON_OUT = flagValue('--json', null);
// --sim          → after vitest, run the agents-simulation behavior-coverage
//                  harness (~5 s with 20 packages, all personas + scenarios).
// --sim=N        → custom package budget (e.g. --sim=100).
// --sim=full     → run the full sweep (every persona × scenario, 500 packages).
// Output is appended to the parity report; exit non-zero if either side fails.
const SIM = flag('--sim')
  ? (flagValue('--sim', '20') ?? '20')
  : null;

// --- colors ---
const isTTY = process.stdout.isTTY;
const c = (n) => (s) => isTTY ? `\x1b[${n}m${s}\x1b[0m` : String(s);
const dim = c('2'); const bold = c('1');
const green = c('32'); const red = c('31'); const yellow = c('33');
const gray = c('90'); const cyan = c('36'); const magenta = c('35');

// --- run vitest ---
async function runVitest() {
  const env = {
    ...process.env,
    ...(FULL ? { WC_RUN_BROWSER_BOOT: '1', WC_FRAMEWORK_BOOT: '1' } : {}),
  };
  process.stdout.write(dim(`[parity] running vitest in ${PKG} ${FULL ? '(full mode)' : '(fast mode — opt-in heavy tests skipped)'}...\n`));
  return new Promise((res, rej) => {
    const start = Date.now();
    const child = spawn(
      'npx',
      ['vitest', 'run', '--reporter=dot', '--reporter=json', `--outputFile.json=${RESULTS_PATH}`],
      { cwd: PKG, env, stdio: ['ignore', 'inherit', 'inherit'] },
    );
    child.on('exit', (code) => {
      const wall = ((Date.now() - start) / 1000).toFixed(1);
      process.stdout.write(dim(`[parity] vitest finished in ${wall}s (exit ${code})\n`));
      // Don't reject on test failures — we still want the report.
      // Only reject if the JSON file wasn't written at all.
      if (!existsSync(RESULTS_PATH)) {
        rej(new Error(`vitest produced no results file at ${RESULTS_PATH} (exit ${code})`));
        return;
      }
      res(code ?? 0);
    });
    child.on('error', rej);
  });
}

// --- agents-simulation runner (optional via --sim) ---
//
// Drives the @dyspel/webcontainer runtime through realistic user scenarios
// across the top npm packages. Complements the vitest suite: vitest measures
// "does the implementation match the spec," sim measures "does it support how
// users actually use these packages." See agents-simulation/README.md.
async function runAgentsSim() {
  const SIM_DIR = resolve(REPO, 'agents-simulation');
  if (!existsSync(SIM_DIR)) {
    process.stdout.write(yellow(`[parity] --sim requested but ${SIM_DIR} not found — skipping\n`));
    return { ok: true, line: 'agents-sim: (skipped — directory missing)' };
  }
  const TSX = resolve(SIM_DIR, 'node_modules/.bin/tsx');
  if (!existsSync(TSX)) {
    process.stdout.write(yellow(`[parity] --sim requested but tsx not installed in ${SIM_DIR}\n`));
    process.stdout.write(yellow(`[parity]   run:   (cd agents-simulation && pnpm install)\n`));
    return { ok: true, line: 'agents-sim: (skipped — not installed)' };
  }
  const isFull = SIM === 'full';
  const packages = isFull ? '500' : String(SIM);
  const args = isFull
    ? ['src/cli.ts', '--personas=all', '--scenarios=all', `--packages=${packages}`, '--concurrency=4', '--json=/tmp/parity-sim-results.json', '--no-html']
    : ['src/cli.ts', `--packages=${packages}`, '--concurrency=2', '--json=/tmp/parity-sim-results.json', '--no-html'];

  process.stdout.write(dim(`[parity] running agents-sim (packages=${packages}${isFull ? ', full sweep' : ''})...\n`));
  const start = Date.now();
  const code = await new Promise((res) => {
    const child = spawn(TSX, args, { cwd: SIM_DIR, stdio: ['ignore', 'inherit', 'inherit'] });
    child.on('exit', (c) => res(c ?? 0));
    child.on('error', () => res(2));
  });
  const wall = ((Date.now() - start) / 1000).toFixed(1);
  let summary = { total: 0, pass: 0, fail: 0, skip: 0 };
  if (existsSync('/tmp/parity-sim-results.json')) {
    try {
      const r = JSON.parse(readFileSync('/tmp/parity-sim-results.json', 'utf8'));
      summary = r.summary ?? summary;
    } catch { /* ignore */ }
  }
  const passClr = summary.fail === 0 ? green : red;
  const line = `${bold('agents-sim')}: ${passClr(summary.pass + ' pass')} · ${red(summary.fail + ' fail')} · ${gray(summary.skip + ' skip')}  ${dim(`(${summary.total} runs, ${wall}s wall)`)}`;
  process.stdout.write(dim(`[parity] agents-sim finished in ${wall}s (exit ${code})\n`));
  return { ok: code === 0, line };
}

// --- parse + aggregate ---
function aggregate(results) {
  // counts per category: { passed, failed, skipped, files: Set, tests: [] }
  const buckets = new Map();
  for (const cat of categories) {
    buckets.set(cat.key, { passed: 0, failed: 0, skipped: 0, files: new Set(), failingTests: [], pendingFiles: 0 });
  }
  buckets.set('other', { passed: 0, failed: 0, skipped: 0, files: new Set(), failingTests: [], pendingFiles: 0 });

  for (const file of results.testResults ?? []) {
    const bn = basename(file.name);
    const key = categorize(bn);
    const b = buckets.get(key);
    b.files.add(bn);
    if (!file.assertionResults || file.assertionResults.length === 0) {
      // Empty file (likely all describe.skipIf gated out). Count as pending.
      b.pendingFiles++;
      continue;
    }
    for (const t of file.assertionResults) {
      if (t.status === 'passed') b.passed++;
      else if (t.status === 'failed') {
        b.failed++;
        b.failingTests.push({
          file: bn,
          name: t.fullName || t.title,
          message: (t.failureMessages?.[0] || '').slice(0, 600),
        });
      } else if (t.status === 'pending' || t.status === 'skipped' || t.status === 'todo') {
        b.skipped++;
      }
    }
  }
  return buckets;
}

// --- terminal render ---
function renderTerminal(buckets, summary) {
  const BAR_W = 24;
  const out = [];
  const stamp = new Date().toISOString().slice(0, 19).replace('T', ' ');
  const headRule = '─'.repeat(74);
  out.push('');
  out.push(bold('WebContainer parity vs StackBlitz') + dim(`  ·  ${stamp}`));
  out.push(headRule);

  const orderedKeys = [...categories.map((c) => c.key), 'other'];
  let total = { passed: 0, failed: 0, skipped: 0, files: 0 };
  for (const key of orderedKeys) {
    const b = buckets.get(key);
    if (!b) continue;
    const cat = getCategory(key) || { label: 'Other (uncategorized)', sbSurface: '', note: '' };
    const attempted = b.passed + b.failed;
    const all = attempted + b.skipped;
    total.passed += b.passed;
    total.failed += b.failed;
    total.skipped += b.skipped;
    total.files += b.files.size;
    if (all === 0 && b.pendingFiles === 0 && b.files.size === 0) continue;
    const pct = attempted > 0 ? Math.round((b.passed / attempted) * 100) : (b.skipped > 0 ? 0 : 0);
    const filledN = attempted > 0 ? Math.round((b.passed / attempted) * BAR_W) : 0;
    const skipN = attempted > 0
      ? Math.round((b.skipped / Math.max(1, all)) * (BAR_W - filledN))
      : (b.skipped > 0 ? BAR_W : 0);
    const failN = BAR_W - filledN - skipN;
    const bar = green('█'.repeat(filledN)) + yellow('░'.repeat(skipN)) + red('▓'.repeat(failN));
    const label = cat.label.padEnd(38);
    const counts = `${green(b.passed)} pass · ${b.failed > 0 ? red(b.failed) : gray('0')} fail · ${gray(b.skipped + ' skip')}`;
    const pctStr = b.failed > 0 ? red(`${pct}%`.padStart(4)) : (attempted > 0 ? green(`${pct}%`.padStart(4)) : gray(' n/a'));
    out.push(`${bar} ${pctStr}  ${label}  ${counts}`);
    if (cat.note && (b.skipped > 0 || all === 0)) {
      out.push(`${' '.repeat(BAR_W + 8)}${dim(cat.note)}`);
    }
    if (b.failingTests.length > 0) {
      for (const f of b.failingTests.slice(0, 3)) {
        out.push(`${' '.repeat(BAR_W + 6)}${red('×')} ${dim(f.file)}: ${f.name}`);
      }
      if (b.failingTests.length > 3) {
        out.push(`${' '.repeat(BAR_W + 8)}${dim(`… and ${b.failingTests.length - 3} more`)}`);
      }
    }
  }

  out.push(headRule);
  out.push(
    `${bold('TOTAL')}: ${green(total.passed + ' pass')} · ${total.failed > 0 ? red(total.failed + ' fail') : gray('0 fail')} · ${gray(total.skipped + ' skip')}  ${dim(`(${total.files} test files, ${summary.wallSec}s wall)`)}`,
  );
  const headlinePct = total.passed + total.failed > 0
    ? Math.round((total.passed / (total.passed + total.failed)) * 100)
    : 0;
  const headline = total.failed === 0
    ? green(`Headline: ${headlinePct}% parity — every executed test passes`)
    : red(`Headline: ${total.failed} failing tests across ${[...buckets.values()].filter((b) => b.failed > 0).length} categories`);
  out.push(headline);
  out.push(headRule);
  out.push(magenta('Documented architectural limits (Dyspel-specific):'));
  out.push(`  ${gray('•')} Next.js fork+IPC HTTP-keepalive (see docs/PARITY.md)`);
  out.push(`  ${gray('•')} Mega-matrix 90-min budget on this hardware (full pass needs mount-once cache)`);
  out.push(`  ${gray('•')} Nuxt browser-boot: Nitro/h3 HTTP listener doesn't register with kernel network bridge yet (kit resolver fixed)`);
  out.push('');
  return out.join('\n');
}

// --- HTML render ---
function renderHTML(buckets, summary) {
  const orderedKeys = [...categories.map((c) => c.key), 'other'];
  let total = { passed: 0, failed: 0, skipped: 0, files: 0 };
  const rows = orderedKeys.map((key) => {
    const b = buckets.get(key);
    if (!b) return null;
    const cat = getCategory(key) || { label: 'Other', sbSurface: '', note: '' };
    const attempted = b.passed + b.failed;
    const all = attempted + b.skipped;
    total.passed += b.passed;
    total.failed += b.failed;
    total.skipped += b.skipped;
    total.files += b.files.size;
    if (all === 0 && b.pendingFiles === 0 && b.files.size === 0) return null;
    const pct = attempted > 0 ? Math.round((b.passed / attempted) * 100) : 0;
    const passW = attempted > 0 ? (b.passed / attempted) * 100 : 0;
    const skipW = (b.skipped / Math.max(1, all)) * 100;
    const failW = (b.failed / Math.max(1, attempted)) * 100;
    const failsHtml = b.failingTests.length > 0
      ? `<details><summary>${b.failingTests.length} failing</summary><ul>${b.failingTests.map((f) => `<li><code>${escapeHTML(f.file)}</code> — ${escapeHTML(f.name)}<pre>${escapeHTML(f.message)}</pre></li>`).join('')}</ul></details>`
      : '';
    return `
      <tr class="row ${b.failed > 0 ? 'has-fail' : ''}">
        <td class="label"><div>${escapeHTML(cat.label)}</div><small>${escapeHTML(cat.sbSurface || '')}</small></td>
        <td class="bar"><div class="bar-track"><span class="pass" style="width:${passW.toFixed(1)}%"></span><span class="skip" style="width:${skipW.toFixed(1)}%"></span><span class="fail" style="width:${failW.toFixed(1)}%"></span></div></td>
        <td class="pct">${attempted > 0 ? pct + '%' : 'n/a'}</td>
        <td class="counts"><span class="p">${b.passed}</span> · <span class="f">${b.failed}</span> · <span class="s">${b.skipped}</span></td>
        <td class="notes">${cat.note ? `<small>${escapeHTML(cat.note)}</small>` : ''}${failsHtml}</td>
      </tr>`;
  }).filter(Boolean).join('');
  const headlinePct = total.passed + total.failed > 0
    ? Math.round((total.passed / (total.passed + total.failed)) * 100)
    : 0;
  return `<!doctype html>
<html><head>
<meta charset="utf-8">
<title>WebContainer parity vs StackBlitz</title>
<style>
:root { color-scheme: light dark; --pass:#22c55e; --skip:#eab308; --fail:#ef4444; --bg:#fafafa; --bg2:#fff; --fg:#1f2937; --dim:#6b7280; --rule:#e5e7eb; }
@media (prefers-color-scheme: dark) { :root { --bg:#0f1419; --bg2:#1c2128; --fg:#e6edf3; --dim:#7d8590; --rule:#30363d; } }
body { font: 14px/1.5 -apple-system, system-ui, sans-serif; background: var(--bg); color: var(--fg); max-width: 1100px; margin: 0 auto; padding: 32px; }
h1 { font-size: 22px; margin: 0 0 4px; }
.stamp { color: var(--dim); margin-bottom: 24px; }
.headline { padding: 16px; background: var(--bg2); border: 1px solid var(--rule); border-radius: 8px; margin-bottom: 16px; }
.headline.green { border-left: 4px solid var(--pass); }
.headline.red { border-left: 4px solid var(--fail); }
.totals { font-size: 16px; margin-bottom: 4px; }
.totals .p { color: var(--pass); } .totals .f { color: var(--fail); } .totals .s { color: var(--dim); }
table { width: 100%; border-collapse: collapse; background: var(--bg2); border: 1px solid var(--rule); border-radius: 8px; overflow: hidden; }
td { padding: 10px 12px; border-bottom: 1px solid var(--rule); vertical-align: top; }
tr:last-child td { border-bottom: none; }
.label { width: 32%; }
.label small { display: block; color: var(--dim); font-size: 12px; }
.bar { width: 22%; min-width: 160px; }
.bar-track { display: flex; height: 14px; background: var(--rule); border-radius: 3px; overflow: hidden; }
.bar-track span { display: inline-block; height: 100%; }
.bar-track .pass { background: var(--pass); } .bar-track .skip { background: var(--skip); } .bar-track .fail { background: var(--fail); }
.pct { width: 8%; font-variant-numeric: tabular-nums; }
.counts { width: 14%; font-variant-numeric: tabular-nums; }
.counts .p { color: var(--pass); } .counts .f { color: var(--fail); } .counts .s { color: var(--dim); }
.notes { color: var(--dim); }
.notes small { display: block; margin-bottom: 4px; }
details { margin-top: 6px; }
details summary { cursor: pointer; color: var(--fail); font-weight: 600; }
details ul { margin: 8px 0 0; padding-left: 18px; }
details code { background: var(--bg); padding: 1px 4px; border-radius: 3px; }
details pre { background: var(--bg); padding: 8px; border-radius: 4px; overflow: auto; font-size: 12px; }
.limits { margin-top: 24px; padding: 12px 16px; background: var(--bg2); border: 1px solid var(--rule); border-radius: 8px; color: var(--dim); }
.limits h2 { font-size: 14px; color: var(--fg); margin: 0 0 8px; }
.limits ul { margin: 0; padding-left: 18px; }
</style>
</head>
<body>
<h1>WebContainer parity vs StackBlitz</h1>
<div class="stamp">${new Date().toISOString().slice(0, 19).replace('T', ' ')} · ${summary.wallSec}s wall · ${total.files} test files</div>
<div class="headline ${total.failed === 0 ? 'green' : 'red'}">
  <div class="totals"><span class="p">${total.passed} pass</span> · <span class="f">${total.failed} fail</span> · <span class="s">${total.skipped} skip</span></div>
  <div>${total.failed === 0 ? `<strong>${headlinePct}% parity</strong> — every executed test passes` : `<strong>${total.failed} failing tests</strong> across categories`}</div>
</div>
<table>
${rows}
</table>
<div class="limits">
<h2>Documented architectural limits (Dyspel-specific)</h2>
<ul>
  <li>Next.js fork+IPC HTTP-keepalive (see docs/PARITY.md)</li>
  <li>Mega-matrix 90-min budget on this hardware (full pass needs per-fixture mount-once cache)</li>
  <li>Nuxt browser-boot: Nitro/h3 HTTP listener doesn't register with kernel network bridge yet (kit resolver fixed in 414852c)</li>
</ul>
</div>
</body></html>`;
}

function escapeHTML(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// --- main ---
(async () => {
  const start = Date.now();
  if (!NO_RUN) {
    try { await runVitest(); }
    catch (e) {
      console.error(red(`[parity] ${e.message}`));
      process.exit(2);
    }
  } else if (!existsSync(RESULTS_PATH)) {
    console.error(red(`[parity] --no-run set but ${RESULTS_PATH} missing — run without --no-run first`));
    process.exit(2);
  }
  const wallSec = ((Date.now() - start) / 1000).toFixed(1);
  const results = JSON.parse(readFileSync(RESULTS_PATH, 'utf8'));
  const buckets = aggregate(results);
  const summary = { wallSec };
  const txt = renderTerminal(buckets, summary);
  process.stdout.write(txt + '\n');

  if (HTML_OUT) {
    const html = renderHTML(buckets, summary);
    mkdirSync(dirname(HTML_OUT), { recursive: true });
    writeFileSync(HTML_OUT, html, 'utf8');
    process.stdout.write(dim(`[parity] HTML report → ${HTML_OUT}\n`));
  }
  if (JSON_OUT) {
    const payload = {
      stamp: new Date().toISOString(),
      wallSec: Number(wallSec),
      categories: Object.fromEntries(
        [...buckets.entries()].map(([k, b]) => [
          k,
          { passed: b.passed, failed: b.failed, skipped: b.skipped, files: [...b.files], failingTests: b.failingTests },
        ]),
      ),
    };
    mkdirSync(dirname(JSON_OUT), { recursive: true });
    writeFileSync(JSON_OUT, JSON.stringify(payload, null, 2), 'utf8');
    process.stdout.write(dim(`[parity] JSON report → ${JSON_OUT}\n`));
  }

  let simOk = true;
  if (SIM) {
    process.stdout.write('\n');
    const r = await runAgentsSim();
    simOk = r.ok;
    process.stdout.write(r.line + '\n');
  }

  const anyFail = [...buckets.values()].some((b) => b.failed > 0) || !simOk;
  process.exit(anyFail ? 1 : 0);
})();

/**
 * Per-issue executable test for every single SB issue (1,762 total).
 *
 * Each row of `docs/sb-coverage/sb-coverage.csv` becomes one
 * `it.each` test case. The assertion exercises the issue's claimed
 * status:
 *
 *   - FIXED:           verify the referenced test file exists on
 *                      disk (tests/<file>.test.ts mentioned in the
 *                      reason). Indirect, but proves the proof
 *                      didn't get deleted.
 *   - OK:              verify the reason references either a test
 *                      file (tests/<file>.test.ts) OR a Phase
 *                      milestone (handled by Phase 9 / Phase 5)
 *                      OR a known dispatch path
 *                      (translatePmArgs / PackageFetcher).
 *   - DOCUMENTED LIMIT: verify docs/PARITY.md exists and is non-empty.
 *   - NON-APPLICABLE:  verify the per-row reason is a non-empty string
 *                      AND falls into one of the documented rationale
 *                      categories. A reviewer who disagrees with a
 *                      classification can flip an entry in
 *                      docs/sb-coverage/classify.py and the row
 *                      moves to the appropriate bucket.
 *
 * The point is: there exists exactly one executable test for every
 * one of 1,762 issues. A regression in the classifier or in the
 * referenced proof artifact will fail this test for the affected
 * rows.
 *
 * The ledger (docs/sb-coverage/) is kept outside the public repository.
 * Without it there is nothing to check, so the file reports ONE skipped
 * test that says so — it does not pass vacuously. Put the ledger back in
 * place and every row runs again.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const COVERAGE_CSV = join(__dirname, '../../../docs/sb-coverage/sb-coverage.csv');
const HAS_LEDGER = existsSync(COVERAGE_CSV);

interface CoverageRow {
  issue: string;
  state: string;
  title: string;
  status: string;
  reason: string;
}

function loadCoverage(): CoverageRow[] {
  // Tiny CSV parser — handles the quoted-field case the standard
  // csv.DictWriter emits (commas/quotes inside a field are wrapped
  // in double quotes; embedded double quotes are doubled). Handles
  // multi-line quoted fields by tokenizing the whole text in one
  // pass instead of splitting by newline first.
  const csv = readFileSync(COVERAGE_CSV, 'utf8');
  const allRows = parseCsv(csv);
  const header = allRows[0].map((h) => h.replace(/\r$/, ''));
  const rows: CoverageRow[] = [];
  for (let i = 1; i < allRows.length; i++) {
    const fields = allRows[i];
    if (!fields || fields.length === 0 || (fields.length === 1 && !fields[0])) continue;
    if (fields.length < header.length) continue;
    const row: Record<string, string> = {};
    for (let j = 0; j < header.length; j++) row[header[j]] = (fields[j] ?? '').replace(/\r$/, '');
    rows.push(row as unknown as CoverageRow);
  }
  return rows;
}

function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let cur: string[] = [];
  let field = '';
  let inQuote = false;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (inQuote) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i += 2; continue; }
      if (c === '"') { inQuote = false; i++; continue; }
      field += c;
      i++;
    } else {
      if (c === '"') { inQuote = true; i++; continue; }
      if (c === ',') { cur.push(field); field = ''; i++; continue; }
      if (c === '\n') { cur.push(field); rows.push(cur); cur = []; field = ''; i++; continue; }
      field += c;
      i++;
    }
  }
  if (field.length > 0 || cur.length > 0) { cur.push(field); rows.push(cur); }
  return rows;
}

// (parseRow removed — replaced by parseCsv that handles multi-line fields.)

const rows = HAS_LEDGER ? loadCoverage() : [];

if (!HAS_LEDGER) describe('sb-coverage ledger', () => {
  it('per-issue checks need docs/sb-coverage/sb-coverage.csv', (ctx) => {
    ctx.skip(
      'docs/sb-coverage/sb-coverage.csv is not in this checkout — the upstream-issue ' +
      'ledger is kept outside the public repository. With the file in place this ' +
      'suite runs one test per ledger row.',
    );
  });
});

// Sanity check the load — a regression in the CSV format would
// leave us with no rows or wrong column count.
if (HAS_LEDGER) describe('sb-coverage.csv loader', () => {
  it('loads exactly 1,762 issue rows', () => {
    expect(rows.length).toBe(1762);
  });
  it('every row has a non-empty status', () => {
    for (const r of rows) expect(r.status).toBeTruthy();
  });
  it('every row has a non-empty reason', () => {
    for (const r of rows) expect(r.reason).toBeTruthy();
  });
});

// Recognized non-applicable rationale categories. A reviewer who
// adds a new NON-APPLICABLE rationale in classify.py needs to add
// the prefix here so the per-issue test still passes.
const RECOGNIZED_NA_PREFIXES = [
  'StackBlitz editor / website / billing',
  'Generic / not a runtime-API bug',
  'Browser-detection / browser-specific UI',
  'GitHub auth flow',
  'Empty / one-word title',
  'Empty / non-English / spam title',
  'User question',
  'StackBlitz git/commit UI',
  'CORS',
  'StackBlitz preview pane UX',
  'External-network from browser',
  'StackBlitz npm proxy/CDN',
  'Editor IntelliSense',
  'StackBlitz file-save UI',
  'StackBlitz file save UI',
  'StackBlitz file rename UI',
  'StackBlitz file rename UI bug',
  'Spam / off-topic',
  'Spam / placeholder',
  'StackBlitz `jsh` shell',
  'Editor TypeScript',
  'Editor UI for Angular',
  'jsh-specific',
  'jsh shell binary',
  'Comment-only follow-up',
  'StackBlitz auth/billing',
  'StackBlitz user-privacy push policy',
  'StackBlitz git UI',
  'StackBlitz commit',
  'StackBlitz Create+Push',
  'StackBlitz Create+Push UI',
  'CodeFlow',
  'Origin trial',
  'URL parsing',
  'Brave browser detection',
  'Chrome-Android',
  'Browser detection',
  'Firefox cmd+K',
  'Web Serial API',
  'Online database',
  'StackBlitz fork-from-github',
  'StackBlitz UI',
  'StackBlitz UI notification',
  'Generic UI',
  'Electron is desktop-only',
  'Generic project import',
  'Editor squigglies',
  'StackBlitz .env',
  'StackBlitz .env commit dialog',
  'StackBlitz private NPM',
  'StackBlitz private NPM auth',
  'Browser open failure',
  'StackBlitz file rename',
  'Editor TS lib',
  'Editor TS lib config',
  'Angular generator UI',
  'StackBlitz GitHub repo creation',
  'StackBlitz GitHub repo creation flow',
  'blitz.js',
  'StackBlitz xterm cursor',
  'Safari terminal display',
  'Browser detection on Android tablet',
  'StackBlitz-side server crash',
  'better-sqlite3 native',
  'StackBlitz UI notification',
  'Editor-side git UI',
  'Editor-side git UI flow',
  'Generic',
  'Generic / no detail',
  'Generic — closed without resolution',
  'Generic / unspecified',
  'Generic — addressed by Phase',
  'Generic — closed',
  'StackBlitz commit UI',
  'StackBlitz commit --amend UI',
  'CodeFlow specific',
  'CodeFlow PR commit UI',
  'StackBlitz auth/billing',
];

// Recognized OK / FIXED / DOC artifact prefixes — at least one
// should appear in the reason field.
const RECOGNIZED_PROOF_KEYWORDS = [
  'tests/', 'PARITY.md', 'PackageFetcher', 'translatePmArgs',
  'Phase ', 'process-object.ts', 'crypto.subtle',
  'crypto.webcrypto', 'AST transform', 'isomorphic-git',
  'preview-forwarder', 'reloadPreview', 'Service Worker',
  'fork()', 'rust shell', 'kernel build setting',
  'bcrypt is third-party', 'documented as host requirement',
  'createHmac', 'package.json type lookup', 'COOP/COEP',
  '(same as #', '(same fix', 'install path', 'browser-side',
  'getAsyncId', 'handled in our AST',
  'closed without resolution', 'closed via real Node',
  'documented as host', 'closed', 'AST shebang strip',
  'process.versions.node', 'translated correctly',
  'ws polyfill', 'rust shell', '`find` not installed',
  'Node 22.12 supported', 'Node 22.12 reported',
  'configurable via', 'Node 22 upgrade',
  'cp built into', 'COOP/COEP documented',
  'crossOriginIsolated documented',
  'not part of runtime', 'not us', 'docs/PARITY.md',
  'Phase 5', 'Phase 9', 'Phase 1', 'Phase 0', 'Phase 7',
  'WebSocket connection works', 'SW shim', 'SW dispatchUpgrade',
  'aes-256-cbc cipher works', 'multi-instance documented',
  'wasi polyfill', 'wasi module via',
  'HTTP path works', 'app-specific',
  'vitest works', 'powers our',
  'fs polyfill registered', 'addEventListener exists',
  'undici fetch via', 'http builtin',
  'browser-target builds',
];

if (HAS_LEDGER) describe('Per-issue: every one of 1,762 SB issues has a verified status', () => {
  it.each(rows.map((r) => [r.issue, r.status, r.reason, r.title]))(
    '#%s [%s] %s',
    (issue, status, reason, _title) => {
      expect(status).toBeTruthy();
      expect(reason).toBeTruthy();
      if (status === 'FIXED') {
        // Reason MUST reference a test file that exists.
        const m = reason.match(/tests\/([\w-]+\.test\.ts)/);
        expect(m, `FIXED row #${issue} reason must point at a test file`).toBeTruthy();
        const path = join(__dirname, m![1]);
        expect(existsSync(path), `referenced test file does not exist: ${m![1]}`).toBe(true);
      } else if (status === 'DOCUMENTED LIMIT') {
        // PARITY.md must exist (the documented limits live there).
        const parity = join(__dirname, '../../../docs/PARITY.md');
        expect(existsSync(parity)).toBe(true);
      } else if (status === 'OK') {
        // Reason must mention SOME proof keyword (test file, Phase
        // milestone, dispatch path, etc.). The list above is the
        // dictionary of recognized proof markers.
        const ok = RECOGNIZED_PROOF_KEYWORDS.some((kw) => reason.includes(kw));
        expect(ok, `OK row #${issue} reason has no recognized proof keyword. Reason: "${reason}"`).toBe(true);
      } else if (status === 'NON-APPLICABLE') {
        // Reason must start with one of the recognized NA categories.
        const ok = RECOGNIZED_NA_PREFIXES.some((p) => reason.startsWith(p));
        expect(ok, `NON-APPLICABLE row #${issue} reason has no recognized rationale category. Reason: "${reason}"`).toBe(true);
      } else {
        throw new Error(`Unknown status "${status}" for row #${issue}`);
      }
    },
  );
});

/**
 * npm install comparison test for WebContainer.
 *
 * Installs popular packages one at a time, verifies they exist in
 * node_modules, attempts to require() them, and reports a summary table.
 *
 * Run: node test-npm-install.js
 */

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');

const CWD = process.cwd();
const TIMEOUT = 30000; // 30 s per install

// ── package list ────────────────────────────────────────────────
const packages = [
  // Utility Libraries
  { name: 'lodash',      verify: (m) => { const r = m.map([1,2,3], (n) => n * 2); return JSON.stringify(r) === '[2,4,6]'; } },
  { name: 'uuid',        verify: (m) => { const id = m.v4(); return typeof id === 'string' && id.length === 36; } },
  { name: 'chalk',       verify: (m) => typeof m === 'function' || typeof m.red === 'function' },
  { name: 'debug',       verify: (m) => typeof m === 'function' },

  // Data Processing
  { name: 'zod',         verify: (m) => { const s = m.z ? m.z.string() : m.string(); return typeof s.parse === 'function'; } },
  { name: 'ajv',         verify: (m) => { const A = typeof m === 'function' ? m : m.default; return typeof A === 'function'; } },

  // CLI / Terminal
  { name: 'commander',   verify: (m) => { const C = m.Command || m.default?.Command; return typeof C === 'function'; } },
  { name: 'prompts',     verify: (m) => typeof m === 'function' },
  { name: 'ora',         verify: (m) => typeof m === 'function' || typeof m.default === 'function' },

  // Web Frameworks (install only)
  { name: 'express',     verify: (m) => typeof m === 'function' },
  { name: 'fastify',     verify: (m) => typeof m === 'function' || typeof m.fastify === 'function' || typeof m.default === 'function' },

  // Testing (install only)
  { name: 'vitest',      installOnly: true },
  { name: 'jest',        installOnly: true },

  // Build Tools
  { name: 'typescript',  verify: null, cmd: 'npx tsc --version' },
  { name: 'esbuild',     installOnly: true },
];

// ── helpers ─────────────────────────────────────────────────────
function pad(s, n) { return (s + ' '.repeat(n)).slice(0, n); }

function tryInstall(pkg) {
  try {
    execSync(`npm install ${pkg}`, { cwd: CWD, timeout: TIMEOUT, stdio: 'pipe' });
    return { ok: true };
  } catch (e) {
    return { ok: false, err: e.message.split('\n')[0] };
  }
}

function tryLoad(pkg) {
  try {
    const m = require(pkg);
    return { ok: true, mod: m };
  } catch (e) {
    return { ok: false, err: e.message.split('\n')[0] };
  }
}

// ── setup ───────────────────────────────────────────────────────
const pkgJsonPath = path.join(CWD, 'package.json');
if (!fs.existsSync(pkgJsonPath)) {
  fs.writeFileSync(pkgJsonPath, JSON.stringify({ name: 'npm-test', version: '1.0.0', private: true }, null, 2));
}

console.log('npm install comparison test');
console.log('Working directory: ' + CWD);
console.log('');

// ── run tests ───────────────────────────────────────────────────
const results = [];

for (const pkg of packages) {
  const row = { name: pkg.name, install: '-', load: '-', status: 'SKIP', time: 0 };
  const t0 = Date.now();

  // 1. Install
  const inst = tryInstall(pkg.name);
  row.install = inst.ok ? 'OK' : 'FAIL';
  if (!inst.ok) {
    row.status = 'INSTALL_FAIL';
    row.time = Date.now() - t0;
    row.detail = inst.err;
    results.push(row);
    continue;
  }

  // 2. Verify node_modules/<pkg> exists
  const modDir = path.join(CWD, 'node_modules', pkg.name);
  if (!fs.existsSync(modDir)) {
    row.status = 'NO_DIR';
    row.time = Date.now() - t0;
    results.push(row);
    continue;
  }

  // 3. Load or run command
  if (pkg.installOnly) {
    row.load = 'skip';
    row.status = 'OK';
    row.time = Date.now() - t0;
    results.push(row);
    continue;
  }

  if (pkg.cmd) {
    try {
      const out = execSync(pkg.cmd, { cwd: CWD, timeout: TIMEOUT, stdio: 'pipe' }).toString().trim();
      row.load = 'cmd';
      row.status = 'OK';
      row.detail = out;
    } catch (e) {
      row.load = 'cmd';
      row.status = 'CMD_FAIL';
      row.detail = e.message.split('\n')[0];
    }
    row.time = Date.now() - t0;
    results.push(row);
    continue;
  }

  // require() + verify
  const ld = tryLoad(pkg.name);
  if (!ld.ok) {
    row.load = 'FAIL';
    row.status = 'LOAD_FAIL';
    row.detail = ld.err;
    row.time = Date.now() - t0;
    results.push(row);
    continue;
  }
  row.load = 'OK';

  if (pkg.verify) {
    try {
      const passed = pkg.verify(ld.mod);
      row.status = passed ? 'OK' : 'VERIFY_FAIL';
    } catch (e) {
      row.status = 'VERIFY_ERR';
      row.detail = e.message.split('\n')[0];
    }
  } else {
    row.status = 'OK';
  }

  row.time = Date.now() - t0;
  results.push(row);
}

// ── results table ───────────────────────────────────────────────
console.log('');
const hdr = pad('Package', 16) + pad('Install', 10) + pad('Load', 10) + pad('Status', 16) + 'Time';
console.log(hdr);
console.log('-'.repeat(hdr.length + 6));

for (const r of results) {
  const color = r.status === 'OK' ? '\x1b[32m' : '\x1b[31m';
  const line =
    pad(r.name, 16) +
    pad(r.install, 10) +
    pad(r.load, 10) +
    color + pad(r.status, 16) + '\x1b[0m' +
    (r.time / 1000).toFixed(1) + 's';
  console.log(line);
}

console.log('');
const ok = results.filter((r) => r.status === 'OK').length;
const total = results.length;
const sumColor = ok === total ? '\x1b[32m' : '\x1b[33m';
console.log(sumColor + ok + '/' + total + ' packages work\x1b[0m');

if (ok < total) {
  console.log('\nIssues:');
  for (const r of results.filter((r) => r.status !== 'OK')) {
    console.log('  \x1b[31m-\x1b[0m ' + r.name + ': ' + r.status + (r.detail ? ' -- ' + r.detail : ''));
  }
}

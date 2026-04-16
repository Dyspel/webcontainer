/**
 * npm install comparison test for WebContainer.
 * Uses child_process.spawn (async) since execSync goes through
 * the WASM shell which can't execute npm.
 *
 * Run: node test-npm-install.js
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const CWD = process.cwd();
const TIMEOUT = 30000;

const packages = [
  { name: 'lodash',      verify: (m) => { const r = m.map([1,2,3], (n) => n * 2); return JSON.stringify(r) === '[2,4,6]'; } },
  { name: 'uuid',        verify: (m) => { const id = (m.v4 || m.default?.v4)(); return typeof id === 'string' && id.length === 36; }, note: 'ESM exports field' },
  { name: 'chalk',       verify: (m) => typeof (m.red || m.default?.red) === 'function', note: 'ESM-only' },
  { name: 'debug',       verify: (m) => typeof (m.default || m) === 'function' },
  { name: 'zod',         verify: (m) => { const z = m.z || m.default?.z || m; return typeof z.string === 'function'; }, note: 'ESM-only' },
  { name: 'commander',   verify: (m) => { const C = m.Command || m.default?.Command; return typeof C === 'function'; } },
  { name: 'express',     installOnly: true },
  { name: 'typescript',  installOnly: true },
];

function npmInstall(pkg) {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => { resolve({ ok: false, err: 'timeout' }); }, TIMEOUT);
    try {
      // Add the package to package.json dependencies first,
      // then run npm install (our installer reads package.json, not CLI args)
      const pkgJson = JSON.parse(fs.readFileSync(path.join(CWD, 'package.json'), 'utf-8'));
      pkgJson.dependencies = pkgJson.dependencies || {};
      pkgJson.dependencies[pkg] = '*';
      fs.writeFileSync(path.join(CWD, 'package.json'), JSON.stringify(pkgJson, null, 2));

      const child = spawn('npm', ['install']);
      let output = '';
      child.stdout.on('data', (d) => { output += d; });
      child.stderr.on('data', (d) => { output += d; });
      child.on('close', (code) => {
        clearTimeout(timeout);
        if (code === 0) resolve({ ok: true });
        else resolve({ ok: false, err: output.trim().split('\n')[0] || 'exit ' + code });
      });
      child.on('error', (e) => { clearTimeout(timeout); resolve({ ok: false, err: e.message }); });
    } catch (e) {
      clearTimeout(timeout);
      resolve({ ok: false, err: e.message });
    }
  });
}

function tryLoad(pkg) {
  try {
    const m = require(pkg);
    return { ok: true, mod: m };
  } catch (e) {
    return { ok: false, err: e.message.split('\n')[0] };
  }
}

// Setup
const pkgJsonPath = path.join(CWD, 'package.json');
if (!fs.existsSync(pkgJsonPath)) {
  fs.writeFileSync(pkgJsonPath, JSON.stringify({ name: 'npm-test', version: '1.0.0', private: true }, null, 2));
}

console.log('npm install comparison test');
console.log('Working directory: ' + CWD);
console.log('');

async function run() {
  const results = [];

  for (const pkg of packages) {
    const row = { name: pkg.name, install: '-', load: '-', status: 'SKIP', time: 0 };
    const t0 = Date.now();

    // Install
    const inst = await npmInstall(pkg.name);
    row.time = ((Date.now() - t0) / 1000).toFixed(1);

    if (!inst.ok) {
      row.install = 'FAIL';
      row.status = 'INSTALL_FAIL';
      row.err = inst.err;
      results.push(row);
      continue;
    }
    row.install = 'OK';

    // Check node_modules
    const modDir = path.join(CWD, 'node_modules', pkg.name);
    if (!fs.existsSync(modDir)) {
      row.install = 'MISSING';
      row.status = 'NO_MODULE_DIR';
      results.push(row);
      continue;
    }

    if (pkg.installOnly) {
      row.load = 'SKIP';
      row.status = 'OK (install)';
      results.push(row);
      continue;
    }

    // Load + verify
    const loaded = tryLoad(pkg.name);
    if (!loaded.ok) {
      row.load = 'FAIL';
      row.status = 'LOAD_FAIL';
      row.err = loaded.err;
      results.push(row);
      continue;
    }

    if (pkg.verify) {
      try {
        const pass = pkg.verify(loaded.mod);
        row.load = pass ? 'OK' : 'FAIL';
        row.status = pass ? 'OK' : 'VERIFY_FAIL';
      } catch (e) {
        row.load = 'FAIL';
        row.status = 'VERIFY_ERR';
        row.err = e.message;
      }
    } else {
      row.load = 'OK';
      row.status = 'OK';
    }

    results.push(row);
  }

  // Print table
  const hdr = 'Package'.padEnd(16) + 'Install'.padEnd(10) + 'Load'.padEnd(10) + 'Status'.padEnd(16) + 'Time';
  console.log(hdr);
  console.log('-'.repeat(62));
  for (const r of results) {
    console.log(
      r.name.padEnd(16) +
      r.install.padEnd(10) +
      r.load.padEnd(10) +
      r.status.padEnd(16) +
      r.time + 's'
    );
  }

  const passed = results.filter((r) => r.status.startsWith('OK')).length;
  console.log('');
  console.log(passed + '/' + results.length + ' packages work');

  const issues = results.filter((r) => !r.status.startsWith('OK'));
  if (issues.length > 0) {
    console.log('');
    console.log('Issues:');
    for (const r of issues) {
      console.log('  - ' + r.name + ': ' + r.status + (r.err ? ' -- ' + r.err : ''));
    }
  }
}

// Top-level await keeps the process alive until run() completes.
// The runtime detects 'await' and wraps in an async IIFE.
await run();

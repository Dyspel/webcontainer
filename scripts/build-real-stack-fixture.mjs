#!/usr/bin/env node
/**
 * P25 — assemble the real-stack fixture set.
 *
 * Dyspel's frontend runs real tool ports INSIDE the container: the foundry
 * suite (forge/anvil/cast via the kernel dispatcher + the @foundry-webc/
 * forge-lite host addon), anvil-zksync (era-webc, fully in-container), and
 * git (kernel builtin). This script assembles what those rows need. Neither
 * external tool is vendored in this repo; each is taken from a tarball the
 * host supplies, and its rows skip with a reason when it is absent:
 *
 *   ERA_TGZ          anvil-zksync-webc tarball   (era row)
 *   FORGE_LITE_TGZ   @foundry-webc/forge-lite tarball   (forge/cast/anvil rows)
 *
 *   demo/reference/real-stack-test.zip        — mounted INTO the container:
 *       counter/src/Counter.sol       minimal forge project
 *       counter/foundry.toml
 *       era/…                         anvil-zksync-webc package (extracted tgz)
 *       rpc-probe.mjs                 in-container JSON-RPC POST helper
 *   demo/reference/real-stack-host-addon/     — imported BY the page (host side);
 *                                     git-ignored, built only when
 *                                     FORGE_LITE_TGZ is set:
 *       forge-lite/…                  the tarball, extracted (dist/, wasm/)
 *       node_modules/…                its runtime dependencies
 *
 * Sources are copied, never mutated. Rerun after updating either tgz.
 */
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO = join(ROOT, 'demo', 'reference');
const FORGE_LITE_TGZ = process.env.FORGE_LITE_TGZ ? resolve(process.env.FORGE_LITE_TGZ) : null;
const ERA_TGZ = process.env.ERA_TGZ
  ?? '/data2/code/Dyspel/cwd/monorepo/packages/era-webc/anvil-zksync-webc-0.3.0.tgz';

const stage = join(DEMO, '.real-stack-stage');
rmSync(stage, { recursive: true, force: true });
mkdirSync(stage, { recursive: true });

// --- 1. container-side fixture ---------------------------------------------
const counter = join(stage, 'counter');
mkdirSync(join(counter, 'src'), { recursive: true });
writeFileSync(join(counter, 'foundry.toml'), `[profile.default]\nsrc = "src"\nout = "out"\n`);
writeFileSync(join(counter, 'src', 'Counter.sol'), `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

contract Counter {
    uint256 public number;
    function setNumber(uint256 newNumber) public { number = newNumber; }
    function increment() public { number++; }
}
`);

// era package — extracted so the container can `node era/bin/anvil-zksync.mjs`
const eraStaged = existsSync(ERA_TGZ);
if (eraStaged) {
  const eraDir = join(stage, 'era');
  mkdirSync(eraDir, { recursive: true });
  execSync(`tar xzf ${JSON.stringify(ERA_TGZ)} -C ${JSON.stringify(eraDir)} --strip-components=1`);
  console.log('[real-stack] era package staged');
} else {
  console.log(`[real-stack] era tgz absent at ${ERA_TGZ} — era not staged`);
}

// in-container RPC probe: POST a JSON-RPC body to localhost, print the reply.
writeFileSync(join(stage, 'rpc-probe.mjs'), `// P25 in-container JSON-RPC probe.
const [port, method, ...params] = process.argv.slice(2);
const http = await import('node:http');
const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: params.map((p) => { try { return JSON.parse(p); } catch { return p; } }) });
const req = http.request({ host: '127.0.0.1', port: Number(port), method: 'POST', path: '/', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
  let data = '';
  res.on('data', (c) => { data += c; });
  res.on('end', () => { console.log('RPC-RESULT ' + data); process.exit(0); });
});
req.on('error', (e) => { console.log('RPC-ERROR ' + e.message); process.exit(1); });
req.end(body);
`);

// The committed zip carries the era package. Rebuilding it on a host without
// the era tarball would silently drop era from it and turn that row red, so an
// existing zip is left alone in that case.
const zipPath = join(DEMO, 'real-stack-test.zip');
if (eraStaged || !existsSync(zipPath)) {
  rmSync(zipPath, { force: true });
  execSync(`cd ${JSON.stringify(stage)} && zip -qr ${JSON.stringify(zipPath)} .`);
  console.log(`[real-stack] demo/reference/real-stack-test.zip written${eraStaged ? '' : ' WITHOUT era — its row will report the fixture missing'}`);
} else {
  console.log('[real-stack] demo/reference/real-stack-test.zip kept as is (no era tarball to rebuild it from)');
}

// --- 2. host-side Foundry addon (optional) ----------------------------------
// The page imports forge-lite from a plain directory and its bare imports
// (@noble/*, solc, web-solc, …) resolve upward into the sibling node_modules,
// so the addon is self-contained and the demo's own dependencies stay free
// of it. `npm install` of the tarball is what brings those dependencies in;
// the copy it places under node_modules/@foundry-webc is not the one imported.
const addonRoot = join(DEMO, 'real-stack-host-addon');
if (FORGE_LITE_TGZ && existsSync(FORGE_LITE_TGZ)) {
  rmSync(addonRoot, { recursive: true, force: true });
  const flDir = join(addonRoot, 'forge-lite');
  mkdirSync(flDir, { recursive: true });
  execSync(`tar xzf ${JSON.stringify(FORGE_LITE_TGZ)} -C ${JSON.stringify(flDir)} --strip-components=1`);
  writeFileSync(join(addonRoot, 'package.json'), JSON.stringify({ name: 'real-stack-host-addon', private: true }) + '\n');
  execSync(`npm install --no-audit --no-fund --no-package-lock --ignore-scripts ${JSON.stringify(FORGE_LITE_TGZ)}`, { cwd: addonRoot, stdio: 'inherit' });
  console.log('[real-stack] demo/reference/real-stack-host-addon written');
} else {
  console.log(`[real-stack] FORGE_LITE_TGZ ${FORGE_LITE_TGZ ? `absent at ${FORGE_LITE_TGZ}` : 'not set'} — forge/cast/anvil rows will skip with reason`);
}

rmSync(stage, { recursive: true, force: true });
console.log('[real-stack] DONE');

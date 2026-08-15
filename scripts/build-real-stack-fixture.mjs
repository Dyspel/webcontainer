#!/usr/bin/env node
/**
 * P25 — assemble the real-stack fixture set.
 *
 * Dyspel's frontend runs real tool ports INSIDE the container: the foundry
 * suite (forge/anvil/cast via the kernel dispatcher + the @foundry-webc/
 * forge-lite host addon), anvil-zksync (era-webc, fully in-container), and
 * git (kernel builtin). This script assembles everything those rows need
 * from sources already vendored in this repo plus the era tgz:
 *
 *   demo/real-stack-test.zip        — mounted INTO the container:
 *       counter/src/Counter.sol       minimal forge project
 *       counter/foundry.toml
 *       era/…                         anvil-zksync-webc package (extracted tgz)
 *       rpc-probe.mjs                 in-container JSON-RPC POST helper
 *   demo/real-stack-host-addon/     — imported BY the page (host side):
 *       forge-lite/…                  extracted from assets/foundry/forge-lite.tgz
 *       foundry_evm_bg.wasm           the EVM wasm forge-lite loads
 *
 * Sources are copied, never mutated. Rerun after updating either tgz.
 */
import { execSync } from 'node:child_process';
import { mkdirSync, writeFileSync, copyFileSync, existsSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO = join(ROOT, 'demo');
const ASSETS = join(ROOT, 'packages/webcontainer/assets/foundry');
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
if (existsSync(ERA_TGZ)) {
  const eraDir = join(stage, 'era');
  mkdirSync(eraDir, { recursive: true });
  execSync(`tar xzf ${JSON.stringify(ERA_TGZ)} -C ${JSON.stringify(eraDir)} --strip-components=1`);
  console.log('[real-stack] era package staged');
} else {
  console.log(`[real-stack] WARNING: era tgz absent at ${ERA_TGZ} — era row will report its fixture missing`);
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

execSync(`cd ${JSON.stringify(stage)} && zip -qr ${JSON.stringify(join(DEMO, 'real-stack-test.zip'))} .`);
console.log('[real-stack] demo/real-stack-test.zip written');

// --- 2. host-side addon ------------------------------------------------------
const addonRoot = join(DEMO, 'real-stack-host-addon');
rmSync(addonRoot, { recursive: true, force: true });
const flDir = join(addonRoot, 'forge-lite');
mkdirSync(flDir, { recursive: true });
execSync(`tar xzf ${JSON.stringify(join(ASSETS, 'forge-lite.tgz'))} -C ${JSON.stringify(flDir)} --strip-components=1`);
copyFileSync(join(ASSETS, 'foundry_evm_bg.wasm'), join(addonRoot, 'foundry_evm_bg.wasm'));
console.log('[real-stack] demo/real-stack-host-addon written');

// --- 3. cc-wasm bundle (optional; present only on hosts that have it) -------
// Served directly from demo/cc-wasm/ and fetched+mounted by the page at run
// time, per docs/cc-wasm-install.md's own consumer recipe. NOT zipped into the
// fixture: 13 MB, and double-storing it in the zip buys nothing.
const CC_BUNDLE = process.env.CC_WASM_BUNDLE
  ?? '/data2/code/Dyspel/cwd/monorepo/packages/cc-wasm/dist/webcontainers/webcontainers.js';
if (existsSync(CC_BUNDLE)) {
  mkdirSync(join(DEMO, 'cc-wasm'), { recursive: true });
  // Served as .bin: vite's transform middleware intercepts .js requests and
  // 500s on the 13MB minified bundle ([vite] Internal Server Error, page
  // reloaded mid-row). A non-js extension bypasses transform entirely; the
  // page mounts the BYTES into the VFS, so the served name is irrelevant.
  copyFileSync(CC_BUNDLE, join(DEMO, 'cc-wasm', 'webcontainers.js.bin'));
  console.log('[real-stack] cc-wasm bundle staged (13MB)');
} else {
  console.log(`[real-stack] cc-wasm bundle absent at ${CC_BUNDLE} — its row will skip with reason`);
}

rmSync(stage, { recursive: true, force: true });
console.log('[real-stack] DONE');

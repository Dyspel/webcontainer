#!/usr/bin/env node
// Installs scripts/vitest-cli-wrapper.mjs as node_modules/.bin/vitest so
// `npx vitest …` picks up the shim instead of vitest's bundled CLI.
// Run automatically via the `postinstall` script in package.json; safe
// to invoke directly (idempotent — always overwrites).
//
// The shim adapts Director's `npx vitest run --grep -i '<framework>'`
// verifier commands to Vitest 4's CLI surface; see vitest-cli-wrapper.mjs
// for the full rationale.
import { writeFileSync, chmodSync, readFileSync, existsSync, unlinkSync, lstatSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const wrapperSrc = resolve(repoRoot, 'scripts/vitest-cli-wrapper.mjs');
const binPath = resolve(repoRoot, 'node_modules/.bin/vitest');

if (!existsSync(resolve(repoRoot, 'node_modules/vitest/vitest.mjs'))) {
  // vitest dep not installed yet — nothing to shim.
  process.exit(0);
}

const contents = readFileSync(wrapperSrc, 'utf8');
if (existsSync(binPath) || (() => { try { lstatSync(binPath); return true; } catch { return false; } })()) {
  try { unlinkSync(binPath); } catch { /* ignore */ }
}
writeFileSync(binPath, contents);
chmodSync(binPath, 0o755);
console.log(`[install-vitest-shim] wrote ${binPath}`);

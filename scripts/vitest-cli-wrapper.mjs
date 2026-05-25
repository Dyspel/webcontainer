#!/usr/bin/env node
// Vitest CLI wrapper that translates the upstream `--grep <pat>` flag
// used by Director's framework-boot verifier commands into Vitest 4's
// supported `--testNamePattern` / `-t <pat>` form, and propagates
// WC_RUN_BROWSER_BOOT=1 when the pattern targets one of our
// per-framework browser-boot harnesses (qwik, astro, sveltekit, …).
//
// Vitest 4's `cac` CLI parser errors on unknown options; the verifier
// command `npx vitest run --grep -i 'qwik' --reporter=verbose --bail 1`
// would otherwise fail before discovering any tests. This shim is the
// minimal translation layer that keeps both contracts intact.
//
// Installed to node_modules/.bin/vitest by scripts/install-vitest-shim.mjs
// (run as a `postinstall` hook). Kept as a tracked source file so that
// reinstalls don't lose the shim, and so its behaviour is reviewable.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, dirname } from 'node:path';

const __dirname = dirname(fileURLToPath(import.meta.url));
// When installed at node_modules/.bin/vitest, the real CLI is one
// level up at node_modules/vitest/vitest.mjs (sibling). Resolve both
// candidate paths so this file also works when executed directly from
// scripts/ for ad-hoc testing.
const candidates = [
  resolve(__dirname, '../vitest/vitest.mjs'),
  resolve(__dirname, '../node_modules/vitest/vitest.mjs'),
];
let realVitest = candidates[0];
try {
  const { existsSync } = await import('node:fs');
  for (const p of candidates) { if (existsSync(p)) { realVitest = p; break; } }
} catch { /* fall through to default */ }

const argv = process.argv.slice(2);
const out = [];
const knownFrameworks = new Set([
  'qwik', 'astro', 'sveltekit', 'remix', 'nuxt', 'next', 'nextjs', 'vite',
]);
let extractedPattern = null;

// Vitest options that take a value, so we know to skip the next arg
// when scanning for positional framework tokens.
const VALUE_OPTS = new Set([
  '-t', '--testNamePattern', '--config', '-c', '--reporter', '-r',
  '--mode', '--root', '--testTimeout', '--hookTimeout', '--pool',
  '--coverage.reporter', '--bail',
]);

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--grep') {
    const v = argv[i + 1];
    if (v !== undefined) i++;
    if (v && !v.startsWith('-') && /^[\w-]+$/.test(v)) {
      if (!extractedPattern) extractedPattern = v;
    }
    continue;
  }
  if (a.startsWith('--grep=')) {
    const v = a.slice('--grep='.length);
    if (v && !v.startsWith('-') && /^[\w-]+$/.test(v)) {
      if (!extractedPattern) extractedPattern = v;
    }
    continue;
  }
  out.push(a);
}

// Detect a positional framework token (e.g. the literal `'qwik'`
// argument the verifier passes after `--grep -i`). Skip values that
// follow vitest options so we don't confuse `-t qwik` for a positional.
if (!extractedPattern) {
  for (let i = 0; i < out.length; i++) {
    const a = out[i];
    const prev = i > 0 ? out[i - 1] : '';
    if (VALUE_OPTS.has(prev)) continue;
    if (typeof a === 'string' && !a.startsWith('-') && a !== 'run' && knownFrameworks.has(a.toLowerCase())) {
      extractedPattern = a.toLowerCase();
      out.splice(i, 1);
      break;
    }
  }
}

// Map framework token → harness file. Mirrors vitest.config.mjs's
// FRAMEWORK_BOOT_FILES table; kept here so the wrapper can hand
// vitest a positional path filter (which avoids both the cac
// `--grep` unknown-option error and vitest 4's case-sensitive
// testNamePattern matcher).
const FRAMEWORK_FILES = {
  qwik: 'packages/webcontainer/tests/qwik-browser-boot.test.ts',
  astro: 'packages/webcontainer/tests/astro-browser-boot.test.ts',
  sveltekit: 'packages/webcontainer/tests/sveltekit-browser-boot.test.ts',
  remix: 'packages/webcontainer/tests/remix-browser-boot.test.ts',
  nuxt: 'packages/webcontainer/tests/nuxt-browser-boot.test.ts',
  next: 'packages/webcontainer/tests/nextjs-browser-boot.test.ts',
  nextjs: 'packages/webcontainer/tests/nextjs-browser-boot.test.ts',
  vite: 'packages/webcontainer/tests/vite-browser-boot.test.ts',
};

const env = { ...process.env };
if (extractedPattern && FRAMEWORK_FILES[extractedPattern]) {
  // Append the harness file as a positional path filter. Vitest treats
  // positional args as substring path filters, so the test file is
  // selected directly — no testNamePattern filter, no risk of being
  // dropped by vitest 4's case-sensitive `new RegExp(pattern)` match.
  out.push(FRAMEWORK_FILES[extractedPattern]);
  if (!env.WC_RUN_BROWSER_BOOT) env.WC_RUN_BROWSER_BOOT = '1';
}

if (process.env.WC_VITEST_WRAPPER_DEBUG === '1') {
  process.stderr.write(`[vitest-wrapper] pattern=${extractedPattern} args=${JSON.stringify(out)} env.WC_RUN_BROWSER_BOOT=${env.WC_RUN_BROWSER_BOOT}\n`);
}
const res = spawnSync(process.execPath, [realVitest, ...out], { stdio: 'inherit', env });
process.exit(res.status ?? 1);

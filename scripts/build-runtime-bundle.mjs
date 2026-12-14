#!/usr/bin/env node
/**
 * Bundle src/isolation/runtime-entry.ts into a single self-contained IIFE
 * and emit it as src/isolation/runtime-bundle.generated.ts so the host can
 * hand the isolated runtime to the sandboxed iframe as a string — no
 * runtime fetches, which is what the iframe CSP (connect-src 'none')
 * demands.
 *
 * The generated file IS committed (same policy as the wasm artifacts):
 * consumers of the package must be able to bootIsolated() without running
 * our build. Rebuild with `npm run build:runtime` whenever anything in the
 * runtime graph changes.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const pkgDir = join(repoRoot, 'packages/webcontainer');
const entry = join(pkgDir, 'src/isolation/runtime-entry.ts');
const outTs = join(pkgDir, 'src/isolation/runtime-bundle.generated.ts');

/**
 * Resolve a NATIVE esbuild binary. `npx esbuild` in this workspace hits
 * esbuild-wasm's shim, which fatally OOMs node 18's V8 on a bundle this
 * size — the native binary is required. ESBUILD_BIN overrides.
 */
function resolveEsbuild() {
  const candidates = [
    process.env.ESBUILD_BIN,
    join(pkgDir, 'node_modules/esbuild/bin/esbuild'),
    join(repoRoot, 'node_modules/esbuild/bin/esbuild'),
    join(repoRoot, 'demo/reference/node_modules/esbuild/bin/esbuild'),
    join(repoRoot, 'demo/bash/node_modules/esbuild/bin/esbuild'),
    join(repoRoot, 'examples/server-resident-container/node_modules/esbuild/bin/esbuild'),
  ].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error(
    'No native esbuild binary found (esbuild-wasm cannot handle this bundle). ' +
      'Set ESBUILD_BIN or npm install esbuild in demo/reference/.'
  );
}

// Extend as the dependency graph grows — the build fails loudly with
// "Could not resolve" when a new builtin appears.
const NODE_BUILTIN_ALIASES = ['crypto'];

/**
 * Resolve the esbuild JS API package (sibling of the binary). The JS API
 * is required for the resolve-plugin below — CLI --alias only supports
 * package-style paths.
 */
async function loadEsbuildApi() {
  const bin = resolveEsbuild();
  // .../node_modules/esbuild/bin/esbuild → .../node_modules/esbuild
  const pkgRoot = dirname(dirname(bin));
  process.env.ESBUILD_BINARY_PATH = bin;
  return await import(join(pkgRoot, 'lib/main.js'));
}

/**
 * The bundle embeds esbuild-wasm's JavaScript; the matching .wasm is fetched
 * at run time from the consumer's installed copy. esbuild refuses to start
 * when the two halves differ in version, so the package must depend on the
 * exact version bundled here. A range lets a consumer's install pick a newer
 * patch release, and the sandboxed boot then hangs on the first TypeScript
 * or JSX file.
 */
function assertEsbuildWasmPinned() {
  const spec = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).dependencies?.['esbuild-wasm'];
  const installed = JSON.parse(
    readFileSync(join(pkgDir, 'node_modules/esbuild-wasm/package.json'), 'utf8')
  ).version;
  if (spec !== installed) {
    throw new Error(
      `packages/webcontainer depends on esbuild-wasm "${spec}" but ${installed} is installed and is what ` +
        `gets bundled. Pin the dependency to exactly "${installed}".`
    );
  }
}
assertEsbuildWasmPinned();

const tmp = mkdtempSync(join(tmpdir(), 'wc-runtime-bundle-'));
const outJs = join(tmp, 'runtime-bundle.js');
try {
  const esbuild = await loadEsbuildApi();
  await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'es2020',
    minifyWhitespace: true, // keep identifiers/syntax readable for auditing
    outfile: outJs,
    logLevel: 'warning',
    absWorkingDir: pkgDir,
    plugins: [
      {
        name: 'wc-guest-stubs',
        setup(build) {
          // 1. The generated bundle module itself must NEVER be bundled
          //    into the guest (webcontainer.ts → bootIsolated →
          //    iframe-host → runtime-bundle.generated) or every rebuild
          //    embeds the PREVIOUS bundle string — recursive doubling.
          //    The guest can't boot isolated (realm marker), so an empty
          //    stub is behaviorally identical and keeps the fixpoint.
          build.onResolve({ filter: /runtime-bundle\.generated/ }, () => ({
            path: 'wc-guest-runtime-bundle-stub',
            namespace: 'wc-stub',
          }));
          build.onLoad({ filter: /.*/, namespace: 'wc-stub' }, () => ({
            contents:
              "export const RUNTIME_BUNDLE_SHA256 = 'guest-realm-stub';\n" +
              "export const RUNTIME_BUNDLE_SOURCE = '';\n",
            loader: 'js',
          }));
          // 2. Node builtins reached by CJS deps (isomorphic-git requires
          //    'crypto' for a SHA-1 fallback browsers don't take). Alias
          //    to a Vite-__vite-browser-external-style stub — identical
          //    to what the same-realm vite path serves today.
          const builtinFilter = new RegExp(
            '^(' + NODE_BUILTIN_ALIASES.join('|') + ')$'
          );
          build.onResolve({ filter: builtinFilter }, () => ({
            path: join(pkgDir, 'src/isolation/node-builtin-external.ts'),
          }));
        },
      },
    ],
  });

  const bundle = readFileSync(outJs, 'utf8');
  const sha256 = createHash('sha256').update(bundle).digest('hex');
  const generated = `// AUTO-GENERATED by scripts/build-runtime-bundle.mjs — DO NOT EDIT.
// Rebuild: npm run build:runtime   (bundles src/isolation/runtime-entry.ts)
// sha256(${sha256.slice(0, 16)}…) over ${bundle.length} bytes.

/** Integrity hash of RUNTIME_BUNDLE_SOURCE (hex sha256). */
export const RUNTIME_BUNDLE_SHA256 = ${JSON.stringify(sha256)};

/**
 * The complete isolated-runtime bundle as an IIFE string. Handed to the
 * sandboxed iframe via postMessage at boot; never fetched from a URL.
 */
export const RUNTIME_BUNDLE_SOURCE: string = ${JSON.stringify(bundle)};
`;
  writeFileSync(outTs, generated);
  console.log(
    `runtime bundle: ${(bundle.length / 1024).toFixed(0)}kB → ${outTs} (sha256 ${sha256.slice(0, 16)}…)`
  );
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

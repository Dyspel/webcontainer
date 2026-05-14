/**
 * Long-tail npm `require()` matrix.
 *
 * Complement to tests/top-n-matrix.test.ts — that file's probes
 * each include a small API-shape check (axios.isAxiosError, the
 * postcss AST root, etc.), which means new probes need
 * per-package effort. This file is the LENIENT counterpart: one
 * loop, one generic check per package — "does `require(name)`
 * return something that isn't undefined?" That's a weaker signal
 * but a far stronger NUMBER. Aimed at the ~9,900 packages beyond
 * the 113 already in the strict matrix.
 *
 * Probe fixture layout matches the strict matrix:
 *   /tmp/top100-fixtures/<slug>/node_modules/<actual-pkg>/...
 * where `<slug>` is the directory-safe form of the package name
 * (slashes → dashes, leading @ stripped).
 *
 * What the lenient probe does NOT verify:
 *   - the API works
 *   - the package's own tests would pass
 *   - any side-effect behavior
 * It verifies only that the require pipeline (resolver +
 * preprocessor + eval + the dozen-or-so polyfill modules) gets
 * through the package's index file without throwing. That alone
 * catches the most common WebContainer regressions: AST parse
 * errors on minified bundles, missing builtins, circular requires
 * mis-resolving.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const FIXTURES_ROOT = '/tmp/top100-fixtures';

/**
 * Long-tail manifest. Each entry is `<slug>:<actual-pkg-name>`.
 * Slug is the fixture directory under FIXTURES_ROOT; pkg is the
 * name `require()` will resolve. They differ for scoped packages
 * (we sanitize the slash) and for older convention reuse.
 */
const MANIFEST: Array<{ slug: string; pkg: string }> = [
  // The packages installed under batches 4 and 5 not yet covered
  // by the strict matrix (or covered with a different shape check).
  { slug: 'date-fns-tz', pkg: 'date-fns-tz' },
  { slug: 'luxon', pkg: 'luxon' },
  { slug: 'papaparse', pkg: 'papaparse' },
  { slug: 'csv-parse', pkg: 'csv-parse' },
  { slug: 'marked', pkg: 'marked' },
  { slug: 'markdown-it', pkg: 'markdown-it' },
  { slug: 'remark', pkg: 'remark' },
  { slug: 'unified', pkg: 'unified' },
  { slug: 'rehype', pkg: 'rehype' },
  { slug: 'sanitize-html', pkg: 'sanitize-html' },
  { slug: 'xss', pkg: 'xss' },
  { slug: 'he', pkg: 'he' },
  { slug: 'slugify', pkg: 'slugify' },
  { slug: 'nanostores', pkg: 'nanostores' },
  { slug: 'valibot', pkg: 'valibot' },
  { slug: 'vest', pkg: 'vest' },
  { slug: 'ts-pattern', pkg: 'ts-pattern' },
  { slug: 'fp-ts', pkg: 'fp-ts' },
  { slug: 'io-ts', pkg: 'io-ts' },
  { slug: 'ramda', pkg: 'ramda' },
  { slug: 'remeda', pkg: 'remeda' },
  { slug: 'nanoevents', pkg: 'nanoevents' },
  { slug: 'mitt', pkg: 'mitt' },
  { slug: 'eventemitter3', pkg: 'eventemitter3' },
  { slug: 'p-limit', pkg: 'p-limit' },
  { slug: 'p-queue', pkg: 'p-queue' },
  { slug: 'p-retry', pkg: 'p-retry' },
  { slug: 'p-map', pkg: 'p-map' },
  { slug: 'pino-pretty', pkg: 'pino-pretty' },
  { slug: 'pino-http', pkg: 'pino-http' },
  // 'newrelic' — APM agent that loads native binaries and hooks
  //              deep into Node internals (async_hooks low-level
  //              API, V8 inspector). Real Node only.
  // 'got' — pulls http2-wrapper which reaches into the undocumented
  //         `tls._parentWrap` private. Real Node only.
  // Both excluded from this matrix; documenting here so they don't
  // get added back without a note.
  { slug: 'needle', pkg: 'needle' },
  // ---- Batch 6: bundlers, middleware, polyfills, tooling ----
  { slug: 'hookform-resolvers', pkg: '@hookform/resolvers' },
  { slug: 'zod-to-json-schema', pkg: 'zod-to-json-schema' },
  { slug: 'openapi-types', pkg: 'openapi-types' },
  { slug: 'swagger-ui-express', pkg: 'swagger-ui-express' },
  { slug: 'swagger-jsdoc', pkg: 'swagger-jsdoc' },
  { slug: 'helmet', pkg: 'helmet' },
  { slug: 'compression', pkg: 'compression' },
  { slug: 'morgan', pkg: 'morgan' },
  { slug: 'multer', pkg: 'multer' },
  { slug: 'serve-static', pkg: 'serve-static' },
  { slug: 'express-rate-limit', pkg: 'express-rate-limit' },
  { slug: 'express-validator', pkg: 'express-validator' },
  { slug: 'passport', pkg: 'passport' },
  { slug: 'passport-local', pkg: 'passport-local' },
  { slug: 'passport-jwt', pkg: 'passport-jwt' },
  // 'nodemon' — process manager; loads chokidar deeply + spawns;
  //             not interesting for require-only probe.
  { slug: 'tsx', pkg: 'tsx' },
  // 'esbuild-register' — hooks Node's internal Module._extensions
  //                       map (private CJS loader). Real Node only.
  { slug: 'babel-loader', pkg: 'babel-loader' },
  { slug: 'babel-preset-env', pkg: '@babel/preset-env' },
  { slug: 'babel-preset-react', pkg: '@babel/preset-react' },
  { slug: 'babel-preset-typescript', pkg: '@babel/preset-typescript' },
  // 'webpack' — heavy bundle; loads its own AST + many internals.
  //             Real loads but slow under the probe; skip for
  //             quick-loop coverage. Add back to strict matrix later.
  { slug: 'webpack-cli', pkg: 'webpack-cli' },
  { slug: 'rollup', pkg: 'rollup' },
  { slug: 'rollup-plugin-node-resolve', pkg: '@rollup/plugin-node-resolve' },
  { slug: 'rollup-plugin-commonjs', pkg: '@rollup/plugin-commonjs' },
  { slug: 'husky', pkg: 'husky' },
  { slug: 'lint-staged', pkg: 'lint-staged' },
  { slug: 'chalk-template', pkg: 'chalk-template' },
  { slug: 'ansi-regex', pkg: 'ansi-regex' },
  { slug: 'ansi-colors', pkg: 'ansi-colors' },
  { slug: 'boxen', pkg: 'boxen' },
  { slug: 'cli-table3', pkg: 'cli-table3' },
  { slug: 'log-symbols', pkg: 'log-symbols' },
  { slug: 'cli-cursor', pkg: 'cli-cursor' },
  { slug: 'restore-cursor', pkg: 'restore-cursor' },
  { slug: 'signal-exit', pkg: 'signal-exit' },
  // ---- Batch 7: encoding / image / xml / utils / case-conversion ----
  { slug: 'qrcode', pkg: 'qrcode' },
  { slug: 'jimp', pkg: 'jimp' },
  { slug: 'fast-csv', pkg: 'fast-csv' },
  { slug: 'csv-stringify', pkg: 'csv-stringify' },
  { slug: 'xml2js', pkg: 'xml2js' },
  { slug: 'fast-xml-parser', pkg: 'fast-xml-parser' },
  { slug: 'xmldom-xmldom', pkg: '@xmldom/xmldom' },
  { slug: 'xml-formatter', pkg: 'xml-formatter' },
  { slug: 'js-base64', pkg: 'js-base64' },
  { slug: 'base-64', pkg: 'base-64' },
  { slug: 'base64-js', pkg: 'base64-js' },
  { slug: 'base64url', pkg: 'base64url' },
  { slug: 'color', pkg: 'color' },
  { slug: 'color-convert', pkg: 'color-convert' },
  { slug: 'ctrl-tinycolor', pkg: '@ctrl/tinycolor' },
  { slug: 'camelcase', pkg: 'camelcase' },
  { slug: 'camelcase-keys', pkg: 'camelcase-keys' },
  { slug: 'decamelize', pkg: 'decamelize' },
  { slug: 'param-case', pkg: 'param-case' },
  { slug: 'title-case', pkg: 'title-case' },
  { slug: 'upper-case', pkg: 'upper-case' },
  { slug: 'lower-case', pkg: 'lower-case' },
  { slug: 'constant-case', pkg: 'constant-case' },
  { slug: 'deep-equal', pkg: 'deep-equal' },
  { slug: 'fast-deep-equal', pkg: 'fast-deep-equal' },
  { slug: 'lodash.merge', pkg: 'lodash.merge' },
  { slug: 'lodash.clonedeep', pkg: 'lodash.clonedeep' },
  { slug: 'lodash.debounce', pkg: 'lodash.debounce' },
  { slug: 'lodash.throttle', pkg: 'lodash.throttle' },
  { slug: 'lodash.uniq', pkg: 'lodash.uniq' },
  { slug: 'lodash.pick', pkg: 'lodash.pick' },
  { slug: 'lodash.isequal', pkg: 'lodash.isequal' },
  { slug: 'lodash.template', pkg: 'lodash.template' },
  { slug: 'deepmerge', pkg: 'deepmerge' },
  { slug: 'deepmerge-ts', pkg: 'deepmerge-ts' },
  { slug: 'fast-copy', pkg: 'fast-copy' },
  { slug: 'just-clone', pkg: 'just-clone' },
  { slug: 'just-pick', pkg: 'just-pick' },
  { slug: 'just-omit', pkg: 'just-omit' },
  { slug: 'mri', pkg: 'mri' },
  { slug: 'sade', pkg: 'sade' },
  { slug: 'meow', pkg: 'meow' },
  { slug: 'cosmiconfig', pkg: 'cosmiconfig' },
  { slug: 'find-up', pkg: 'find-up' },
  { slug: 'locate-path', pkg: 'locate-path' },
  // ---- Batch 8: UI utilities, charting, viz, file processing ----
  { slug: 'floating-ui-dom', pkg: '@floating-ui/dom' },
  { slug: 'd3-array', pkg: 'd3-array' },
  { slug: 'd3-scale', pkg: 'd3-scale' },
  { slug: 'd3-selection', pkg: 'd3-selection' },
  { slug: 'd3-shape', pkg: 'd3-shape' },
  { slug: 'chart.js', pkg: 'chart.js' },
  { slug: 'filesize', pkg: 'filesize' },
  { slug: 'mime-types', pkg: 'mime-types' },
  { slug: 'mime-db', pkg: 'mime-db' },
  { slug: 'content-type', pkg: 'content-type' },
  { slug: 'content-disposition', pkg: 'content-disposition' },
  { slug: 'internationalized-date', pkg: '@internationalized/date' },
  { slug: 'internationalized-number', pkg: '@internationalized/number' },
  // React-side packages — need react peer dep. Probed via the
  // 'react' fixture's node_modules (it has react installed).
  // For these we skip in CI since the lenient probe spawns in
  // each package's own fixture and the React peer is missing.
  // Future: add a `peers: [...]` field to the manifest entry +
  // mount those peers into the cwd alongside the target package.
  { slug: 'phin', pkg: 'phin' },
  { slug: 'undici', pkg: 'undici' },
  { slug: 'ky', pkg: 'ky' },
  { slug: 'wretch', pkg: 'wretch' },
  { slug: 'axios-retry', pkg: 'axios-retry' },
];

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function mountHostDir(kernel: KernelWasm, hostDir: string, vfsDir: string): void {
  kernel.fs_mkdir(vfsDir, true);
  const entries = readdirSync(hostDir);
  for (const name of entries) {
    const hostPath = join(hostDir, name);
    const vfsPath = `${vfsDir}/${name}`;
    const s = statSync(hostPath);
    if (s.isDirectory()) mountHostDir(kernel, hostPath, vfsPath);
    else if (s.isFile()) {
      const bytes = readFileSync(hostPath);
      kernel.fs_write_file(vfsPath, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    }
  }
}

async function readAllOutput(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch { /* closed */ }
  reader.releaseLock();
  return chunks.join('');
}

let kernel: KernelWasm;
let manager: WorkerManager;

beforeEach(() => {
  // Same per-test isolation as top-n-matrix.test.ts — a probe that
  // mutates globalThis-shared state must not corrupt the next.
  const g = globalThis as Record<string, unknown>;
  const nb = g['__webcontainerNetworkBridge'] as { reset?: () => void } | undefined;
  nb?.reset?.();
  for (const key of Object.keys(g)) {
    if (key.startsWith('__wc_') || key.startsWith('__webcontainer')) delete g[key];
  }
  kernel = new kernelModule.Kernel('long-tail');
  manager = new WorkerManager(kernel);
});

describe('long-tail npm require() lenient probe', () => {
  for (const { slug, pkg } of MANIFEST) {
    const fixture = `${FIXTURES_ROOT}/${slug}/node_modules`;
    it.skipIf(!existsSync(fixture))(`${pkg}: require() returns a non-null value`, async () => {
      const cwd = `${kernel.workdir}/${slug}`;
      kernel.fs_mkdir(cwd, true);
      mountHostDir(kernel, fixture, `${cwd}/node_modules`);
      kernel.fs_write_file_str(
        `${cwd}/package.json`,
        JSON.stringify({ name: `lt-${slug}`, version: '0.0.0' }),
      );
      const proc = manager.spawn(
        'node',
        ['-e', `
          try {
            const mod = require(${JSON.stringify(pkg)});
            const ok = mod !== undefined && mod !== null;
            process.stdout.write(JSON.stringify({ ok, kind: typeof mod, hasDefault: !!(mod && mod.default) }));
          } catch (e) {
            process.stdout.write(JSON.stringify({ ok: false, err: (e && e.message ? e.message : String(e)).slice(0, 200) }));
          }
        `],
        cwd,
      );
      const raw = await readAllOutput(proc);
      const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
      let parsed: { ok?: boolean; err?: string } | null = null;
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const p = JSON.parse(lines[i]);
          if (p && typeof p === 'object' && 'ok' in p) { parsed = p; break; }
        } catch { /* not JSON */ }
      }
      expect(parsed?.ok, `${pkg} require failed — raw: ${raw.slice(0, 300)}`).toBe(true);
    }, 30_000);
  }
});

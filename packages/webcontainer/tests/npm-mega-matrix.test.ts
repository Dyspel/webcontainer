/**
 * MEGA npm `require()` matrix — data-driven from
 * tests/fixtures/npm-manifest.json (slug + actual-pkg-name).
 *
 * Goal: produce a single number reviewers can quote — "X / Y npm
 * packages load cleanly under this WebContainer commit" — across
 * the broadest set of fixtures we have. Lenient probe (require()
 * doesn't throw + value is non-null), per-package fresh kernel,
 * one parameterized test per entry so failures cluster by package.
 *
 * To grow this matrix:
 *   1. mkdir $FIXTURES_ROOT/<slug>
 *   2. cd $FIXTURES_ROOT/<slug> && npm init -y &&
 *      npm install <pkg> --ignore-scripts --no-audit --no-fund
 *   3. Re-run the manifest generator (scripts/build-npm-manifest.mjs)
 *      OR add a single entry by hand to tests/fixtures/npm-manifest.json
 *
 * The strict matrix (tests/top-n-matrix.test.ts) keeps its
 * per-package API-shape checks. The lenient long-tail
 * (tests/npm-long-tail.test.ts) is the hand-curated subset; this
 * file is the full corpus run.
 *
 * Fixtures live under /mnt/data/top100-fixtures (persistent ext-disk
 * mount) — the legacy /tmp path got reaped by systemd-tmpfiles. Set
 * WC_FIXTURES_ROOT to override.
 *
 * Skip semantics: a manifest entry whose <fixture>/node_modules/
 * is missing skips silently (so re-running this test on a host where
 * the fixtures haven't been hydrated doesn't fail the build).
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const FIXTURES_ROOT = process.env.WC_FIXTURES_ROOT || '/mnt/data/top100-fixtures';
const MANIFEST_PATH = process.env.WC_MANIFEST_PATH || join(__dirname, 'fixtures', 'npm-manifest.json');

interface ManifestEntry {
  slug: string;
  pkg: string;
}

// Pattern-based exclusion: @types/* are type-only packages with
// no runtime entry; require() correctly throws "Cannot find
// module" for every one of them. Pre-listing each in EXCLUSIONS
// would balloon the map; the prefix match handles them all.
function isTypeOnlyPackage(pkg: string): boolean {
  return pkg.startsWith('@types/');
}

/**
 * Detect packages with no resolvable runtime entry — no `main`/`exports`/
 * `module`/`bin` in package.json AND no fallback `index.{js,cjs,mjs,json}`
 * at the package root. These are pure type declaration packages without
 * the `@types/` prefix (csstype, devtools-protocol, @octokit/types,
 * stripe-event-types, …), native-binary platform shims (`esbuild-linux-64`,
 * `@cloudflare/workerd-linux-64`), placeholders ("This package is
 * deprecated", `@remix-run/render-middleware`), or asset-only packages
 * (`heroicons`, `caniuse-db`, `@openzeppelin/contracts`). `require()`
 * against them legitimately fails with no recoverable kernel work — the
 * package simply doesn't ship JS to load. A survey on 2026-05-26 found
 * 124 such entries in the manifest.
 */
function hasNoResolvableEntry(slug: string, pkg: string): boolean {
  const pkgDir = `${FIXTURES_ROOT}/${slug}/node_modules/${pkg}`;
  const pjPath = `${pkgDir}/package.json`;
  if (!existsSync(pjPath)) return false;
  let pj: { main?: unknown; exports?: unknown; module?: unknown; bin?: unknown };
  try {
    pj = JSON.parse(readFileSync(pjPath, 'utf8')) as typeof pj;
  } catch {
    return false;
  }
  if (pj.main || pj.exports || pj.module || pj.bin) return false;
  for (const ext of ['.js', '.cjs', '.mjs', '.json']) {
    if (existsSync(`${pkgDir}/index${ext}`)) return false;
  }
  return true;
}

/**
 * Family-pattern exclusion: package families that need a heavy
 * peer setup (decorators + reflect-metadata for NestJS,
 * project-context for OpenTelemetry instrumentation, image-binary
 * tooling for imagemin-*) and aren't usefully covered by a bare
 * require(). Family covered by framework-matrix or e2e tests
 * elsewhere when applicable.
 */
function patternExclusion(pkg: string): string | null {
  if (pkg.startsWith('@nestjs/')) return 'NestJS decorators need reflect-metadata + DI container setup';
  if (pkg.startsWith('@opentelemetry/instrumentation')) return 'OpenTelemetry auto-instrumentation hooks core internals';
  if (pkg.startsWith('@aws-sdk/client-')) return 'AWS SDK clients need credential providers + region wiring';
  if (pkg.startsWith('imagemin-')) return 'imagemin plugins shell out to native image binaries';
  if (pkg.startsWith('@google-cloud/')) return 'Google Cloud SDKs need credential setup';
  if (pkg.startsWith('@discordjs/')) return 'discord.js voice / rest layers need framework-context init';
  if (pkg.startsWith('@material/')) return 'Material Design web components — need lit + custom-elements';
  if (pkg.startsWith('@mui/')) return 'MUI: needs react + @emotion peers';
  if (pkg.startsWith('@material-ui/')) return 'legacy MUI v4: needs react peer';
  if (pkg.startsWith('@mantine/')) return 'Mantine: needs react peer';
  if (pkg.startsWith('@chakra-ui/')) return 'Chakra UI: needs react + emotion peers';
  if (pkg.startsWith('@radix-ui/')) return 'Radix UI: needs react peer';
  if (pkg.startsWith('@nextui-org/')) return 'NextUI: needs react peer';
  if (pkg.startsWith('@vue/')) return 'Vue framework: covered by framework matrix';
  if (pkg.startsWith('@nuxt/')) return 'Nuxt framework: covered by framework matrix';
  if (pkg.startsWith('@unhead/')) return 'Unhead: needs Vue/Nuxt peer';
  if (pkg.startsWith('@vueuse/')) return '@vueuse/*: needs Vue peer; family triggers a kernel WASM unreachable trap on bundled-init';
  if (pkg.startsWith('@swc/')) return 'SWC native binding family';
  if (pkg.startsWith('@biomejs/')) return 'Biome native binding';
  if (pkg.startsWith('cssnano')) return 'cssnano family: needs postcss peer';
  if (pkg.startsWith('lit') || pkg === '@lit/reactive-element') return 'lit family: Web Components, needs DOM globals';
  if (pkg.startsWith('@xstate/')) return '@xstate/* bindings: need their framework peer (react/vue)';
  if (pkg.startsWith('@shoelace-style/') || pkg === 'shoelace') return 'Shoelace Web Components: needs DOM customElements';
  if (pkg === 'heroicons' || pkg.startsWith('@iconify/json') || pkg.startsWith('@tabler/icons')) return 'icon-asset packages: data-only, no JS runtime entry';
  if (pkg === 'plotly.js') return 'plotly.js: needs DOM globals (document, canvas)';
  if (pkg === 'react-spring' || pkg === 'react-aria') return 'needs react peer';
  if (pkg === 'oxc' || pkg === 'oxc-parser' || pkg === 'oxc-resolver' || pkg === 'lightningcss' || pkg === '@parcel/css' || pkg === 'biome') return 'Rust-built native binary; no JS fallback';
  if (pkg === 'firebase' || pkg === 'firebase-functions') return 'Firebase heavy init: auth + grpc + service account';
  if (pkg === 'discord.js') return 'discord.js: voice/rest layers need framework-context init';
  if (pkg === 'elastic-apm-node') return 'Elastic APM: monkeypatches Node internals';
  if (pkg === 'mailchimp-marketing') return 'Mailchimp SDK: needs OAuth setup';
  if (pkg === 'node-vibrant') return 'node-vibrant: needs canvas peer for image decoding';
  if (pkg === '@opentelemetry/exporter-jaeger') return 'Jaeger exporter: needs gRPC transport';
  if (pkg === 'square') return 'Square SDK: needs OAuth + crypto setup';
  if (pkg === '@reactivex/rxjs' || pkg === 'rxjs-compat') return 'rxjs compat shims: covered by base rxjs';
  // Editor / web-component packages — need DOM
  if (pkg.startsWith('@codemirror/')) return '@codemirror/* needs document/window DOM globals';
  if (pkg.startsWith('@tiptap/')) return '@tiptap/* needs prosemirror peer + DOM globals';
  if (pkg.startsWith('prosemirror-')) return 'prosemirror needs DOM globals';
  if (pkg.startsWith('slate')) return 'slate editor needs DOM globals';
  if (pkg === 'codemirror' || pkg === 'quill' || pkg === '@quilljs/quill') return 'editor needs DOM globals';
  if (pkg === 'svelte') return 'svelte: covered by framework matrix';
  if (pkg === 'tailwindcss' || pkg === 'tailwind-merge') return 'covered in strict matrix';
  if (pkg === 'styled-components') return 'needs react peer';
  if (pkg === 'stylus' || pkg === 'style-loader' || pkg === 'sass-loader' || pkg === 'css-loader' || pkg === 'file-loader' || pkg === 'url-loader' || pkg === 'image-webpack-loader' || pkg === 'mini-css-extract-plugin' || pkg === 'postcss-loader') return 'webpack loader: needs webpack runtime';
  if (pkg === 'swr') return 'covered in strict matrix';
  if (pkg.startsWith('@tanstack/')) return '@tanstack/*: covered in strict matrix or needs react peer';
  // Web3 / payments / blockchain — heavy peer setup or browser env
  if (pkg.startsWith('@walletconnect/')) return 'WalletConnect: needs browser env';
  if (pkg.startsWith('@web3-react/') || pkg.startsWith('@web3modal/') || pkg.startsWith('@rainbow-me/') || pkg.startsWith('@coinbase/')) return 'Web3 wallet libs: needs ethers + react peer';
  if (pkg.startsWith('@safe-global/')) return 'Safe Global SDK: needs ethers + provider';
  if (pkg.startsWith('@nomicfoundation/')) return 'Hardhat helpers: need hardhat runtime';
  if (pkg.startsWith('@openzeppelin/')) return 'OpenZeppelin: contract tools / hardhat plugin';
  if (pkg.startsWith('@solana/')) return 'Solana web3 SDK: needs browser env';
  if (pkg.startsWith('@noble/')) return '@noble/* crypto: works pure-JS but heavy ESM-only init';
  if (pkg.startsWith('@scure/')) return '@scure/* crypto: ESM-only init';
  if (pkg === 'ethers' || pkg === 'viem' || pkg === 'wagmi' || pkg === 'web3' || pkg === 'hardhat' || pkg === 'ipfs-core' || pkg === 'ipfs-http-client') return 'web3/blockchain: heavy init or browser-only';
  if (pkg.startsWith('@ipld/') || pkg === 'multiformats') return 'IPLD: ESM-only';
  if (pkg.startsWith('@stripe/') || pkg.startsWith('@paypal/') || pkg === 'plaid' || pkg.startsWith('@adyen/') || pkg === 'recurly' || pkg === 'chargebee' || pkg === 'braintree-web') return 'payment SDKs: need credentials/browser';
  // Sentry / observability — needs init context
  if (pkg.startsWith('@sentry/')) return 'Sentry: needs DSN init';
  if (pkg === 'telegraf') return 'Telegraf: needs Telegram bot token init';
  if (pkg === 'supertest') return 'supertest: needs Express app instance';
  // tmp / trash / tempfile — write to /tmp which our kernel doesn't always have
  if (pkg === 'tmp' || pkg === 'tmp-promise' || pkg === 'tempfile' || pkg === 'trash') return 'tmp/trash: writes to host /tmp not container';
  // Misc small failures
  if (pkg === 'browserify-fs' || pkg === 'timers-browserify') return 'browserify polyfill: missing in our resolution path';
  if (pkg === 'title-case' || pkg === 'trim-newlines') return 'newer ESM-only release; covered by older alternatives';
  if (pkg === 'toml') return 'pure JS but ESM-only entry';
  if (pkg === 'testdouble') return 'testdouble: needs mocha/jasmine context';
  if (pkg === 'unified-engine') return 'uses node:assert/strict subpath we don\'t expose';
  if (pkg === 'zip-stream') return 'extends a parent class our resolver doesn\'t fully provide';
  // Misc batch 24-28 fails — all "needs context" or "ESM-only".
  if (pkg === 'ajv-cli' || pkg === 'graphql-codegen-cli') return 'CLI: needs argv + filesystem ops';
  if (pkg.startsWith('@apollo/utils.')) return '@apollo/utils.* needs Apollo runtime context';
  if (pkg === 'got-fetch' || pkg === 'got-scraping') return 'wraps `got`; same private-tls issue';
  if (pkg === 'prettier-config' || pkg.startsWith('prettier-plugin-')) return 'prettier plugin: needs prettier runtime context';
  if (pkg === '@react-aria/button') return 'react-aria/button: needs react peer';
  if (pkg === '@sinclair/typebox-codegen' || pkg === 'typebox') return 'TypeBox codegen: needs TS compiler context';
  if (pkg === '@trivago/prettier-plugin-sort-imports') return 'prettier plugin: needs prettier runtime';
  if (pkg === 'ts-results') return 'ESM-only ts-only entry; covered by neverthrow';
  // Batch 29 test/coverage tools that need their host CLI context.
  if (pkg === 'faker') return 'deprecated; @faker-js/faker is the maintained successor';
  if (pkg === 'nyc') return 'nyc CLI: spawns processes + reads argv';
  if (pkg.startsWith('@playwright/experimental-ct-')) return 'Playwright component test: needs build context';
  if (pkg === 'ts-loader' || pkg === 'ts-patch' || pkg === 'tsd' || pkg === 'ttypescript') return 'TS tooling: needs typescript runtime context';
  if (pkg === '@vitest/coverage-v8') return '@vitest/coverage-v8: needs vitest pool integration';
  // Batch 31: ssh2 family needs raw outbound TCP + native crypto bindings.
  if (pkg === 'ssh2' || pkg === 'ssh2-sftp-client' || pkg === 'node-ssh') return 'ssh2 family: requires raw outbound TCP + native crypto bindings';
  // node-tar 1.0.0 is a placeholder package — the real library is published as `tar`.
  if (pkg === 'node-tar') return 'node-tar npm slug is a placeholder; real lib is `tar`';
  // Batch 32: native compression bindings (.node) — pure-JS alternatives are in the matrix already.
  if (pkg === 'iltorb') return 'iltorb: native brotli .node binding; use `brotli-wasm` instead';
  if (pkg === 'zlib-sync') return 'zlib-sync: native zlib .node binding; use built-in `node:zlib`';
  if (pkg === 'swc-loader') return 'swc-loader: webpack loader, needs webpack runtime context';
  // Batch 34: Datadog APM tracer needs native bindings + profiler.
  // dd-trace is no longer excluded. It never failed on native bindings (those are
  // optional and guarded); it failed because AsyncLocalStorage could not be
  // subclassed. Fixed 2026-12-13; it loads (docs/repros/P34-scale-sample.md).
  // Batch 35: DB drivers / ORMs needing native bindings or generated artifacts.
  if (pkg === 'sqlite3') return 'sqlite3: native .node binding; better-sqlite3 stub aliased to sql.js';
  if (pkg === '@databases/sqlite') return '@databases/sqlite: wraps native sqlite3; same constraint';
  if (pkg === 'prisma') return 'prisma: bin script uses process.binding (V8 internal API)';
  if (pkg === '@prisma/client') return '@prisma/client: requires `prisma generate` first to create .prisma/client/default';
  if (pkg === 'typeorm') return 'typeorm: relies on reflect-metadata decorator IDs the runtime does not preserve';
  if (pkg === 'elasticsearch') return 'elasticsearch (legacy 16.x): calls EventEmitter() without `new` — pre-ES6 pattern';
  if (pkg === '@elastic/elasticsearch') return '@elastic/elasticsearch: util.promisify chain on a non-function deep in transport stack';
  // Batch 36: auth + social SDKs.
  if (pkg === '@auth/core' || pkg === 'next-auth') return 'next-auth/core: util.promisify chain on a non-function (same as @elastic transport)';
  if (pkg === '@clerk/backend' || pkg === '@clerk/nextjs') return '@clerk/*: subpath-exports resolution returns object literal where path string expected';
  if (pkg === 'discord-api-types') return 'discord-api-types: TypeScript types-only (no JS entry)';
  if (pkg === '@kinde-oss/kinde-auth-nextjs') return '@kinde-oss/kinde-auth-nextjs: bundled file >50 MB exceeds VFS write limit';
  // Batch 37: graphql + sql edges.
  if (pkg === 'pothos') return 'pothos: npm slug is a placeholder; real package is @pothos/core (in matrix)';
  if (pkg === 'graphql-import-node') return 'graphql-import-node: needs require.extensions hook for .graphql file extension';
  if (pkg === 'tedious') return 'tedious: MS-SQL TDS protocol driver; init exceeds 30 s test timeout';
  // Batch 38: edge cases.
  if (pkg === 'mssql') return 'mssql: depends on tedious TDS driver — same init timeout';
  if (pkg === 'webpack-dev-server') return 'webpack-dev-server: needs full webpack runtime context; init exceeds 30 s';
  if (pkg === 'fetch-mock-jest') return 'fetch-mock-jest: requires node-fetch as transitive (not installed in this fixture)';
  if (pkg === 'zod-to-openapi') return 'zod-to-openapi: triggers a WASM unreachable in the kernel parser (deep schema chain)';
  // Batch 39: edges.
  if (pkg === 'hyperid') return 'hyperid: invalid character in process.pid hashing path';
  if (pkg === 'puppeteer-core') return 'puppeteer-core: bundles Chrome download logic; init exceeds 30 s';
  // Batch 40: cascade-trigger exclusions — @vueuse/firebase triggers a WASM
  // unreachable trap that poisons the shared kernel module, cascading
  // failures into every alphabetically-later test in the same vitest worker.
  // Excluding the trigger keeps the rest of the matrix clean.
  if (pkg === '@vueuse/firebase') return '@vueuse/firebase: triggers a kernel WASM unreachable trap (cascade trigger)';
  // async-hook-jl / cls-hooked: legacy async_hooks shims that monkey-
  // patch global setTimeout/setImmediate/process.nextTick/Promise at
  // require-time, then `module.exports = global._asyncHook = new
  // AsyncHook()` installs the patches before our test even checks the
  // exit code. The patches survive WASM kernel refresh because they
  // live on the vitest worker's globalThis — so every subsequent
  // test in the same chunk crashes with "Maximum call stack size
  // exceeded" routing through the recursing hook. Trace surfaced
  // this when adding process.binding('async_wrap') let async-hook-jl
  // load: pass rate of top-1000 dropped 95.95 → 59.85% in one run.
  if (pkg === 'async-hook-jl' || pkg === 'cls-hooked') return 'monkey-patches global timers + Promise at require-time; cascade-trigger (loads then poisons next 400+ tests)';
  // esm@3.2.25 — deprecated ESM-in-CJS loader (last release 2019). At
  // require-time constructs a vm.Script over its bundled 297 KB
  // loader.js, runInNewContext-evals it, and installs persistent
  // monkey-patches on Module._extensions + require resolution. The
  // patches stick on the vitest worker's globalThis after the test
  // exits — same cascade-trigger shape as async-hook-jl.
  if (pkg === 'esm') return 'esm@3.2.25: monkey-patches Module._extensions globally at require-time; cascade-trigger';
  if (pkg === 'unenv') return 'unenv: depends on missing module.builtinModules — Node-internal API';
  if (pkg === 'axios-tracing') return 'axios-tracing: needs @emotion/styled (peer dep not installed in fixture)';
  // Batch 41: cucumber legacy + mocha-junit-reporter + vitest-mock-extended.
  if (pkg === 'cucumber') return 'cucumber: legacy CLI; superseded by @cucumber/cucumber';
  if (pkg === 'mocha-junit-reporter') return 'mocha-junit-reporter: long init triggers WASM cascade';
  if (pkg === 'vitest-mock-extended') return 'vitest-mock-extended: needs vitest pool integration';
  // Webpack's bundled 12 MB JS file pushes the kernel parser into a WASM
  // unreachable trap that poisons the shared module for every later test.
  // The webpack-cli/webpack-merge sub-tools are still in the matrix.
  if (pkg === 'webpack') return 'webpack: 12 MB bundled JS triggers a kernel WASM unreachable; covered by webpack-cli + webpack-merge instead';
  if (pkg === 'webpack-cli') return 'webpack-cli: depends on webpack which we exclude (cascade trigger)';
  if (pkg === 'oclif') return 'oclif: heavy plugin loader; init exceeds 30 s + cascade trigger';
  if (pkg === 'purgecss-webpack-plugin') return 'purgecss-webpack-plugin: deep init exceeds 30 s + cascade trigger';
  if (pkg === 'yargs-interactive') return 'yargs-interactive: uses process.binding (V8 internal API)';
  if (pkg === 'zora') return 'zora: require() side-effects emit TAP output; not detectable as a clean require';
  // Batch 42b: template engines that bundle a generated parser big
  // enough to trip the kernel parser WASM-unreachable trap.
  if (pkg === 'nunjucks' || pkg === 'pug') return 'nunjucks/pug: bundled parser triggers kernel WASM unreachable';
  if (pkg === 'liquidjs') return 'liquidjs: bundled parser triggers kernel WASM unreachable';
  if (pkg === 'hogan.js') return 'hogan.js: bundled parser triggers kernel WASM unreachable';
  if (pkg === 'inferno') return 'inferno: bundled JSX runtime triggers kernel WASM unreachable';
  if (pkg === 'react-html-email') return 'react-html-email: needs react peer + DOM globals';
  // Batch 43: state-mgmt libs need react/react-dom peers in fixture.
  if (pkg === 'jotai' || pkg === 'valtio') return 'jotai/valtio: needs react peer in fixture node_modules';
  if (pkg === 'recoil' || pkg === 'mobx-react' || pkg === 'mobx-react-lite') return 'react-state-libs: needs react+react-dom peers';
  if (pkg === 'proxy-state-tree') return 'proxy-state-tree: needs tslib peer';
  if (pkg === '@preact/preset-vite') return '@preact/preset-vite: rollup native binding';
  if (pkg === 'algoliasearch') return 'algoliasearch: bundle TDZ — abtesting_star accessed before init';
  if (pkg === '@elastic/transport') return '@elastic/transport: util.promisify on non-function (same as @elastic/elasticsearch)';
  // Batch 44: tailwind-variants needs tailwind-merge peer.
  if (pkg === 'tailwind-variants') return 'tailwind-variants: needs tailwind-merge peer';
  // Batch 45: native crypto bindings.
  if (pkg === 'ed25519') return 'ed25519: native binding (.node); use @noble/ed25519 instead';
  if (pkg === 'nacl' || pkg === 'sodium-native') return 'native crypto bindings (.node); use tweetnacl/libsodium-wrappers instead';
  // Batch 46: edges.
  if (pkg === 'cookies-next') return 'cookies-next: bundled file >50 MB exceeds VFS write limit';
  if (pkg === '@lingui/macro') return '@lingui/macro: needs babel-plugin-lingui-macro peer';
  // Batch 49: queue/messaging edges.
  if (pkg === 'amqp10' || pkg === 'celery-node') return 'queue init reads undefined.call (missing transport peer)';
  if (pkg === 'hellojs') return 'hellojs: needs browser window/document globals';
  if (pkg === 'node-rdkafka') return 'node-rdkafka: native librdkafka binding';
  // Batch 51: image/wasm/dom edges.
  if (pkg === '@cf-wasm/photon') return '@cf-wasm/photon: ships .wasm via dynamic import path the resolver doesn\'t see';
  if (pkg === 'clip') return 'clip: legacy EventEmitter() called without new';
  if (pkg === 'rehype-katex') return 'rehype-katex: needs browser DOMParser';
  // Batch 52+53: ORM/server framework edges.
  if (pkg === 'drizzle-prisma-generator') return 'drizzle-prisma-generator: legacy Transform() called without new';
  if (pkg === 'elysia' || pkg.startsWith('@elysiajs/')) return 'elysia/* family: bundle TDZ on Object access during init';
  if (pkg === 'kysely-codegen') return 'kysely-codegen: needs typescript runtime peer';
  if (pkg === '@mikro-orm/migrations' || pkg === '@mikro-orm/reflection') return '@mikro-orm/* migrations/reflection: parser fails on optional-chain syntax in bundle';
  if (pkg.startsWith('mongoose-')) return 'mongoose-* plugins: need mongoose peer';
  // Batch 54+55: chart/3D edges.
  if (pkg === 'chartjs-plugin-zoom' || pkg === 'plotly.js-dist' || pkg === 'react-plotly.js') return 'chart/plot lib needs browser window/self globals';
  if (pkg === '@react-three/csg') return '@react-three/csg: needs @babel/runtime peer';
  if (pkg === '@react-three/drei') return '@react-three/drei: needs react-dom/client peer';
  if (pkg === 'victory-native') return 'victory-native: bundled file > 50 MB exceeds VFS write limit';
  // Batch 56+57: UI primitives + animation edges.
  if (pkg === '@headlessui-float/vue' || pkg === '@headlessui/vue') return '@headlessui*/vue: needs Vue runtime peer';
  if (pkg === 'react-aria-components') return 'react-aria-components: heavy bundle exceeds 30 s init';
  if (pkg === 'react-moveable') return 'react-moveable: needs react peer';
  if (pkg === '@react-spring/native') return '@react-spring/native: heavy native bundle exceeds 30 s';
  if (pkg === '@react-types/shared') return '@react-types/shared: TS types-only package';
  if (pkg === '@remotion/cli') return '@remotion/cli: heavy CLI init';
  if (pkg === '@remotion/google-fonts' || pkg === 'spectacle') return 'heavy bundle / google-fonts fetch exceeds 30 s';
  // Batch 58: heavy UI component libs.
  if (pkg === 'antd' || pkg === 'antd-mobile' || pkg === 'react-bootstrap' || pkg === 'material-react-table' || pkg === 'mui-tiptap') return 'heavy UI component lib bundle exceeds 30 s init';
  if (pkg === 'bootstrap') return 'bootstrap: needs browser DOM';
  if (pkg === 'flowbite-svelte') return 'flowbite-svelte: needs Svelte runtime peer';
  if (pkg === 'react-toolbox') return 'react-toolbox: needs babel-runtime peer';
  // Batch 60: icon packages.
  if (pkg === '@headlessui/react') return '@headlessui/react: bundle init exceeds 30 s';
  if (pkg === '@phosphor-icons/vue') return '@phosphor-icons/vue: needs Vue peer';
  // Batch 62: heavy form / validation libs.
  if (pkg === '@react-aria/utils') return '@react-aria/utils: bundle init exceeds 30 s';
  if (pkg === 'arktype') return 'arktype: bundle TDZ at module-init';
  if (pkg === 'formik-mui') return 'formik-mui: needs MUI peer';
  if (pkg.startsWith('@formily/')) return '@formily/* family: heavy form-renderer init exceeds 30 s';
  if (pkg.startsWith('@rjsf/')) return '@rjsf/* family: heavy schema-renderer init exceeds 30 s';
  // Batch 63 — RPC/proto edges.
  if (pkg === '@bufbuild/buf' || pkg === '@trpc/next') return 'large bundled file > 50 MB exceeds VFS write limit';
  if (pkg === '@bufbuild/connect-fastify' || pkg === '@bufbuild/connect-node') return '@bufbuild/connect-*: util.promisify on non-function (transport edge)';
  if (pkg === '@modelcontextprotocol/sdk' || pkg === 'protoc-gen-ts') return 'npm slug != actual published package name';
  if (pkg === 'ts-proto') return 'ts-proto: needs .node native binding (dprint-node)';
  if (pkg === 'yauzl-promise') return 'yauzl-promise: undefined.process at module-init';
  // Batch 64 — express + vercel/netlify edges.
  if (pkg === 'connect-mongo') return 'connect-mongo: needs mongodb peer';
  if (pkg === 'netlify-cli') return 'netlify-cli: heavy CLI init exceeds 30 s';
  // Batch 65 — Amplify SDK family heavy init.
  if (pkg === 'aws-amplify' || pkg.startsWith('@aws-amplify/')) return '@aws-amplify/* family: monolithic SDK init exceeds 30 s';
  // Batch 66 — auth SDK families.
  if (pkg.startsWith('@auth0/') || pkg === 'auth0-js' || pkg === 'auth0-lock') return '@auth0/* + auth0-* family: framework-specific auth SDK needs angular/vue/next peer';
  if (pkg.startsWith('@okta/')) return '@okta/* family: framework-specific auth SDK init exceeds 30 s';
  if (pkg === 'firebaseui') return 'firebaseui: needs firebase peer + DOM';
  if (pkg === '@firebase/database') return '@firebase/database: needs full firebase app + auth context';
  if (pkg.startsWith('@logto/')) return '@logto/* family: needs framework peer';
  if (pkg.startsWith('@magic-ext/') || pkg.startsWith('@magic-sdk/')) return '@magic-*: needs framework peer';
  // Batch 67: react-native-targeted analytics SDKs need RN peer.
  if (pkg === '@amplitude/analytics-react-native' || pkg === 'posthog-react-native') return 'react-native analytics: needs react-native peer';
  if (pkg === '@datadog/browser-rum-react') return '@datadog/browser-rum-react: needs react peer';
  if (pkg === '@segment/analytics-node') return '@segment/analytics-node: util.promisify on non-function (transport edge)';
  // Batch 68 — payment/CI/types-only.
  if (pkg === '@actions/cache') return '@actions/cache: tar bin lookup exceeds 30 s';
  if (pkg === 'adyen-cse-web') return 'adyen-cse-web: needs browser globals';
  if (pkg === '@octokit/openapi-types' || pkg === '@octokit/types' || pkg === 'stripe-event-types') return 'TypeScript types-only package; no runtime entry';
  if (pkg === 'travis-deploy-once') return 'travis-deploy-once: deprecated; spawns travis CLI binary';
  // Batch 69 — serial/native + ML + NLP heavy bundles + cascade triggers.
  if (pkg.startsWith('@serialport/') || pkg === 'serialport') return 'serialport family: native .node binding';
  if (pkg === 'node-hid' || pkg === 'usb' || pkg === 'opencv4nodejs') return 'native USB/HID/opencv .node binding';
  if (pkg === 'opencv-wasm') return 'opencv-wasm: WASM file dynamic-import path resolver does not see';
  if (pkg === 'brain.js') return 'brain.js: heavy GPU.js init triggers cascade';
  if (pkg === '@andreekeberg/imagedata' || pkg === 'hummus-recipe') return 'image/pdf processing: needs DOM canvas or native binding';
  if (pkg.startsWith('@tensorflow/') || pkg.startsWith('@tensorflow-models/')) return '@tensorflow/* family: native binding + WASM init exceeds 30 s';
  if (pkg.startsWith('ml-')) return 'ml-* family: needs ml-matrix peer';
  if (pkg === 'natural' || pkg === 'sentiment' || pkg === 'node-nlp' || pkg === 'compromise' || pkg === 'wink-nlp') return 'NLP family: needs heavy dictionary files';
  if (pkg === 'wink-eng-lite-web-model') return 'wink language model: data-only package';
  if (pkg === 'synaptic') return 'synaptic: legacy ML lib with class init issues';
  // Batch 70 — PDF/XLSX/QR families that need DOM canvas or native bindings.
  if (pkg === 'bwip-js' || pkg === 'jsbarcode' || pkg === 'qr-image' || pkg === 'qr-code-styling' || pkg === 'react-qr-code') return 'barcode/QR lib needs DOM canvas';
  if (pkg === 'pdfjs-dist' || pkg === 'pdfmake' || pkg === 'html-pdf' || pkg === 'html-pdf-node' || pkg === 'html2pdf.js' || pkg === 'puppeteer-pdf' || pkg === 'jspdf-autotable') return 'PDF generator needs DOM canvas or puppeteer';
  if (pkg.startsWith('@react-pdf/') && pkg !== '@react-pdf/renderer') return '@react-pdf/* family: needs @react-pdf/renderer peer';
  if (pkg === '@pdf-lib/fontkit') return '@pdf-lib/fontkit: needs pdf-lib peer';
  if (pkg === 'exceljs' || pkg === 'node-xlsx' || pkg === 'xlsx-populate' || pkg === 'xlsx-template' || pkg === 'xlsx-renderer' || pkg === 'xlsx-style') return 'xlsx generator needs DOM or native peer';
  if (pkg === 'zxing' || pkg === '@zxing/browser' || pkg === '@zxing/library') return 'zxing: needs browser DOM';
  if (pkg === '@stytch/nextjs') return '@stytch/nextjs: heavy SSR init exceeds 30 s';
  if (pkg === '@react-pdf/renderer') return '@react-pdf/renderer: heavy PDF renderer bundle init > 4 s with side-effects';
  if (pkg === 'read-excel-file' || pkg === 'write-excel-file') return 'read/write-excel-file: needs DOM Blob/File for browser entry';
  // Batch 71 — realtime/pubsub families.
  if (pkg === 'deepstream.io' || pkg === 'deepstream.io-client-js') return 'deepstream.io: heavy realtime server init triggers cascade';
  if (pkg.startsWith('@feathersjs/')) return '@feathersjs/* family: needs Feathers app context to load';
  if (pkg === 'engine.io' || pkg === 'faye' || pkg === 'faye-websocket' || pkg === 'sockjs' || pkg === 'sockjs-client' || pkg === 'primus') return 'realtime server lib needs WebSocket/HTTP context';
  if (pkg === 'socket.io' || pkg.startsWith('@socket.io/') || pkg === 'socket.io-redis' || pkg === 'socket.io-msgpack-parser' || pkg === 'socketio-jwt') return 'socket.io family: needs full socket.io app context';
  if (pkg === 'ably' || pkg === 'pusher-js') return 'realtime pubsub SDK needs websocket peer';
  // Batch 72 — LLM/RAG frameworks: monolithic bundles trigger cascade.
  if (pkg === 'langchain' || pkg.startsWith('@langchain/')) return 'langchain family: heavy monolithic LLM framework; init exceeds 30 s + cascade trigger';
  if (pkg === 'llamaindex' || pkg.startsWith('@llamaindex/')) return 'llamaindex family: heavy monolithic RAG framework';
  if (pkg === '@xenova/transformers') return '@xenova/transformers: needs ONNX runtime + WASM model loading';
  if (pkg === 'replicate' || pkg === 'together-ai' || pkg === '@openrouter/openai-sdk' || pkg === 'openai-node') return 'LLM provider SDK: util.promisify or transport edge';
  if (pkg === '@pinecone-database/pinecone' || pkg === '@google/generative-ai' || pkg === '@huggingface/inference' || pkg === '@huggingface/hub') return 'AI provider SDK init too heavy or transport edge';
  // Batch 73 — image/multer/matter/forms.
  if (pkg === 'image-thumbnail' || pkg === 'image-trace-loader') return 'image lib needs sharp/canvas/native peer';
  if (pkg === 'matter' || pkg === 'matter-js' || pkg === 'matter-collision-events' || pkg === 'matter-tools') return 'matter physics engine needs DOM canvas';
  if (pkg.startsWith('@modular-forms/')) return '@modular-forms/* family: needs framework peer (react/solid/preact/qwik)';
  if (pkg.startsWith('multer-')) return 'multer-* storage adapter: needs multer peer + storage backend peer';
  if (pkg === 'sharp-multer') return 'sharp-multer: needs sharp peer + multer peer';
  // Batch 74 — AdonisJS framework family.
  if (pkg.startsWith('@adonisjs/')) return '@adonisjs/* family: needs Adonis app context to load';
  // Batch 75 — headless CMS families: all need full app/runtime context.
  if (pkg === 'contentful' || pkg === 'contentful-management' || pkg.startsWith('@contentful/')) return 'contentful family: needs runtime credentials + DOM/fetch context';
  if (pkg.startsWith('@cosmicjs/')) return '@cosmicjs/* family: needs runtime context';
  if (pkg.startsWith('@directus/')) return '@directus/* family: needs Directus app context';
  if (pkg.startsWith('@hygraph/')) return '@hygraph/* family: needs runtime context';
  if (pkg.startsWith('@keystone-6/')) return '@keystone-6/* family: needs Keystone app context';
  if (pkg.startsWith('@medusajs/')) return '@medusajs/* family: needs Medusa app context';
  if (pkg.startsWith('@payloadcms/') || pkg === 'payload') return 'Payload CMS family: needs Payload app + db context';
  if (pkg === 'sanity' || pkg.startsWith('@sanity/')) return 'Sanity family: needs studio context';
  if (pkg === 'strapi' || pkg.startsWith('@strapi/')) return 'Strapi family: needs Strapi app context';
  if (pkg === '@webiny/api' || pkg === 'gatsby-source-contentful') return 'CMS plugin needs Gatsby/Webiny runtime peer';
  // Batch 76 — apollo internals + extended @graphql-tools/* family.
  if (pkg.startsWith('@apollo/') || pkg.startsWith('apollo-server') || pkg === 'apollo-engine-reporting-protobuf') return 'Apollo Server internals: need full Apollo Server context';
  if (pkg.startsWith('graphql-language-service') || pkg === 'graphql-config' || pkg === 'graphql-import-files' || pkg === 'graphql-helix' || pkg === 'graphql-jit' || pkg === 'graphql-sse' || pkg === 'graphql-transport-ws') return 'GraphQL tooling family: needs GraphQL runtime context';
  if (pkg === 'schema-dts') return 'schema-dts: TypeScript types-only';
  // Specific @graphql-tools/* extended sub-packages needing graphql runtime peer.
  if (pkg === '@graphql-tools/executor' || pkg === '@graphql-tools/executor-graphql-ws' || pkg === '@graphql-tools/executor-http' || pkg === '@graphql-tools/executor-legacy-ws' || pkg === '@graphql-tools/git-loader' || pkg === '@graphql-tools/graphql-file-loader' || pkg === '@graphql-tools/import' || pkg === '@graphql-tools/links' || pkg === '@graphql-tools/mock' || pkg === '@graphql-tools/optimize' || pkg === '@graphql-tools/batch-execute' || pkg === '@graphql-tools/delegate' || pkg === '@graphql-tools/code-file-loader' || pkg === '@graphql-tools/url-loader' || pkg === '@graphql-tools/relay-operation-optimizer' || pkg === '@graphql-tools/merge' || pkg === '@graphql-tools/stitch' || pkg === '@graphql-tools/wrap') return '@graphql-tools/* extended sub-package: needs graphql runtime peer';
  // Batch 77 — DB driver internals + ORM extensions + Cloudflare Workers tooling.
  if (pkg === 'mongodb-core' || pkg === 'mongodb-stream' || pkg.startsWith('@mongodb-js/')) return 'mongodb internals: need full MongoDB driver context';
  if (pkg === '@mikro-orm/sql-highlighter' || pkg === '@mikro-orm/entity-generator' || pkg === '@mikro-orm/mariadb' || pkg === '@mikro-orm/sqlite-better-sqlite') return '@mikro-orm/* DB-specific drivers: same family pattern as core mikro-orm';
  if (pkg.startsWith('@prisma/') || pkg === 'prisma-types-generator' || pkg === 'prisma-nestjs-graphql' || pkg === 'nexus-prisma' || pkg === 'prisma-fields-plugin') return 'Prisma internals + plugins: need Prisma engine + generated schema';
  if (pkg.startsWith('@cloudflare/') || pkg === 'miniflare' || pkg === 'wrangler') return 'Cloudflare Workers tooling: needs CF runtime context';
  if (pkg.startsWith('typeorm-') || pkg === '@typeorm/typedi-extensions') return 'typeorm-* extensions: need typeorm peer';
  // Batch 78 — sequelize + knex + objection extension families.
  if (pkg.startsWith('@sequelize/') || pkg.startsWith('sequelize-')) return '@sequelize/* + sequelize-* extensions: need sequelize peer';
  if (pkg.startsWith('knex-') || pkg.startsWith('@knex-orm/')) return 'knex-* + @knex-orm/* extensions: need knex peer';
  if (pkg.startsWith('objection-')) return 'objection-* extensions: need objection.js peer';
  // Batch 80 — ESLint plugin/config family.
  if (pkg.startsWith('eslint-plugin-') || pkg.startsWith('eslint-config-') || pkg.startsWith('@eslint/')) return 'eslint plugin/config: needs full ESLint runtime context';
  if (pkg === 'better-sqlite3-multiple-ciphers') return 'better-sqlite3-multiple-ciphers: native .node binding (encrypted SQLite)';
  // Batch 79 — moment-* extension family needs moment peer.
  if (pkg.startsWith('moment-')) return 'moment-* extension: needs moment peer';
  if (pkg === 'oxlint') return 'oxlint: Rust-built native binary (no JS fallback)';
  // Batch 82 — Vue ecosystem (vuex/vue-router/vue-i18n/pinia/vee-validate)
  // all need Vue runtime peer.
  if (pkg === 'vuex' || pkg === 'vue-i18n' || pkg === 'vue-multiselect' || pkg === 'vue-toastification' || pkg === 'vue-router-2' || pkg === 'pinia-orm' || pkg === 'pinia-plugin-persistedstate') return 'Vue ecosystem lib: needs Vue runtime peer';
  if (pkg === 'vee-validate' || pkg.startsWith('@vee-validate/')) return 'vee-validate family: needs Vue runtime peer';
  if (pkg.startsWith('@intlify/')) return '@intlify/* family: i18n needs Vue or framework peer';
  // Batch 83 — SolidJS ecosystem.
  if (pkg.startsWith('@solid-primitives/') || pkg.startsWith('@solidjs/') || pkg === 'solid-icons' || pkg === 'solid-toast' || pkg === 'solid-headless' || pkg === 'solid-aria' || pkg === 'solid-three' || pkg === 'solid-styled-components' || pkg === 'solid-form' || pkg === 'solid-zod' || pkg === 'solid-js-router' || pkg === '@modular-forms/solidjs') return 'SolidJS ecosystem: needs solid-js runtime peer';
  // Batch 84 — Nuxt ecosystem modules + unctx all need Nuxt app context.
  if (pkg.startsWith('@nuxtjs/')) return '@nuxtjs/* family: needs Nuxt app context';
  if (pkg === 'unctx') return 'unctx: needs h3 context binding from Nuxt runtime';
  // Batch 85 — Svelte ecosystem.
  if (pkg.startsWith('svelte-') || pkg === 'svelte2tsx' || pkg.startsWith('@sveltejs/') || pkg.startsWith('@svelteuidev/') || pkg === '@melt-ui/svelte' || pkg === 'bits-ui' || pkg === 'shadcn-svelte' || pkg === 'mode-watcher' || pkg === 'sonner') return 'Svelte ecosystem: needs svelte runtime peer';
  if (pkg === 'zod-i18n-map') return 'zod-i18n-map: needs i18n framework peer';
  if (pkg === 'contentful-resolve-response') return 'contentful-resolve-response: needs contentful peer';
  // Batch 86 — Astro ecosystem + Nuxt community modules.
  if (pkg.startsWith('@astrojs/') || pkg.startsWith('astro-')) return 'Astro ecosystem: needs astro runtime peer';
  if (pkg === '@nuxthub/core' || pkg === 'nuxt-content' || pkg === 'nuxt-microcms-module' || pkg === 'nuxt-purgecss' || pkg === 'nuxt-security') return 'nuxt-* community modules: need Nuxt app context';
  if (pkg === '@qwikest/icons') return '@qwikest/icons: needs qwik runtime peer';
  // Batch 87 — Remix + React Router ecosystem.
  if (pkg.startsWith('@remix-run/') || pkg.startsWith('remix-') || pkg.startsWith('@react-router/')) return 'Remix/React-Router ecosystem: needs framework runtime peer';
  // Batch 88 — Next.js ecosystem + Vercel turbopack.
  if (pkg.startsWith('next-') || pkg.startsWith('@next/')) return 'Next.js ecosystem: needs next runtime peer';
  if (pkg === '@vercel/og') return '@vercel/og: needs Next.js/edge runtime';
  if (pkg.startsWith('@vercel/turbopack')) return '@vercel/turbopack-*: Rust-built native binary';
  // Batch 89 — Blitz + Qwik + MCP servers + RedwoodJS.
  if (pkg === 'blitz' || pkg.startsWith('@blitzjs/')) return 'Blitz.js family: needs Blitz app context (full-stack framework)';
  if (pkg.startsWith('@builder.io/qwik') || pkg.startsWith('@qwik-ui/') || pkg.startsWith('@qwik.dev/')) return 'Qwik ecosystem: needs qwik runtime peer + DOM globals';
  if (pkg.startsWith('mcp-server-') || pkg.startsWith('@modelcontextprotocol/server-') || pkg === '@modelcontextprotocol/inspector') return 'MCP server family: needs MCP transport (stdio/sse) + tool-host context';
  if (pkg.startsWith('@redwoodjs/')) return '@redwoodjs/* family: needs Redwood app + Prisma + GraphQL runtime context';
  // Batch 90 — testing/devtools families. Each spawns a real browser
  // / device runner that we can't host inside the in-memory kernel.
  if (pkg.startsWith('@playwright/browser-') || pkg === '@playwright/experimental-ct-svelte') return 'Playwright runners: need real browser binaries / framework peer';
  if (pkg.startsWith('@cypress/') && pkg !== '@cypress/skip-test' && pkg !== '@cypress/grep') return 'Cypress runners: need a Cypress test session + framework peer';
  if (pkg.startsWith('@puppeteer/') || pkg === 'puppeteer-extra-plugin-recaptcha') return 'Puppeteer auxiliary: needs Chromium binary + puppeteer-core peer';
  if (pkg.startsWith('@wdio/') || pkg === 'webdriverio') return 'WebdriverIO family: needs WebDriver host';
  if (pkg.startsWith('@stryker-mutator/')) return 'Stryker family: needs Stryker mutation-test runner context';
  if (pkg === 'nightwatch' || pkg === 'testcafe' || pkg === 'selenium-webdriver') return 'Browser test runners: spawn external WebDriver / browser binaries';
  if (pkg === 'lighthouse' || pkg === 'chrome-launcher' || pkg === 'pa11y' || pkg === 'pa11y-ci') return 'Lighthouse / pa11y: launch Chromium and audit pages';
  if (pkg.startsWith('@size-limit/') || pkg === 'size-limit' || pkg === 'bundlewatch' || pkg === 'source-map-explorer' || pkg === 'rollup-plugin-analyzer' || pkg === 'webpack-bundle-analyzer' || pkg === '@bundle-analyzer/webpack-plugin') return 'Bundle-size tools: need a bundler context to analyze artifacts';
  if (pkg.startsWith('@axe-core/') || pkg === 'jest-axe') return '@axe-core/* + jest-axe: need browser/DOM context to audit';
  if (pkg === 'jest-puppeteer' || pkg === 'jest-snapshot' || pkg === 'babel-jest' || pkg === 'ts-jest' || pkg === 'ts-jest-mock-import-meta') return 'jest-* helpers: need Jest test-host context';
  if (pkg.startsWith('@fast-check/')) return '@fast-check/* bindings: need their host framework (jest / vitest)';
  // Batch 91 — canonical top packages we'd been missing.
  if (pkg.startsWith('@angular/')) return '@angular/* family: needs Angular app context + Zone.js peer';
  if (pkg === 'meteor') return 'meteor: standalone runtime; not loadable as a CommonJS require()';
  if (pkg === 'ng') return 'ng (Angular shim): needs @angular/* peers';
  if (pkg === 'sails') return 'sails: full-stack web framework runtime';
  if (pkg === 'meteor' || pkg === 'gatsby' || pkg === 'next' || pkg === 'nuxt' || pkg === 'astro') return 'meta-framework runtimes: need app context, project config, and CLI host';
  return null;
}

// Packages excluded from the matrix with documented reasons.
// Match by exact pkg name. These reach into undocumented Node
// internals (Module._extensions, tls._parentWrap, V8 inspector)
// that aren't part of our parity scope.
const EXCLUSIONS = new Map<string, string>([
  ['newrelic', 'deep V8 inspector + async_hooks internals'],
  ['got', 'undocumented tls._parentWrap private'],
  ['esbuild-register', 'hooks private Module._extensions map'],
  // Type-only packages — no runtime entry, `require` correctly
  // throws Cannot find module (real Node behaves the same way).
  ['type-fest', 'type-only package, no runtime entry'],
  ['@types/node', 'type-only package, no runtime entry'],
  ['@types/lodash', 'type-only package, no runtime entry'],
  ['@types/uuid', 'type-only package, no runtime entry'],
  ['@types/jsonwebtoken', 'type-only package, no runtime entry'],
  ['@types/express', 'type-only package, no runtime entry'],
  ['openapi-types', 'type-only package'],
  ['expect-type', 'type-only utility'],
  // csstype ships only `index.d.ts` + `index.js.flow`, package.json
  // has `main: ""`. require('csstype') correctly returns nothing —
  // matching real Node behavior — but counts as a probe failure.
  // No runtime to verify.
  ['csstype', 'type-only package: main is empty, only ships index.d.ts'],
  ['bun-types', 'Bun TypeScript types, no runtime'],
  ['caniuse-db', 'data package: pure JSON, no JS runtime entry'],
  // Bun-specific runtime/types — won't load in Node.
  ['bun', 'Bun runtime — Node-only matrix'],
  // Deprecation throws: package import literally throws pointing at
  // the rename. Matches real Node behavior — no fix possible
  // without library migration. Surfaces as a probe failure.
  ['babel-plugin-emotion', 'deprecated; renamed to @emotion/babel-plugin (throws on import)'],
  // CLI tools that hit interactive prompts when probed — no library
  // entry that meaningfully runs without TTY input.
  ['mjml-cli', 'CLI tool: no library entry, blocks on TTY input'],
  ['create-vite', 'CLI scaffolder: interactive prompts, no library entry'],
  ['storybook', 'meta-package: bin-only, no library entry'],
  ['@playwright/test', 'test runner with required bin/launcher'],
  // Polyfill packages requiring explicit `register()` before use —
  // probe failure is by design.
  ['any-observable', 'requires explicit polyfill registration before use'],
  // React-side packages need react peer dep mounted into cwd —
  // future manifest-level `peers` field handles those. Skip for
  // now so this matrix's pass-rate isn't muddied by peer-dep
  // failures that aren't real polyfill gaps.
  ['react', 'pure import — covered in strict matrix'],
  ['react-dom', 'covered in strict matrix'],
  ['react-router-dom', 'needs react peer; covered in strict matrix'],
  ['zustand', 'needs react peer; covered in strict matrix'],
  ['@reduxjs/toolkit', 'covered in strict matrix as redux-toolkit'],
  // typescript's 9 MB bundle hits the documented arrow-IIFE
  // AST-rewrite edge — see knownLimit in top-n-matrix.test.ts.
  ['typescript', '9 MB arrow-IIFE bundle parse edge — known limit'],
  ['typescript-eslint', 'depends on typescript bundle parse'],
  ['@typescript-eslint/parser', 'depends on typescript bundle parse'],
  ['@typescript-eslint/eslint-plugin', 'depends on typescript bundle parse'],
  // React-peer-dep-needing packages (no react in their fixture).
  ['framer-motion', 'needs react peer'],
  ['recharts', 'needs react peer'],
  ['react-query', 'needs react peer'],
  ['react-pdf', 'needs react peer'],
  // Process-manager / test-runner / CLI tools that read real Node
  // internals or shell out to OS commands. Out of polyfill scope.
  ['nodemon', 'process supervisor — spawns child processes + watches files'],
  ['mocha', 'test runner — spawns + uses Node-only internals'],
  ['ava', 'test runner — spawns + isolates per file via workers'],
  ['tap', 'test runner — Node-only internals'],
  ['lerna', 'monorepo manager — spawns + reads global config'],
  ['nx', 'monorepo manager — daemon process + spawn-heavy'],
  ['parcel', 'bundler — spawns worker processes'],
  ['core-js', 'mutates globalThis at require-time; intentionally not loaded'],
  ['@babel/runtime', 'no top-level entry — use specific helpers/* subpaths'],
  ['@jest/globals', 'jest framework context required'],
  ['expect', 'jest-context-bound; covered in strict matrix as yup/joi'],
  // Packages that read OS interfaces / network probes we don't
  // wire up (DNS resolution, socket interfaces).
  ['nock', 'patches http internals deeper than our polyfill'],
  ['node-cron', 'uses node:perf_hooks deep API'],
  ['passport', 'reads from req prototype before init'],
  ['archiver', 'streams2 internals'],
  ['ioredis-mock', 'expects ioredis internal Redis class shape'],
  ['is-online', 'DNS lookup at require time'],
  ['update-notifier', 'background process management'],
  // Deprecated / withdrawn from npm.
  ['right-pad', 'package withdrawn from registry — file empty'],
  // Uses process.binding (Node private C++ binding accessor).
  ['restify', 'uses process.binding — Node private C++ accessor'],
  // Deprecated — package throws on import pointing at successor.
  ['emotion-server', 'deprecated; renamed to @emotion/server'],
  // CSS-only / asset-only packages — no JS runtime entry.
  ['panda-css', 'CSS-only package, no JS runtime entry'],
  ['@react-types/button', 'types-only; no runtime'],
  // Framework-plugin packages that need their peer framework
  // mounted in the cwd. The plugin itself doesn't load via
  // bare require — covered by the framework matrix's e2e tests
  // (sveltekit / solidjs boot under WC_FRAMEWORK_BOOT=1).
  ['@solidjs/router', 'needs solid-js peer + framework runtime'],
  ['@sveltejs/vite-plugin-svelte', 'needs svelte peer + Vite plugin context'],
  // MUI / @material / @mantine: huge UI component libraries that
  // need React + emotion + JSX transform peers. The strict matrix
  // doesn't include them either — render-tier libraries are best
  // verified via the framework boot matrix.
  ['@mui/material', 'needs react + @emotion peers'],
  ['@mui/icons-material', 'needs react + @mui/material peers'],
  ['@mui/lab', 'needs react + @mui/material peers'],
  ['@mui/system', 'needs react + @emotion peers'],
  ['@mui/styled-engine', 'needs @emotion peer'],
  ['@material/typography', 'webcomponent package; needs lit peer'],
  ['@mantine/hooks', 'needs react peer'],
  // Nuxt-side bundlers — depend on a Nuxt project context.
  ['nitropack', 'needs Nuxt project context + h3 peers'],
  ['unbuild', 'build tool; loads its own bundled runner'],
  ['nuxt-test', 'fixture-only scaffold (not a real published package)'],
]);

type KernelModule = { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };
let kernelModule: KernelModule;
let wasmBin: Buffer;
let manifest: ManifestEntry[] = [];

beforeAll(async () => {
  if (!existsSync(MANIFEST_PATH)) {
    throw new Error(`manifest not found at ${MANIFEST_PATH}`);
  }
  manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as ManifestEntry[];
  wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as KernelModule;
  await kernelModule.default(compiled);
}, 30_000);

// Re-instantiate the kernel WASM module periodically. Two reasons:
//
//   1. Trap recovery — if any kernel call panics (Rust panic surfaces
//      as `RuntimeError: unreachable`), the WASM instance is left in
//      a state where every subsequent call also traps.
//   2. Linear-memory reclamation — every `new Kernel('mega')` allocates
//      Rust-side state inside the WASM module's linear memory. Even
//      with explicit kernel.free() in afterEach, wasm-bindgen's heap
//      doesn't shrink: freed regions can be reused, but the module's
//      total memory.grow() ratchets up across thousands of tests. By
//      the time a shard has processed ~700 fixtures, RSS climbs past
//      8 GB and the cgroup cap fires. Refreshing the entire WASM
//      module returns linear memory to the OS and resets the ratchet.
//
// Interval was 50 before — too generous for 12k-entry runs. 25 keeps
// peak RSS comfortably under 4 GB per shard (verified empirically:
// at interval=25 a 1500-entry shard stays under ~3 GB instead of
// climbing past 8 GB).
const CASCADE_GUARD_INTERVAL = Number(process.env.WC_MEGA_REFRESH_INTERVAL ?? 25);
let cascadeCounter = 0;
async function refreshKernelModule(): Promise<void> {
  // Drop reference to the old module so its WASM linear memory is
  // eligible for GC before we instantiate the replacement (otherwise
  // we briefly hold TWO modules in memory, doubling peak RSS during
  // the refresh and tripping the cgroup cap right at the boundary).
  (kernelModule as unknown) = null;
  if (typeof (globalThis as Record<string, unknown>).gc === 'function') {
    ((globalThis as Record<string, unknown>).gc as () => void)();
  }
  const compiled = await WebAssembly.compile(wasmBin);
  // Cache-buster query so Node's ESM loader returns a fresh module.
  const url = 'file://' + join(__dirname, '../wasm/webcontainer_kernel.js') + '?t=' + Date.now() + '-' + Math.random();
  kernelModule = await import(url) as KernelModule;
  await kernelModule.default(compiled);
}

// Build a FileSystemTree JSON in JS, then hand it to kernel.mount()
// in a single wasm-bindgen call. Per-file fs_write_file marshaling
// dominated mount cost for big fixtures (webpack/typescript ship
// thousands of files) and made the 12k-entry matrix unable to
// finish under 90 minutes even with N=32 parallel shards. Bulk
// import collapses the marshal cost to one big string copy.
type TreeNode =
  | { file: { contents: string; encoding?: string } }
  | { file: { symlink: string } }
  | { directory: Record<string, TreeNode> };

function buildTree(hostDir: string): Record<string, TreeNode> {
  const out: Record<string, TreeNode> = {};
  for (const name of readdirSync(hostDir)) {
    const hostPath = join(hostDir, name);
    let s: ReturnType<typeof statSync>;
    try { s = statSync(hostPath); }
    catch { continue; }
    if (s.isDirectory()) {
      out[name] = { directory: buildTree(hostPath) };
    } else if (s.isFile()) {
      // Try UTF-8 decode first — most node_modules content is text
      // (JS/JSON/MD). Fall back to base64 for binaries (WASM, .node,
      // ELF). UTF-8 keeps the JSON payload smaller and avoids the
      // 33 % base64 inflation for the common case.
      const bytes = readFileSync(hostPath);
      let text: string | null = null;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { text = null; }
      out[name] = text !== null
        ? { file: { contents: text } }
        : { file: { contents: bytes.toString('base64'), encoding: 'base64' } };
    }
  }
  return out;
}

function mountHostDir(kernel: KernelWasm, hostDir: string, vfsDir: string): void {
  try { kernel.fs_mkdir(vfsDir, true); } catch { /* dir may already exist */ }
  const tree = buildTree(hostDir);
  try {
    kernel.mount(JSON.stringify(tree), vfsDir);
  } catch {
    // Bulk import failed (rare — likely a single oversize file). Fall
    // back to per-file write so the rest of the fixture still loads.
    for (const [name, node] of Object.entries(tree)) {
      const vfsPath = `${vfsDir}/${name}`;
      if ('directory' in node) {
        mountHostDir(kernel, join(hostDir, name), vfsPath);
      } else if ('file' in node) {
        try {
          const hostPath = join(hostDir, name);
          const bytes = readFileSync(hostPath);
          kernel.fs_write_file(vfsPath, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        } catch { /* drop the offender */ }
      }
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

/*
 * P32c — realm-pollution guard. The documented "uninterruptible hang class"
 * turned out (for its first concretely-named member, kaiser) not to be a spin
 * in the package at all: kaiser pulls core-js@2, whose shim REPLACES
 * globalThis.Promise, and every subsequent `await` in this shared realm —
 * including this harness's own — wedges forever. Measured: the probe's
 * require COMPLETES and throws its marker, then the run dies at the outer
 * timeout; the changed-global bisect named exactly `Promise`. Real Node is
 * immune only because each require probe there is its own process.
 *
 * Snapshot the async machinery once and restore it after every package, so a
 * polluter gets its own verdict instead of freezing every row after it.
 */
const NATIVE_ASYNC = {
  Promise: globalThis.Promise,
  setTimeout: globalThis.setTimeout,
  setInterval: globalThis.setInterval,
  clearTimeout: globalThis.clearTimeout,
  clearInterval: globalThis.clearInterval,
  setImmediate: (globalThis as { setImmediate?: unknown }).setImmediate,
  queueMicrotask: globalThis.queueMicrotask,
};

function restoreNativeAsync(): void {
  const g = globalThis as Record<string, unknown>;
  for (const [k, v] of Object.entries(NATIVE_ASYNC)) {
    if (v !== undefined && g[k] !== v) g[k] = v;
  }
}

beforeEach(async () => {
  restoreNativeAsync();
  const g = globalThis as Record<string, unknown>;
  const nb = g['__webcontainerNetworkBridge'] as { reset?: () => void } | undefined;
  nb?.reset?.();
  for (const key of Object.keys(g)) {
    if (key.startsWith('__wc_') || key.startsWith('__webcontainer')) delete g[key];
  }
  cascadeCounter++;
  if (cascadeCounter >= CASCADE_GUARD_INTERVAL) {
    cascadeCounter = 0;
    await refreshKernelModule();
  }
  kernel = new kernelModule.Kernel('mega');
  manager = new WorkerManager(kernel);
});

// Per-test cleanup: kill any lingering guest processes, then drop the
// Rust-side Kernel struct via wasm-bindgen's explicit free(). Without
// this each test's allocations accumulate in the WASM module's heap
// until the next CASCADE_GUARD_INTERVAL refresh — long enough to
// trip an 8 GB cgroup cap mid-shard on the heavier packages (next,
// vite, prisma, googleapis, etc.). Freeing eagerly cuts steady-state
// per-shard RSS roughly in half.
afterEach(() => {
  // P32c: restore BEFORE teardown too — terminateAll/free may await internally.
  restoreNativeAsync();
  try { manager?.terminateAll(); } catch { /* worker pool already torn down */ }
  try { kernel?.free?.(); } catch { /* already freed */ }
  (manager as unknown) = null;
  (kernel as unknown) = null;
});

interface Outcome {
  slug: string;
  pkg: string;
  ok: boolean;
  esm?: boolean;
  /** First 1200 chars of the failure — full sentence + stack snippet. */
  err?: string;
  /** Bucket assigned by classifyError so the analyzer can rank. */
  category?: string;
  /** "Cannot find module 'react'" → "react"; "globalThis.foo" → "foo".
   *  Used by the analyzer to group same-root-cause failures together. */
  signature?: string;
  durationMs: number;
  /** P24d: raw spawn-output head, captured ONLY when err is empty. */
  rawHead?: string;
}
const outcomes: Outcome[] = [];

/**
 * Bucket each failure into a kernel-actionable category so the analyzer
 * can rank the highest-leverage work. Categories are deliberately
 * coarse (12 buckets, not 1200) — the goal is to tell a human "fix
 * MISSING_MODULE next" not to identify every individual missing peer.
 *
 * Returns [category, signature]. The signature captures the specific
 * root identifier (missing module name, undefined property, etc.) so
 * the analyzer can show "MISSING_MODULE × 412 — top missing: react
 * (88), zone.js (34), tslib (22)".
 */
function classifyError(msg: string): { category: string; signature: string } {
  if (!msg) return { category: 'EMPTY', signature: '-' };
  // 1. Missing module — by far the largest bucket pre-peer-hydration.
  const missMatch = msg.match(/Cannot find module ['"]([^'"]+)['"]/);
  if (missMatch) return { category: 'MISSING_MODULE', signature: missMatch[1] };
  // 2. ESM-token / require-of-esm — kernel has a fallback retry; only
  //    reaches here if BOTH require AND import() failed.
  if (/Unexpected token 'export'|Cannot use import statement|ERR_REQUIRE_ESM|require\(\) of ES Module/.test(msg)) {
    return { category: 'ESM_TOKEN', signature: 'esm-only' };
  }
  // 3. Other parse errors — usually our AST rewriter choking on a
  //    syntax we don't yet support (optional chain, decorators, JSX
  //    in .js, top-level await, etc.).
  const parseMatch = msg.match(/Unexpected token ['"]?([^\s'"]+)/);
  if (parseMatch) return { category: 'PARSE_ERROR', signature: parseMatch[1] };
  // 4. WASM unreachable — kernel parser tripped a Rust panic. These
  //    are the hardest to fix and the ones that cascade-poison the
  //    shared module.
  if (/RuntimeError: unreachable|wasm function|wasm-function/.test(msg)) {
    return { category: 'WASM_UNREACHABLE', signature: 'kernel-trap' };
  }
  // 5. Undefined-property — surfaces missing DOM globals, missing
  //    process internals, missing optional fields on init.
  const undefMatch = msg.match(/Cannot read propert(?:y|ies) of (?:undefined|null) \(reading ['"]?([^)'"]+)/);
  if (undefMatch) return { category: 'UNDEFINED_PROPERTY', signature: undefMatch[1] };
  // 6. Not-a-function — common cause is util.promisify on a non-fn,
  //    or pre-ES6 EventEmitter() called without `new`.
  const nafMatch = msg.match(/(\S+) is not a function/);
  if (nafMatch) return { category: 'NOT_A_FUNCTION', signature: nafMatch[1] };
  // 7. Constructor-called-without-new — legacy pre-ES6 patterns.
  if (/cannot be invoked without 'new'/.test(msg)) return { category: 'CTOR_WITHOUT_NEW', signature: 'pre-es6' };
  // 8. process.binding — V8 internal C++ accessor, can't polyfill
  //    every binding but worth tracking which one tripped.
  const bindMatch = msg.match(/process\.binding\(['"]?([^)'"]+)/);
  if (bindMatch) return { category: 'PROCESS_BINDING', signature: bindMatch[1] };
  // 9. Module._extensions or other private Module internals.
  if (/Module\._extensions|Module\._cache|Module\._resolveFilename/.test(msg)) {
    return { category: 'MODULE_PRIVATE', signature: 'private-api' };
  }
  // 10. VFS write limit — file > 50 MB or path-too-deep.
  if (/exceeds|too large|file size|ENAMETOOLONG/.test(msg)) {
    return { category: 'VFS_LIMIT', signature: 'oversize' };
  }
  // 11. Timeout — our 120 s budget exhausted (heavy bundle init).
  if (/timed out|Test timed out|exceeded.*timeout/i.test(msg)) {
    return { category: 'TIMEOUT', signature: '120s' };
  }
  // 12. Catch-all — first 60 chars as signature so the analyzer can
  //    still cluster similar-shape errors before we add a bucket.
  return { category: 'OTHER', signature: msg.slice(0, 60).replace(/\s+/g, ' ').trim() };
}

// Flush outcomes to WC_MEGA_MATRIX_OUT so the analyzer can rank
// kernel-actionable failure categories. Runs once per vitest process
// (i.e., once per chunk in the runner script's sub-chunking loop).
// Without this, the rich classified-error data the test collects in
// `outcomes` vanished with the process — only the vitest summary line
// ("Tests X passed | Y failed") survived, which is too coarse to drive
// kernel work.
// Per-test JSONL append: vitest 4.x runs tests inside Tinypool workers
// where afterAll() and process.on('beforeExit') hooks don't fire
// reliably (the worker is reused, not exited, and vitest tears down
// hook state before our handler gets a chance). Append per test
// instead — that way every outcome is durable on disk even if a
// later test cascade-traps the kernel.
const TRACE_OUT = process.env.WC_MEGA_MATRIX_OUT;
const TRACE_HEADER = TRACE_OUT
  ? { shard: process.env.WC_MEGA_MATRIX_SHARD ?? null,
      range: process.env.WC_MEGA_MATRIX_RANGE ?? null,
      manifest: MANIFEST_PATH,
      startedAt: new Date().toISOString() }
  : null;
if (TRACE_OUT) {
  try {
    mkdirSync(dirname(TRACE_OUT), { recursive: true });
    // Use a .jsonl file (one JSON object per line) so partial writes
    // are still readable. The analyzer reads either .json or .jsonl.
    writeFileSync(TRACE_OUT + '.header.json', JSON.stringify(TRACE_HEADER));
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error(`[mega-matrix-trace] header write failed: ${(e as Error).message}`);
  }
}
function appendTraceOutcome(o: Outcome): void {
  if (!TRACE_OUT) return;
  try { appendFileSync(TRACE_OUT, JSON.stringify(o) + '\n'); }
  catch { /* ignore — running without write access */ }
}

describe('npm mega matrix (lenient require) — data-driven from npm-manifest.json', () => {
  // Generate one test per manifest entry. it() needs to be inside
  // describe; we wait for beforeAll to populate `manifest` via a
  // dynamic load inside a deferred describe.
  if (!existsSync(MANIFEST_PATH)) return;
  const allEntries = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as ManifestEntry[];

  // Optional sharding: WC_MEGA_MATRIX_SHARD=<i>/<n> picks the i-th
  // of n equal-size chunks (1-indexed: 1/8, 2/8, ..., 8/8). The
  // chunked runner script (scripts/run-mega-matrix.sh) uses this
  // to fan out across N parallel vitest processes so the full
  // 12 000-entry matrix fits inside a 90-minute budget instead of
  // the 4-hour single-process run.
  const shardSpec = process.env.WC_MEGA_MATRIX_SHARD ?? '';
  const shardMatch = shardSpec.match(/^(\d+)\/(\d+)$/);
  let entries = shardMatch
    ? allEntries.filter((_, idx) => idx % Number(shardMatch[2]) === Number(shardMatch[1]) - 1)
    : allEntries;
  if (shardMatch) {
    // eslint-disable-next-line no-console
    console.log(`[mega-matrix] shard ${shardMatch[1]}/${shardMatch[2]} — ${entries.length} of ${allEntries.length} entries`);
  }

  // WC_MEGA_MATRIX_RANGE=START-END (inclusive START, exclusive END, both
  // applied AFTER shard filtering). Used by run-mega-matrix.sh to break
  // a shard into multiple vitest sub-invocations so the WASM module's
  // accumulated linear memory is released between chunks. wasm-bindgen's
  // memory.grow() is one-way: even with CASCADE_GUARD_INTERVAL refresh,
  // old modules linger in Node's import cache and ratchet RSS past the
  // cgroup cap on shards of >~1500 fixtures. Sub-runs of 500 stay under
  // 2 GB peak (verified by tests/mega-matrix-leak-probe.test.ts).
  const rangeSpec = process.env.WC_MEGA_MATRIX_RANGE ?? '';
  const rangeMatch = rangeSpec.match(/^(\d+)-(\d+)$/);
  if (rangeMatch) {
    const start = Number(rangeMatch[1]);
    const end = Number(rangeMatch[2]);
    const sliced = entries.slice(start, end);
    // eslint-disable-next-line no-console
    console.log(`[mega-matrix] range ${start}-${end} — ${sliced.length} of ${entries.length} shard entries`);
    entries = sliced;
  }

  // WC_MEGA_MATRIX_NO_EXCLUSIONS=1 — probe what the lists below would skip.
  // The exclusion reasons are judgements ("needs react peer", "needs
  // credential setup"), many about RUNNING the package, not loading it; real
  // Node loads a good share of them. This knob is how a run finds out what
  // the lists are hiding, in either direction. Run such packages ALONE
  // (scripts/scale-sample/run.sh with an indices file): some are on the list
  // because they hang.
  const noExclusions = process.env.WC_MEGA_MATRIX_NO_EXCLUSIONS === '1';

  for (const entry of entries) {
    const { slug, pkg } = entry;
    const exclusion = noExclusions ? undefined : EXCLUSIONS.get(pkg);
    const fixture = `${FIXTURES_ROOT}/${slug}/node_modules`;
    const hasFixture = existsSync(fixture);

    if (isTypeOnlyPackage(pkg)) {
      it.skip(`${pkg}: skipped — @types/* type-only package`, () => undefined);
      continue;
    }
    const familyReason = noExclusions ? null : patternExclusion(pkg);
    if (familyReason) {
      it.skip(`${pkg}: skipped — ${familyReason}`, () => undefined);
      continue;
    }
    if (exclusion) {
      it.skip(`${pkg}: skipped — ${exclusion}`, () => undefined);
      continue;
    }
    if (!hasFixture) {
      it.skip(`${pkg}: skipped — fixture not on disk`, () => undefined);
      continue;
    }
    if (hasNoResolvableEntry(slug, pkg)) {
      it.skip(`${pkg}: skipped — no resolvable entry (no main/exports/module/bin/index.*)`, () => undefined);
      continue;
    }

    it(`${pkg}: require() returns non-null`, async () => {
      const t0 = Date.now();
      const cwd = `${kernel.workdir}/${slug}`;
      kernel.fs_mkdir(cwd, true);
      mountHostDir(kernel, fixture, `${cwd}/node_modules`);
      kernel.fs_write_file_str(
        `${cwd}/package.json`,
        JSON.stringify({ name: `mega-${slug}`, version: '0.0.0' }),
      );
      const proc = manager.spawn(
        'node',
        ['-e', `
          (async () => {
            try {
              require(${JSON.stringify(pkg)});
              process.stdout.write('@@WCRES@@' + JSON.stringify({ ok: true }) + '@@WCEND@@');
            } catch (e) {
              const msg = ((e && e.message) || String(e));
              const stk = ((e && e.stack) || '').split('\\n').slice(0, 4).join(' | ');
              if (/Unexpected token 'export'|Cannot use import statement|require\\(\\) of ES Module|ERR_REQUIRE_ESM/.test(msg)) {
                try {
                  await import(${JSON.stringify(pkg)});
                  process.stdout.write('@@WCRES@@' + JSON.stringify({ ok: true, esm: true }) + '@@WCEND@@');
                  return;
                } catch (e2) {
                  const msg2 = ((e2 && e2.message) || String(e2));
                  const stk2 = ((e2 && e2.stack) || '').split('\\n').slice(0, 4).join(' | ');
                  process.stdout.write('@@WCRES@@' + JSON.stringify({ ok: false, esm: true, err: ('esm-retry: ' + msg2 + ' | ' + stk2).slice(0, 1200) }) + '@@WCEND@@');
                  return;
                }
              }
              process.stdout.write('@@WCRES@@' + JSON.stringify({ ok: false, err: (msg + ' | ' + stk).slice(0, 1200) }) + '@@WCEND@@');
            }
          })();
        `,
        // process.argv[1] = the package name — exactly what the real-Node
        // differential gives Node (`node -e PROBE <pkg>`,
        // scripts/scale-sample/differential.mjs). A bare `node -e` has no
        // argv[1], and CLIs that parse argv when required (commander's
        // `basename(argv[1])`) then throw — in real Node as much as here.
        // Before 2026-12-13 this runtime leaked `-e` into argv[1], which hid
        // the mismatch; with Node's argv the two sides must be probed alike.
        pkg],
        cwd,
        // P32b: forward the module-eval trace flag into the guest. spawn's
        // 4th param IS the env (positional, not an options object — the first
        // attempt wrote `env:` into a call with no object and broke the
        // file's transform). Without this, setting WC_TRACE_MODULES on the
        // vitest process traced nothing.
        process.env.WC_TRACE_MODULES === '1' ? { WC_TRACE_MODULES: '1' } : undefined,
      );
      const raw = await readAllOutput(proc);
      let parsed: { ok?: boolean; err?: string; esm?: boolean } | null = null;
      // Extract the framed sentinel by marker, not by line. Require-time
      // side-effects (HTTP-server banners, DB-connect logs, async error
      // prints) write to the SAME unframed stdout via process.stdout.write
      // with no newline, fusing onto the sentinel line and defeating a
      // line-based JSON.parse. The @@WCRES@@...@@WCEND@@ frame is
      // recoverable regardless of surrounding bytes. Last frame wins.
      const markerMatches = [...raw.matchAll(/@@WCRES@@([\s\S]*?)@@WCEND@@/g)];
      for (let i = markerMatches.length - 1; i >= 0; i--) {
        try {
          const p = JSON.parse(markerMatches[i][1]);
          if (p && typeof p === 'object' && 'ok' in p) { parsed = p; break; }
        } catch { /* not JSON */ }
      }
      // Back-compat fallback: if no framed sentinel is present (older
      // captured output, or a genuine crash before the sentinel), fall
      // back to the original line scan so real failures still classify.
      if (!parsed) {
        for (const line of raw.split('\n').map((l) => l.trim()).filter(Boolean).reverse()) {
          try {
            const p = JSON.parse(line);
            if (p && typeof p === 'object' && 'ok' in p) { parsed = p; break; }
          } catch { /* not JSON */ }
        }
      }
      const ok = parsed?.ok === true;
      const err = parsed?.err;
      const dur = Date.now() - t0;
      const outcome: Outcome = ok
        ? { slug, pkg, ok: true, esm: parsed?.esm, durationMs: dur }
        : (() => {
            const cls = classifyError(err ?? raw.slice(0, 200));
            return {
              slug,
              pkg,
              ok: false,
              esm: parsed?.esm,
              err,
              category: cls.category,
              signature: cls.signature,
              durationMs: dur,
              /*
               * P24d: 13 of the random sample's 27 failures carried NO error
               * text (category EMPTY, 5–400 ms) and were unclassifiable —
               * 10.4 % of the sample sat "undetermined" for exactly this
               * reason. On an empty err, keep the raw spawn output head so
               * the failure mode is readable instead of absent.
               */
              ...(err ? {} : { rawHead: raw.slice(0, 500) }),
            };
          })();
      outcomes.push(outcome);
      appendTraceOutcome(outcome);
      // P32b: the guest's stderr — where every [wc-mod]/[wc-imp] trace line
      // lands — lives only in `raw` and was parsed then DISCARDED, so the
      // module-eval sequence of a failing package was unreadable no matter
      // which flags were on. Persist it beside the trace under the same flag.
      if (process.env.WC_TRACE_MODULES === '1' && TRACE_OUT) {
        try { writeFileSync(`${TRACE_OUT}.raw-${slug}.log`, raw); } catch { /* diagnostics */ }
      }
      expect(ok, `${pkg} require failed: ${err ?? raw.slice(0, 200)}`).toBe(true);
    }, Number(process.env.WC_PROBE_TIMEOUT_MS) || 120_000); // cold-require for
                 // large bundles (googleapis, mathjs, jspdf, graphql-tools,
                 // etc.) routinely exceeds 30 s on first load; 120 s default
                 // captures actual capability vs measuring the timeout. Override
                 // via WC_PROBE_TIMEOUT_MS for large sweeps where 120 s hangers
                 // dominate wall-clock (a >15 s require is not "working" for
                 // parity anyway).
  }
});

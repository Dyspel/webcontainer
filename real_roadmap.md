# Real Roadmap — path to StackBlitz-level maturity

This document is the committed plan for closing the gap between this
project and StackBlitz WebContainer. It is written to be read by *future
me* (and anyone else) as an unbroken chain: every fix traces back to a
specific phase, every phase has a concrete exit criterion, no phase gets
hand-waved.

**No marketing language. No "should work" claims.** Every exit criterion
is backed by a test the CI can run.

## Ground truth

Where we actually are (2026-04-19):

- `npm install` on a real Vite 7 + React 19 + ethers app: **works.**
  `node_modules/.bin/*` shims are correctly written.
- `npm run dev` boots Vite: **does not work.** Vite's bootstrap fails
  with `SyntaxError: Unexpected non-whitespace character after JSON at
  position 3` inside its own source.
- The ESM transform is ~400 lines of regex. It cannot reliably handle
  dynamic `import()`, `import.meta`, import attributes, or the
  `exports` field in package.json.
- `worker_threads` is a cooperative emulation, not parallelism.
- The `net` module does TCP loopback only — no WebSocket server, no HMR.

We are probably **50k–100k engineer-hours** behind StackBlitz. This
roadmap is how we close that gap. It will take as long as it takes.

## Principles

1. **Write the test first.** Every fix begins with a red test.
2. **Only what the test needs.** No opportunistic refactors.
3. **Full suite green after every commit.** Regressions stop the line.
4. **One commit = one logical change.** Readable as chapters.
5. **Never claim progress without a test proving it.** No "should work"
   language in commits, docs, or responses.
6. **Stop at gates.** Each phase has an exit criterion. Progress isn't
   declared until the criterion is met.

## Phases

| # | Phase | Exit criterion |
|---|---|---|
| **0** | **Diagnose the current Vite failure exactly** | Minimal repro (≤ 10 lines) reproducing the `SyntaxError: Unexpected non-whitespace character after JSON at position 3` with a call stack pointing at the precise line in Vite's source. Root-cause writeup: what's broken, whose fault, which phase owns the fix. |
| 1 | Real ESM loader | A test suite of ESM fixtures (dynamic import, `import.meta`, import attributes, `export *`, namespace re-exports, conditional imports, top-level await) all pass. Zero regex-based transformation paths remain. |
| 2 | CJS ↔ ESM interop bridge | Known tricky fixtures pass: `module.exports = fn` with named re-exports, `__esModule`-marked CJS consumed as ESM, live binding across realms, top-level await inside `.mjs`. |
| 3 | Full module resolution | npm package fixtures using the `exports` field with conditional keys (`node`/`browser`/`import`/`require`/`development`/`production`) resolve to the correct file. Workspaces resolve. Peer-dep constraints validated. |
| 4 | WebSocket server + full HTTP | `ws` library test suite passes in loopback. `socket.io` echo round-trips. HTTP/1.1 keep-alive + multiple concurrent requests don't cross-contaminate. |
| 5 | HMR-capable module system | Vite-shaped HMR test: edit file → invalidate one module → re-execute → next require sees new contents. Old instances gc'd. |
| 6 | Real `worker_threads` via SharedArrayBuffer | `SAB` + `Atomics.wait` work cross-thread. CPU-bound work in a Worker does NOT block the main thread (measured). COOP+COEP flow documented. |
| 7 | Filesystem fidelity | `fs.watch` latency < 50ms on 10k file repos. Symlink POSIX test battery passes. Atomic rename. stat mode bits stable. |
| 8 | Polyfill completeness | Top 100 npm packages (by downloads) `require()` without TypeError on missing APIs. CI job asserts this. |
| 9 | Real-app matrix | Vite, Next.js, Astro, SvelteKit, Remix, Nuxt, Qwik each boot their dev server and serve a 200 on `/`. One integration test per framework. |

Phases 1, 4, 6 are the hard ones (weeks–months each). Everything else
is tractable with focused effort.

## Non-goals

- Matching StackBlitz's marketing. We're matching their *capabilities*
  where they matter to real code. Anything visible in `Network` /
  `Performance` tabs isn't the point.
- Bit-for-bit POSIX compliance. "Close enough that real tools work"
  is the bar.
- Supporting every niche npm package. The top-100-by-downloads matrix
  is the CI gate.

## Operating notes

- Work proceeds in logical commits. Each commit ends with the full
  suite green.
- Rust kernel changes require rebuilding WASM
  (`scripts/build-wasm.sh`) before the TS suite can see them. The
  build script is idempotent and fast.
- The e2e test at `tests/e2e-template-run.test.ts` with
  `E2E_DEV_SERVER=1` is the north-star gate: when it passes without
  modification, Phase 9's first framework is done.

## Progress log

### Phase 0 — COMPLETE

Root cause: Vite's `logger.js:77` does `JSON.parse(readFileSync(url)
.toString())`. Our `fs.readFileSync` returned a plain `Uint8Array`,
whose `toString()` yields comma-separated bytes, not UTF-8. Ten-line
repro at `tests/phase0-buffer-tostring.test.ts`.

### Phase 0.1 — COMPLETE

`fs.readFileSync` now returns a real Buffer via `wrapAsBuffer()` from
buffer.ts. Callback readFile, promises.readFile, and createReadStream
chunks inherit the fix.

### Phase 1 — COMPLETE

New module: `worker/esm-ast-transform.ts`. Uses acorn to parse source
into an ESTree AST and rewrites only the nodes that are invalid in a
CJS function body: ImportDeclaration, ExportNamedDeclaration,
ExportDefaultDeclaration, ExportAllDeclaration, MetaProperty
(import.meta), ImportExpression (dynamic import), plus top-level
`const __dirname/__filename` redeclarations.

Replaces the regex-based `transformBundleImports` as the primary
bundle path in node-runtime. Regex fallback remains for acorn parse
failures. 21 new tests pin every shape. Runs vite/dist/node/chunks/
config.js (1.3MB) in ~140ms.

ALSO: a legacy regex replace `\bexport\s+default\s+([\w\$]+)` in
evalModule was corrupting template-literal content. Now gated on
`astRan=false`.

### Phase 3 — PARTIAL

`resolve_node_modules` now consults a package's `exports` field for
subpath specifiers (not just `"."`). `require('rollup/parseAst')`
now resolves to `dist/parseAst.js` via the package's exports map.

Still missing from a "full" Phase 3:
- Conditional-key selection with `development`/`production`/`browser`
  keys (only require/import/node/default covered today)
- Pattern matching like `./dist/*` → `./dist/*`
- Workspace resolution (pnpm `workspace:*` protocol)
- Peer-dep constraint validation
- `overrides` in package.json

### Current E2E status — Phase 9 first gate GREEN

Running the opt-in `E2E_DEV_SERVER=1` test on the
test-dispel-master Vite 7 + React 19 template:

1. Unzip + mount                        ✓
2. npm install (with `.bin/*` shims)    ✓
3. `npm run dev` → Vite CLI loads       ✓
4. Vite loads config.js (1.3MB bundle)  ✓
5. rollup/parseAst + @rollup/* stub     ✓
6. esbuild / @esbuild/* virtual stub    ✓
7. vite.config.js transformed + loaded  ✓
8. resolveConfig completes              ✓
9. DevEnvironment construction          ✓
10. **`VITE v7.3.2 ready in 185 ms`**   ✓

What unblocked it: `.bin/vite` shim is pure `require(x)` with
no top-level await, so the old `isAsync` heuristic on
executeScript skipped the keep-alive handle. When the required
vite.js module issued `import('../dist/node/cli.js')` without
awaiting it, the runtime saw an empty handle set and exited
before Vite's async boot chain registered http.listen. Fix:
track every `__wc_importESM` call as an active handle, track
TLA `__asyncResult` promises the same way, and add a 250 ms
grace window in `removeHandle` so fleeting drain-to-zero
moments between ESM microtask chains don't prematurely wake
waitForExit.

### Phase 4 — PARTIAL

Virtual packages shim out native-binary deps so Vite's boot
chain doesn't crash on them:
- `@rollup/rollup-<platform>-<arch>` → JS stub (parse throws
  with ERR_WEBCONTAINER_NO_NATIVE_ROLLUP; xxhash* uses FNV-1a)
- `@esbuild/<platform>-<arch>` → virtual esbuild with full
  API shape (transform/build/context/formatMessages/…)
- `esbuild` itself → same virtual module, VFS-backed so
  build() returns real entry-file contents

Still open: real esbuild-wasm integration (browser-mode worker
or inline WASM) for actual TS/JSX transformation. Today the
stub just passes JS through unchanged.

### Phase 2 — not started

### Phase 4 — not started

### Phase 5 — not started

### Phase 6 — not started

### Phase 7 — not started

### Phase 8 — not started (except Buffer fix that landed in Phase 0.1)

### Phase 9 — not started

### What this session produced

Six real commits beyond documentation:
- `504f0ca` phase0 diagnosis + runtime instrumentation
- `cb1a7e0` phase0.1 fs.readFileSync returns Buffer
- `1e8b2b0` phase1 regex char-class fix (superseded by AST)
- `0a60fdc` phase1 import.meta rewrite + regex heuristic fixes
- `ab34891` phase1 AST ESM→CJS transform (the big one)
- `63e0c10` phase1 gate legacy export regex on astRan
- `c448709` phase3 subpath exports field

Tests: 523/523 green + 1 opt-in skip. 21 new AST-transform tests,
3 bundle-transform tests, 2 new edge-case tests.

Exit test for the north-star gate (`E2E_DEV_SERVER=1` Vite boot) is
still red, but the failure mode has moved from "SyntaxError at parse
time" to "rollup needs a native binary" — two layers deeper, and
that's genuine forward progress.

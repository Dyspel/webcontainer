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

Root cause of the Vite boot `JSON.parse` failure:

**Vite's `dist/node/chunks/logger.js:77`** does this:
```js
const { version } = JSON.parse(
  readFileSync(new URL("../../package.json", …)).toString()
);
```

Our `fs.readFileSync` returns a plain `Uint8Array`. `Uint8Array.prototype
.toString()` returns comma-separated byte values — e.g. `"123,34,110,…"`
— so `JSON.parse` sees `123` as a valid number and errors on the `,` at
position 3. **Node's `Buffer.prototype.toString()` decodes bytes as
UTF-8**; that's what every Node.js app expects.

This is not an ESM problem. It's a **Buffer polyfill gap** — the same
class of issue that Phase 8 is meant to sweep up. Promoted to the next
phase to land directly because it blocks every Vite-shaped dev server.

Exit test: `tests/phase0-buffer-tostring.test.ts` — a 10-line repro
that fails today with the same `SyntaxError` at the same position.
When that test turns green, Phase 0 is sealed and we can unblock the
Vite boot path.

### Phase 0.1 — IN PROGRESS

Goal: `fs.readFileSync` returns a real `Buffer` (our `buffer.ts`
polyfill), not a bare `Uint8Array`. Same for `fs.readFile`, the promise
variants, and the other fs APIs that hand out bytes (`appendFile`,
`read`, etc. — audit required).

Exit: `phase0-buffer-tostring.test.ts` passes. No regression in the
existing suite.

### Future phases

Not yet started. Each will update this section when complete.

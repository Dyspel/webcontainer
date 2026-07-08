# DEV-SIMULATION.md — platform-as-developer-framework stress test

Running ledger: each ladder rung is driven like a real developer
(scaffold → `npm install` → `npm run dev` → drive routes / HMR / build),
and recorded as **GREEN** (boot→200 + the tier's interaction, asserted by
a test) or a **BREAK** (with a minimal repro + root-cause + owning layer +
fix commit). No "should work" language; every ✓ links to a test.

Venue: local host (91GB/32c, Chromium 1223 installed) runs boots at
~20–48s each via the Playwright `*-browser-boot` harnesses
(`WC_RUN_BROWSER_BOOT=1`). Heavier work uses `binyu@server` (git, not
rsync). Constraints: local commits only; tsc clean + default vitest green
(skips visible) after each change; no mega-matrix sweeps >2k.

## Scenario ledger

| # | Framework | Tier | Scenario | Result | Evidence |
|---|-----------|:----:|----------|:------:|----------|
| 1 | Vite+React | 1 | hello + boot→200 | **GREEN** | `vite-browser-boot.test.ts` — httpStatus=200, bodyLen=6471 (21s) |
| 2 | Next.js | 1–2 | pages + /api + app-router + HMR | **GREEN** | `nextjs-browser-boot.test.ts` — 200, bodyLen=1224 (32s) |
| 3 | SvelteKit | 1 | hello + boot→200 + HMR | **GREEN** | `sveltekit-browser-boot.test.ts` — 200, bodyLen=1045, hmrOk=true 1004ms (48s) |
| 4 | Vite+React | 2 | react-router + fetch + zod + HMR-edit | **GREEN** | `realapp-browser-boot.test.ts` — marker WC_REALAPP_EDIT_ matched, HMR edit served (17s) |
| 5 | Vite+React | 3 | TS + lazy routes + `npm run build` | **PARTIAL** | B2 (compound-script resolution) FIXED + locked; full `tsc && vite build` blocked on B3 (harness symlinks), next |
| 6 | Next.js | 3 | dynamic routes + `next build` | _pending_ | — |
| 7 | SvelteKit | 2 | load() + form actions | _pending_ | — |
| 8 | SvelteKit | 3 | TS + endpoints + `vite build` | _pending_ | — |
| 9 | Astro | 1–2 | boot→200 (+ HMR: known ✗) | _pending_ | PARITY: HMR broken |
| 10 | Remix | 1–2 | boot→200 (+ HMR: known ✗) | _pending_ | PARITY: HMR broken |
| 11 | Qwik | 1 | dev boot (known ✗) | _pending_ | PARITY: dev-boot broken |

## Breaks found

- **B2 — compound `npm run` scripts couldn't resolve `node_modules/.bin`
  commands. FIXED.** `npm run build` whose script is `tsc -b && vite
  build` died with `tsc: command not found`: `worker-manager.runScript`
  handed the whole compound (`&&`/`;`) string to the Rust shell, which
  can't resolve JS `.bin` shims — only single-command scripts got the
  `.bin → node <bin>` translation. Since every framework's production
  build uses a compound script, this broke `npm run build` platform-wide.
  Owning layer: **host** (`src/worker-manager.ts`, `src/shell-parser.ts`).
  Fix: detect a plain `&&`/`||`/`;` sequence of simple commands and run
  each part through per-command dispatch (so `.bin` shims resolve), with
  POSIX short-circuit semantics. Regression lock:
  `tests/npm-run-compound-scripts.test.ts` (3 cases, default suite).
- **B3 — full `vite build` blocked by test-harness symlink flattening
  (not a platform bug).** The in-realm `buildTree` follows the `.bin/tsc`
  symlink and stores its target's content as a plain file, so
  `require('../lib/tsc.js')` resolves wrong. Next step: symlink-preserving
  mount or in-kernel `npm install`. Tracked in `tests/vite-build-kernel.test.ts`.

## Candidate breaks (under investigation)

- **B1 — module script served as text/html.** During the Vite AND
  SvelteKit boots (not Next), Chromium logs: `Failed to load module
  script: Expected a JavaScript-or-Wasm module script but the server
  responded with a MIME type of "text/html"`. Non-fatal for the hello
  apps (boot still 200 + HTML + HMR), but a module request is falling
  through to the SPA index.html fallback instead of being served as JS.
  A more complex app (real routed module graph) would break on this.
  Owning layer: host (Service Worker intercept / MIME) or resolution.
  Status: to be reproduced minimally and root-caused.

## Notes
- Existing harnesses already cover boot→200 for Vite/Next/SvelteKit/Astro/
  Remix/Nuxt/Qwik; the ladder's new work is the higher-complexity tiers
  and `npm run build` (untested anywhere per docs/PARITY.md).

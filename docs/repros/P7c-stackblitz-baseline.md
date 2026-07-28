# P7c — verifying the parity baseline against real StackBlitz

**Status: HARNESS PROVEN VIABLE, ROWS NOT YET RE-DRIVEN (2026-07-28).**

## The important result: real StackBlitz runs in our harness

Until now every "shared limit with StackBlitz" claim in `docs/PARITY.md`
traced to a single observation session — the least-verified load-bearing
thing in the repo. The blocker was assumed to be access. It is not.

Verified on binyu@server:

- `npm install @webcontainer/api` in `demo/` installs **v1.6.4** (the exact
  version this project is a drop-in replacement for).
- `demo/vite.config.js` already sends `Cross-Origin-Embedder-Policy:
  require-corp` and `Cross-Origin-Opener-Policy: same-origin`, so the
  cross-origin isolation their runtime needs is in place.
- `demo/sb-side-by-side.html` boots BOTH runtimes in one page. Its page log:

  ```
  boot dyspel      -> dyspel booted workdir=/home/project      -> dyspel mounted
  boot stackblitz  -> sb booted workdir=/home/hgkri3jocj2w5...  -> sb mounted
  probe lodash     -> [unhandled] {"code":"ENOENT","errno":-2,...}
  ```

  **Real StackBlitz boots, gets a workdir, and mounts the same fixture.** Its
  runtime is fetched live from `w-corp-staticblitz.com`. A true differential
  harness — the P6b discipline applied to parity — is therefore available and
  does not depend on scraping stackblitz.com's UI.

## What is NOT done

The four disputed rows — cross-origin reads without CORS, native `.node`
bindings, fork/subprocess depth, sync XHR — have **not** been re-driven. No
row in `docs/PARITY.md` has been re-marked, and no shared-limit claim in this
repo is any better evidenced than it was before this session. Stated plainly
rather than implied.

## Blocker, with its evidence

The head-to-head fails at the FIRST probe with `ENOENT` and then the page
never publishes a terminal payload, so the row times out at 400 s.

`runProbe` reads `container.workdir` from each container separately, so it is
not the obvious "one workdir used for both" bug — both containers report
their own (`/home/project` vs `/home/hgkri3...`). The probe spawns with
`cwd: ${workdir}/${pkg}` and the two runtimes are asked in parallel, so which
side raised ENOENT is not yet distinguished.

Worth noting as a possible finding rather than only a harness bug: if real
StackBlitz rejects `spawn` with a non-existent `cwd` while we tolerate it,
that is itself a parity difference and belongs in the contract.

## Next step

1. Run the two probes sequentially, not via `Promise.all`, so the ENOENT is
   attributed to a specific runtime.
2. List each container's root after mount and compare against the layout the
   probe assumes (`<workdir>/<pkg>`).
3. Then add the four disputed-limit probes and re-drive the rows.

## Diagnostic fixed on the way

The page's `unhandledrejection` listener interpolated a non-Error reason
directly, printing `[unhandled] [object Object]`, so a 400 s timeout carried
no information. It now serialises non-Error reasons. That single change turned
this from "it hangs" into "ENOENT at probe lodash" — the same lesson as the
rest of P7: the diagnostic existed and reported nothing usable.

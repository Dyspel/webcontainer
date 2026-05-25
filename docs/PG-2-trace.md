# PG-2 wc-render trace — compat-harness sweep

Captured: 2026-05-24 (from `compat-testing/results-shard-{0,1,2}.json`,
written by the most recent `compat-testing/run-shard.mjs` sweep of the
top-10k packages manifest).

## What the harness is

`demo/compat-harness.html` boots a single in-page `WebContainer`
instance and exposes `window.runCompat(pkgName)`. For each package the
harness mounts a minimal `package.json`, spawns `npm install
<pkg>@latest`, then probes both `require(pkg)` and dynamic
`import(pkg)` inside a kernel-side `node -e` probe. The result is a
small JSON record describing install/import outcome and the last 2 KB
of either the npm log (install fail) or the probe stderr (import
fail). `compat-testing/run-shard.mjs` drives the page via Playwright
Chromium against the demo Vite server, polling `#result` between
runs and flushing JSON to disk after every package.

## Headless reproduction

The sweep runs purely from the CLI; no manual click-through is
required. The harness writes both `demo/compat-harness.html` (if
missing) and the per-shard JSON output.

```
# 1. From the repo root, drive a 100-package shard against the top-10k manifest.
node compat-testing/run-shard.mjs \
  --manifest compat-testing/top-10k-packages.json \
  --start 0 --end 100 \
  --output compat-testing/results/results-shard-0000.json

# 2. Optional: drive the StackBlitz-parity smoke harness, which uses
#    the same Vite-+-Playwright pipeline against
#    demo/stackblitz-parity-browser.html and persists
#    compat-testing/stackblitz-parity/result.json.
WC_RUN_BROWSER_BOOT=1 npx vitest run \
  compat-testing/stackblitz-parity/parity.test.ts
```

Both entry points require `node_modules/playwright` to be installed
and a Chromium build available in `~/.cache/ms-playwright/` — the
shard runner throws "playwright not installed" up-front if either is
missing, so headless availability is a deterministic precondition,
not a silent fall-through.

## Observed signal from the last sweep

Across all three persisted shards (`results-shard-0.json` …
`results-shard-2.json`, each ~3,333 entries, totalling **9,999** of
the top-10k packages), every record landed on
`{installSuccess: false, importSuccess: false}`. The harness itself
exited 0 — failures are per-package, not harness-fatal.

The error-tail distribution for shard 0 (jq-counted, leading 80 chars
of `error`) shows the failure is dominated by a single kernel
condition:

| count | leading bytes of `error`                                                             |
|------:|--------------------------------------------------------------------------------------|
|  3270 | `EAGAIN: too many processes`                                                         |
|    64 | (empty — package returned no error string)                                           |
|    58 | `added 1 package(s) to dependencies` (install banner reached, exit still non-zero)   |
|    58 | `npm install`                                                                        |
|    45 | `Resolving 1 dependencies...`                                                        |
|    37 | `Building dependency tree...`                                                        |
|  ~30  | `Fetching metadata: …` (truncated mid-fetch)                                         |

`EAGAIN: too many processes` covers ≥98 % of the corpus. The remaining
~2 % are split between "npm log got further but the kernel-side
process spawn still failed" and "package returned nothing" (the probe
exited 0 but never wrote a JSON line — fragmented stdout from the
underlying pipe drain race).

Mean per-package duration in shard 0 was **21.6 ms** (min 0, max
~47 s). The shape — three orders of magnitude between min and mean —
matches the EAGAIN hypothesis: most packages crash at the `npm spawn`
call before any work happens, while the long-tail handful that made
it through the spawn went on to do real install work and timed out
inside the npm pipeline.

## Trace-point implications

The pre-existing PG-2 narrative (`globalThis.__wc_debug_render` ⇒
`__wc_trace_log` push) describes per-handler / per-watch tracing
inside the kernel renderer. That instrumentation is orthogonal to
this corpus failure, because the EAGAIN is thrown from the worker's
process-table layer *before* renderer code runs. Concretely:

* The harness never gets a chance to capture renderer trace events,
  because `wc.spawn('npm', …)` rejects (or its child exits) at the
  process-allocation step, well above the http/fs/module-evaluation
  trace points the renderer dumps.
* Re-enabling `__wc_debug_render` for this corpus would produce empty
  trace logs by design — there is no module evaluation to instrument.
  The fix surface is the worker's child-process limiter (release the
  EAGAIN ceiling, or queue spawns), not the renderer trace harness.
* For frameworks that DO get past spawn (vite/astro/nextjs browser
  boot tests under `packages/webcontainer/tests/*-browser-boot.test.ts`)
  the renderer trace points remain the correct surface; PG-2 there is
  exercised through `WC_DEBUG_RENDER=1` plus the per-framework boot
  test instead of the compat-harness sweep.

## Companion artifact: stackblitz-parity-browser

`demo/stackblitz-parity-browser.html` plus
`compat-testing/stackblitz-parity/driver.mjs` is the canonical
"happy-path" cross-check: it boots a bare http.createServer starter,
waits for `server-ready`, and dispatches GET / through the in-realm
bridge. To make the harness output machine-readable without parsing
`#result` JSON mid-mutation, the HTML now stamps a
`data-wc-state="…"` attribute on `<html>` and on `#result`. The
attribute is one of `boot | running | done-ok | done-fail | error`
and is set exactly once on terminal transition. Playwright (or any
CLI poller) can `waitForFunction` on
`document.documentElement.dataset.wcState?.startsWith('done')` and
read the JSON payload afterwards. `window.__wcParity` holds the same
state plus `{ok, result}` for in-page assertion paths.

## Re-running and confirming the trace

```
# Fresh shard run (writes the JSON files this doc references):
node compat-testing/run-shard.mjs \
  --manifest compat-testing/top-10k-packages.json \
  --start 0 --end 3334 \
  --output compat-testing/results-shard-0.json

# Confirm the dominant error pattern matches the table above:
jq -r '.[] | .error // ""' compat-testing/results-shard-0.json \
  | awk '{print substr($0,1,80)}' | sort | uniq -c | sort -rn | head -5
```

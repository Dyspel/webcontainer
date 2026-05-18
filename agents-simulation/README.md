# @dyspel/webcontainer-agents-simulation

A user-behavior simulation harness for the `@dyspel/webcontainer` runtime,
integrated end-to-end with the webcontainer-oss development flow.

Where [`tests/npm-mega-matrix.test.ts`](../packages/webcontainer/tests/npm-mega-matrix.test.ts)
asks one question — *does `require(pkg)` return non-null?* — this harness asks
**does the runtime actually support how people use these packages?** It models
six classes of user (frontend dev, backend API dev, CLI author, data wrangler,
test author, AI codegen agent), gives each a set of realistic scenarios, and
runs them headlessly against the kernel.

**Integrated into the dev cycle** via:
- an MCP server that Claude Code (and any MCP client) auto-discovers from
  the repo's [`.mcp.json`](../.mcp.json) — 12 tools for boot / status /
  describe / run-one / run-batch / health / explain / recent / diff
- a `watch` script that re-runs a health check on every `dist/` rebuild
- an optional pre-push git hook that blocks regressing commits
- an opt-in `--sim` flag in `scripts/parity.mjs` so behavior coverage runs
  alongside the spec-compliance vitest matrix

See [Dev-flow integration](#dev-flow-integration) for the details.

The corpus is the shared
[`npm-manifest.json`](../packages/webcontainer/tests/fixtures/npm-manifest.json)
that backs the mega-matrix (~12 000 entries — the top-10 000 by download is a
strict subset). A hand-curated catalog of canonical-usage recipes
([`src/catalog/shapes.ts`](src/catalog/shapes.ts)) gives the most impactful
packages realistic invocation patterns, so generated work resembles "a user
wrote this" rather than "a fuzzer threw bytes at the parser".

---

## Table of contents
- [Prerequisites](#prerequisites)
- [Install](#install)
- [Smoke test](#smoke-test)
- [Running the harness](#running-the-harness)
- [Output](#output)
- [CLI flag reference](#cli-flag-reference)
- [Personas](#personas)
- [Scenarios](#scenarios)
- [Adding a scenario](#adding-a-scenario)
- [Adding a package shape](#adding-a-package-shape)
- [Sharded execution](#sharded-execution)
- [**Dev-flow integration**](#dev-flow-integration)
  - [MCP server (Claude Code, Cursor, …)](#mcp-server-claude-code-cursor)
  - [Watch mode](#watch-mode)
  - [Pre-push git hook](#pre-push-git-hook)
  - [parity.mjs integration](#paritymjs-integration)
- [Architecture notes](#architecture-notes)
- [Troubleshooting](#troubleshooting)
- [Exit codes](#exit-codes)
- [Layout](#layout)

---

## Prerequisites

The harness drives the **real** webcontainer kernel from Node and reuses the
package's built `dist/` + installed `node_modules`. Three things must exist:

| Path | What it is | How to build |
|---|---|---|
| `../packages/webcontainer/wasm/webcontainer_kernel_bg.wasm` | The Rust WASM kernel | `bash ../scripts/build-wasm.sh release` (slow — only if `crates/` changed) |
| `../packages/webcontainer/dist/` | Compiled TS host | `cd ../packages/webcontainer && npm run build` |
| `../packages/webcontainer/node_modules/` | Runtime deps (`acorn`, `isomorphic-git`, …) | `cd ../packages/webcontainer && pnpm install` |

If you cloned a fresh repo and these are missing, the smoke test surfaces the
gap immediately with a clear `Cannot find package …` error.

**Optional but recommended**: a pre-installed fixture root for "the user did
`npm install pkg`" simulations. The harness auto-detects:
1. `$WC_FIXTURES_ROOT` (if set)
2. `/data5/top100-fixtures-fresh`
3. `/mnt/data/top100-fixtures`

If none exist, scenarios still run — the kernel's builtin polyfills cover the
core Node API surface — but anything that needs real `node_modules/<pkg>` will
fail with `Cannot find module`. Use `../scripts/rehydrate-top100.mjs` to
populate a fixture root.

Node 20+ is required (uses native `fetch`, top-level `await`, and the kernel's
ESM dynamic-import bridge).

---

## Install

```bash
cd agents-simulation
pnpm install        # or: npm install
```

This installs `tsx` (the .ts runtime) and links `@dyspel/webcontainer` via the
`file:` dep. The harness is pure TypeScript — there's no build step on its own
source; `tsx` runs the .ts files directly.

---

## Smoke test

Run the end-to-end smoke gate before anything else. It boots the kernel, plans
12 scenarios across 3 personas, executes them, and checks the assertions
correctly distinguish pass from fail (guards against the diagnostic-echo
false-pass bug; see [Architecture notes](#architecture-notes)).

```bash
pnpm run smoke:headless
```

Expected output (failures shown are *real* — packages with peers not installed
in the fixture):

```
[smoke] step 1: boot kernel module... ok (81 ms)
[smoke] step 2: load manifest... ok (12101 entries)
[smoke] step 3: build run plan... ok (12 slots across 6 personas)
[smoke] step 4: execute slots... ok (12 outcomes in 1613 ms)
[smoke] result: 9 pass · 3 fail · 0 skip
[smoke] OK
```

If you see "suspicious sub-50ms pass …", assertions regressed — file an issue.

---

## Running the harness

### Quick tour (no flags — defaults)

```bash
pnpm run smoke
```

Runs **8 packages × 2 scenarios** across the most informative personas in
~2 seconds with no HTML output. Good first signal.

### Anything bigger

```bash
pnpm run -- --packages=200 --concurrency=4
```

Note the `--` before flags — pnpm forwards everything after it to the script.

### Hand-pick personas, scenarios, packages

```bash
pnpm run -- \
  --personas=frontend-dev,backend-api \
  --scenarios=require-and-call,http-server,build-bundle \
  --packages=200 \
  --concurrency=4 \
  --json=/tmp/sim.json \
  --html=/tmp/sim.html
```

### Use a specific fixtures root

```bash
WC_FIXTURES_ROOT=/path/to/top100-fixtures pnpm run -- --packages=500
# or pass it directly:
pnpm run -- --fixtures=/path/to/top100-fixtures --packages=500
```

### Direct (no pnpm)

```bash
node_modules/.bin/tsx src/cli.ts --packages=50
# or via the wrapper:
bash scripts/run.sh --packages=50
```

### Full run (every persona × every scenario × 500 packages)

```bash
pnpm run all                       # ≈30–60 min single-process
# or fan out:
N=8 PACKAGES=500 bash scripts/run-sharded.sh
```

---

## Output

The harness produces three coordinated views of the same data:

### 1. Live terminal (TTY)

A single status line updates in place while runs execute; the final report
unfolds beneath it:

```
[agents-sim] booting kernel module... ok (83 ms)
[agents-sim] manifest=12101 entries · fixtures=/data5/top100-fixtures-fresh
[agents-sim] 12 scenarios across 2 personas (concurrency=2, seed=1)
[agents-sim] ▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰▰ 100% 12/12

  ai-codegen      ▰▰▰▰▰▰▰▰▰▰▰▰     6/6        4 pass    2 fail    0 skip  (67% green of runs)
  backend-api     ▰▰▰▰▰▰▰▰▰▰▰▰     6/6        4 pass    2 fail    0 skip  (67% green of runs)

  TOTAL: 8 pass · 4 fail · 0 skip  / 12  (67% green)

  Top failures:
    ✗ backend-api/http-server/graphql-playground-middleware-express — no LISTEN marker (exit=1): …
    ✗ ai-codegen/ai-codegen/@nestjs/platform-fastify — no AI/SKIP marker (exit=1): …

[agents-sim] wall time: 1.6s
[agents-sim] JSON: /tmp/agents-sim-results.json
[agents-sim] HTML: /tmp/agents-sim-results.html
```

When stdout is **not** a TTY (CI, redirected to a file), the live bar is
replaced with one line per outcome (`+ pass`, `! fail`, `- skip`), so logs stay
useful.

### 2. JSON

`/tmp/agents-sim-results.json` (or wherever `--json` points):

```json
{
  "version": 1,
  "generatedAt": "2026-05-18T04:14:52.411Z",
  "config": { /* the full RunConfig */ },
  "summary": {
    "total": 12, "pass": 8, "fail": 4, "skip": 0,
    "byPersona":  { "backend-api": { "total": 6, "pass": 4, "fail": 2, "skip": 0 }, … },
    "byScenario": { "http-server":  { … }, … }
  },
  "outcomes": [
    {
      "persona": "backend-api",
      "scenario": "http-server",
      "pkg": "express",
      "status": "pass",
      "durationMs": 320,
      "tail": "__WCSIM_LISTEN_2k7Q____WCSIM_CLOSE_2k7Q__\r\n"
    },
    …
  ]
}
```

### 3. HTML

`/tmp/agents-sim-results.html` is a single self-contained file (no external
assets) — open in a browser to get summary cards, per-persona / per-scenario
tables with distribution bars, and a filterable outcomes grid (filter
checkboxes at the top let you isolate `fail` rows for triage).

---

## CLI flag reference

| Flag | Default | Meaning |
|---|---|---|
| `--personas=a,b,…` | all 6 | Subset of [Personas](#personas). |
| `--scenarios=a,b,…` | all 8 | Subset of [Scenarios](#scenarios). |
| `--packages=N` | `200` | Total package budget. Each persona gets `ceil(N / personas)` packages, scored + sampled by category fit. |
| `--concurrency=N` | `4` | Max concurrent kernel slots. Each slot owns one Kernel + WorkerManager. |
| `--shard=i/n` | – | This process runs every nth slot (1-indexed). Also reads `$WC_AGENTS_SHARD`. |
| `--fixtures=PATH` | auto-detect | Override the fixture root. Also reads `$WC_FIXTURES_ROOT`. |
| `--seed=N` | `1` | PRNG seed for deterministic package sampling + scenario selection. |
| `--json=PATH` | `/tmp/agents-sim-results.json` | JSON report path. |
| `--html=PATH` | `/tmp/agents-sim-results.html` | HTML report path. |
| `--no-json` | – | Skip the JSON report. |
| `--no-html` | – | Skip the HTML report. |
| `--verbose` | `false` | Per-test logging. |

---

## Personas

| ID | Description | Scenario weights | Category preferences |
|---|---|---|---|
| `frontend-dev`  | React/Vue/Svelte dev, scaffolds UIs and pulls in util libs       | `require-and-call:4 · build-bundle:3 · ai-codegen:2 · scaffold-app:1` | react, vue, svelte, bundler, transformer, string-util, date, validator |
| `backend-api`   | Node API dev, builds HTTP services + fs/db tooling               | `http-server:4 · require-and-call:3 · filesystem-ops:2 · scaffold-app:1` | http-server, http-client, validator, db, crypto, logger, fs-util |
| `cli-author`    | CLI tool author building binaries shipped via npm                | `cli-tool:4 · require-and-call:3 · build-bundle:2`                  | cli, string-util, fs-util, parser, logger |
| `data-wrangler` | Reads CSVs/JSON, transforms, writes back                          | `require-and-call:3 · filesystem-ops:3 · ai-codegen:2`              | parser, fs-util, string-util, validator, date |
| `test-author`   | Writes unit tests against runners + assertion libs                | `unit-test:4 · require-and-call:3`                                  | test-runner, validator, string-util |
| `ai-codegen`    | AI agent generating snippets that import + use a package          | `ai-codegen:4 · require-and-call:2 · http-server:1 · filesystem-ops:1` | http-server, http-client, validator, string-util, date, fs-util, parser, template |

The weights drive a weighted draw — for each `(persona, package)` pair, the
runner picks one scenario by weight, skipping any whose `.applicable()` returns
false for that package's shape.

---

## Scenarios

| Scenario | What the simulated user does | Success criterion |
|---|---|---|
| `require-and-call` | Mounts the package, `require()`s it, invokes a canonical method when known. | `__WCSIM_PASS_*__` on stdout, exit 0. |
| `http-server` | Spawns an express/fastify/koa/hono/polka server, opens a listener on port 0, closes. | `__WCSIM_LISTEN_*__` + `__WCSIM_CLOSE_*__`, exit 0. |
| `cli-tool` | Resolves the package's `bin/*`, runs it with `--help`. | `__WCSIM_CLI_*__` on stdout, exit 0. |
| `unit-test` | Writes a tiny assertion and runs it through tape/uvu. | `__WCSIM_PASS_*__`, exit 0. |
| `build-bundle` | Imports the package from a tiny entry, runs it through `esbuild.buildSync`. Falls back to a plain require check. | `__WCSIM_BUNDLED_*__`, exit 0. |
| `ai-codegen` | Synthesizes a snippet category-shaped like AI-produced code (`require + chain.call + log`). | `__WCSIM_AI_*__` *or* `__WCSIM_SKIP_*__`, exit 0. |
| `scaffold-app` | Drops a 3-file mini-project (`package.json`, `src/index.js`, `src/lib/loader.js`, `src/config.js`) and runs it. | `__WCSIM_APP_*__`, exit 0. |
| `filesystem-ops` | Creates a small tree of files, exercises read/write/glob through the package. | `__WCSIM_FS_*__`, exit 0. |

Unique pass markers (rather than `'OK'` substrings) prevent the runtime's
diagnostic source-echo from spuriously matching. See [Architecture
notes](#architecture-notes).

---

## Adding a scenario

A scenario is a single TypeScript file. Drop it in `src/scenarios/`:

```ts
// src/scenarios/my-thing.ts
import type { Scenario, ScenarioPlan } from '../types.ts';
import { PASS_MARKER, passed } from './markers.ts';

export const myThing: Scenario = {
  id: 'my-thing',
  description: 'simulates a user doing my-thing',

  // Decide whether this scenario can drive this package.
  applicable(pkg, shape) {
    return shape?.category === 'http-server';
  },

  // Synthesize the project the user would have created.
  plan(pkg, shape): ScenarioPlan {
    const M = JSON.stringify(PASS_MARKER);
    return {
      files: {
        'index.js': `try { require(${JSON.stringify(pkg)}); process.stdout.write(${M}); } catch(e) { process.stderr.write('ERR:'+e.message); process.exit(1) }`,
        'package.json': JSON.stringify({ name: 'my-thing', dependencies: { [pkg]: '*' } }),
      },
      spawn: { command: 'node', args: ['index.js'] },
      assert: (out) => passed(out.stdout, PASS_MARKER, out.exitCode)
        ? true
        : `no marker (exit=${out.exitCode}): ${(out.stdout + out.stderr).slice(-200)}`,
      timeoutMs: 20_000,
    };
  },
};
```

Then:
1. Add the ID to the `ScenarioId` union in [`src/types.ts`](src/types.ts).
2. Register it in [`src/scenarios/index.ts`](src/scenarios/index.ts).
3. Reference it from at least one persona in
   [`src/catalog/personas.ts`](src/catalog/personas.ts) (otherwise it's never
   picked).

The smoke test will pick it up automatically the next run.

---

## Adding a package shape

A `PackageShape` is a hand-tuned recipe that gives the `require-and-call` and
`ai-codegen` scenarios a realistic invocation pattern for a specific package.
Unknown packages still get a heuristic category + a generic require probe, but
curated shapes turn the harness from a load-test into a behavior-test.

Edit [`src/catalog/shapes.ts`](src/catalog/shapes.ts):

```ts
['my-pkg', E({
  pkg: 'my-pkg',
  category: 'validator',          // see Category union in types.ts
  api: {
    methods: ['parse', 'safeParse'],
    sample: `const v = require('my-pkg'); v.parse('hello'); console.log('OK')`,
  },
})],
```

Notes:
- `sample` snippets use `'OK'` as the success token — the runner rewrites it
  to the unique marker before execution, so don't hand-roll the marker.
- `category` should match one of the [Categories](src/types.ts) — these drive
  which scenarios consider this package, and which personas prefer it.
- `needsDom: true` tells scenarios to skip this package in Node-only runs.

---

## Sharded execution

Single-process full runs take ~30–60 min. `scripts/run-sharded.sh` mirrors
`scripts/run-mega-matrix.sh`: it partitions the manifest into N processes via
`WC_AGENTS_SHARD=i/N`, caps each shard's memory with a systemd-run cgroup, and
merges the per-shard JSON into a combined report.

```bash
N=8 PACKAGES=500 bash scripts/run-sharded.sh
# Per-shard logs:        /tmp/agents-sim-shards/shard-1.log … shard-8.log
# Per-shard JSON:        /tmp/agents-sim-shards/shard-N.json
# Combined JSON:         /tmp/agents-sim-combined.json
```

Tunables (env vars):
- `N` — shard count (default: min(CPU cores, 8)).
- `PACKAGES` — package budget per shard (default: 500).
- `SHARD_MEM_MAX` — per-shard cgroup memory cap (default: `4G`).
- `USE_CGROUP=0` — disable the cgroup wrapper (also auto-disabled if
  `systemd-run --user` is unavailable).
- `OUT_DIR` — per-shard output directory (default: `/tmp/agents-sim-shards`).
- `COMBINED` — combined-JSON path (default: `/tmp/agents-sim-combined.json`).

Why the cgroup cap matters: a runaway shard self-immolates inside its 4 GB
container instead of triggering the whole-system OOM cascade that took down
VSCode + kernel during the original mega-matrix run on 2026-05-17.

---

## Dev-flow integration

The harness is wired into the webcontainer-oss development cycle in four
mutually-independent ways. Pick whichever fits how you work — none of them
are mandatory, but using all four turns the harness from "another script you
remember to run" into background plumbing that surfaces regressions seconds
after they happen.

### MCP server (Claude Code, Cursor, …)

The harness ships an MCP server (`src/mcp/server.ts`) that exposes 12 tools
over stdio. Drop the included [`.mcp.json`](../.mcp.json) into the repo and
Claude Code auto-discovers the server on session start — no extra config.

**Tools:**

| Tool | Use case | Cost |
|---|---|---|
| `sim_status` | "Is the runtime built? What fixtures are available?" | <10 ms |
| `sim_boot` | One-shot kernel warmup so subsequent tools are snappy | ~100 ms |
| `sim_list_personas` | Reference: what user types are simulated | <1 ms |
| `sim_list_scenarios` | Reference: what scenarios exist | <1 ms |
| `sim_describe_package` | "What does the harness know about `express`?" | <10 ms |
| `sim_run_one` | "Does `pkg` work under `scenario`?" — primary triage tool | ~300 ms |
| `sim_run_batch` | "Sweep N packages, save results to the runs store" | seconds–minutes |
| `sim_health_check` | "Fast sanity after I rebuilt dist" — 5 known-good scenarios | <3 s |
| `sim_explain_failure` | Dump stdout/stderr/source for a failing (pkg, scenario) | ~300 ms |
| `sim_recent_runs` | List saved runs in `~/.cache/webcontainer-agents-sim/runs/` | <100 ms |
| `sim_diff` | "What changed between yesterday's run and today's?" | <100 ms |
| `sim_prune_runs` | Cap the local store to N most recent | <100 ms |

**Typical dev session inside Claude Code:**

```
You: I just refactored require-resolution. Anything regress?

Claude: [calls sim_health_check]
        ✗ health REGRESSED — 2/5 failed

        ✓ pass  backend-api   http-server      express     290ms
        ✗ fail  backend-api   http-server      fastify     14ms
                  reason: no LISTEN marker (exit=1): TypeError: …
        …

Claude: [calls sim_explain_failure with pkg=fastify scenario=http-server]
        FAIL  http-server · fastify  (14ms)
        reason: no LISTEN marker (exit=1): TypeError: …
        tail:   …
        synthesized files:
          ── server.js (282 bytes) ──
          const f=require('fastify')(); …

Claude: The regression is in <specific path>. Fix: …
```

**Setup steps (one time):**

1. Install deps:
   ```bash
   cd packages/webcontainer && npm install && npm run build
   cd ../../agents-simulation && pnpm install
   ```
2. Verify `.mcp.json` exists at the repo root (it does in this repo).
3. Start Claude Code from the repo root — it picks up the project-scoped
   server automatically.
4. Optional: `pnpm run mcp:e2e` to verify the server boots and tools work
   without going through Claude.

**Manual invocation (for debugging the server):**

```bash
cd agents-simulation
pnpm run mcp                       # starts stdio server in this terminal
# In another terminal, drive it with `mcp inspect` from the SDK:
npx @modelcontextprotocol/inspector node_modules/.bin/tsx src/mcp/server.ts
```

**Persistent runs store:** `sim_run_batch` writes JSON reports to
`~/.cache/webcontainer-agents-sim/runs/` (override with
`WC_AGENTS_RUNS_DIR`). Use `sim_recent_runs` + `sim_diff` to compare a
pre-refactor baseline against the post-refactor snapshot.

---

### Watch mode

A 3-line dev loop:

```bash
# Terminal A — kernel/host rebuild on save
cd packages/webcontainer && npm run dev

# Terminal B — agents-sim health re-runs on each dist change
cd agents-simulation && pnpm run watch
```

`scripts/watch.sh` watches `packages/webcontainer/dist` + `wasm/`. Each time
tsc emits, it re-runs a 10-package, 3-scenario health pass (~3 s) and prints
pass/fail in your terminal. Uses `inotifywait` if available, falls back to a
5 s mtime poll. Tighter loop than a full `npm test`, broader than running one
test by hand.

---

### Pre-push git hook

Block pushes that regress the behavior coverage:

```bash
cp agents-simulation/scripts/hooks/pre-push.example .git/hooks/pre-push
chmod +x .git/hooks/pre-push
```

The hook runs a 5-package health check (~3 s). If anything fails:
- Push is blocked.
- Triage with: `cd agents-simulation && pnpm run mcp` → `sim_explain_failure`.
- Bypass for docs-only: `git push --no-verify` or `AGENTS_SIM_SKIP=1 git push`.

Hook intentionally degrades gracefully — if `dist/` or `node_modules/` are
missing, it skips silently rather than blocking. That keeps it from
surprising users on fresh clones or branches that don't include the
simulation harness.

---

### parity.mjs integration

`scripts/parity.mjs` (the one-command "vitest matrix status" tool) accepts
an opt-in `--sim` flag:

```bash
# Fast: vitest matrix + 20 sim packages, ~5 s extra
node scripts/parity.mjs --sim

# Custom budget
node scripts/parity.mjs --sim=100

# Full sweep — every persona × every scenario × 500 packages
node scripts/parity.mjs --sim=full
```

The sim summary is appended to the parity report (terminal + HTML). The
parity exit code is non-zero if **either** the vitest matrix or the sim
sweep has any failures, so CI gating on `parity.mjs --sim` covers both
spec compliance ("the code does what we said") and behavior coverage
("users can actually use this").

---

## Architecture notes

### Kernel pool

`src/env.ts` lazy-loads the wasm-bindgen Kernel module once per process, then
hands out fresh `(Kernel, WorkerManager)` pairs per slot. The cascade-guard
reloads the WASM module every 50 kernels — same defense-in-depth as
`tests/npm-mega-matrix.test.ts:CASCADE_GUARD_INTERVAL`. A Rust panic surfacing
as `RuntimeError: unreachable` would otherwise leave the module-scope instance
trapped on every subsequent call.

### The Buffer pin

The webcontainer runtime sets `globalThis.Buffer` to a slimmer polyfill at
module-load time. tsx's CJS-wrapper helper (`Buffer.from(JSON.stringify(…))`)
runs *after* this, gets `undefined.from`, and crashes the entire process
before any scenario can run.

`env.ts` works around it by pinning `globalThis.Buffer` to the real Node
`Buffer` via `Object.defineProperty` with a no-op setter, **before** importing
the runtime. The runtime's attempt to replace Buffer becomes silent and the
host Buffer stays live. Guest code inside the sandbox still sees the polyfill
because the runtime injects `Buffer` as a local variable into guest module
wrappers separately — that path is untouched.

The same trick is **not** applied to `process` / `console` because the runtime
legitimately needs to own those to wire guest stdout/stderr into
`ContainerProcess.output`. Harness-side code that needs the real `process` /
`console` uses the `HOST_PROCESS` and `HOST_CONSOLE` snapshots captured at
module load (exported from `src/env.ts`). The terminal reporter and CLI both
use them.

### Marker assertions

Early in development, scenarios asserted `out.stdout.includes('OK')`. This
gave false-passes for packages that actually failed: when require() throws,
the runtime echoes the synthesized source on stderr — including the string
`process.stdout.write('OK')` from the source body — and the test matched the
literal `'OK'` substring inside the echo without the script ever reaching its
emission point.

Fix in `src/scenarios/markers.ts`: each scenario emits a unique opaque marker
(`__WCSIM_PASS_2k7Q__` etc.) AND the assertion requires `exitCode === 0`. The
smoke test additionally guards `o.durationMs >= 50` for passing outcomes, so
the bug can't regress in a way that produces sub-50-ms false-passes.

### Determinism

`src/selectors.ts` uses a seeded Mulberry32 PRNG. Re-running with the same
`--seed=N` produces the same plan, which is essential for triage — a fail
that's reproducible is debuggable.

---

## Troubleshooting

**`Cannot find package 'isomorphic-git'` (or any other webcontainer dep)**
The packages/webcontainer/node_modules isn't installed. Run
`cd ../packages/webcontainer && pnpm install`.

**`ERR_MODULE_NOT_FOUND … dist/src/worker-manager.js`**
The TS dist isn't built. Run `cd ../packages/webcontainer && npm run build`.

**`Cannot read properties of undefined (reading 'from')` during boot**
The Buffer pin didn't take effect — likely because something imported the
runtime *before* `env.ts` finished its initialization. The harness's own
import chain is correct; if you wrote custom code that imports from
`packages/webcontainer/dist` directly, route it through `bootKernelModule()`
first.

**Every outcome fails with `Cannot find module 'pkg'`**
No fixtures are mounted. Either set `WC_FIXTURES_ROOT` to a populated tree
(see [Prerequisites](#prerequisites)) or limit scenarios to ones that don't
need installed packages.

**Smoke fails with `suspicious sub-50ms pass for …`**
Assertion regressed — a marker is matching inside a diagnostic dump again.
Bisect the scenario file; the marker token must not appear anywhere except
the exact stdout write at the success point.

**Hangs at `step 4: execute slots…`**
A scenario timed out and the runner is waiting on the pump drain. Default
per-scenario timeout is 30 s; verify with `--verbose` which package is in
flight.

**MCP: Claude Code doesn't see the server**
Confirm `.mcp.json` is at the repo root (not in a subdirectory) and that
the relative paths in it resolve from the repo root. Restart Claude Code
after creating it. The server logs to stderr — `tail -f ~/.config/claude/logs/...`
shows registration output.

**MCP: tool calls hang on first invocation**
First call boots the kernel (~100 ms). Subsequent calls are warm. If a
boot takes >5 s, `packages/webcontainer/wasm/` likely contains a stale
build — rebuild with `bash scripts/build-wasm.sh release`.

**MCP: `[agents-sim-mcp] tool sim_X threw: …`**
Tool handlers catch + log errors to the server stderr so the client gets
a clean `isError: true` content block. Read the server log for the full
stack. Reproduce out-of-band with `pnpm run mcp:e2e` modified to call
your failing tool.

---

## Exit codes

| Code | Meaning |
|---|---|
| 0 | All scenarios passed (skips don't count as failures). |
| 1 | At least one scenario failed. |
| 2 | Argument error or fatal boot failure (kernel WASM missing, manifest missing). |

CI integration: tee the JSON to an artifact path and gate on the exit code.

---

## Layout

```
agents-simulation/
├── package.json
├── tsconfig.json
├── README.md
├── src/
│   ├── cli.ts                # CLI flags → RunConfig
│   ├── index.ts              # programmatic entry — re-exports
│   ├── env.ts                # kernel + WorkerManager loader, Buffer pin
│   ├── runner.ts             # concurrency, kernel pool, scenario execution
│   ├── selectors.ts          # persona-weighted package + scenario sampling
│   ├── manifest.ts           # loads npm-manifest.json, heuristic categorizer
│   ├── types.ts              # core types
│   ├── catalog/
│   │   ├── personas.ts       # 6 persona definitions
│   │   └── shapes.ts         # ~50 curated PackageShape recipes
│   ├── scenarios/
│   │   ├── index.ts          # registry
│   │   ├── markers.ts        # unique pass-marker tokens
│   │   └── *.ts              # one file per scenario (require/http/cli/…)
│   ├── report/
│   │   ├── terminal.ts       # colored TTY + plain-log fallback
│   │   ├── json.ts           # buildJsonReport / writeJsonReport
│   │   └── html.ts           # single-file HTML with filter UI
│   └── mcp/                  # MCP server integration
│       ├── server.ts         # stdio entry — registers tools, traps signals
│       ├── tools.ts          # 12 tool handlers (status/run/diff/…)
│       ├── format.ts         # text-content helpers (col / table / clusters)
│       └── runs-store.ts     # ~/.cache/.../runs persistent store
├── scripts/
│   ├── run.sh                # single-process wrapper
│   ├── run-sharded.sh        # N-process fan-out with cgroup caps
│   ├── watch.sh              # dev loop: re-runs health on dist/ changes
│   └── hooks/
│       └── pre-push.example  # opt-in git hook recipe
└── tests/
    ├── smoke.test.ts         # end-to-end harness gate
    └── mcp-e2e.test.ts       # MCP server stdio e2e — initialize, list, call

Repo root:
├── .mcp.json                 # Claude Code auto-discovers the server here
└── scripts/parity.mjs        # accepts --sim, --sim=N, --sim=full
```

~2 600 lines of TypeScript total. Hot path (`runner.ts` + `env.ts` +
`mcp/server.ts` + `mcp/tools.ts`) is under 800 lines; the rest is catalog,
reporting, scenario definitions, and dev-flow glue.

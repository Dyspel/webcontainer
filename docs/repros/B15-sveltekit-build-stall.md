# B15 — SvelteKit build: client-bundle chunk-render stall (no error, no exit)

Owning layer: kernel-runtime (async completion during rollup-wasm chunk
rendering under the kit plugin) — successor frontier to B14, which is FIXED
(see `B14-sveltekit-build.md`: the 50 KB AST gate in module-preprocess left
small-ESM import declarations untransformed; commit `248172b`).

PARITY.md: SvelteKit build stays `~`. Reproduce (opt-in, real Chromium):

    WC_RUN_BROWSER_BOOT=1 npx vitest run tests/sveltekit-build-browser-boot.test.ts
    # (framework-build-browser.html?fw=sveltekit; @rollup/wasm-node@4.60.4 provisioned)

## Observed (2026-07-26, binyu@server, 534 s full window)

The build now progresses far PAST the old B14 wall:

    ✓ 146 modules transformed.
    rendering chunks (1)... … rendering chunks (14)...
    [wc-render] wc-patches … kit/src/runtime/form-utils.js
    [wc-render] wc-patches … kit/src/runtime/utils.js
    <silence — no further output for the rest of the window>

Final state: `exit=null` (build process never exits), `errored=false` (no
error signature anywhere in output),
`outs={".svelte-kit/output/client":-1,".svelte-kit/output/server":10,"build":-1}`
— the SERVER bundle emitted (10 files); the CLIENT bundle stalls mid
`renderChunks` after loading two more kit runtime modules; nothing is ever
written to `output/client` and the adapter never runs.

## What this is NOT

- Not B14: no "Cannot use import statement" anywhere (fix verified by this
  same run — pre-fix the build died at 66 s in `postbuild/analyse.js`).
- Not a rollup parse failure: `@rollup/wasm-node` transformed all 146
  modules and rendered 14 chunks before the stall.
- Not detected-error-then-hang: the output shows no throw; the process is
  alive but silent — an async operation (plugin hook / render worker /
  promise) that never resolves.

## Root-cause hypothesis (SUPERSEDED — see below)

During `renderChunks`, the kit plugin's `renderChunk`/`generateBundle` path
loads `runtime/form-utils.js` + `runtime/utils.js` (the last observable
actions) and then awaits something that never settles in our runtime —
candidates: a `forked()` helper subprocess (kit forks analysis/prerender
steps; our cooperative fork's child cannot `require()` — the same
fork-depth family as Next's documented limit), or a rollup-wasm async
boundary dropped by the runtime's handle tracking. Distinguishing these
needs instrumented iteration (~9 min per cycle on the server) — deferred;
this repro pins the exact stage for that session.

## Status

- B14 (import crash): **fixed + regression-locked** (`module-preprocess.test.ts`).
- B15 (this): STILL OPEN after P4c (see the correction below — the Worker
  `env` defect found while investigating is fixed but is not this stall);
  `tests/sveltekit-build-browser-boot.test.ts`
  is the red/green tracker — it fails with exactly this signature until the
  stall is fixed, and its assertions (exit 0 + non-empty client output)
  define "build completed" honestly.


## A REAL BUG FOUND HERE — but it is NOT this stall (P4c, 2026-07-27)

Not a rollup/async boundary, and not `child_process.fork()` — kit's
`forked()` (`@sveltejs/kit/src/utils/fork.js`) uses **`node:worker_threads`**:

```js
const worker = new Worker(fileURLToPath(module), {
  env: { ...process.env, SVELTEKIT_FORK: 'true' }
});
```

The child re-runs the SAME module. Its child half activates only when
`process.env.SVELTEKIT_FORK && parentPort` are both truthy, at which point it
posts `{type:'ready'}`; the parent then sends `args` and awaits `result`. The
returned promise settles **only** after that handshake.

**Correction.** An earlier revision of this section claimed this WAS B15's
root cause. That was wrong, and the claim is retracted: with the fix landed,
the real `vite build` stalls at the SAME point, with the same
`exit=null outs={client:-1, server:10}` (557 s run, 2026-07-27). The env
defect below is real, fixed and regression-locked — but it does not unblock
this build.

**The bug (real, fixed, and NOT the cause of this stall):**
`WorkerOptions.env` was declared in
`worker/builtins/worker_threads.ts` and never read — the option was accepted
and silently dropped. So the child never saw `SVELTEKIT_FORK`, never posted
`ready`, and the parent awaited forever: no error, no exit, build stops after
emitting `output/server` — exactly the observed signature.

**Fix:** `env` is forwarded to the worker file hook and merged into
`process.env` around the child's synchronous module body, matching the
save/restore discipline already used for `parentPort` / `workerData` /
`isMainThread` (that body is precisely when entry files read env).

**Proof:** `tests/p4c-worker-env.test.ts` — two cases that timed out at 60 s
before the fix and pass in ~135 ms after: the option's contract (child sees
option-set *and* inherited vars, since kit spreads `...process.env`), and a
faithful reduction of the kit handshake returning its result.

**Side-finding:** the dropped option also made the child re-run the parent
branch and spawn another worker — recursively. On the cooperative (same-loop)
worker implementation that fork bomb took down the test runner rather than
merely stalling.

## What the post-fix run actually rules out

The stall is unchanged, and its position now **refutes the fork hypothesis
entirely** — including the original one at the top of this file:

```
✓ 146 modules transformed.
rendering chunks (1)… … rendering chunks (14)…
[wc-render] wc-patches L8s=NO-MATCH …/kit/src/runtime/form-utils.js
[wc-render] wc-patches L8s=NO-MATCH …/kit/src/runtime/utils.js
<silence — exit=null, client output never created>
```

kit's `forked()` is used by its **postbuild** steps (`analyse`, `prerender`,
`fallback`), which run *after* both bundles exist. This stall happens during
**rollup's `renderChunks` for the CLIENT bundle** — before any postbuild step
is reached. So no forked subprocess is involved at this point, and neither
the original "kit forks analysis/prerender" guess nor the env defect explains
it.

**Narrowed frontier:** something in the client `renderChunks` phase, right
after the kit plugin pulls in `runtime/form-utils.js` + `runtime/utils.js`,
awaits and never settles. Candidates now that fork is excluded: a rollup-wasm
async boundary the runtime's handle tracking drops, or a plugin hook awaiting
a promise our runtime never resolves. Next step is instrumenting rollup's
`renderChunk`/`generateBundle` hook boundary rather than the fork path.

B15 stays OPEN. `tests/sveltekit-build-browser-boot.test.ts` remains the
red/green tracker and still fails with exactly this signature.


## P7d instrumentation (2026-07-28) — hook-boundary tracer landed

Per the narrowed frontier above, the next step was to name the plugin hook
that awaits and never settles, rather than infer it. That instrument now
exists.

`demo/framework-build-browser.html?fw=sveltekit&diag=1` writes an alternate
Vite config into the container before building:

- a `wc-diag` plugin (`enforce: 'pre'`) whose `configResolved` walks
  `resolved.plugins` and wraps every OTHER plugin's `renderChunk`,
  `generateBundle`, `writeBundle`, `closeBundle` and `buildEnd`;
- both hook shapes are handled — a bare function and the `{ handler }` object
  form Vite/rollup also accept — because wrapping only one silently misses
  half the plugins;
- each wrapper prints `@@HOOK enter <plugin>.<hook>` before and
  `@@HOOK exit <plugin>.<hook>` after, and `@@HOOK throw ...` on rejection.

The build is then run with `--config wc-diag.config.js`. The **last `enter`
with no matching `exit`** names the hook that never returns. Off by default;
normal build runs are untouched.

This is deliberately a measuring device, not a fix, and it is committed
separately from any explanation. The two previous attempts on B15 each
produced a confident root cause that turned out to be wrong; this time the
instrument lands first and whatever it prints is the finding.

### RESULT (2026-07-28): the hook is named

```
hooks=277
pending=["vite-plugin-sveltekit-compile.writeBundle"]
lastHook="@@HOOK enter vite-plugin-sveltekit-compile.writeBundle"
outs={".svelte-kit/output/client":-1,".svelte-kit/output/server":10,"build":-1}
```

Stable and identical at t=320s, 340s and 360s. **277 hook invocations enter and
exit cleanly; exactly one is entered and never returns:**
`vite-plugin-sveltekit-compile.writeBundle`.

**This corrects the frontier recorded above.** B15 was carried as a stall
*inside rollup's `renderChunks`*. It is not. Every `renderChunk` completes.
The build reaches **`writeBundle`** — SvelteKit's own plugin hook — and never
comes back. That is consistent with `outs`: the server output exists (10
files) while the client output is never created, because `writeBundle` is
where kit emits it.

Scope of the claim, deliberately narrow: this names **where** the build stops,
not **why**. The awaited operation inside kit's `writeBundle` is not yet
identified, and no fix is proposed here. Anyone continuing should instrument
inside that hook — it is a single, named function rather than a phase.

### Instrument defects hit on the way (all in the READOUT, not the tracer)

The wrapping plugin was correct from the start. Four successive attempts
produced no signal because of the reporting path:

1. driver `await page.evaluate` with no timeout — could hang on a dead page;
2. poll loop breaking on the substring `"ok"`, which matched an npm log line
   and returned a progress payload with every field `undefined`;
3. hook state emitted only in the terminal `{ok:...}` payload — which a build
   that never settles never publishes, so the one case under investigation was
   structurally unobservable. Fixed by emitting `hooks=`/`pending=` on every
   20 s build-poll;
4. extracting poll lines by regex over the ESCAPED JSON text, truncating every
   line at `{\`. Fixed by parsing the payload.

Each failure produced visibly broken output (`HOOKS SEEN: 0`, `undefined`,
`{\`) rather than a plausible wrong number. That is the only reason none of
them became a third wrong explanation.

# PG-2 Nuxt real GET / 200 — Layer-8 evidence trail

Status as of 2026-05-21: GET / returns 504 (handler-DEADLINE) after the
boot reaches `port=3000 bannerSeen=true`. Multiple sub-layers fixed
during this PG-2 session; remaining tail documented at the bottom.

## Fixture (regenerated for PG-2)

`demo/nuxt-test.zip` rebuilt from scratch:
- vite 7.3.3 (transitive via nuxt 3.21.6)
- nuxt 3.21.6
- @oxc-parser / @oxc-transform / @oxc-minify `binding-wasm32-wasi`
  v0.131.0 force-installed because the native bindings are .node binaries
  the kernel can't execute
- `.nuxtrc` with `telemetry.consent=999` to pre-record consent and bypass
  the interactive consola prompt
- `app/pages/index.vue` with `data-testid="nuxt-real-get-200-marker"`
- @nuxt/devtools 3.2.4's `dist/chunks/vue-devtools.mjs` no-op'd because
  the shipped tarball references `runtime/vue-devtools-client` which is
  missing — see Layer-8c below

`demo/nuxt-dev-server-browser.html` spawn env:
- `NAPI_RS_FORCE_WASI=1` — every oxc-* loader skips native, uses WASI
- `NUXT_TELEMETRY_DISABLED=1` + `NEXT_TELEMETRY_DISABLED=1` — the latter
  is what `@nuxt/telemetry/dist/shared/telemetry.*.mjs:47` actually checks
- `CI=true` + `MINIMAL=1` — for std-env's `isMinimal` heuristic
- `NUXT_LOGGER_LOG_LEVEL=silent` + `NUXT_DEVTOOLS_TIPS=false`

## Layer-8 fixes shipped to the kernel

### L8a — `fs.promises.open(path, 'r')` now throws ENOENT for missing files

Before: `worker/builtins/fs.ts:702` returned a fake FileHandle for ANY
path, then `fd.stat()` threw ENOENT inside the caller's try/finally
(no catch). Real bug: `@nuxt/kit/dist/index.mjs:354`'s `_resolvePathType`
does

```js
const fd = await promises.open(path, "r").catch(() => null);
try { const stats = await fd?.stat(); ... } finally { fd?.close(); }
```

The `.catch(() => null)` couldn't fire because `open()` always succeeded
in our kernel. The subsequent `fd.stat()` rejected ENOENT INSIDE the
try, which had no catch — the rejection escaped to nuxt CLI's
`unhandledRejection` handler which calls `process.exit(1)`. Our exit-
suppress kicks in (port=3000 already registered), but the runtime is
left in a torn-down zombie state — request handlers no longer respond
within `handler-DEADLINE`.

Fix: `worker/builtins/fs.ts:702-722` makes `open()` throw ENOENT
upfront for read-shape flags (`r`, `r+`, `rs`, `rs+`, default). Write
and create flags still allow not-yet-existing paths.

### L8b — `readline.emitKeypressEvents` no-op

Before: missing in the readline builtin. Nuxt's dev-keys subscriber
calls it during startup and crashes with `TypeError:
emitKeypressEvents is not a function`. Same unhandled-rejection →
exit(1) → zombie handler cascade as L8a.

Fix: `worker/builtins/readline.ts:246-247` adds an `emitKeypressEvents`
no-op.

### L8c — `readline.Interface.prompt()` no-throw on output without .write

Before: `worker/builtins/readline.ts:114-117`'s `prompt()` did
`this.output?.write(this.promptString)` — fine when output is null, but
nuxt's createInterface passes a process.stdout object that EXISTS but
lacks `.write`. Result: `TypeError: this.output?.write is not a
function`. Same cascade.

Fix: `worker/builtins/readline.ts:114-126` checks `typeof out.write ===
'function'` before calling.

## Fixture-level workarounds (not kernel changes)

### @nuxt/devtools 3.2.4 missing vue-devtools-client

`@nuxt/devtools 3.2.4` ships `dist/chunks/vue-devtools.mjs` with a setup
hook calling `resolvePath(join(runtimeDir, "vue-devtools-client"))`, but
the file is missing from the tarball. Even with `devtools: { enabled:
false }`, the setup hook still runs.

Workaround: overwrite `node_modules/@nuxt/devtools/dist/chunks/vue-
devtools.mjs` in the fixture with `async function setup() {}; export {
setup }`. Documented in `tests/FRAMEWORK-MATRIX-2026-05-19.md` Layer-8.

### Telemetry consent prompt

`@nuxt/telemetry`'s `ensureUserconsent` blocks the boot with an
interactive consola prompt unless `options.consent >= consentVersion`.
Workaround: `.nuxtrc` with `telemetry.consent=999`. Surprisingly, the
spawn env `NUXT_TELEMETRY_DISABLED=1` alone doesn't work — the consent
short-circuit only checks `NEXT_TELEMETRY_DISABLED` (note: NEXT, not
NUXT). Both env vars are now set redundantly.

## Remaining tail (unsolved this session)

After Layers 8a-8c land, nuxt progresses past devtools setup and reaches
nitro init, where the next concrete blocker is:

```
[err] Error: Loading `@nuxt/nitro-server` server builder failed.
[diag] __wc_importESM failed: @nuxt/nitro-server from
  /home/project/node_modules/nuxt/dist — util.promisify: argument must
  be a function
```

Our `util.promisify` correctly rejects non-function arguments
(`worker/builtins/util.ts:134`), matching Node's behavior. The real
fault is an UPSTREAM module export coming back undefined — likely a
CJS↔ESM interop edge case for one of the nitro/h3 deps. Identifying
the exact specifier needs a finer-grained trace.

After the nitro builder loads (when L8d lands), the next plausible
layers are:
- h3 handler integration with our HTTP bridge (the comment in
  `tests/nuxt-browser-boot.test.ts:64` originally noted this as the
  blocker — now potentially solvable since L1-L7 + L8a-8c made the
  preceding chain green)
- Vue SSR `renderToString` output reaching the bridge response

Each layer in this stack takes ~120 s per diagnostic cycle (boot + run +
trace harvest). The infrastructure is in place — `worker/node-runtime
.ts:1067-1095` writes `/tmp/wc-im-N-{in,out,meta}` whenever a
`.vite-temp/` bundle reaches the kernel, and `[wc-render]` traces fire
end-to-end via `WC_DEBUG_RENDER=1`.

## L8d — zlib brotli functions

`rollup-plugin-visualizer/dist/plugin/compress.js` line 3:
```js
import { promisify } from "node:util";
const gzip = promisify(zlib.gzip);
const brotliCompress = promisify(zlib.brotliCompress);
```

`zlib.brotliCompress` was undefined in our polyfill, so the top-level
`promisify(undefined)` threw `TypeError: util.promisify: argument must
be a function`. The module failed to parse, which propagated up through
`@nuxt/nitro-server`'s builder load and surfaced as "Loading
`@nuxt/nitro-server` server builder failed" at the nuxt CLI's top
catch.

Fix: `worker/builtins/zlib.ts` — added `brotliCompress`,
`brotliDecompress`, `createBrotliCompress`, `createBrotliDecompress`,
`brotliCompressSync`, `brotliDecompressSync` as function-shaped stubs
that error on invocation (CompressionStream('br') isn't widely
supported cross-browser, but the function shape is what
`promisify(...)` checks at module load time). Plus the
`BROTLI_PARAM_*` / `BROTLI_MODE_*` / `BROTLI_*_QUALITY` constants the
visualizer's `brotliOptions()` accesses by name.

## L8e — zlib constructor classes

`crc32-stream/lib/deflate-crc32-stream.js:15`:
```js
const {DeflateRaw} = require('zlib');
class DeflateCRC32Stream extends DeflateRaw { ... }
```

Our polyfill exposed `createDeflateRaw` and `deflateRaw` (callback
form) and `deflateRawSync`, but not `DeflateRaw` as a constructor
class. The user's `class X extends DeflateRaw` errored with `Class
extends value undefined is not a constructor or null`, which cascaded
through `crc32-stream` → `archiver` → `nitropack/dist/presets/_all.gen
.mjs` → `_resolve.mjs` → `presets/index.mjs` → `nitropack/presets`
import.

Fix: `worker/builtins/zlib.ts` — added named Transform subclasses:
`Deflate`, `Inflate`, `Gzip`, `Gunzip`, `DeflateRaw`, `InflateRaw`,
`Unzip`, `BrotliCompress`, `BrotliDecompress`. Each constructs a
Transform pre-wired with the right compress/decompress logic via
`buildZlibTransformOpts(format, mode)`. The brotli classes throw on
instantiation (no underlying support) but the class shape itself
satisfies `extends` checks at module load time.

After L8d + L8e: boot progresses through all 27 nitropack presets,
nitro initializes, port 3000 registers, the page-realm bridge
dispatches GET /, and the handler invocation reaches the user's h3
router. The remaining tail is a CLI argv issue:

```
ENOENT: no such file or directory, stat '/home/project/--host/server'
[runtime] process.exit(1) suppressed — bridge has live ports [3000]
[wc-render] handler-DEADLINE port=3000 id=N after=120000ms — 504 returned
```

The path `--host` is leaking into a positional-arg consumer somewhere
(nuxt's renderer is computing `<rootDir>/<argv[?]>/server`). The dev
script is `nuxt dev --host 0.0.0.0 --port 5173`. Likely candidates:
- citty argument parsing in worker realm (process.argv ordering?)
- spawn argv shape mismatch from npm run dev → nuxi
- nuxt 3.21's dev subcommand not declaring --host as a known flag

## L8f — `util.parseArgs` polyfill (citty fallback)

Root cause (NOT argv ordering or spawn shape): `@nuxt/cli` depends on
`citty@0.2.2`, and `citty/dist/index.mjs:2` imports `parseArgs` from
`node:util`. Our `util` builtin (worker/builtins/util.ts) did not
export `parseArgs`, so the import resolved to `undefined`. Citty's
`parseRawArgs` (lines 86–96) wraps the parseArgs call in a try/catch
that, on ANY throw, falls back to:
```js
parsed = { values: {}, positionals: processedArgs };
```
i.e. every argv item is dumped into `positionals`. nuxt's dev command
then takes `positionals[0]` as srcDir, reaching `--host`, and
computing `<rootDir>/--host/server` to scan for server routes —
fs.statSync trips ENOENT, handler unwinds, 504.

Fix: `worker/builtins/util.ts` — implemented Node 18.3+
`util.parseArgs` covering `--flag`, `--flag=value`, `--flag value`,
`--no-flag` (boolean negation), short forms (`-x`, `-xvalue`,
chained `-abc`), `--` positional separator, `multiple`, `default`,
`strict`, `allowPositionals`. Returns `{ values, positionals }`.
The `tokens` output is not implemented (citty doesn't use it).

## L8g — `module.Module` constructor class

Root cause: jiti's runtime (loaded by nuxt for `.ts` config evaluation)
does `new (require('module')).Module(id, parent)` to bridge its own
require chain. Our `worker/builtins/index.ts:630` exposed
`createRequire`, `builtinModules`, `prototype`, `_resolveFilename`,
`_cache`, `_extensions` — but NOT `Module` as a constructor. Throws
`Be.Module is not a constructor` (minified `Be` = `module`).

Fix: `worker/builtins/index.ts` — added `Module` as a real
class with `.id`, `.filename`, `.parent`, `.children`, `.loaded`,
`.exports`, `.paths`. `.require(spec)` resolves through
`runtime.require(spec, dirname(this.filename))`. `_compile` is a
surface-completeness stub (our evalModule pipeline does that work
upstream); `load(filename)` sets filename + loaded=true. Parent
linkage auto-pushes the new instance into `parent.children`.

## L8h — `Module._nodeModulePaths` static method (next pinned layer)

After L8f + L8g land, the failure mode shifts to a NEW pinned layer:
```
[err] TypeError: Be.Module._nodeModulePaths is not a function
```
jiti calls `Module._nodeModulePaths(directory)` as a static method to
enumerate the `node_modules` walk paths for a given directory (Node's
private API used by every module loader that bypasses createRequire).
This is a different symbol from L8g's `new Module()` — L8g satisfied
the constructor check but jiti also reaches for static helpers off
the same export. To land 200 GET / the kernel needs to add
`Module._nodeModulePaths(dir)` returning the same walk shape as
`require.resolve.paths` (the helper used at `worker/builtins/index.ts:705`).

Test outcome after L8f + L8g:
- `--host/server` ENOENT: GONE (parseArgs landed)
- `Be.Module is not a constructor`: GONE (Module class landed)
- New pinned blocker: `Module._nodeModulePaths is not a function`
- Regression gate: 80/80 green in main package
  (`zlib.test.ts` + `sb-issues-coverage.test.ts`, 406ms)

## L8h — `Module._nodeModulePaths` static method

Root cause: jiti calls `Module._nodeModulePaths(directory)` as a STATIC
method on the Module class to enumerate the node_modules walk for a
given directory. Node's private API used by every loader that bypasses
createRequire (jiti, ts-node, tsx, mock-require, proxyquire). L8g
added Module as a constructor but no static helpers. Throws
`Be.Module._nodeModulePaths is not a function`.

Fix: `worker/builtins/index.ts` — added `static _nodeModulePaths(from)`
on the Module class. Returns `<dir>/node_modules`, `<parent>/node_modules`,
…, up to `/node_modules`. Skips current dir if it's already inside a
`node_modules` (mirrors Node's avoidance of recursive
`node_modules/foo/node_modules/foo` lookup loops). Same walk logic as
`require.resolve.paths(spec)` at `worker/builtins/index.ts:705`.
Also mirrored `_resolveFilename` and `_cache` as static members since
jiti/ts-node access them as `Module._cache` and `Module._resolveFilename`,
not via the module-level helpers.

## L8i — `ENOENT: stat '/home/project/server'` (next pinned layer)

After L8h, the chain reaches the live request handler:
```
[wc-render] handler-invoke port=5173 id=N GET /
ENOENT: no such file or directory, stat '/home/project/server'
[runtime] process.exit(1) suppressed — bridge has live ports [5173]
[wc-render] handler-DEADLINE port=5173 id=N after=120000ms — 504 returned
```

The fixture `demo/nuxt-test.zip` has no `server/` directory (minimal
Nuxt project without server routes). Nitro tries to stat
`<rootDir>/server` at request time and ENOENT propagates as
uncaughtException → process.exit(1) → suppress keeps port alive but
the handler closure never returns → 120s DEADLINE → 504.

This is a genuinely new pinned layer (different surface from
`_nodeModulePaths` — file-system + error-propagation, not symbol
lookup). Likely fixes:
- Surface our fs.statSync ENOENT in a shape that nitro's existing
  try/catch matches (already throws `err.code='ENOENT'` correctly —
  needs further investigation into nitro's catch site).
- Treat ENOENT for non-existent dirs that nitro KNOWS are optional
  (server/, public/) as silent — possibly via fs.statSync option
  honoring `throwIfNoEntry: false` everywhere.
- Identify nitro's specific scan path (likely `globPattern.scan` or
  `readdir`) and confirm our stub matches Node's behavior bit-for-bit.

Confirmed working through L8h:
- port=5173 (was 3000 in L8f-stack) — `--port 5173` parsed correctly
- bannerSeen=true, port registered, GET / dispatched to handler
- All 27 nitropack presets + jiti + nuxt.config.ts load successfully

## L8i — async-Promise rejection catch + exit-suppress request flush

L8h unblocked the chain through nitro init; handler-invoke now fires
on GET /. But the first request hangs 120s and returns 504 because
nitro's request handler synchronously stats `/home/project/server`
(missing in this minimal fixture), the ENOENT propagates as
uncaughtException → process.exit(1) → our existing suppress keeps
the port alive — but the handler closure never reaches res.end so
the bridge dispatch waits the full DEADLINE.

Two kernel-side fixes:

1) `worker/builtins/http.ts:684-723` — wrap `this.handler(req, res)`
   to catch BOTH sync throws AND async-Promise rejections. h3's
   `toNodeListener` returns a Promise; if it rejects, the old sync
   try/catch missed it. Now we inspect the return value and attach
   a `.catch` that fires handleErr with kind='async', sending a 500
   with the error body and tracing handler-ASYNC-THROW.

2) `worker/builtins/http.ts:649-700` + `worker/process-object.ts:75-90`
   — track in-flight HTTP request resolvers in a global Set.
   When process.exit(N!=0) is suppressed (bridge has ports), the
   suppress hook iterates the Set and resolves each pending request
   with 500 ("Internal Server Error: handler aborted (process.exit
   suppressed)"). Without this, the request closure never settles
   and the bridge waits the full 120s DEADLINE.

After L8i:
- httpStatus: 500 (was 504) — bridge dispatch unblocks in ~1s
- Test wall-clock: 124s (was 126s, but now 0s spent in DEADLINE)
- Same underlying root cause (nitro can't stat missing server/) but
  the user-facing failure is a clean 500 with a body, not a 120s
  timeout.

## L8j — `/home/project/server` ENOENT root cause (next pinned layer)

The L8i fix turns the symptom into a clean 500, but the underlying
cause is still that nuxt/nitro 3.21 stats `<rootDir>/server` at
first-request time and our fs.statSync correctly throws ENOENT
(matching Node). Real Node nitro presumably handles this case
gracefully (the minimal Nuxt template has no `server/` dir and is
expected to boot). Possible kernel-side approaches:
- Investigate whether nitro's catch site expects err.code='ENOENT'
  vs some other shape (errno number, syscall name).
- Surface a stack trace at the ENOENT throw site so the actual
  caller in nitro is visible — currently the log shows only the
  message with no traceback (consola logs `.message` without
  `.stack`).
- Check if a process.on('uncaughtException') handler installed by
  the kernel could absorb ENOENT for known-optional paths AND keep
  the request alive.

## L8j — diagnostic infrastructure: sourceURL + ENOENT stack capture

After L8i, GET / fluctuated between 500 (when process.exit fired and
the request-flush kicked in) and 504 (when no exit fired and the
handler hung on something else). Bare error messages in dev.output
gave no clue who threw what — every frame showed `<anonymous>:L:C`.

Two diagnostic upgrades:

1) `worker/node-runtime.ts` evalModule append `//# sourceURL=wc://${filename}`.
   V8 attaches the URL to every frame defined inside that eval, so
   `Error().stack` now shows `at funcName (wc:///home/project/node_modules/nitropack/.../index.mjs:L:C)`
   instead of `at funcName (<anonymous>:L:C)`. The `wc://` scheme
   avoids collision with real source maps.

2) `worker/builtins/fs.ts` statSync — capture the call stack on
   ENOENT when `__wc_trace_log` is enabled, push to trace as
   `[wc-render] fs.statSync-ENOENT path='...' stack=...`. Also
   populate the Node-standard error properties:
   - `err.code = 'ENOENT'`
   - `err.errno = -2`
   - `err.syscall = 'stat'`
   - `err.path = path`
   The full shape lets catch-sites that test more than just `.code`
   match correctly.

What the stacks revealed (all properly handled by their callers):
- `/home/project/.config/nitro/*` (32 path variants) — c12/exsolve
  config probe, caught by tryStatSync → returns null
- `/home/project/server/**/*` (24 glob patterns) — fast-glob's
  directoryToGlob, caught by isDirectory → returns false
- `/home/project/node_modules/.../h3` (4 variants) — hoist-walk
  resolution probe, caught by tryResolve
- `/home/project/.nuxt/analyze` — nuxt's analyze-mode probe, gated

The request handler still hangs (504 DEADLINE) but NOT on any of
these ENOENTs. The hang is in actual SSR work (Vue render, nitro
handler chain, vite's per-request module fetch). Next layer (L8k)
needs handler-side instrumentation:
- Wrap h3's app.use to log each middleware enter/exit
- Capture in-flight Promise chain inspection at the 120s DEADLINE
- Possibly add a timeout-aware h3 handler tracer

Confirmed working through L8j:
- Stack traces now show real file:line into node_modules — verified
  with full chain through exsolve → c12 → nitropack → @nuxt/cli
- Regression gate: 80/80 green (zlib + sb-issues, 421ms)
- Test wall-clock: 127s (well under 240s)
- Test still fails (504) but with full pinpoint data for L8k

## L8k — handler-tick instrumentation + dead-server 503 fast-path

After L8j, the request still hung 120s with no further evidence beyond
the existing trace. Added handler-side instrumentation:

1) `worker/builtins/http.ts` — periodic snapshot every 5s during a
   request: dump elapsed time, count of evalModule calls since
   request start, last 3 evalModule filenames, and time since last
   evalModule activity. Trace as `[wc-render] handler-tick ...`.
   At DEADLINE, also dump `[wc-render] handler-DEADLINE-DIAG ...`
   with total-evals + idle-since + last-10-evals.
2) `worker/node-runtime.ts` evalModule — increment
   `globalThis.__wc_eval_count` and append filename to
   `globalThis.__wc_recent_evals` ring (cap 40). Cheap counter
   the tick handler reads without scanning the full trace.
3) `demo/nuxt-dev-server-browser.html` — surface
   `importantTrace` (handler-* + ENOENT lines, unfiltered count)
   alongside the existing trace tail in the result payload.

What the new evidence reveals — DEFINITIVE:
- Request 1 (eager dispatch): handler-invoke → handler-return
  status=500 after=3ms (L8i flush works correctly)
- Request 2 (page-side bridge.dispatch): handler-invoke → 24
  consecutive handler-tick events ALL showing
  `evals-since-start=0, idle-since=N0000ms` → handler-DEADLINE
- For the FULL 120s, the runtime fires ZERO evalModule calls.
  Not a polling loop. Not a module-loading hang. The runtime is
  awaiting a Promise that never fires.

ROOT CAUSE (L8k pin): when L8i's exit-suppress force-resolves the
FIRST request's pending HTTP handler with 500, the framework's
internal Promise chain (nuxt's cached `firstRequestInit` promise,
which kicked off when request 1 invoked the handler) is abandoned
mid-await — still in a pending state. Subsequent requests reuse
the same handler closure, which awaits the same cached init
promise. It never resolves because its origin closure was
force-aborted, so request 2+ silently hang the full 120s.

Fix: `worker/process-object.ts` + `worker/builtins/http.ts` —
on exit-suppress flush, set `globalThis.__wc_http_server_dead =
code`. In http.ts portHandler, check the flag at handler-invoke;
if set, respond 503 immediately with body
`"Service Unavailable: server init failed (process.exit N
suppressed during first request)"`. Bypasses the dead handler
closure entirely so subsequent requests get a useful error in
~1ms instead of hanging 120s.

After L8k:
- httpStatus: 503 (was 504) on request 2
- Test wall-clock: 124s (was 124s — but the 120s DEADLINE wait is
  GONE; that time is now consumed by the test page's port-wait
  loop, npm install, etc.)
- L8i's 500 for request 1 + L8k's 503 for request 2 together give
  a clean error story: first request triggers init failure,
  subsequent requests immediately surface "server dead"

## L8l — the underlying init failure (next pinned layer)

For GET / to return 200, the kernel must keep nuxt's first-request
init from triggering process.exit(1) at all. The init's failure
chain (per L8j stack inventory): nuxt's NuxtDevServer first-request
handler somewhere in `node_modules/nuxt/dist/index.mjs` or
`node_modules/nitropack/dist/...` throws an unhandled exception
that the framework's uncaughtException handler converts to
process.exit(1). All the directly-observed ENOENTs (server/,
.config/nitro/*, etc.) are caught by their immediate callers
(exsolve, c12, fast-glob) — so the actual throw is something else.

Candidates for L8l investigation:
- Some async path in nitropack's first-request init throws an
  error our catch sites don't see (e.g. a setTimeout callback,
  an unhandledRejection swallowed by the framework but the
  framework's handler IS process.exit)
- A worker_threads call that fails because we don't fully support
  the WT API
- vite's per-request module fetch via SSR returns a 404 we don't
  recognize, and h3 propagates it as a thrown 500
- A native binding (oxc-parser via WASI) crashes on a specific
  input

To pin L8l: install a `process.on('uncaughtException')` listener
that logs the full error + stack BEFORE the framework's handler
sees it (so we capture even what nuxt swallows). Then run the
test and see what the FIRST uncaughtException is.

Confirmed working through L8k:
- httpStatus 503 in ~1ms for second+ requests (no more 120s hangs)
- Regression gate: 80/80 green (zlib + sb-issues, 408ms)
- handler-tick instrumentation captures runtime idleness with 5s
  resolution — generalizes to any future "hung handler" debug

## L8l — kernel-level uncaught/exit listeners with full stack capture

After L8k, requests resolve cleanly (500 then 503), but the underlying
init failure is still invisible. The kernel had no observer of
uncaughtException or process.exit BEFORE the framework's handlers
swallowed the original error.

Two listener installations:

1) `worker/process-object.ts` exit() — when suppressing exit(N!=0)
   with live ports, ALWAYS dump (not gated on WC_STDERR_TEE):
   - `[wc-render] exit-suppress[N] call-site=<top-16-stack-frames>`
   - If `__wc_last_eval_throw` was populated in the last 30s, also dump
     `last-eval-throw filename=... message=... stack=<top-12-frames>`

2) `worker/unhandled-rejection.ts` — keep the existing rejection
   handler but enhanced to:
   - Record each rejection as `[wc-render] uncaught[N] kind=unhandled-rejection msg=... stack=...`
   - Listen for `process.on('uncaughtException', ...)` (new) and
     realm-wide `self.addEventListener('error', ...)` (new), both
     recording `[wc-render] uncaught[N] kind=uncaught-exception ...`
   - Observational only — does not preventDefault, lets nuxt's own
     handlers still fire (so L8i flush + L8k dead-server still work)

What the new evidence reveals — DEFINITIVE:
```
[wc-render] exit-suppress[1] call-site=
    at Object.exit (.../worker/process-object.js:64:39)
    at runMain (wc:///home/project/node_modules/citty/dist/index.mjs:404:11)
```
followed in the devLog by:
```
ENOENT: no such file or directory, stat '/home/project/server'
[runtime] process.exit(1) suppressed
```

The `console.error(error, "\n")` printed in citty's runMain catch
block at `node_modules/citty/dist/index.mjs:399` reveals the thrown
error: a bare `ENOENT: stat '/home/project/server'`. This stat call
is NOT one of the globby-mediated stats we already captured (those
all show `[wc-render] fs.statSync-ENOENT path='...'` traces because
they go through globby's `isDirectory` wrapper, which catches ENOENT).

## L8m — uncaught `fs.statSync` for `<rootDir>/server` (next pinned layer)

Concrete L8m pin:
- Failing API: `fs.statSync('/home/project/server')`
- Site: somewhere in nuxt's first-request init chain, between
  `runCommand(cmd, { rawArgs })` (citty/dist/index.mjs:395) and
  the post-globby phase. The stat is NOT wrapped in a try/catch by
  the immediate caller, so ENOENT propagates all the way out to
  citty's runMain catch block.
- Missing surface OR upstream bug: in real Node-hosted nuxt, this
  path either (a) exists, or (b) is checked via a different API
  (fs.promises.stat with a .catch) that we ALSO support correctly.
  Our fs.statSync is Node-parity-correct (throws ENOENT with full
  shape per L8j). So the upstream bug is "nuxt's <something> stats
  the server dir unconditionally and doesn't catch ENOENT" — but
  this is an init invariant nuxt depends on.

Next-session L8m approach:
- Make our fs.statSync trace include the full stack frames LEAKED
  past globby (currently the globby stat is the LAST captured one,
  and the subsequent uncaught stat doesn't go through our existing
  trace). Add a SECOND trace hook in fs.promises.stat that fires
  even when an outer catch hasn't been installed.
- Likely fix candidate: ensure our handler-tick / exit-suppress trace
  also captures `await fs.promises.stat` rejections (currently
  `__wc_last_eval_throw` is populated by evalModule's catch but not
  by promise rejection paths). The stack on rejection is what we need.

Confirmed working through L8l:
- New stack capture infrastructure persists across sessions: every
  exit-suppress now writes a stack trace with `wc://` URLs into the
  node_modules source map. Generalizes to ANY framework's
  process.exit-as-error-handler pattern.
- uncaughtException listener installed via `process.on` at runtime
  construction time, so it fires BEFORE any framework's listener
  registered via subsequent `process.on`.
- Regression gate: 80/80 green (zlib + sb-issues, 415ms)
- httpStatus still 503 (L8k path) — wall-clock 124s

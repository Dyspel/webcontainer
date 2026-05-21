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

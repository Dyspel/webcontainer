# PG-3 trace — Remix + Next.js diagnostic infrastructure rollout

Captured: 2026-05-22

## Context

The L8 diagnostic infrastructure shipped during PG-2 (commits f6cc059
→ 2a2aba9) is framework-agnostic. This trace doc captures its rollout
to the next two framework targets:

- Task #102 (PG-3): Next.js
- Task #95 (Phase 9): Remix

## Sub-goal A — Test scaffolding

| Framework | Test file                                      | HTML page                          | Fixture zip               | Status                     |
|-----------|------------------------------------------------|------------------------------------|---------------------------|----------------------------|
| Nuxt      | `tests/nuxt-browser-boot.test.ts`              | `demo/nuxt-dev-server-browser.html`| `demo/nuxt-test.zip` (55MB pre-installed) | DONE (existing) |
| Remix     | `tests/remix-browser-boot.test.ts`             | `demo/remix-dev-server-browser.html`| `demo/remix-test.zip` (35MB pre-installed) | DONE (commit 4f1d9d1 wired diagnostic infra) |
| Next.js   | `tests/nextjs-browser-boot.test.ts`            | `demo/next-dev-server-browser.html` | `demo/next-test.zip` (3 files, no node_modules) | SCAFFOLDED — npm install in kernel still required |

## Sub-goal B — Failure-mode capture (Remix)

First run after diagnostic-infrastructure wiring captured 3 distinct
`uncaught[N]` entries in `/tmp/pg3-remix-fail.json` importantTrace:

### 1. fs.statSync `ENOENT` probe (benign — isexe-handled)
```
[wc-render] uncaught[1] kind=fs.statSync.throw
  msg=ENOENT: no such file or directory, stat 'git'
  stack:
    at Proxy.statSync (.../worker/builtins/fs.js:420:29)
    at isexe.sync (wc:///home/project/node_modules/isexe/mode.js:15:23)
```
Caller wraps in try/catch; ENOENT is silently treated as "not
executable". No kernel fix needed.

### 2. Vite config bundling `Cannot use import statement outside a module`
```
[wc-render] uncaught[1] kind=console.error
  msg=Cannot use import statement outside a module
  (while importing '/home/project/vite.config.js.timestamp-1779463069709-b48378beb8149.mjs'
   from '/home/project/node_modules/vite/dist/node/chunks')
  stack:
    SyntaxError: Cannot use import statement outside a module
    at eval (<anonymous>)
    at NodeRuntime.evalModule (.../worker/node-runtime.js:1170:33)
    at NodeRuntime.require (.../worker/node-runtime.js:993:29)
    at Object.require (.../worker/node-runtime.js:392:49)
    at .../worker/import-esm-bridge.js:69:30
    at loadConfigFromBundledFile (wc:///home/project/node_modules/vite/dist/node/chunks/dep-BK3b2jBa.js:66978:61)
    at async loadConfigFromFile (wc:///home/project/node_modules/vite/dist/node/chunks/dep-BK3b2jBa.js:66819:24)
    at async resolveConfig (wc:///home/project/node_modules/vite/dist/node/chunks/dep-BK3b2jBa.js:66419:24)
    at async _createServer (wc:///home/project/node_modules/vite/dist/node/chunks/dep-BK3b2jBa.js:63018:18)
    at async dev (wc:///home/project/node_modules/@remix-run/dev/dist/vite/dev.js:41:16)
```

Root cause: Vite's `loadConfigFromBundledFile` writes an esbuild-
bundled `.timestamp-*.mjs` with top-level `import` statements; our
prepareModuleSource's `transformESMtoCJSViaAst` (acorn-based) failed
to parse it, and the catch-path scrubbed `import.meta` references
but left `import x from "y"` statements intact. V8 eval() then
threw SyntaxError on the bare `import` keyword.

→ Fixed by L8r (commit 4fe2233) — see Sub-goal C.

### 3. unhandled-rejection `process.exit(1)` (downstream of #2)
```
[wc-render] uncaught[1] kind=unhandled-rejection
  msg=process.exit(1)
  stack:
    ProcessExitError: process.exit(1)
    at Object.exit (.../worker/process-object.js:176:19)
    at eval (wc:///home/project/node_modules/@remix-run/dev/dist/...)
```
Side effect of #2. Resolves automatically once #2 is fixed.

## Sub-goal C — Shared kernel layer (L8r)

Commit 4fe2233 — `worker/module-source-prep.ts maybeRewriteEsm`:

```diff
- } catch {
-   // Parse failure — keep the source intact and let evalModule report
-   // a useful error from the actual line. Scrub `import.meta` so it
-   // doesn't crash V8 with a SyntaxError BEFORE we get a semantic
-   // error from the actual broken construct.
-   out = src.replace(IMPORT_META_FALLBACK_RE, IMPORT_META_REPLACEMENT);
-   return /__wc_ast_marker/.test(out) ? out : `${AST_MARKER}\n${out}`;
- }
+ } catch {
+   // PG-3 L8r: AST parse failure — fall back to the legacy line-
+   // based regex transform BEFORE scrubbing import.meta. Without
+   // this, top-level `import` statements remain intact and V8 eval
+   // throws `SyntaxError: Cannot use import statement outside a
+   // module`.
+   try { out = transformESMtoCJS(src); } catch { out = src; }
+   out = out.replace(IMPORT_META_FALLBACK_RE, IMPORT_META_REPLACEMENT);
+   return /__wc_ast_marker/.test(out) ? out : `${AST_MARKER}\n${out}`;
+ }
```

Frameworks that benefit:
- **Remix** (motivating trace, above)
- **Astro / SvelteKit / Qwik** — all use Vite's loadConfigFromBundledFile;
  any time their bundled config hits an acorn-incompatible construct,
  the legacy regex transform now keeps eval() compiling
- **Nuxt** — PG-2's vite-config-bundling chain (L7) also benefits
- Any node_modules package that ships hand-written ESM with edge
  syntax acorn doesn't yet support

## Sub-goal status

- A: PARTIAL — Remix wired with diagnostic infra (existing test);
     Next.js scaffolded (test + HTML created in this update)
- B: DONE (Remix) — 3 distinct uncaught[N] entries with wc:// frames
     captured in /tmp/pg3-remix-fail.json
- C: DONE (L8r kernel layer) — commit 4fe2233

Regression gate: 80/80 green (zlib + sb-issues, 474ms) after each
commit.

## Commits

- 4f1d9d1: PG-3 Remix sub-goals A+B (diagnostic infra + failure pinpoint)
- 4fe2233: PG-3 L8r (regex ESM→CJS fallback when AST parse fails)
- (next): Next.js test scaffolding (this update)

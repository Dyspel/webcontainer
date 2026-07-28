<!-- gate:matrix verified: 2026-07-28T00:41:05Z | 13 rows passed -->
# PARITY-CONTRACT.md — the 1:1 @webcontainer/api parity contract

Single source of truth for StackBlitz `@webcontainer/api` **v1.6.4** feature
parity. Enumerated from the vendored `.d.ts` (`node_modules/@webcontainer/api/
dist/*.d.ts`) + webcontainers.io docs. `docs/PARITY.md` points here.

**Rule:** every row is `✓` (works, proven by a test) · `◐` (present but NOT yet
independently verified — a contract test is owed) · `~` (diverges from upstream)
· `✗` (missing / unsupported). A `✗`/`~` that we cannot make `✓` must carry a
`docs/repros/` entry + root-cause and be a limitation StackBlitz **also** has, or
be explicitly out-of-scope-with-evidence. **DONE = zero `◐` rows.**

Phases (see the active goal): P1 isolation-by-default ✓ · P2 API surface ✓
(snapshot, watch, preview URLs) · P3 framework matrix ✓ (CI-real fixtures,
HMR truth) · P4 runtime depth ✓ (outbound HTTP, fork depth, 2nd framework
build) · P5 CI truth · P6 require-tail floor · P7 HMR breadth.

## Legend / evidence key
Tests live in `packages/webcontainer/tests/`. Browser rows are opt-in
(`WC_RUN_BROWSER_BOOT=1`). "parity-api" = `stackblitz-parity-api.test.ts`,
"parity-process" = `stackblitz-parity-process.test.ts`.

---

## WebContainer — static + lifecycle

| Item | Signature | Status | Evidence / gap |
|------|-----------|:------:|----------------|
| `WebContainer.boot(options?)` | `Promise<WebContainer>` | ✓ | boots ✓ (parity-api); **isolated-by-default in a browser realm** (P1 — see Isolation section); `isolation:'same-realm'` opts out. Return type = WebContainer ✓ |
| `boot` singleton-per-page | throws on 2nd | ✓ | parity-api teardown-invariants |
| `teardown()` | `void` (upstream takes NO options) | ✓ | parity-contract-behavior — **sync `void`, matches upstream exactly**; makes instance unusable |
| `get workdir` | `string` | ✓ | parity-api |
| `get path` | `string` (PATH default) | ✓ | parity-api |
| `.fs` field | `FileSystemAPI` | ✓ | see fs rows |

## WebContainer — mount / export

| Item | Status | Evidence / gap |
|------|:------:|----------------|
| `mount(tree, {mountPoint?})` | ✓ | parity-api |
| `mount` FileNode `contents: Uint8Array` | ✓ | parity-contract-fs (base64-normalized before serialize) — fixed B15 |
| `mount(Uint8Array/ArrayBuffer snapshot)` | ✓ | decodes the real `@webcontainer/snapshot` wire format (msgpack `{d,f,c}`); snapshot-interchange (mounts a GENUINE upstream snapshot through the WASM kernel) + parity-api round-trip |
| `mount` SymlinkNode (`{file:{symlink}}`) | ✓ | parity-contract-fs (reads through link to target) |
| `mount` empty dir `{directory:{}}` | ✓ | parity-contract-fs |
| `export(path)` → FileSystemTree | ✓ | parity-api |
| `export(path,{format:'json'})` | ✓ | parity-api |
| `export(path,{format:'zip'})` → Uint8Array | ✓ | parity-api (real stored-PK zip) |
| `export(path,{format:'binary'})` → Uint8Array | ✓ | emits the real `@webcontainer/snapshot` format (msgpack `{d,f,c}`); the GENUINE upstream `@msgpack/msgpack` decoder reads our output — snapshot-interchange |
| `export {includes,excludes}` globs | ✓ | real path-glob: `**` crosses `/`, `*` in-segment, `?` one char — fs-fidelity-p2b (`**/*.json`, `node_modules/**`, `src/**`) |

## WebContainer — spawn

| Item | Status | Evidence / gap |
|------|:------:|----------------|
| `spawn(cmd,args,opts?)` / `spawn(cmd,opts?)` | ✓ | parity-process |
| `SpawnOptions.cwd` | ✓ | parity-process |
| `SpawnOptions.env` (string/number/bool) | ✓ | parity-contract-behavior (number/bool → string) |
| `SpawnOptions.output:false` | ✓ | parity-process (fixed this session) |
| `SpawnOptions.terminal:{cols,rows}` | ✓ | parity-process (fixed this session) |

## WebContainerProcess

| Item | Status | Evidence |
|------|:------:|----------|
| `.output` ReadableStream (incl. descendants) | ✓ | parity-process |
| `.input` WritableStream | ✓ | parity-process |
| `.exit` Promise<number> | ✓ | parity-process |
| `.kill()` | ✓ | parity-process |
| `.resize({cols,rows})` | ✓ | parity-contract-behavior (updates reported dims) |

## WebContainer — events (`on`)

| Event | Payload | Status | Evidence |
|-------|---------|:------:|----------|
| `server-ready` | `(port,url)` | ✓ | parity-api |
| `port` | `(port,'open'|'close',url)` | ✓ | parity-api |
| `error` | `({message})` | ✓ | parity-contract-events (notifyError → listener; unsubscribe) |
| `preview-message` | `(PreviewMessage)` | ✓ | parity-contract-events (payload delivered) |
| `xdg-open` | `(text)` | ✓ | parity-api |
| `code` | `(type,event)` | ✓ | parity-api |

## FileSystemAPI (`fs`)

| Method | Status | Evidence / gap |
|--------|:------:|----------------|
| `readFile(path, encoding?)` (bytes/string) | ✓ | filesystem tests |
| `readFile` all BufferEncoding values | ✓ | parity-contract-fs (hex/base64) — fixed B16 (was always utf8-decoded) |
| `writeFile(path,data,options?)` | ✓ | `options.encoding` honored — a string is decoded per hex/base64/base64url/latin1/ascii/utf16le before storage (byte-verified vs Node Buffer) — fs-fidelity-p2b |
| `readdir` string names | ✓ | parity-api Dirent shape |
| `readdir {withFileTypes:true}` → Dirent | ✓ | parity-api (name/isFile/isDirectory) |
| `readdir {encoding:'buffer'}` variants | ✓ | parity-contract-fs + parity-contract-behavior (Dirent<Uint8Array>) |
| `mkdir` / `mkdir {recursive:true}`→path | ✓ | filesystem tests |
| `rm {force,recursive}` | ✓ | filesystem tests |
| `rename` | ✓ | filesystem tests |
| `watch(...)` → IFSWatcher.close() | ✓ | REAL VFS events: the host subscribes to the cross-realm watch bridge, so a spawned guest process's `fs.writeFileSync` fires host `fs.watch` listeners — fs-fidelity-p2b (guest-write→host-watch through the WASM kernel) |
| `Dirent` buffer-name variant | ✓ | parity-contract-behavior |

## BootOptions

| Field | Status | Evidence |
|-------|:------:|----------|
| `coep` ('require-corp'|'credentialless'|'none') | ~ | accepted (type-parity); the actual COEP is an **HTTP header the host page serves** — the container cannot set it, same as StackBlitz (whose `.d.ts` says "the COEP header used to load your application"). Shared limitation, evidenced: `docs/repros/P2c-coep-host-header.md` |
| `workdirName` | ✓ | parity-api / workdir |
| `forwardPreviewErrors` (bool|'exceptions-only') | ✓ | parity-contract-preview-connect: real boot() registers forwarder; injected script (run in fake-window) posts isPreviewMessage-valid payloads for error/rejection/console.error; 'exceptions-only' omits console.error hook; host delivery to on('preview-message') |

## setPreviewScript / preview URLs

| Item | Status | Evidence / gap |
|------|:------:|----------------|
| `setPreviewScript(src,{type,defer,async})` | ✓ | parity-contract-events (type/defer/async attrs; before </body>) |
| preview URL format `'path'` | ✓ | previewUrl (parity-api) |
| preview URL `'subdomain'`/`'localhost'` | ~ | all 3 formats offered + tested (preview-url.test.ts); NOT StackBlitz's literal `{port}--hash.webcontainer-api.io` host — that needs a **wildcard domain StackBlitz owns + their edge router**, unavailable to any self-host. Self-host divergence, evidenced: `docs/repros/P2c-preview-url-host.md` |

## auth / configureAPIKey (StackBlitz OAuth — self-hosted has no peer)

| Item | Status | Evidence / gap |
|------|:------:|----------------|
| `auth.init(opts)` → need-auth/authorized | ~ | stub returns need-auth (auth-loggedin-contract) |
| `auth.loggedIn()` | ~ | resolves (was deadlock) — auth-loggedin-contract |
| `auth.startAuthFlow`/`logout`/`on` | ~ | no-op / local-only stubs |
| `configureAPIKey(key)` | ~ | no-op stub |
| **Nature** | | Needs a real StackBlitz OAuth origin (`AuthInitOptions.editorOrigin` defaults to `https://stackblitz.com`; `clientId`/`scope` are OAuth 2.0) → **self-host divergence, evidenced**: `docs/repros/P2c-auth-no-oauth-peer.md` |

## utils / connect subpaths

| Item | Status | Evidence |
|------|:------:|----------|
| `reloadPreview(iframe,timeout?)` | ✓ | present + callable (parity-contract-surface); DOM-driven behavior in isolation.md |
| `isPreviewMessage(data)` guard | ✓ | parity-contract-surface (guard behavior asserted) |
| `PreviewMessageType` enum + 3 members | ✓ | parity-contract-surface (values == upstream literals) |
| `setupConnect(opts?)` / `ConnectOptions` | ✓ | parity-contract-preview-connect (fake-DOM): path/opener guards, hidden iframe at editorOrigin preserving path, opener↔iframe proxying w/ MessagePort transfer, 'close' handling |

## Types (exported surface — presence confirmed, shape unverified)

`FileSystemTree`, `FileNode`, `DirectoryNode`, `SymlinkNode`, `BufferEncoding`,
`SpawnOptions`, `BootOptions`, `ExportOptions`, `PreviewScriptOptions`, `DirEnt`,
`FSWatchOptions`, `FSWatchCallback`, `IFSWatcher`, all listener types,
`PreviewMessage` + variants, `AuthAPI`/`AuthInitOptions`/`AuthFailedError`,
`Unsubscribe`, `CodeEvent`/`CodeEventFile`/`CodeEventType`, `ConnectOptions` — all **exported** and **mutually assignable** with the
upstream `.d.ts` (18 assertions, both directions, gate-enforced by
`src/parity-typecheck.ts` under `tsc --noEmit`). Status **✓**.

## Shared limitations (StackBlitz has these too — target = documented ✗, not fixed)

| Item | Status | Note |
|------|:------:|------|
| native `.node` binary modules | ✗ | both runtimes stub — `docs/repros/shared-architectural-limits.md` |
| `Atomics.wait` cross-thread notify | ✗ | no real 2nd OS thread — `docs/repros/shared-architectural-limits.md` (SAB surface that DOES work: sab-availability) |
| filename-based `worker_threads` real parallelism | ~ | cooperative unless eval-worker — **P4**; `docs/repros/shared-architectural-limits.md` |

---

> **P3 certification (2026-07-26, binyu@server, node v24.13.1, HEAD 64c3f2c):**
> full default suite **159 files / 3202 tests passed, 0 failed**, tsc clean.
> Framework matrix re-verified from repo-committed fixtures only: browser
> boot→200 green for astro/sveltekit/remix/nuxt (+ vite/next default-suite);
> in-realm self-provisioning matrix 6 passed / 2 reasoned skips / 0 failed;
> HMR proven vite + next + sveltekit; B14 root-caused & FIXED (small-ESM AST
> gate — general runtime bug), successor stall pinned as B15 with repro.
>
> **P4 certification (2026-07-27, binyu@server, node v24.13.1):** full default
> suite **166 files / 3221 tests passed, 0 failed**, tsc clean. P4a outbound
> relay (both realms, browser-proven), P4b real-fork children with
> require()/VFS/IPC over the sync bridge, P4c **`next build` completes**
> (exit 0, BUILD_ID, server+static, full manifests, 77s real Chromium).
> Six runtime defects fixed that the method-surface tables cannot express —
> hence the new "Runtime behaviour" section. B15 (SvelteKit build) stays open
> with the fork hypothesis eliminated.
>
> **P2 certification (2026-07-26, binyu@server, node v24.13.1, HEAD 052a31f):**
> full default suite **159 files / 3200 tests passed, 0 failed**, tsc clean.
> Includes the new snapshot-interchange (genuine `@webcontainer/snapshot`
> cross-decode both directions) and fs-fidelity-p2b (guest-write→host-watch,
> writeFile encoding, `**` globs) suites, plus all four browser e2e on real
> chromium. Every main-table `~`/`✗` now carries a `docs/repros/` entry.
>
> **P1 certification (2026-07-18, binyu@server, node v24.13.1):** full default
> suite **157 files / 3189 tests passed, 0 failed**, tsc clean, incl. all four
> browser e2e (escape-probe, isolated-boot, vite + next dev-server) on real
> chromium. Isolated-by-default shipped; the one opaque-sandbox dev-server limit
> is documented (`docs/repros/P1c-vite-opaque-isolation.md`), not faked.

## Runtime behaviour (NOT expressible as a method row)

Behaviours with no `@webcontainer/api` method name. The tables above enumerate
the **method surface**, so a gap in this class can sit open while the contract
reads 51✓/0◐ — which is exactly what happened with outbound HTTP: a real
integrator abandoned this runtime for upstream over it, and no row existed to
record that. New rows go here when a behaviour has no method to hang off.

| Behaviour | Status | Evidence / note |
|-----------|:------:|-----------------|
| Outbound HTTP to an EXTERNAL origin (`node:http`, `node:https`) | ✓ | routes through a host-installed relay when one is set — `container.setOutboundHandler(fn)`; proven against a deliberately CORS-hostile server (never sends ACAO): p4a-outbound-relay. Without a relay, direct `fetch` as before |
| Relay is opt-in and scoped | ✓ | `setOutboundHandler(null)` restores direct fetch; `teardown()` clears it so it can't leak into a successor container — p4a-outbound-relay |
| Loopback stays in-container | ✓ | `localhost:<bound port>` never reaches the relay; stays on the in-container NetworkBridge — p4a-outbound-relay |
| Guest `globalThis.fetch` override intercepts `node:http` | ✓ | regression-locked (p4a-outbound-seam-probe) — an integrator patching fetch keeps working; this silently NOT holding is how "node:http escapes the fetch-bridge" arose |
| `IncomingMessage` 'data' chunks are Buffers | ✓ | were raw `Uint8Array`, so the universal `body += chunk` idiom yielded `"80,52,65,…"` instead of text — p4a-outbound-seam-probe |
| Outbound HTTP from `fetch` / browser-targeted clients | ✓ | guest `fetch` traverses the same relay seam, not just `node:http` — worker/builtins/outbound-fetch.ts. Before this the relay covered only half the outbound surface, so axios/ky/supabase-js bypassed it. Only absolute http(s) URLs relay; relative URLs stay on the preview service worker. Re-entrancy guarded, since a handler naturally calls `fetch` itself — p4a-outbound-relay |
| `XMLHttpRequest` actually performs requests | ✓ | was a no-op stub whose `send()` fired no events, so any XHR-preferring client hung forever with no error — worse than an absent global, which would have triggered a fetch fallback. Real implementation over the relay-aware fetch (worker/builtins/xhr.ts); sync mode throws rather than hanging. Asserted directly AND via a real `npm install axios` + `axios.get` round trip — p4a-outbound-relay. **Verified in a real browser realm** (chromium, default isolated boot): `impl=WcXMLHttpRequest`, body from an unresolvable host, `relayCalls=2` — p4a-outbound-relay-browser, a gated row. The browser is the only realm where this could fail, since a Worker ships a native XHR to lose to |
| Native `.node` bindings | ✗ shared | **Re-driven vs real StackBlitz 2026-07-28** (`tests/sb-limits-head-to-head.test.ts`, @webcontainer/api v1.6.4, same page/probe source): ours `process.dlopen` → "native modules not available in WebContainer"; StackBlitz → `ERR_DLOPEN_DISABLED`. Both expose `process.dlopen` and both refuse. Genuinely shared. **Fidelity gap:** we do not set the `ERR_DLOPEN_DISABLED` code, so a consumer sniffing `err.code` sees different behaviour |
| `fork()` + IPC message delivery | ✗ shared | **Re-driven vs real StackBlitz 2026-07-28**: `cp.fork(child)` then waiting for `process.send` → ours `{hasFork:true, ipcMessage:false}`, StackBlitz `{hasFork:true, ipcMessage:false}` — **byte-identical**. Previously carried as our limitation; the observation says upstream does not deliver it either under this probe |
| Synchronous `XMLHttpRequest` | ~ ours-only divergence, in OUR favour | **Re-driven vs real StackBlitz 2026-07-28**: StackBlitz reports `hasXHR:false` — it ships **no XMLHttpRequest at all**. We ship a working one (P6a, relay-aware) whose *synchronous* mode throws a clear error rather than hanging. So this is not a shared limit and not a deficit: we exceed upstream on the async path and fail loudly on the sync path no browser realm can support |
| Cross-origin reads without server CORS | ✗ shared | **Re-driven vs real StackBlitz 2026-07-28** (`tests/sb-limits-head-to-head.test.ts`, @webcontainer/api v1.6.4): a guest `fetch` to a deliberately CORS-hostile origin (200, never sends ACAO) → ours `{outcome:'rejected', err:'Failed to fetch'}`, StackBlitz `{outcome:'rejected', err:'fetch failed'}`. **Both reject**; only the message text differs. Genuinely shared, now observed rather than assumed. The relay (P4a) remains the seam for an embedder to satisfy such requests server-side |
| Cross-origin reads without server CORS (original note) | ✗ | impossible in a browser realm and **shared with StackBlitz** (its containers' requests are ordinary browser fetches, preflights included — observed 2026-07-27). The relay is the seam for an embedder to satisfy such requests server-side |
| `require('axios')` returns the callable | ✗ | mis-shapes to a namespace (callable under `.default`) and is unusable in-container — `docs/repros/P4-axios-require-shape.md`, assigned to **P6** |
| Outbound relay in ISOLATED mode | ✓ | `SetOutboundRelay` (host→guest) + `OutboundFetch` (guest→host) over the isolation RPC; binary bodies survive the base64 leg both ways — parity-isolation-bridge (real guest + real host proxy) |
| `process.stdout`/`stderr` are pipe destinations | ✓ | had no `end()`, so every `x.pipe(process.stdout)` threw `dest.end is not a function` (broke `next build`) — p4c-stdout-pipe |
| `process.exit()` from an async callback | ✓ | ProcessExitError unwinds GUEST code only; it used to escape an async_hooks-bound callback into the HOST as an unhandled rejection, so a SUCCESSFUL `next build` was reported as a hang — fixed in async_hooks, next-build-browser-boot |
| `new Worker(file, { env })` reaches the child | ✓ | option was declared and never read; any worker branching on an env flag was stranded (and re-forked itself into a bomb) — p4c-worker-env |
| Outbound relay in a REAL BROWSER | ✓ | default (isolated) boot: guest requests `http://relay-target.invalid/…` (unresolvable, CORS-blocked if it resolved) and receives the host-relayed body; host handler provably invoked — p4a-outbound-relay-browser (opt-in, real Chromium) |
| `setOutboundHandler` on both boot modes | ✓ | identical signature on WebContainer and IsolatedWebContainer — one public surface across realms |

## Isolation mode (the "isolated" column — status per public API when booted via `bootIsolated()`)

Every public container API, one row each, status **in isolation mode**. Evidence:
`tests/parity-isolation-bridge.test.ts` (real guest kernel + real host proxy over a
MessageChannel, default suite), `tests/parity-isolation-selfcontained.test.ts` (CSP seal,
bundle integrity, zero-fetch wiring), and `src/parity-typecheck.ts`
`_IsolatedSharesPublicApi` (tsc-enforced: every signature assignable to the same-realm
surface). "= same-realm" means byte-identical behavior AND shared caveats — a `~` in the
main tables stays `~` here; isolation adds no NEW divergence for that row.

| API | Isolated | Evidence / note |
|-----|:--------:|-----------------|
| `boot()` isolated-by-default | ✓ | browser realm → sandboxed opaque-origin iframe by default; `isolation:'same-realm'`/`'none'` opts out; escape-probe (server chromium) proves attacker code cannot read host cookies/storage/DOM/fetch — isolation-escape-probe |
| `boot()` self-contained | ✓ | packaged runtime bundle (sha256-stamped) + host-fetched kernel+esbuild wasm over postMessage; guest fetches impossible (CSP default) — parity-isolation-selfcontained |
| isolated boot mount/fs/spawn (real browser) | ✓ | isolation-boot-browser: default boot returns the isolated proxy; fs write/read + spawn(node) stdout round-trip through the REAL iframe over RPC |
| `mount(tree)` | ✓ | bridge test round-trip; binary-snapshot input rejected with the SAME error as same-realm (was: silent JSON decode) |
| `export(path, {format})` | ✓ | guest tree/zip structured-clones across; same types as same-realm |
| `spawn(cmd, args, opts)` + process (output/input/exit/kill/resize) | ✓ | bridge streams stdout + exit over EVT; pre-existing isolation surface |
| `fs.readFile/writeFile/readdir/mkdir/rm/rename` | ✓ | bridge round-trips incl. binary base64 leg |
| `fs.watch` | ✓ | **was: throw** — now forwards REAL guest VFS events (kernel notifyWatchers → EVT.FsWatch); arg normalization + `encoding:'buffer'` mirror same-realm; close() unsubscribes guest-side. Path-matching semantics = same-realm (verbatim string — the `~` from the main table carries over unchanged) |
| `setPreviewScript(src, opts)` | ✓ | **was: throw** — forwarded verbatim; observed in guest `_applyPreviewScripts` output |
| `getPersistence(opts)` | ✓ | **was: throw** — PersistenceStateAccess seam: storage in HOST origin (sandbox has no IndexedDB/OPFS), VFS state served by guest kernel over persist.* RPCs; backend I/O itself needs a browser realm (P1c e2e) |
| `on('server-ready'/'port'/…)` | ✓ | guest events forwarded (EVT.ServerReady/Port); same overload set (tsc) |
| `teardown()` | ✓ | kills guest processes, closes forwarded watchers, disposes iframe+RPC |
| `workdir` / `path` / `previewUrl()` | ✓ | path/previewUrl added; previewUrl via shared buildPreviewUrl — byte-identical URLs in both modes |
| `reloadPreview()` | ~ | no-op in isolation (sandboxed guest cannot reach preview iframes) — divergence documented, browser story = P1c |
| Service-Worker preview routing (HTTP) | ✓ | opaque origins can't register SWs — so the **HOST** page registers it and pumps captured requests into the guest over `RPC.HttpDispatch` (same `createIncomingRequestHandler`, preview-script injection included); port open/close replayed host-side |
| WebSocket-upgrade preview routing | ~ | not forwarded over RPC (a live duplex peer can't ride request/response) — HTTP dev-servers work; WS-based HMR under isolation deferred |
| Full dev-server (vite) startup under opaque isolation | ~ | boot+mount+npm-install succeed IN the sandbox; vite's ready banner does not (hangs despite kernel+esbuild wasm transferred + SW host-owned). Upstream uses a **served cross-origin**, not an opaque sandbox — repro + root cause: docs/repros/P1c-vite-opaque-isolation.md |
| `auth.*` / `setup connect` subpaths | = same-realm | module-level (not per-container) — unchanged by boot mode |

**Zero rows regressed:** every row above is ✓ or carries over the identical caveat from
the main tables; the three former hard throws (fs.watch, setPreviewScript,
getPersistence) are now implemented and bridge-tested.

---

## Rollup of open work (the `◐`/`~`/`✗` backlog)
- **P1:** P1a self-contained runtime ✓, P1b API parity in isolation ✓, P1c default-flip + escape-probe + host-SW pump + isolated-boot e2e ✓ (2026-07-18). Documented limits: WS-HMR under isolation (~), full vite-serve under opaque sandbox (~, repro'd — upstream uses served cross-origin).
- **P2 (DONE — API-surface 100% parity):** binary snapshot mount/export ✗→✓ (real `@webcontainer/snapshot` msgpack codec, cross-checked vs upstream tooling — P2a); real VFS fs.watch ~→✓, writeFile encoding ~→✓, export `**` globs ~→✓ (P2b); coep / preview-host / auth resolved to documented shared-limit/self-host divergence `~` with `docs/repros/P2c-*` + `shared-architectural-limits.md` (P2c). Every main-table `~`/`✗` now carries a `docs/repros/` entry.
- **Verification debt (◐): NONE** — every row is either ✓ (test-backed), ~ (documented divergence), or ✗ (documented missing). Closed 2026-07-09 by the parity-contract-* suites.
- **Certification run (2026-07-09, binyu@server, node v24.13.1):** tsc clean; full default suite **153 files passed / 45 skipped, 3173 tests passed / 20602 skipped / 0 failed** (`~/wc-suite-final.log` on the server). Includes both browser-boot e2e files (vite + next.js, real chromium). Skips are visible and reasoned (fixture corpus absent → rehydrate pointer; env-gated browser/framework harnesses). The node-24 run surfaced and fixed two real product bugs (stdin pre-attach drop; fork-child process.exit recursion via shimmed global) — see git log 5129530..HEAD.
- **Documented divergences (evidence owed):** auth.* (no OAuth peer), preview host format.
- **Shared limits (documented ✗):** native modules, Atomics cross-thread.

# Shared architectural limits (this runtime AND StackBlitz)

These `✗`/`~` contract rows are **not** self-host gaps — they are limits of
running Node inside a browser at all, shared with StackBlitz's WebContainer.
Each is architectural (no JS-layer polyfill closes it), so it stays marked
truthfully rather than faked. Fuller narrative in `docs/PARITY.md` →
"Known limits (architectural, not polyfillable)".

## Native `.node` binary modules — `✗`

A `require()` of a compiled addon (`sharp`, `canvas`, `better-sqlite3`,
`@rollup/rollup-<platform>`, `@esbuild/<platform>`, node-gyp output) cannot
load: there is no dynamic-linker + native syscall surface in the browser
sandbox. Both runtimes stub the well-known ones and throw a structured error
for the rest. **Root cause:** WebAssembly + the browser has no `dlopen` of an
arbitrary ELF/Mach-O `.node`. **Shared with StackBlitz** — their runtime
stubs the same set.

## `Atomics.wait` woken by `Atomics.notify` across "threads" — `✗`

`Atomics.wait(...)` returns `'timed-out'` correctly, but a blocking wait woken
by a *different* thread's `notify` cannot work, because there is no real
second OS thread to issue the wake while the first is parked. **Root cause:**
cooperative scheduling on a single event loop; a true blocking wait would
deadlock the only thread. **Shared with StackBlitz.** Proven surface (what
*does* work — SAB, typed views, full `Atomics` op set, `wait → 'timed-out'`):
`tests/sab-availability.test.ts`.

## Filename-based `worker_threads` real parallelism — `~`

A string/`{eval:true}` Worker runs on a real OS thread (Phase 6, default-on;
`worker/real-worker-*.ts`). A `new Worker('./worker.js')` that `require()`s
modules stays **cooperative on the main event loop** — the child realm has no
independent fs/require bridge yet, so it cannot be sliced onto its own thread.
**Root cause:** per-realm kernel-RPC bridge for a file-backed worker is
unbuilt (tracked: `docs/ROADMAP.md` R10, `real_roadmap.md` "Phase-6 gap", and
Phase 4 in the roadmap). This is the one remaining true *capability* gap vs
StackBlitz (everything else is an integration gap); it is **P4**, not P2.
`worker/builtins/worker_threads.ts` documents the exact boundary.

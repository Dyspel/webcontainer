# Phase 12 — Real worker_threads-backed `child_process.fork()` (design)

## Current state (cooperative, pre-Phase-12)

`worker/builtins/child_process.ts:576-639` — `fork(modulePath, args, opts)`:
- Creates an IPC channel via `makeIpcChannel()` (from `ipc-channel.ts`).
- `spawn('node', [modulePath, ...args])` runs the child synchronously
  inside the same `NodeRuntime` realm — the child gets its own
  `process` / `module.exports` but shares the parent's JS heap, the
  same `globalThis`, the same event loop.
- `attachParentIpc()` at `:647-733` wires `child.send`/`child.on('message')`
  to the in-realm EventEmitter pair (`channel.parentEmitter` /
  `channel.childEmitter`). Messages cross via `queueMicrotask`.

**Limitation:** no true parallelism. CPU work in the child blocks the
parent's event loop because they're on the same loop. `Atomics.wait`
between them is degenerate.

## Three bullets for the real-thread bridge

### (a) Alternative bridges, and why we picked the one we did
1. **Real OS-thread Worker via Phase-6 spawner** *(chosen)*. The
   Phase-6 `RealWorkerSpawner` (`worker/real-worker-spawner.ts`) already
   gives us a real Web/Node Worker with a `postMessage` channel + an
   IPC contract. Reusing it for `fork()` is the smallest delta — we
   already trust this infra for `new Worker(...)` parallelism.
2. **Fork via `process.fork()` on the host realm** *(rejected)*.
   Spawning OS processes from inside a guest sandbox is the wrong
   trust boundary; we can't reach `child_process.fork` on the host
   directly from a browser anyway.
3. **SharedArrayBuffer + `Atomics.wait` event-pump** *(rejected
   for this iteration)*. Could give us cross-thread IPC without
   the postMessage hop, but requires the parent to spin on
   `Atomics.wait` which doesn't compose with the parent's existing
   event loop. Phase 12 keeps to `postMessage`.

### (b) What changes vs. cooperative emulation
- **JS realm**: child gets a fresh realm. Parent's `globalThis.X` is
  invisible to child. Module cache is separate.
- **Event loop**: child runs on a real OS thread. CPU work in child
  doesn't block parent. `Atomics.wait` across the boundary actually
  blocks the calling thread.
- **VFS**: shared in name only. Both sides see the same underlying
  kernel VFS, but the child's read/write goes through a per-realm
  kernel-rpc bridge (TBD — for the first cut, child runs without a
  kernel-runtime, and `fs` calls inside the child throw "not
  available in real-fork child" until the bridge is built).
- **Stdio**: child posts stdout/stderr writes back via the IPC
  channel; parent forwards into its own stdout writer (same as
  cooperative path).
- **Cleanup**: child.kill() now calls `handle.terminate()` which
  actually kills the OS thread. process.exit() inside child fires
  io.exit(code) which propagates as an 'exit' event on the parent.

### (c) Backward-compat fallback
- `fork()` first checks `realWorkerEnabled()` (from
  `worker_threads.ts:108`). If true AND
  `process.env.WC_REAL_FORK !== '0'`, route to the real-thread path.
- Otherwise, fall through to the existing cooperative
  `spawn('node', [modulePath])` path.
- `WC_REAL_FORK=0` env var matches the Phase-6 `WC_REAL_THREADS=0`
  pattern — explicit opt-out for hosts where the real path causes
  trouble (e.g. tests that depend on shared globals between parent
  and child).
- The first iteration's "child can't do fs" limitation means
  packages that fork a script that does `require('fs')` will fail
  on the real path. The fallback gate lets users mark such forks
  cooperative by setting `WC_REAL_FORK=0` until the kernel-rpc
  bridge is built.

## Open work after Phase 12 first cut

- Kernel-rpc bridge so child's `fs.readFileSync` actually reaches
  the VFS. Spec: child posts `{type:'rpc',method:'fsReadFileUtf8',
  args:[path]}` to parent; parent runs the kernel rpc; result posts
  back. ~1-2 hours of plumbing.
- `process.title`, `process.argv0`, `--inspect-brk` flags — Node has
  many fork-specific knobs we don't replicate.
- `serialization: 'advanced'` / `cloneable` payloads — first cut uses
  the spawner's default `structuredClone`.


## Status update (P4b, 2026-07-27) — the no-fs limitation is GONE

The "open Phase-12-followup work" named at the top of this document is done.

**What changed.** `worker/sync-bridge.ts` adds a synchronous request/response
channel across the thread boundary: the child (a worker thread, where
`Atomics.wait` is legal) writes into a SharedArrayBuffer, notifies, and
blocks; the parent — a different thread with a live event loop — serves the
request and wakes it. `spawnRealFork` allocates that bridge whenever it is
handed a kernel accessor, and `child_process.fork()` now passes the kernel
RPC through, so a real-fork child gets:

- `require()` — `fs`, `fs/promises`, `path`, `events` are satisfied locally or
  bridged; any other specifier is read from the parent's VFS and evaluated IN
  THE CHILD, so it gets its own module instances (real fork semantics).
- `fs.readFileSync / writeFileSync / existsSync / mkdirSync / readdirSync` —
  every call round-trips to the parent's kernel.

Proven in `tests/p4b-fork-kernel-bridge.test.ts` against a real
`node:worker_threads` Worker, and `tests/sync-bridge.test.ts` pins the
primitive (ordered blocking calls, error propagation, oversize rejection).

**Why the default is still opt-in (`WC_REAL_FORK=1`).** The blocker that
justified opt-in is removed, but two things remain before flipping:

1. **Builtin coverage.** The child answers `fs`/`path`/`events`; everything
   else a forked program might require (`http`, `crypto`, `stream`, …) is
   not yet available in the child realm. Cooperative fork has the full set.
2. **SharedArrayBuffer prerequisite.** In a browser the bridge needs COOP/COEP
   (same requirement as Phase-6 real threads). Without it, `spawnRealFork`
   silently has no bridge and the child fails on the first `require`, so the
   default must not assume it.

Flipping the default is therefore gated on child-side builtin coverage, not on
the fs/require gap.

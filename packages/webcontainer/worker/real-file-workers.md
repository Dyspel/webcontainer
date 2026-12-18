# Real file-mode `worker_threads` (design spike, 2026-12-17)

Goal: `new Worker('file.mjs')` runs on a real thread, with `require`, `fs`
and the builtins served from the container, so threaded wasm (rolldown in
vite 8, oxc, anything built with napi-rs + wasi-threads) can block where Node
lets it block.

## What was measured

`vite build` on the vite 8 fixture (`demo/reference/vite8-test.zip`,
`tests/vite8-build-browser.test.ts`) with `Error.stackTraceLimit` raised:

- **Trap site.** `RuntimeError: Atomics.wait cannot be called in this
  context` is a wasm `memory.atomic.wait32` (Rust's futex). Its JS entry is
  `@emnapi/wasi-threads` `MessageHandler.handleAfterLoad` →
  `wasi_thread_start`. That is one of rolldown's pool threads, which
  `onCreateWorker` builds with `new Worker('wasi-worker.mjs')`. Being a file
  worker, it runs cooperatively on the page's main thread, and the first
  time the Rust thread parks, the main thread traps. The main rolldown
  instance is not on the stack.
- **Shared globals.** `wasi-worker.mjs` does
  `Object.assign(globalThis, { self, require, Worker, importScripts,
  postMessage })` and sets `globalThis.onmessage`. In the cooperative model
  that is the page's global object, so:
  - the page's `Worker` became the guest class. That broke the next
    eval-mode real worker; it is fixed separately by binding the native
    `Worker` at registration.
  - all 4 pool workers share one `globalThis.onmessage`, so every
    `parentPort` message goes to the handler installed last.

  Neither problem can be fixed inside a shared realm. Both go away with one
  realm per worker.

## Design

A file-mode Worker becomes a **Web Worker (Node host: `node:worker_threads`)
running its own `NodeRuntime`**. Only the kernel is shared.

- **Kernel.** `NodeRuntime` already talks to the kernel through `KernelRpc`
  (`node-runtime.ts`): 15 synchronous methods (`nodeResolve`, `fs*`). The
  worker gets a proxy that runs every call over `sync-bridge.ts`. The worker
  blocks with `Atomics.wait`, which is legal off the main thread. The parent
  serves the call on its event loop. The parent never waits on the worker, so
  a busy parent stalls the worker but cannot deadlock it. The bridge
  currently carries JSON, so `fsReadFile`/`fsWriteFile` bytes need a binary
  frame.
- **Code.** The worker evaluates the same runtime bundle the isolated boot
  already ships (`RUNTIME_BUNDLE_SOURCE`) from a blob URL. It therefore has
  the full builtin set, the ESM→CJS pipeline, TLA handling and `node:wasi`;
  there is no second, smaller loader to keep in step.
- **Channel.** `parentPort`, `workerData`, `threadId`, env, argv and
  execArgv travel over a `MessagePort`. Structured clone carries a
  `WebAssembly.Module` and a shared `WebAssembly.Memory`, which is what
  emnapi posts to its threads. stdout and stderr are posted back to the
  parent's writers.
- **Out of scope for the first cut:** `http`/`net` listen inside a worker
  (the network bridge lives in the parent) and `child_process` from a worker.
  Both throw a clear error until they are forwarded.
- **Gate.** Only when the real-worker spawner exists (SharedArrayBuffer and,
  in a browser, COOP/COEP). Opt-in with `WC_REAL_FILE_WORKERS=1` until the
  browser rows are measured. The cooperative path stays the fallback.

## Risk not yet measurable

Once the pool threads are real, the **main** rolldown instance still runs on
the page's main thread. If its Rust code ever waits on a contended lock
(std's mutex spins before it waits), it traps the same way. This can only be
observed after the design above lands. If it shows up, the next step is to run
the top-level `node` process itself in a Web Worker. That reuses this design
unchanged (a `NodeRuntime` in a worker over a bridged `KernelRpc`) and adds
the network bridge and stdio forwarding for the top-level process. So this
work is on the path to that change either way, not a detour.

**Outcome, 2026-12-18.** It does show up, and often: under parallel requests
the main instance trapped within 16 edits in 6 of 6 browsers, at napi-rs's
runtime lock among others, and never recovered. Instead of moving the process
to a worker, the module is rewritten before it is compiled so that a thread
that cannot block polls (`builtins/wasm-main-wait.ts`). While polling, the
main thread serves the pool threads' kernel calls, since the lock's holder may
be waiting for one. What polling cannot serve is a message for the main
thread's event loop, such as a pool thread starting another thread while it
holds the lock; that ends in an error after 30 seconds. Running the process in
a worker would remove that case as well.

## Milestones (each one a tested commit)

1. Binary frames on the sync bridge, plus a `KernelRpc` proxy and server.
   Unit test against a real `node:worker_threads` Worker, as
   `p4b-fork-kernel-bridge` does. Record the round-trip cost per call; it is
   unmeasured today.
2. Runtime-in-worker bootstrap on the Node host: a worker evaluates the
   runtime bundle, builds a `NodeRuntime` over the proxy, and runs a file
   that `require`s a package from the VFS and uses `fs`.
3. Browser bootstrap from `RUNTIME_BUNDLE_SOURCE`. Must verify that a blob
   worker can start from the isolated boot's opaque-origin iframe.
4. Route file-mode `new Worker()` through it behind the flag, with an
   emnapi-shaped test (shared memory, `wasi_thread_start`, a parked thread).
5. Re-run the vite 8 rows (build, served build, dev, HMR) and promote them
   if they pass. If the main-instance risk above appears, open the
   process-in-a-worker item.

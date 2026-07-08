# B9 — Next requires --enable-features=WebAssemblyUnlimitedSyncCompilation

Owning layer: browser-wasm limitation (documented caveat, not a crash-bug).
PARITY.md: Next build/dev depend on this flag.  Reproduce:

    # WITHOUT the flag:
    WC_RUN_BROWSER_BOOT=1 npx vitest run tests/next-build-browser-boot.test.ts
    # (the dev-boot and next-build harnesses PASS the flag; a default browser
    #  would fail as below)

Exact error when the flag is absent:

    RangeError: WebAssembly.Compile is disallowed on the main thread, if the
    buffer size is larger than 8MB. Use WebAssembly.compile, compile on a
    worker thread, or use the flag
    `--enable-features=WebAssemblyUnlimitedSyncCompilation`.
      at eval (node_modules/@next/swc-wasm-nodejs/wasm.js:799)

Root cause: @next/swc-wasm-nodejs (>8MB) is loaded via synchronous
`new WebAssembly.Module(bytes)` on the main thread. A proper fix would compile
it async / off the main thread; today it is a required launch flag (like
COOP/COEP).

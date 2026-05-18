# Hosting cc-wasm inside @dyspel/webcontainer

`cc-wasm` is the Claude Code CLI rebuilt for browser-side runtimes
(13 MB esbuild ESM bundle, lives in the Dyspel monorepo at
`packages/cc-wasm/dist/webcontainers/webcontainers.js`).

This doc covers the **three kernel-surface extensions** webcontainer-oss
needed to host it, and the consumer integration recipe.

## Kernel-surface extensions

| Extension | Status | Test |
| --- | --- | --- |
| `node:sqlite` builtin (DatabaseSync / StatementSync over sql.js) | shipped | `tests/sqlite-builtin.test.ts` |
| Host-side `ShellExecutor` hook for execa / `Bash` tool | shipped | `tests/shell-executor-bridge.test.ts` |
| Filesystem `createFetchIpcBridge` for cc-wasm `globalThis.fetch` override | shipped | `tests/fetch-ipc-bridge.test.ts` |

All three are part of the public surface and exported from the
`@dyspel/webcontainer` entry.

## Consumer integration

cc-wasm itself is NOT vendored into `@dyspel/webcontainer` (the 13 MB
bundle would bloat every consumer that doesn't use it). The consumer
fetches the bundle separately, mounts it into the VFS, and spawns it
through the WebContainer's node runtime.

```ts
import { WebContainer, createFetchIpcBridge } from '@dyspel/webcontainer';

// 1. Boot a container.
const container = await WebContainer.boot();

// 2. Mount the cc-wasm bundle into the VFS. The bundle ships as a
//    single ESM file; we serve it from our app's `public/` dir.
const bundleUrl = '/cc-wasm/webcontainers.js';
const bundleBytes = new Uint8Array(await (await fetch(bundleUrl)).arrayBuffer());
await container.fs.mkdir('/home/project/.cc-wasm', { recursive: true });
await container.fs.writeFile('/home/project/.cc-wasm/index.mjs', bundleBytes);

// 3. Wire the fetch-IPC bridge so cc-wasm's `globalThis.fetch`
//    overrides reach the network. The bridge polls
//    `/home/project/.fetch-ipc/req-*.json` and writes responses
//    back to `res-*.json`. Restrict allowedHosts to anthropic +
//    whatever else the agent legitimately needs.
const stopBridge = createFetchIpcBridge(container, {
  ipcDir: '/home/project/.fetch-ipc',
  allowedHosts: ['api.anthropic.com'],
});

// 4. Wire the shell executor so cc-wasm's `Bash` tool reaches a real
//    shell. The host decides what to run (sandbox, mock, refuse).
container.setShellExecutor(async ({ command, args, cwd }) => {
  // Example: run inside a host-side sandbox you control.
  const result = await mySandbox.exec({ command, args, cwd });
  return { stdout: result.stdout, stderr: result.stderr, exitCode: result.code };
});

// 5. Ensure sql.js is reachable from the guest's node_modules so
//    `node:sqlite` resolves. Either:
//      a. install once at boot:
//         await (await container.spawn('npm', ['install', 'sql.js'])).exit;
//      b. ship sql.js's tarball pre-mounted at
//         `/home/project/node_modules/sql.js/` (faster).
// Otherwise cc-wasm's transcript store will hit the actionable
// "node:sqlite: sql.js is not installed" error.

// 6. Spawn cc-wasm itself.
const proc = await container.spawn('node', ['/home/project/.cc-wasm/index.mjs'], {
  output: false,
});
// …pipe proc.input / proc.output into your terminal UI…

// 7. Teardown:
stopBridge();
container.teardown();
```

## What's NOT yet covered

- **OpenTelemetry (OTLP-gRPC) export** — cc-wasm declares the
  exporters but most fail-soft when transport is unavailable. We do
  not implement HTTP/2; if the consumer flips `KAIROS=true` (or any
  OTLP env flag), the relevant `@opentelemetry/exporter-trace-otlp-grpc`
  module will silently drop traces.

- **Real PTY (`readline-promises`-driven interactive prompts)** —
  cc-wasm sets `process.stdin.isTTY = false` (`services/ccWasm.ts:180-192`)
  and we run un-TTY'd, so this works. If a future cc-wasm version
  demands `setRawMode`, our `process.stdin` stub silently no-ops.

- **`/bin/sh` inside the VFS** — Bash tool routes through the
  ShellExecutor hook by design. We do not ship busybox-wasm.

The third-party bundle's own limitations (file:// fetch quirks,
worker-thread message-channel limits, etc.) carry over unchanged.

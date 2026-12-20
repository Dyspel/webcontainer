/**
 * @dyspel/webcontainer/node — Node.js entrypoint.
 *
 * Boots the same WebContainer runtime that ships for browsers, but with
 * the WASM kernel loaded from disk and the Service Worker registration
 * skipped (no `navigator` in Node). The returned instance has the
 * identical public API as the browser build — `fs`, `spawn`, `mount`,
 * `on('server-ready')`, etc.
 *
 * What is NOT covered by this module:
 *   - Preview HTTP transport. The browser build relies on a Service
 *     Worker to intercept `_container/<port>/...` URLs. On Node, the
 *     equivalent is a real `http.Server` that calls
 *     `getNetworkBridge().dispatch(...)` — see `./node-preview-server`.
 *   - Real-Worker spawning. Phase 6's `real-worker-browser.ts` creates
 *     `new Worker(URL.createObjectURL(...))`; the Node equivalent uses
 *     `worker_threads` — see `./node-worker-spawner` (Phase 3).
 *
 * Usage:
 *
 *   import { bootNode } from '@dyspel/webcontainer/node';
 *   const container = await bootNode();
 *   await container.mount({ ... });
 *   const proc = await container.spawn('node', ['-e', 'console.log(1)']);
 */

import { promises as fsp } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WebContainer } from './webcontainer.js';
import {
  precompileKernelFromBytes,
  type KernelWasm,
} from './kernel-bridge.js';
import type { BootOptions } from './types.js';

/**
 * Resolve the bundled `webcontainer_kernel_bg.wasm` path relative to
 * this module's location. Two layouts are valid:
 *
 *   1. Built+published: `dist/src/node.js` → `../../wasm/...` resolves
 *      to `packages/webcontainer/wasm/webcontainer_kernel_bg.wasm`.
 *   2. In-source (vitest, tsx, ts-node): `src/node.ts` → `../wasm/...`
 *      resolves to the same file without going up an extra `dist/`.
 *
 * We probe both and return the first that exists. If neither does, we
 * return the built-layout path so the caller's `readFile` ENOENT is
 * meaningful.
 */
async function defaultWasmPath(): Promise<string> {
  const candidates = [
    new URL('../../wasm/webcontainer_kernel_bg.wasm', import.meta.url),
    new URL('../wasm/webcontainer_kernel_bg.wasm', import.meta.url),
  ].map((u) => fileURLToPath(u));
  for (const c of candidates) {
    try {
      await fsp.access(c);
      return c;
    } catch {
      // try next
    }
  }
  return candidates[0];
}

export interface NodeBootOptions extends BootOptions {
  /**
   * Absolute path to the kernel `.wasm` binary. Defaults to the file
   * bundled with `@dyspel/webcontainer`. Override only if you've vendored
   * a custom kernel build.
   */
  wasmPath?: string;
}

/**
 * Pre-load the kernel WASM from disk and prime the compile cache. Safe
 * to call multiple times; subsequent calls are no-ops once the module
 * has been compiled.
 */
export async function precompileNodeKernel(wasmPath?: string): Promise<void> {
  const path = wasmPath ?? (await defaultWasmPath());
  const bytes = await fsp.readFile(path);
  // node:fs returns Buffer (a Uint8Array subclass) — passes through fine.
  await precompileKernelFromBytes(bytes);
}

/**
 * Boot a WebContainer on Node.js. Equivalent to the browser's
 * `WebContainer.boot(options)`, but pre-loads the kernel WASM from disk
 * first so `loadKernel()` hits the cache instead of attempting a
 * file://-scheme `fetch()` (which is unsupported across the Node 18–20
 * range our `engines.node` targets).
 */
export async function bootNode(
  options: NodeBootOptions = {}
): Promise<WebContainer> {
  const { wasmPath, ...bootOptions } = options;
  await precompileNodeKernel(wasmPath);
  // Node has no DOM, so boot() always takes the same-realm branch; make
  // that explicit so the overload narrows the return type.
  return WebContainer.boot({ ...bootOptions, isolation: 'same-realm' });
}

// Re-export the public surface so consumers can import everything from
// a single `@dyspel/webcontainer/node` entry. Anything not re-exported
// here is still reachable via the main `@dyspel/webcontainer` entry.
export { WebContainer } from './webcontainer.js';
export {
  startNodePreviewServer,
  type NodePreviewServer,
  type NodePreviewServerOptions,
  type PreviewListenerInfo,
} from './node-preview-server.js';
export {
  startNodeRpcServer,
  type NodeRpcServer,
  type NodeRpcServerOptions,
} from './node-rpc-server.js';
export {
  startMcpStdioServer,
  loadDirectory,
  createDirectorySync,
  type McpStdioServer,
  type McpStdioServerOptions,
  type LoadDirectoryOptions,
  type LoadedDirectory,
  type DirectorySync,
} from './mcp-node.js';
export { PreviewObserveError } from './preview-fetch.js';
export type { PreviewFetchInit, PreviewFetchResult, PreviewObserveErrorCode } from './preview-fetch.js';
export type {
  PreviewLogRecord, PreviewConsoleRecord, PreviewErrorRecord, PreviewNetworkRecord, PreviewPageRecord,
  PreviewLogKind, PreviewConsoleLevel, PreviewSourceLocation, PreviewLogListener,
  PreviewLogsOptions, PreviewLogsResult, PreviewOpenOptions, PreviewPageInfo, PreviewFrameLike,
  PreviewTargetOptions, PreviewDomOptions, PreviewDomResult, PreviewScreenshotOptions, PreviewScreenshotResult,
  PreviewObserveOptions,
} from './preview-observer.js';
export type { KernelWasm };
export { parseErrors, stripAnsi } from './exec-errors.js';
export type {
  BootOptions,
  ExecOptions,
  ExecResult,
  ExecError,
  ExecFileChanges,
  ExecPort,
  ExecProcess,
  SpawnOptions,
  WebContainerProcess,
  FileSystemAPI,
  FileSystemTree,
  ServerReadyListener,
  PortListener,
} from './types.js';

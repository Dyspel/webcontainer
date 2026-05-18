/**
 * Kernel + WorkerManager bootstrap, mirrors the pattern in
 * packages/webcontainer/tests/npm-mega-matrix.test.ts.
 *
 * The webcontainer runtime imports clobber `globalThis.Buffer` with a
 * polyfill at module-load time. tsx's own CJS-wrapper helper calls
 * `Buffer.from(...)` during .ts transformation; if it loads after the
 * runtime has trampled Buffer, transformation crashes with
 * `Cannot read properties of undefined (reading 'from')`.
 *
 * Workaround: defer the runtime import until `bootKernelModule()` is
 * called — by then tsx has finished loading every .ts file in the
 * harness's own source tree, so its transformer is no longer needed.
 * We snapshot Buffer + process before the import and restore them after,
 * so the host program also keeps working.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Buffer as NodeBuffer } from 'node:buffer';

/**
 * Snapshot of the host's `process` global, captured *before* the runtime
 * hijacks `globalThis.process` with its guest-facing polyfill. Use this
 * for host-side process.exit / argv / stdout writes that must not be
 * trampled by the runtime. Read-only — do not reassign.
 */
export const HOST_PROCESS = (globalThis as { process: NodeJS.Process }).process;

/** Snapshot of the host's console — same reasoning as HOST_PROCESS. */
export const HOST_CONSOLE = (globalThis as { console: Console }).console;

const __dirname = dirname(fileURLToPath(import.meta.url));

// Resolved relative to this file (src/env.ts → ../../packages/webcontainer/wasm).
const WASM_DIR = resolve(__dirname, '../../packages/webcontainer/wasm');
const WASM_BIN = join(WASM_DIR, 'webcontainer_kernel_bg.wasm');
const WASM_JS = join(WASM_DIR, 'webcontainer_kernel.js');

// Type aliases — we cannot statically import the runtime, so describe the
// surface the runner uses. Matches dist/src/kernel-bridge.d.ts.
export interface KernelWasm {
  readonly workdir: string;
  fs_read_file(path: string): Uint8Array;
  fs_read_file_utf8(path: string): string;
  fs_write_file(path: string, data: Uint8Array): void;
  fs_write_file_str(path: string, data: string): void;
  fs_mkdir(path: string, recursive: boolean): void;
  mount(treeJson: string, mountPoint?: string): void;
}

export interface SpawnedProcess {
  output: ReadableStream<string>;
  exit: Promise<number>;
  kill?: () => void;
}

export interface WorkerManagerLike {
  spawn(command: string, args: string[], cwd: string, env?: Record<string, string>): SpawnedProcess;
}

interface KernelModule {
  default: (m: WebAssembly.Module) => Promise<void>;
  Kernel: new (workdir: string) => KernelWasm;
}

interface WCModules {
  WorkerManager: new (kernel: KernelWasm) => WorkerManagerLike;
}

let kernelModule: KernelModule | null = null;
let wcModules: WCModules | null = null;
let wasmBin: Buffer | null = null;
let kernelsSinceReload = 0;

const CASCADE_GUARD_INTERVAL = 50;

const DIST_WORKER_MANAGER = resolve(
  __dirname,
  '../../packages/webcontainer/dist/src/worker-manager.js',
);

/** One-time: load WASM bytes, init wasm-bindgen, dynamically import runtime. */
export async function bootKernelModule(): Promise<void> {
  if (kernelModule && wcModules) return;

  // 1. WASM kernel — independent of the runtime, doesn't trample Buffer.
  wasmBin = readFileSync(WASM_BIN);
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = (await import(WASM_JS)) as KernelModule;
  await kernelModule.default(compiled);

  // 2. Pin Buffer to the host Node Buffer. The runtime's polyfill is a
  //    subset of Node's Buffer — slimmer, missing static helpers tsx and
  //    chalk depend on. Leaving the runtime free to set Buffer to its
  //    polyfill breaks tsx's CJS-wrapper helper (`Buffer.from(...)` →
  //    undefined.from). A no-op setter keeps the host Buffer live; the
  //    runtime injects `Buffer` as a local variable into guest module
  //    bodies separately so guest code still sees the polyfill.
  //
  //    process + console are NOT pinned — the runtime owns those to wire
  //    guest stdout/stderr into ContainerProcess.output. Host code that
  //    needs the real process must use HOST_PROCESS (captured below).
  Object.defineProperty(globalThis, 'Buffer', {
    configurable: true, enumerable: false,
    get() { return NodeBuffer; }, set() { /* no-op — host Buffer wins */ },
  });

  // 3. Runtime (WorkerManager).
  wcModules = (await import(DIST_WORKER_MANAGER)) as unknown as WCModules;
}

async function refreshKernelModule(): Promise<void> {
  if (!wasmBin) throw new Error('bootKernelModule must run first');
  const compiled = await WebAssembly.compile(wasmBin);
  const url = 'file://' + WASM_JS + '?t=' + Date.now() + '-' + Math.random();
  kernelModule = (await import(url)) as KernelModule;
  await kernelModule.default(compiled);
}

/** Fresh Kernel + WorkerManager pair. Caller owns it for one scenario. */
export async function makeKernelEnv(
  workdir: string,
): Promise<{ kernel: KernelWasm; manager: WorkerManagerLike }> {
  if (!kernelModule || !wcModules) await bootKernelModule();

  kernelsSinceReload++;
  if (kernelsSinceReload >= CASCADE_GUARD_INTERVAL) {
    kernelsSinceReload = 0;
    await refreshKernelModule();
  }

  const g = globalThis as Record<string, unknown>;
  const nb = g['__webcontainerNetworkBridge'] as { reset?: () => void } | undefined;
  nb?.reset?.();
  for (const key of Object.keys(g)) {
    if (key.startsWith('__wc_') || key.startsWith('__webcontainer')) delete g[key];
  }

  const kernel = new kernelModule!.Kernel(workdir);
  const manager = new wcModules!.WorkerManager(kernel);
  return { kernel, manager };
}

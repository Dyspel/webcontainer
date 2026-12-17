/**
 * runtime-entry — the module that becomes the self-contained isolated
 * runtime bundle (`runtime-bundle.generated.ts`).
 *
 * Built by `scripts/build-runtime-bundle.mjs` (npm run build:runtime)
 * into a single IIFE string that the host hands to the sandboxed iframe
 * via postMessage. Nothing here may assume network access: the iframe's
 * CSP is `default-src 'none'; connect-src 'none'` by default, so every
 * byte this module needs — including the kernel WASM — must already be
 * in the realm when it runs:
 *
 *   - `window.__webcontainerPort`      MessagePort to the host (RPC).
 *   - `window.__webcontainerWasmBytes` kernel .wasm bytes, fetched by
 *     the HOST from its own package asset and structured-cloned in.
 */

import { precompileKernelFromBytes, provideKernelGlue } from '../kernel-bridge.js';
// P13a: statically bundled for the same reason esbuild's browser module is —
// the opaque-origin guest cannot import ANYTHING by URL. Without this,
// importKernelGlue() returned null here (new URL(rel, import.meta.url) throws
// against about:srcdoc), loadKernel fell through to createStubKernel, and the
// guest silently became an in-JS stub whose npm_install exits 0 having
// installed nothing.
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- wasm-bindgen glue ships without types
import * as kernelGlue from '../../wasm/webcontainer_kernel.js';
// Statically bundled so the opaque-origin guest never imports it by URL.
import * as esbuildBrowser from 'esbuild-wasm/esm/browser.js';
import { WebContainer } from '../webcontainer.js';
import { startRuntimeHost } from './runtime-host.js';
import { runThreadRuntime } from '../../worker/thread-runtime.js';

interface GuestGlobals {
  __webcontainerPort?: MessagePort;
  __webcontainerWasmBytes?: ArrayBuffer | Uint8Array;
  __webcontainerEsbuildWasmBytes?: ArrayBuffer | Uint8Array;
  /** Boot options the host forwarded for the guest container. */
  __webcontainerBootOptions?: { workdirName?: string };
  /** Consumed by worker/builtins/esbuild-stub.ts to skip URL loading. */
  __wc_esbuild_provided?: { module: unknown; wasmModule: WebAssembly.Module };
  /**
   * Marker read by WebContainer.boot()'s isolation-default logic: inside
   * the isolated runtime we must ALWAYS boot same-realm, or the guest
   * would recurse into another iframe forever.
   */
  __wcInsideIsolatedRuntime?: boolean;
}

export async function main(): Promise<void> {
  const g = globalThis as unknown as GuestGlobals;
  g.__wcInsideIsolatedRuntime = true;

  const bytes = g.__webcontainerWasmBytes;
  if (!bytes) {
    // The guest cannot fetch the WASM itself (CSP + opaque origin), and
    // booting the stub kernel would fake a working container. Fail loud.
    throw new Error(
      'isolated runtime: window.__webcontainerWasmBytes missing — the host ' +
        'must transfer kernel bytes at boot (see iframe-host.ts)'
    );
  }
  // Hand the glue in BEFORE any kernel load: it is the only way to get the
  // Kernel class in a realm with no usable base URL.
  provideKernelGlue(kernelGlue as unknown as {
    default: (mod?: WebAssembly.Module | undefined) => Promise<unknown>;
    Kernel: new (workdirName?: string) => import('../kernel-bridge.js').KernelWasm;
  });
  await precompileKernelFromBytes(bytes);

  // Provision esbuild-wasm for the guest when the host transferred it: the
  // browser module is bundled above; compile the .wasm bytes into a Module
  // and publish both so the esbuild stub uses them directly (URL loading is
  // impossible in this opaque origin). Best-effort — only bundling
  // frameworks need it; a failure here must not abort the whole runtime.
  if (g.__webcontainerEsbuildWasmBytes) {
    try {
      const eb = g.__webcontainerEsbuildWasmBytes;
      // Normalize to a fresh ArrayBuffer-backed view so the BufferSource
      // type is satisfied regardless of the transferred backing store.
      const src = eb instanceof Uint8Array ? eb : new Uint8Array(eb);
      const copy = new Uint8Array(src.byteLength);
      copy.set(src);
      const wasmModule = await WebAssembly.compile(copy);
      g.__wc_esbuild_provided = { module: esbuildBrowser, wasmModule };
    } catch (err) {
      (globalThis as { __wc_esbuild_wasm_error?: string }).__wc_esbuild_wasm_error =
        'esbuild wasm compile in guest failed: ' + String((err as Error)?.message ?? err);
    }
  }

  // Explicit same-realm: the guest realm hosts the REAL container (the
  // marker above also hard-stops any accidental recursion), and the
  // overload narrows the type for startRuntimeHost.
  const container = await WebContainer.boot({
    isolation: 'same-realm',
    workdirName: g.__webcontainerBootOptions?.workdirName,
  });
  await startRuntimeHost(container);
}

// Thread mode: the same bundle runs inside a real file-mode worker
// (worker/real-file-worker-browser.ts). There is no container to boot there —
// the thread only needs the runtime, and its bootstrap calls this.
const threadGlobals = globalThis as { __wcThreadMode?: boolean; __wcRunThread?: typeof runThreadRuntime };
if (threadGlobals.__wcThreadMode) {
  threadGlobals.__wcRunThread = runThreadRuntime;
} else void main().catch((err: unknown) => {
  try {
    parent.postMessage(
      {
        kind: 'iframe-error',
        error: String((err as Error | undefined)?.stack ?? err),
      },
      '*'
    );
  } catch {
    /* no parent to report to */
  }
});

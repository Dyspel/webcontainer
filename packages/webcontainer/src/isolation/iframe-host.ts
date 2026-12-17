/**
 * Host-side bootstrap for running guest runtime code inside a sandboxed
 * iframe whose origin is independent of the host page.
 *
 * We deliberately use `sandbox="allow-scripts"` WITHOUT `allow-same-origin`.
 * That forces the browser to treat the iframe as a unique opaque origin, so
 * guest code cannot reach `document.cookie`, `localStorage`, `indexedDB`, or
 * the host DOM even if it tries. Communication happens exclusively through a
 * MessageChannel the host establishes at boot time.
 *
 * The iframe is created with `srcdoc` containing a minimal bootstrap that:
 *   1. Waits for a 'module' message on window carrying the guest source.
 *   2. Evals the source via `new Function` in the iframe's context.
 *   3. Posts 'ready' back when the module signals it.
 *
 * This means the iframe never fetches code from a URL at runtime — the guest
 * bundle is handed to it from memory, so an attacker with DNS control of a
 * sibling origin can't substitute a malicious bundle.
 */

import { Rpc, negotiate } from './rpc.js';
import { RUNTIME_BUNDLE_SOURCE } from './runtime-bundle.generated.js';

export interface IframeBootOptions {
  /**
   * The guest runtime source as a string. Defaults to the package's own
   * self-contained bundle (`runtime-bundle.generated.ts`, built from
   * `runtime-entry.ts`), so consumers normally omit this. Override only
   * to run a custom guest runtime.
   */
  runtimeSource?: string;
  /**
   * Kernel .wasm bytes for the guest. The iframe's CSP forbids ALL guest
   * fetches, so the bytes must arrive over postMessage. They are
   * structured-cloned (not transferred) so the caller can reuse them.
   */
  wasmBytes?: ArrayBuffer | Uint8Array;
  /**
   * esbuild-wasm binary bytes for the guest. Optional — only bundling
   * frameworks (vite/etc) need it. Same rationale as wasmBytes: the
   * opaque-origin guest can't fetch it, so the host transfers it.
   */
  esbuildWasmBytes?: ArrayBuffer | Uint8Array | null;
  /**
   * Extra sandbox tokens beyond 'allow-scripts'. We default to JUST that —
   * not 'allow-same-origin', not 'allow-top-navigation', not 'allow-forms'.
   * Callers with specific needs (e.g. 'allow-downloads' for file exports)
   * can opt in here.
   */
  extraSandbox?: string[];
  /**
   * Where to append the iframe. Defaults to document.body. Kept for tests
   * and callers that want the iframe parked in a specific container.
   */
  parent?: HTMLElement;
  /** Negotiation timeout (ms). Default 10s. */
  timeoutMs?: number;
  /**
   * CSP `connect-src` directive for the iframe. Defaults to `'none'`,
   * which blocks ALL outbound fetch/WebSocket/EventSource from the guest
   * — safest default for untrusted code. To let the guest talk to a
   * specific registry or API (e.g. `npm install` fetching tarballs),
   * pass an allowlist like `['https://registry.npmjs.org']`. Passing
   * `'*'` removes the restriction entirely — only do this if you
   * accept side-channel exfiltration as in-threat-model.
   */
  connectSrc?: string | string[];
  /**
   * Boot options for the container the guest boots inside the iframe.
   * Only what the guest itself acts on; everything else stays host-side.
   */
  guestBootOptions?: { workdirName?: string };
}

export interface IsolationHandle {
  rpc: Rpc;
  iframe: HTMLIFrameElement;
  /** Tear down the iframe + RPC. Pending requests reject. */
  dispose(): void;
}

/**
 * Boot an isolated guest in a fresh sandboxed iframe and return a live Rpc
 * connected to it. Resolves once both sides have completed negotiation.
 */
export async function bootIsolatedIframe(
  options: IframeBootOptions
): Promise<IsolationHandle> {
  if (typeof document === 'undefined') {
    throw new Error(
      'bootIsolatedIframe requires a browser environment (document is undefined)'
    );
  }

  const iframe = document.createElement('iframe');
  iframe.setAttribute('aria-hidden', 'true');
  iframe.style.cssText = 'display:none;width:0;height:0;border:0;';
  const sandboxTokens = ['allow-scripts', ...(options.extraSandbox ?? [])];
  // Intentionally NOT including 'allow-same-origin' — omitting it is what
  // forces the iframe into a unique opaque origin.
  iframe.setAttribute('sandbox', sandboxTokens.join(' '));
  // Cross-origin isolation is a permissions-policy feature whose default
  // allowlist is 'self', and an opaque origin is never 'self': without this
  // the guest had no SharedArrayBuffer even on a COOP/COEP host, so no real
  // worker thread and no threaded wasm (rolldown) could run isolated. It only
  // passes on what the host already has; a host that is not isolated gives
  // the guest nothing, and the guest's origin stays opaque either way.
  iframe.setAttribute('allow', 'cross-origin-isolated *');
  iframe.srcdoc = buildSrcDoc(options.connectSrc);

  const parent = options.parent ?? document.body;
  parent.appendChild(iframe);

  // Wait for the bootstrap script inside the iframe to post 'iframe-ready'
  // at us. Only then is its `window` available to receive our MessagePort.
  await waitForIframeReady(iframe, options.timeoutMs ?? 10000);

  const channel = new MessageChannel();

  // Hand off port2 and the runtime source in a single postMessage. The
  // iframe bootstrap will eval the source synchronously, then the guest
  // code is responsible for taking ownership of port2 via its onmessage.
  iframe.contentWindow!.postMessage(
    {
      kind: 'module',
      runtimeSource: options.runtimeSource ?? RUNTIME_BUNDLE_SOURCE,
      wasmBytes: options.wasmBytes,
      esbuildWasmBytes: options.esbuildWasmBytes ?? undefined,
      bootOptions: options.guestBootOptions ?? undefined,
    },
    '*',
    [channel.port2]
  );

  // Now complete the three-way hello on port1 from our side.
  await negotiate(channel.port1, {
    initiate: true,
    timeoutMs: options.timeoutMs ?? 10000,
  });

  const rpc = new Rpc(channel.port1);
  return {
    rpc,
    iframe,
    dispose: () => {
      rpc.close();
      try { channel.port1.close(); } catch { /* already closed */ }
      iframe.remove();
    },
  };
}

/** Exported for tests — the exact HTML injected into the sandboxed iframe. */
export function buildSrcDoc(connectSrc?: string | string[]): string {
  // connect-src defaults to 'none' — guest can't fetch/WebSocket anywhere.
  // Callers that need outbound traffic (e.g. npm install from the guest)
  // must opt in with an explicit allowlist.
  const cs = connectSrc === undefined
    ? "'none'"
    : Array.isArray(connectSrc)
      ? connectSrc.join(' ')
      : connectSrc;
  // P13a: a <base href> was tried here to give the guest a hierarchical base
  // URL, because the opaque guest reports location.href "about:srcdoc" and
  // both `new URL('./x', location.href)` and `new URL('./x', origin)` throw.
  // REMOVED: the actual cause of the isolated-mode failure was that
  // importKernelGlue() could not load the wasm-bindgen glue by URL, so
  // loadKernel silently degraded to the stub kernel (see
  // docs/repros/P1c-vite-opaque-isolation.md). The glue is now bundled
  // statically and the dev server works without any base href — and adding one
  // violates the P1a invariant that this document reference no external URL
  // (tests/parity-isolation-selfcontained.test.ts), which the suite caught.
  //
  // Small inline bootstrap. Runs in the iframe's (opaque) origin, listens
  // for one 'module' message carrying runtime source + MessagePort, and
  // evaluates the module so the guest can take over. Intentionally
  // minimal so there's little to audit.
  return `<!doctype html>
<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src ${cs}"></head><body><script>
(() => {
  function notifyReady() { parent.postMessage({ kind: 'iframe-ready' }, '*'); }
  window.addEventListener('message', function onBoot(e) {
    if (!e.data || e.data.kind !== 'module') return;
    window.removeEventListener('message', onBoot);
    var port = e.ports && e.ports[0];
    if (!port) { parent.postMessage({ kind: 'iframe-error', error: 'no port' }, '*'); return; }
    try {
      // Expose the port + kernel bytes via globals so the runtime source
      // can reach them (CSP blocks it from fetching anything itself).
      window.__webcontainerPort = port;
      if (e.data.wasmBytes) window.__webcontainerWasmBytes = e.data.wasmBytes;
      if (e.data.esbuildWasmBytes) window.__webcontainerEsbuildWasmBytes = e.data.esbuildWasmBytes;
      if (e.data.bootOptions) window.__webcontainerBootOptions = e.data.bootOptions;
      // Kept for real file-mode worker threads, which evaluate this same
      // source in a Web Worker (the opaque origin cannot load it by URL).
      window.__webcontainerRuntimeSource = e.data.runtimeSource;
      new Function(e.data.runtimeSource)();
    } catch (err) {
      parent.postMessage({ kind: 'iframe-error', error: String(err && err.stack || err) }, '*');
    }
  });
  // Signal readiness only after our message listener is attached, so the
  // host never races the bootstrap.
  if (document.readyState === 'complete') notifyReady();
  else window.addEventListener('load', notifyReady);
})();
</script></body></html>`;
}

function waitForIframeReady(iframe: HTMLIFrameElement, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      window.removeEventListener('message', onMessage);
      reject(new Error(`iframe failed to signal ready within ${timeoutMs}ms`));
    }, timeoutMs);
    const onMessage = (e: MessageEvent) => {
      if (done) return;
      if (e.source !== iframe.contentWindow) return;
      const d = e.data as { kind?: string; error?: string } | undefined;
      if (d?.kind === 'iframe-ready') {
        done = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        resolve();
      } else if (d?.kind === 'iframe-error') {
        done = true;
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        reject(new Error(`iframe bootstrap failed: ${d.error}`));
      }
    };
    window.addEventListener('message', onMessage);
  });
}

/**
 * SharedWorker entry served by Vite for shared-worker-multitab.html.
 *
 * Imports the runtime's createSharedWorkerHandler via the package's
 * `./shared-worker-entry` export, lazy-initializes the kernel WASM
 * on first connect, and routes each incoming MessagePort.
 */
import { createSharedWorkerHandler } from '@dyspel/webcontainer/shared-worker-entry';
import init, { Kernel } from '@dyspel/webcontainer/wasm/webcontainer_kernel.js';
import wasmUrl from '@dyspel/webcontainer/wasm/webcontainer_kernel_bg.wasm?url';

let handler = null;
let initPromise = null;

async function ensureHandler() {
  if (handler) return handler;
  if (!initPromise) {
    initPromise = (async () => {
      const compiled = await WebAssembly.compileStreaming(fetch(wasmUrl));
      await init(compiled);
      handler = createSharedWorkerHandler(Kernel);
    })();
  }
  await initPromise;
  return handler;
}

self.onconnect = async (ev) => {
  const port = ev.ports[0];
  const h = await ensureHandler();
  h.onConnect(port);
};

/**
 * Wires `BootOptions.forwardPreviewErrors` end-to-end:
 *
 *   1. Inject a small script into every preview HTML response that
 *      captures `error` / `unhandledrejection` events on `window` and
 *      (optionally) `console.error` calls. Each capture is posted to
 *      `window.parent` as a `PreviewMessage`.
 *   2. Install a host-side `window.message` listener that recognizes
 *      such posts via `isPreviewMessage(...)` and forwards them to the
 *      WebContainer instance via `notifyPreviewMessage(...)`.
 *
 * Mirrors @webcontainer/api semantics: when forwardPreviewErrors is
 * `'exceptions-only'`, console.error is NOT captured.
 */

import { isPreviewMessage } from './utils.js';
import { PreviewMessageType } from './types.js';

interface HostLike {
  notifyPreviewMessage(message: unknown): void;
}

/**
 * Source of the script to inject into preview iframes. Built as a
 * string template so it can be eval'd in the preview's realm. We
 * synthesize the BasePreviewMessage fields (previewId / port /
 * pathname / search / hash) on the preview side from
 * `window.location` so the host receives a complete message.
 *
 * @param includeConsoleError - false for `'exceptions-only'` mode
 */
export function buildForwarderScript(includeConsoleError: boolean): string {
  // The injected script must be self-contained — no imports.
  return `(function(){
    if (window.__wc_pf_installed) return;
    window.__wc_pf_installed = true;
    var T = ${JSON.stringify({
      ex: PreviewMessageType.UncaughtException,
      ur: PreviewMessageType.UnhandledRejection,
      ce: PreviewMessageType.ConsoleError,
    })};
    function base() {
      var l = window.location;
      return {
        previewId: l.host || l.hostname,
        port: l.port ? parseInt(l.port, 10) : (l.protocol === 'https:' ? 443 : 80),
        pathname: l.pathname,
        search: l.search,
        hash: l.hash,
      };
    }
    function post(msg) {
      try {
        var payload = Object.assign({}, base(), msg);
        if (window.parent && window.parent !== window) {
          window.parent.postMessage(payload, '*');
        }
      } catch (e) { /* cross-origin parent — ignore */ }
    }
    window.addEventListener('error', function(ev) {
      var err = ev && ev.error;
      post({ type: T.ex, message: (err && err.message) || ev.message || String(err), stack: err && err.stack });
    });
    window.addEventListener('unhandledrejection', function(ev) {
      var r = ev && ev.reason;
      post({ type: T.ur, message: (r && r.message) || String(r), stack: r && r.stack });
    });
    ${includeConsoleError ? `
    var origErr = console.error.bind(console);
    console.error = function() {
      try {
        var args = Array.prototype.slice.call(arguments);
        var stack = (new Error()).stack || '';
        post({ type: T.ce, args: args, stack: stack });
      } catch (e) { /* ignore */ }
      return origErr.apply(console, arguments);
    };
    ` : ''}
  })();`;
}

/**
 * Install the host-side listener. Returns an unsubscribe so the
 * container's teardown() can detach when the realm is reused.
 */
export function attachHostMessageListener(host: HostLike): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: MessageEvent): void => {
    if (isPreviewMessage(event.data)) {
      host.notifyPreviewMessage(event.data);
    }
  };
  window.addEventListener('message', handler);
  return () => window.removeEventListener('message', handler);
}

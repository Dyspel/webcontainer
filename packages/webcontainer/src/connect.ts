/**
 * `connect` subpath — mirrors `@webcontainer/api/connect`.
 *
 * `setupConnect` is meant to be called on a page served at
 * `/webcontainer/connect/...` (the "connect endpoint"). The page
 * proxies postMessage traffic between its `window.opener` and an
 * iframe pointed at the editor origin (default `https://stackblitz.com`).
 *
 * For self-hosted deployments this is rarely useful — the upstream
 * use case is connecting a popup back to the StackBlitz editor — but
 * we provide it byte-for-byte so consumers that wire up the real
 * upstream connect flow can swap in this package without changes.
 */

export interface ConnectOptions {
  /** @default https://stackblitz.com */
  editorOrigin?: string;
}

const EMPTY_ARRAY: MessagePort[] = [];

function findMessagePorts(data: unknown): MessagePort[] {
  if (!data || typeof data !== 'object') return EMPTY_ARRAY;
  const result: MessagePort[] = [];
  for (const key in data as Record<string, unknown>) {
    const value = (data as Record<string, unknown>)[key];
    if (Object.prototype.toString.call(value) === '[object MessagePort]') {
      result.push(value as MessagePort);
      continue;
    }
    result.push(...findMessagePorts(value));
  }
  return result;
}

/**
 * Set up the proxy. Throws if called from a wrong path or with no
 * `window.opener` — both are documented requirements upstream.
 */
export function setupConnect(options: ConnectOptions = {}): void {
  const currentURL = new URL(window.location.href);
  if (!currentURL.pathname.startsWith('/webcontainer/connect/')) {
    throw new Error(`This function must be used on a '/webcontainer/connect' endpoint. Used in ${currentURL.pathname}`);
  }
  if (!window.opener) {
    throw new Error(`This page must have an opener. You must serve it with appropriate headers`);
  }
  const editorOrigin = new URL(options.editorOrigin ?? 'https://stackblitz.com');
  editorOrigin.pathname = currentURL.pathname;
  const iframe = document.createElement('iframe');
  iframe.style.display = 'none';
  window.addEventListener('message', (event) => {
    if (event.data === 'close') {
      window.close();
      return;
    }
    const transferables = findMessagePorts(event.data);
    if (event.source === window.opener) {
      iframe.contentWindow?.postMessage(event.data, '*', transferables);
    } else {
      window.opener.postMessage(event.data, '*', transferables);
    }
  });
  iframe.src = editorOrigin.toString();
  document.body.appendChild(iframe);
}

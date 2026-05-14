/**
 * Utilities subpath — mirrors `@webcontainer/api/utils`.
 *
 * Exports:
 *   - `reloadPreview(iframe, hardRefreshTimeout?)` → Promise<void>
 *     Reloads the provided preview iframe via a MessageChannel
 *     handshake; if the iframe doesn't acknowledge within
 *     hardRefreshTimeout ms, falls back to setting `iframe.src` to
 *     itself (hard refresh). Behavior matches upstream byte-for-byte.
 *   - `isPreviewMessage(data)` → boolean type predicate
 *   - `PreviewMessageType` — re-export of the enum
 */

import { PreviewMessageType, type PreviewMessage } from './types.js';

export { PreviewMessageType };
export type { PreviewMessage };

const PREVIEW_MESSAGE_TYPES: readonly string[] = [
  PreviewMessageType.ConsoleError,
  PreviewMessageType.UncaughtException,
  PreviewMessageType.UnhandledRejection,
];

/**
 * Type predicate matching @webcontainer/api/utils. Returns true iff
 * `data` is an object whose `type` property matches one of the three
 * `PreviewMessageType` values.
 */
export function isPreviewMessage(data: unknown): data is PreviewMessage {
  if (data == null || typeof data !== 'object') return false;
  const t = (data as { type?: unknown }).type;
  return typeof t === 'string' && PREVIEW_MESSAGE_TYPES.includes(t);
}

/**
 * Reload the provided iframe. Mirrors @webcontainer/api/utils byte-
 * for-byte: post a `LOCALSERVICE_RELOAD_WINDOW` message via a
 * MessageChannel; on `LOCALSERVICE_WINDOW_RELOADED` reply, resolve;
 * if no reply within `hardRefreshTimeout` ms, hard-refresh by
 * reassigning `iframe.src`.
 *
 * Returns a promise that resolves after either the soft or hard
 * refresh completes.
 */
export function reloadPreview(
  preview: HTMLIFrameElement,
  hardRefreshTimeout = 200,
): Promise<void> {
  const { port1, port2 } = new MessageChannel();
  let resolveFn: () => void;
  const promise = new Promise<void>((resolve) => { resolveFn = resolve; });
  const done = () => {
    resolveFn();
    port2.close();
  };
  const timeout = setTimeout(() => {
    const iframeSrc = preview.src;
    preview.src = iframeSrc;
    done();
  }, hardRefreshTimeout);
  port2.addEventListener('message', (event) => {
    const data = event.data as { type?: unknown } | null;
    if (data == null || typeof data !== 'object') return;
    if (data.type === 'LOCALSERVICE_WINDOW_RELOADED') {
      clearTimeout(timeout);
      done();
    }
  });
  port2.start();
  preview.contentWindow?.postMessage(
    { type: 'LOCALSERVICE_RELOAD_WINDOW', callback: port1 },
    '*',
    [port1],
  );
  return promise;
}

/**
 * @dyspel/webcontainer - Open-source WebContainer runtime engine.
 *
 * Drop-in compatible with @webcontainer/api.
 */

export { WebContainer } from './webcontainer.js';
export { precompileKernel } from './kernel-bridge.js';
export { attachTerminal, ANSI } from './terminal.js';
export type { ITerminal, TerminalAttachOptions, TerminalAttachment } from './terminal.js';
export { PersistenceManager, createPersistenceBackend } from './persistence.js';
export type { PersistenceBackend, PersistenceOptions } from './persistence.js';
export { IsolatedWebContainer } from './isolation/isolated-container.js';
export { startRuntimeHost } from './isolation/runtime-host.js';

export type {
  BootOptions,
  BufferEncoding,
  CodeListener,
  DirEnt,
  DirectoryNode,
  ErrorListener,
  EventMap,
  ExportOptions,
  FileNode,
  FileSystemAPI,
  FileSystemTree,
  FileSystemTreeNode,
  MountOptions,
  PortListener,
  PreviewMessage,
  PreviewMessageListener,
  PreviewScriptOptions,
  ReaddirOptions,
  ServerReadyListener,
  SpawnOptions,
  SymlinkNode,
  Watcher,
  WatchListener,
  WebContainerProcess,
  WriteFileOptions,
  XdgOpenListener,
} from './types.js';

/**
 * Reload every preview iframe on the host page.
 *
 * Broadcasts a `{ type: 'webcontainer:preview-reload' }` message via
 * `window.postMessage` so any iframe embedder listening for it can
 * refresh its preview frame. Iframes served through the Service
 * Worker can also listen directly with `window.addEventListener`.
 */
export function reloadPreview(): void {
  if (typeof window === 'undefined') return;
  const msg = { type: 'webcontainer:preview-reload', at: Date.now() };
  // Post to self so top-level listeners fire.
  window.postMessage(msg, '*');
  // Post to every same-origin iframe on the page.
  const frames = document.querySelectorAll?.('iframe');
  frames?.forEach((iframe) => {
    try {
      (iframe as HTMLIFrameElement).contentWindow?.postMessage(msg, '*');
    } catch {
      // Cross-origin frames will throw — that's fine; they should listen
      // on their own window for the broadcast we already did above.
    }
  });
}

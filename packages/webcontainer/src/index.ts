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
 * Reload preview iframes.
 * Currently a no-op for StackBlitz API compatibility.
 */
export function reloadPreview(): void {
  // No-op: preview reload is not yet implemented
}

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
  PreviewMessageListener,
  ReaddirOptions,
  ServerReadyListener,
  SpawnOptions,
  SymlinkNode,
  Watcher,
  WatchListener,
  WebContainerProcess,
  WriteFileOptions,
} from './types.js';

/**
 * Compile-time 1:1 TYPE parity vs @webcontainer/api. Type-only (emits an empty
 * module); enforced by the default `tsc --noEmit` gate. A failure here is a
 * real parity break — fix or document, never delete an assertion.
 *
 * Direction: our exported types must be mutually assignable with upstream's so
 * code written against @webcontainer/api type-checks against our package.
 */
import type * as Up from '@webcontainer/api';
import type {
  FileSystemTree, FileNode, DirectoryNode, SymlinkNode,
  SpawnOptions, BootOptions, ExportOptions, PreviewScriptOptions, BufferEncoding,
} from './types.js';

/** Compiles iff B is assignable to A. */
type Assignable<A, B extends A> = B;

// -- our types satisfy upstream's (a consumer's upstream-typed value is ok) --
export type _OursToUp = [
  Assignable<Up.FileSystemTree, FileSystemTree>,
  Assignable<Up.FileNode, FileNode>,
  Assignable<Up.DirectoryNode, DirectoryNode>,
  Assignable<Up.SymlinkNode, SymlinkNode>,
  Assignable<Up.SpawnOptions, SpawnOptions>,
  Assignable<Up.BootOptions, BootOptions>,
  Assignable<Up.ExportOptions, ExportOptions>,
  Assignable<Up.PreviewScriptOptions, PreviewScriptOptions>,
  Assignable<Up.BufferEncoding, BufferEncoding>,
];

// -- upstream's types satisfy ours (we accept everything they do) --
export type _UpToOurs = [
  Assignable<FileSystemTree, Up.FileSystemTree>,
  Assignable<FileNode, Up.FileNode>,
  Assignable<DirectoryNode, Up.DirectoryNode>,
  Assignable<SymlinkNode, Up.SymlinkNode>,
  Assignable<SpawnOptions, Up.SpawnOptions>,
  Assignable<BootOptions, Up.BootOptions>,
  Assignable<ExportOptions, Up.ExportOptions>,
  Assignable<BufferEncoding, Up.BufferEncoding>,
];

// -- isolation mode shares the same public container surface (P1b) --
// boot() and bootIsolated() must be interchangeable for consumers: every
// public API a same-realm WebContainer exposes exists with an assignable
// signature on IsolatedWebContainer. Host-runtime internals (notify*,
// bridge, connectEthereumProvider, _applyPreviewScripts) are deliberately
// excluded — they are not part of the public container contract.
import type { WebContainer } from './webcontainer.js';
import type { IsolatedWebContainer } from './isolation/isolated-container.js';

type ContainerPublicApi = Pick<
  WebContainer,
  | 'fs'
  | 'mount'
  | 'spawn'
  | 'exec'
  | 'export'
  | 'on'
  | 'setPreviewScript'
  | 'teardown'
  | 'getPersistence'
  | 'workdir'
  | 'path'
  | 'previewUrl'
  | 'snapshot'
  | 'restore'
  | 'listSnapshots'
  | 'deleteSnapshot'
  | 'diff'
  | 'fetchPreview'
  | 'openPreview'
  | 'closePreview'
  | 'previewLogs'
  | 'previewDom'
  | 'screenshotPreview'
>;

export type _IsolatedSharesPublicApi = [
  Assignable<ContainerPublicApi, IsolatedWebContainer>,
  // fork() returns the same kind of container it was called on, and both
  // kinds take the same options.
  Assignable<ContainerPublicApi, Awaited<ReturnType<IsolatedWebContainer['fork']>>>,
  Assignable<Parameters<WebContainer['fork']>, Parameters<IsolatedWebContainer['fork']>>,
];

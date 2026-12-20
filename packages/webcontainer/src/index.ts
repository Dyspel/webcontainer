/**
 * @dyspel/webcontainer — open-source WebContainer runtime engine.
 *
 * Drop-in compatible with `@webcontainer/api@1.6.4`. The exported
 * surface mirrors upstream `dist/index.d.ts` exactly:
 *
 *   - `WebContainer` class
 *   - `auth: AuthAPI`
 *   - `configureAPIKey(key)`
 *   - `PreviewMessageType` enum
 *   - All entity types (FileSystemTree, DirectoryNode, FileNode,
 *     SymlinkNode, AuthAPI, PreviewMessage, ExportOptions, etc.)
 *   - All listener types (PortListener, ServerReadyListener, etc.)
 *
 * Subpath entry points mirror upstream too:
 *
 *   - `@dyspel/webcontainer/utils` → `reloadPreview`,
 *     `isPreviewMessage`, `PreviewMessageType`
 *   - `@dyspel/webcontainer/connect` → `setupConnect`
 *
 * Anything that's intentional EXTENSION (not in upstream) is marked
 * as such inline. See docs/PARITY-AUDIT.md for the verified diff.
 */

// -- Public class + functions (mirrors @webcontainer/api default exports) --

export { WebContainer } from './webcontainer.js';
export { auth, configureAPIKey } from './auth.js';

// -- utils subpath re-export (also exposed through `/utils`) --

export {
  reloadPreview,
  isPreviewMessage,
  PreviewMessageType,
} from './utils.js';

// -- Type-only re-exports (mirrors upstream `entities.d.ts` block) --

export type {
  // Boot + spawn
  BootOptions,
  SpawnOptions,
  WebContainerProcess,
  // FileSystem
  FileSystemAPI,
  FileSystemTree,
  FileSystemTreeNode,
  FileNode,
  DirectoryNode,
  SymlinkNode,
  LoadFilesOptions,
  MountOptions,
  ExportOptions,
  WriteFileOptions,
  ReaddirOptions,
  DirEnt,
  BufferEncoding,
  // Watch
  IFSWatcher,
  Watcher,
  FSWatchOptions,
  FSWatchCallback,
  WatchListener,
  // Events
  Unsubscribe,
  PortListener,
  ServerReadyListener,
  ErrorListener,
  OpenListener,
  XdgOpenListener,
  CodeListener,
  CodeEvent,
  CodeEventFile,
  CodeEventType,
  EventMap,
  // Preview
  PreviewMessage,
  PreviewMessageListener,
  PreviewScriptOptions,
  BasePreviewMessage,
  ConsoleErrorMessage,
  UncaughtExceptionMessage,
  UnhandledRejectionMessage,
  // Auth
  AuthAPI,
  AuthInitOptions,
  AuthFailedError,
} from './types.js';

// -- EXTENSION exports (not in @webcontainer/api) --

export { precompileKernel } from './kernel-bridge.js';
export { attachTerminal, ANSI } from './terminal.js';
export type { ITerminal, TerminalAttachOptions, TerminalAttachment } from './terminal.js';
export { PersistenceManager, createPersistenceBackend } from './persistence.js';
export type { PersistenceBackend, PersistenceOptions } from './persistence.js';
export { IsolatedWebContainer } from './isolation/isolated-container.js';
export { startRuntimeHost } from './isolation/runtime-host.js';
export { bootIsolatedIframe, buildSrcDoc } from './isolation/iframe-host.js';
export type { IframeBootOptions, IsolationHandle } from './isolation/iframe-host.js';
export { parseErrors, stripAnsi } from './exec-errors.js';
export type { ParseErrorsOptions } from './exec-errors.js';
export type {
  ExecOptions,
  ExecResult,
  ExecError,
  ExecFileChanges,
  ExecPort,
  ExecProcess,
} from './types.js';
export { createFetchIpcBridge } from './fetch-ipc-bridge.js';
export {
  createContainerTools,
  ToolError,
  toAnthropicTools,
  toAnthropicToolResult,
  runAnthropicToolUses,
  toOpenAITools,
  toOpenAIChatToolMessages,
  toOpenAIResponsesOutput,
  callOpenAITool,
  applyPatch,
  parsePatch,
  PatchParseError,
} from './tools/index.js';
export type {
  ContainerToolset,
  ContainerToolsOptions,
  ToolAnnotations,
  ToolCallOptions,
  ToolContainer,
  ToolContent,
  ToolDefinition,
  ToolResult,
  AnthropicTool,
  AnthropicToolResultBlock,
  AnthropicToolUseBlock,
  OpenAIChatTool,
  OpenAIResponsesTool,
  OpenAIChatMessage,
  OpenAIFunctionCallOutput,
  OpenAIToolCall,
  ApplyPatchResult,
  PatchFileResult,
  HunkReport,
  JsonSchema,
} from './tools/index.js';
export { PreviewObserveError } from './preview-fetch.js';
export type { PreviewFetchInit, PreviewFetchResult, PreviewObserveErrorCode } from './preview-fetch.js';
export type {
  PreviewLogRecord, PreviewConsoleRecord, PreviewErrorRecord, PreviewNetworkRecord, PreviewPageRecord,
  PreviewLogKind, PreviewConsoleLevel, PreviewSourceLocation, PreviewLogListener,
  PreviewLogsOptions, PreviewLogsResult, PreviewOpenOptions, PreviewPageInfo, PreviewFrameLike,
  PreviewTargetOptions, PreviewDomOptions, PreviewDomResult, PreviewScreenshotOptions, PreviewScreenshotResult,
  PreviewObserveOptions,
} from './preview-observer.js';
export type { FetchIpcBridgeOptions } from './fetch-ipc-bridge.js';
export type {
  ShellExecutor,
  ShellExecRequest,
  ShellExecResult,
  SnapshotId,
  SnapshotInfo,
  SnapshotOptions,
  FsDiff,
  DiffOptions,
  RestoreResult,
  ForkOptions,
} from './types.js';

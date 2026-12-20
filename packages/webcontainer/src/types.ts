/**
 * Public types for @dyspel/webcontainer
 *
 * Drop-in compatible with @webcontainer/api@1.6.4. Names, shapes, and
 * call signatures here mirror upstream `dist/index.d.ts` and
 * `dist/entities.d.ts` exactly so a TypeScript consumer that imports
 * from `@webcontainer/api` can swap to this package without touching
 * any code. Extensions live below the upstream block, clearly marked.
 */

// ============================================================================
//   Mirror of @webcontainer/api dist/index.d.ts
// ============================================================================

export interface BootOptions {
  /**
   * The value of the COEP header. Choosing 'none' will result in no
   * cross-origin isolation headers being used.
   */
  coep?: 'require-corp' | 'credentialless' | 'none';
  /** Folder name for the working directory. */
  workdirName?: string;
  /**
   * Whether errors occurring in preview iframes on the current page
   * should be forwarded to the parent page.
   * @default false
   */
  forwardPreviewErrors?: boolean | 'exceptions-only';

  // -- Extensions beyond upstream --
  /**
   * EXTENSION (not in @webcontainer/api): preview URL format.
   *   - `'path'` (default): `{origin}/_container/{port}/`
   *   - `'subdomain'`: `{protocol}//{port}.{hostname}` (needs wildcard DNS)
   *   - `'localhost'`: `http://localhost:{port}` (legacy)
   */
  previewUrlFormat?: 'path' | 'subdomain' | 'localhost';
  /**
   * EXTENSION (not in @webcontainer/api): isolation mode.
   *   - unset (default): **isolated when possible** — in a browser realm
   *     with DOM access, boot() runs the container in a sandboxed
   *     opaque-origin iframe; elsewhere (Node, no DOM) it runs same-realm.
   *   - `'iframe'`: require isolation; throws where an iframe can't exist.
   *   - `'same-realm'` (alias `'none'`): explicit opt-in to running the
   *     container in the host realm with no security boundary.
   */
  isolation?: 'none' | 'same-realm' | 'iframe';
  /**
   * EXTENSION (not in @webcontainer/api): observe preview pages from the
   * start, so `previewLogs()` has the console, errors and network requests
   * of every preview the page loads (the embedder's iframes included).
   * Otherwise observation starts with the first `previewLogs()`,
   * `openPreview()`, `previewDom()` or `screenshotPreview()` call. An object
   * sets the buffer size and (Node) whether Playwright may be used.
   * @default false
   */
  observePreviews?: boolean | import('./preview-observer.js').PreviewObserveOptions;
}

/**
 * Character encoding options. Mirrors upstream BufferEncoding.
 */
export type BufferEncoding =
  | 'ascii' | 'utf8' | 'utf-8' | 'utf16le' | 'ucs2' | 'ucs-2'
  | 'base64' | 'base64url' | 'latin1' | 'binary' | 'hex';

/**
 * A representation of a directory entry. Mirrors Node's fs.Dirent.
 * Type parameter `T` lets `readdir(..., { encoding: 'buffer' })`
 * surface `DirEnt<Uint8Array>`.
 */
export interface DirEnt<T = string> {
  name: T;
  isFile(): boolean;
  isDirectory(): boolean;
}

// -- File system tree --

export interface FileNode {
  file: {
    /** UTF-8 string or raw binary. */
    contents: string | Uint8Array;
  };
}

export interface DirectoryNode {
  directory: FileSystemTree;
}

/**
 * Symlink node — note upstream uses `file: { symlink }`, NOT
 * `symlink: …`. Matched verbatim.
 */
export interface SymlinkNode {
  file: {
    symlink: string;
  };
}

export type FileSystemTreeNode = FileNode | DirectoryNode | SymlinkNode;

export interface FileSystemTree {
  [name: string]: FileSystemTreeNode;
}

/**
 * Options accepted by `mount()`. Upstream calls this `LoadFilesOptions`;
 * we export both names so existing code that imports `MountOptions`
 * keeps compiling.
 */
export interface LoadFilesOptions {
  /** Nested path where the tree is mounted. */
  mountPoint?: string;
}
/** @deprecated use {@link LoadFilesOptions} (mirrors upstream name). */
export type MountOptions = LoadFilesOptions;

// -- Export options --

export interface ExportOptions {
  /** @default 'json' */
  format?: 'json' | 'binary' | 'zip';
  /** Globbing patterns to include from within excluded folders. */
  includes?: string[];
  /** Globbing patterns to exclude from the export. */
  excludes?: string[];
}

// -- writeFile options --

export interface WriteFileOptions {
  encoding?: BufferEncoding;
}

export interface ReaddirOptions {
  encoding?: BufferEncoding | null;
  withFileTypes?: boolean;
}

// -- fs.watch types --

/**
 * Options accepted by `fs.watch`. Mirrors upstream FSWatchOptions:
 * `{encoding?, persistent?, recursive?} | string | null`.
 */
export type FSWatchOptions =
  | { encoding?: BufferEncoding | null; persistent?: boolean; recursive?: boolean }
  | string
  | null;

/**
 * Watcher returned by `fs.watch`. Upstream name is `IFSWatcher`; we
 * keep the legacy `Watcher` alias for back-compat.
 */
export interface IFSWatcher {
  close(): void;
}
/** @deprecated use {@link IFSWatcher} (mirrors upstream name). */
export type Watcher = IFSWatcher;

/**
 * fs.watch callback. The `filename` arg is `string | Uint8Array`
 * (depending on the encoding option), matching upstream.
 */
export type FSWatchCallback = (
  event: 'rename' | 'change',
  filename: string | Uint8Array,
) => void;
/** @deprecated use {@link FSWatchCallback} (mirrors upstream name). */
export type WatchListener = FSWatchCallback;

// -- FileSystemAPI --

/**
 * Filesystem API exposed via `container.fs`. Mirrors upstream
 * `FileSystemAPI`, including the `'buffer'` encoding overloads of
 * `readdir`.
 */
export interface FileSystemAPI {
  // readdir overloads — buffer encoding returns Uint8Array variants
  readdir(
    path: string,
    options: 'buffer' | { encoding: 'buffer'; withFileTypes?: false },
  ): Promise<Uint8Array[]>;
  readdir(
    path: string,
    options?: { encoding?: BufferEncoding | null; withFileTypes?: false } | BufferEncoding | null,
  ): Promise<string[]>;
  readdir(
    path: string,
    options: { encoding: 'buffer'; withFileTypes: true },
  ): Promise<DirEnt<Uint8Array>[]>;
  readdir(
    path: string,
    options: { encoding?: BufferEncoding | null; withFileTypes: true },
  ): Promise<DirEnt<string>[]>;

  readFile(path: string, encoding?: null): Promise<Uint8Array>;
  readFile(path: string, encoding: BufferEncoding): Promise<string>;

  writeFile(
    path: string,
    data: string | Uint8Array,
    options?: string | { encoding?: string | null } | null,
  ): Promise<void>;

  mkdir(path: string, options?: { recursive?: false }): Promise<void>;
  mkdir(path: string, options: { recursive: true }): Promise<string>;

  rm(path: string, options?: { force?: boolean; recursive?: boolean }): Promise<void>;

  rename(oldPath: string, newPath: string): Promise<void>;

  watch(filename: string, options?: FSWatchOptions, listener?: FSWatchCallback): IFSWatcher;
  watch(filename: string, listener?: FSWatchCallback): IFSWatcher;
}

// -- Process --

export interface SpawnOptions {
  /** Working directory, relative to workdir. */
  cwd?: string;
  /** Environment variables. */
  env?: Record<string, string | number | boolean>;
  /** When false, no terminal output is sent back. */
  output?: boolean;
  /** Attached terminal size. */
  terminal?: { cols: number; rows: number };

  // -- Extensions beyond upstream --
  /**
   * EXTENSION: kill the process after this many ms.
   * Resolves the exit promise with the kill's exit code.
   */
  timeout?: number;
  /**
   * EXTENSION: AbortSignal — if aborted, the process is killed.
   */
  signal?: AbortSignal;
}

export interface WebContainerProcess {
  /** Resolves with the exit code when the process terminates. */
  readonly exit: Promise<number>;
  /** Pseudoterminal stdin. */
  readonly input: WritableStream<string>;
  /** Combined stdout/stderr stream. */
  readonly output: ReadableStream<string>;
  /** Kill the process. */
  kill(): void;
  /** Resize the attached terminal. */
  resize(dimensions: { cols: number; rows: number }): void;
}

// -- exec(): structured results (EXTENSION, not in @webcontainer/api) --

export type { ExecError } from './exec-errors.js';
export type { ExecFileChanges } from './exec-changes.js';

/** Options of `container.exec()`. Every field but `signal` is plain JSON. */
export interface ExecOptions {
  /** Working directory: absolute, or relative to the workdir. Default: the workdir. */
  cwd?: string;
  /** Environment variables, added to the defaults. */
  env?: Record<string, string | number | boolean>;
  /**
   * Kill the process after this many milliseconds; the result then has
   * `timedOut: true`, `signal: 'SIGTERM'` and `exitCode: null`. With
   * `waitForPort`, the time limit is for the port to open.
   */
  timeout?: number;
  /** Kill the process when the signal aborts. */
  signal?: AbortSignal;
  /** Written to the process's stdin, which is then closed. stdin is always closed. */
  stdin?: string;
  /**
   * Return as soon as a port opens (`true`: any port; a number: that port),
   * leaving the process running. The result then has `running: true` and a
   * non-enumerable `process` handle. If the process exits first, the result
   * is the ordinary one.
   */
  waitForPort?: boolean | number;
  /** Report changes under `node_modules` too. Default false. */
  includeNodeModules?: boolean;
  /** Characters of stdout and of stderr kept, from the end. Default 1 MiB. */
  maxOutput?: number;
  /** Keep terminal colour codes in stdout and stderr. Default false: removed. */
  color?: boolean;
}

/** A port opened while the command ran. */
export interface ExecPort {
  port: number;
  /** Preview URL of the port, as `server-ready` gives it. */
  url: string;
  /** Still open when the result was made. */
  open: boolean;
}

/** A process `exec({ waitForPort })` left running. */
export interface ExecProcess {
  /** Stop the process. Its final result reports `signal: 'SIGTERM'`. */
  kill(): void;
  /** The final result, from the start of the run, once the process exits. */
  readonly result: Promise<ExecResult>;
}

/**
 * What `container.exec()` resolves with. Plain JSON-serializable data; the
 * one exception, `process`, is non-enumerable, so `JSON.stringify` and
 * structured clone leave it out.
 */
export interface ExecResult {
  /** Exit code; null when the process was killed or is still running. */
  exitCode: number | null;
  /** `'SIGTERM'` when killed (timeout, signal, `process.kill()`), else null. */
  signal: string | null;
  /** Killed because `timeout` ran out. */
  timedOut: boolean;
  /** Still running: `waitForPort` returned when the port opened. */
  running: boolean;
  stdout: string;
  stderr: string;
  /** From spawn to exit (or to the port opening). */
  durationMs: number;
  /** Files changed during the run, workdir-relative. */
  files: import('./exec-changes.js').ExecFileChanges;
  /** Ports opened during the run, in the order they opened. */
  ports: ExecPort[];
  /** Errors read out of stdout and stderr (see `parseErrors`). */
  errors: import('./exec-errors.js').ExecError[];
  /** Whether output was dropped from the start of a stream to keep `maxOutput`. */
  truncated: { stdout: boolean; stderr: boolean };
  /** Set (non-enumerable) when `running`: the process left running. */
  readonly process?: ExecProcess;
}

// -- Event listener types --

export type Unsubscribe = () => void;

export type PortListener = (
  port: number,
  type: 'open' | 'close',
  url: string,
) => void;

export type ServerReadyListener = (port: number, url: string) => void;

export type ErrorListener = (error: { message: string }) => void;

/**
 * `xdg-open` listener. Upstream name is `OpenListener`; we keep
 * `XdgOpenListener` as a back-compat alias.
 */
export type OpenListener = (text: string) => void;
/** @deprecated use {@link OpenListener} (mirrors upstream name). */
export type XdgOpenListener = OpenListener;

/**
 * EXTENSION (not in @webcontainer/api): host-side shell command executor.
 *
 * The kernel ships its own minimal shell (cd/exit/clear/history + a few
 * pipeline primitives) but doesn't include the full Unix tool set
 * (`ls`, `grep`, `cat`, `find`, …). When a guest spawn falls through
 * the dispatcher (not git/npm/node/forge/anvil/cast) and the lookup
 * doesn't resolve to a Node shebang script in PATH, the dispatcher
 * normally executes via the kernel shell. If a `ShellExecutor` is
 * registered via {@link WebContainer.setShellExecutor}, the dispatcher
 * routes through it instead — giving the host page the chance to run
 * the command in a sandboxed VM, refuse it, or stub the result.
 *
 * Needed by a guest agent's shell tool: it spawns commands like
 * `ls -la` or `git diff` and expects them to run somewhere. Without
 * this hook, such a tool would 127 on every command outside the
 * kernel's builtin set.
 */
export interface ShellExecRequest {
  /** Command + args as they were passed to {@link WebContainer.spawn}. */
  command: string;
  args: string[];
  /** Working directory at spawn time. */
  cwd: string;
  /** Environment the dispatcher would have passed to execSync. */
  env: Record<string, string>;
}

export interface ShellExecResult {
  /** Stdout bytes the dispatcher should hand to the guest process. */
  stdout?: string;
  /** Stderr bytes (prepended to stdout in our pipe model). */
  stderr?: string;
  /** Process exit code. */
  exitCode: number;
}

export type ShellExecutor = (req: ShellExecRequest) => Promise<ShellExecResult> | ShellExecResult;

// -- Code event --

export type CodeEventType = 'open' | 'diff';

export interface CodeEventFile {
  filepath: string;
  line?: number;
  column?: number;
}

export interface CodeEvent {
  files: CodeEventFile[];
}

/**
 * `code` listener. Mirrors upstream signature exactly:
 * `(type: CodeEventType, event: CodeEvent) => void`.
 */
export type CodeListener = (type: CodeEventType, event: CodeEvent) => void;

// -- Preview message types --

/**
 * Tagged-union message types posted by previews via `window.postMessage`.
 * Mirrors upstream entities.d.ts → preview-message-types.d.ts.
 */
export enum PreviewMessageType {
  UncaughtException = 'PREVIEW_UNCAUGHT_EXCEPTION',
  UnhandledRejection = 'PREVIEW_UNHANDLED_REJECTION',
  ConsoleError = 'PREVIEW_CONSOLE_ERROR',
}

export interface BasePreviewMessage {
  previewId: string;
  port: number;
  pathname: string;
  search: string;
  hash: string;
}

export interface UncaughtExceptionMessage {
  type: PreviewMessageType.UncaughtException;
  message: string;
  stack: string | undefined;
}

export interface UnhandledRejectionMessage {
  type: PreviewMessageType.UnhandledRejection;
  message: string;
  stack: string | undefined;
}

export interface ConsoleErrorMessage {
  type: PreviewMessageType.ConsoleError;
  args: unknown[];
  stack: string;
}

export type PreviewMessage =
  & (UncaughtExceptionMessage | UnhandledRejectionMessage | ConsoleErrorMessage)
  & BasePreviewMessage;

export type PreviewMessageListener = (message: PreviewMessage) => void;

// -- Preview script --

export interface PreviewScriptOptions {
  type?: 'module' | 'importmap';
  defer?: boolean;
  async?: boolean;
}

// -- Auth --

/**
 * Auth API surface. Mirrors upstream `AuthAPI` exactly so consumers
 * can typecheck. Concrete implementation here is a stub — see
 * `src/auth.ts`. Real OAuth-PKCE auth requires a StackBlitz editor
 * origin and isn't applicable to a self-hosted runtime.
 */
export interface AuthAPI {
  init(options: AuthInitOptions): { status: 'need-auth' | 'authorized' } | AuthFailedError;
  startAuthFlow(options?: { popup?: boolean }): void;
  loggedIn(): Promise<void>;
  logout(options?: { ignoreRevokeError?: boolean }): Promise<void>;
  on(event: 'logged-out', listener: () => void): Unsubscribe;
  on(event: 'auth-failed', listener: (reason: { error: string; description: string }) => void): Unsubscribe;
}

export interface AuthInitOptions {
  /** @default https://stackblitz.com */
  editorOrigin?: string;
  clientId: string;
  /** OAuth scope. */
  scope: string;
}

export interface AuthFailedError {
  status: 'auth-failed';
  error: string;
  description: string;
}

// -- EventMap (typed event-name → listener mapping) --

export type EventMap = {
  'server-ready': ServerReadyListener;
  port: PortListener;
  error: ErrorListener;
  'preview-message': PreviewMessageListener;
  'xdg-open': OpenListener;
  code: CodeListener;
};

// -- Checkpoints and forks (EXTENSION, not in @webcontainer/api) --

/**
 * A snapshot's id, e.g. `"snap-3"`. Methods that take one also accept the
 * bare number (`3` or `"3"`). Ids are never reused within a container.
 */
export type SnapshotId = string;

/** A snapshot of the container's whole filesystem. Plain JSON. */
export interface SnapshotInfo {
  id: SnapshotId;
  /** The label given to `snapshot()`, if any. */
  label?: string;
  /** When it was taken, in milliseconds since the Unix epoch. */
  createdAt: number;
  /** Files, directories and symlinks in it (the whole filesystem). */
  inodes: number;
}

export interface SnapshotOptions {
  /** A name to tell snapshots apart in `listSnapshots()`. */
  label?: string;
}

/**
 * Paths that changed, relative to the workdir (as `fs.*` takes them), each
 * list sorted. A directory that appeared or went is listed with everything
 * under it. `modified` means different bytes, symlink target, kind or mode;
 * a timestamp alone is not a change. Plain JSON.
 */
export interface FsDiff {
  added: string[];
  modified: string[];
  deleted: string[];
}

export interface DiffOptions {
  /** Only report changes at or under this path (workdir-rooted, like `fs.*`). */
  path?: string;
}

/** What `restore()` changed, counted over the whole filesystem. Plain JSON. */
export interface RestoreResult {
  id: SnapshotId;
  added: number;
  modified: number;
  deleted: number;
}

export interface ForkOptions {
  /** Start the fork from this snapshot instead of the current filesystem. */
  from?: SnapshotId | number;
}

/**
 * Public types for @dyspel/webcontainer
 * Drop-in compatible with @webcontainer/api
 */

// -- Boot Options --

export interface BootOptions {
  /** Cross-Origin-Embedder-Policy setting */
  coep?: 'require-corp' | 'credentialless' | 'none';
  /** Name of the working directory */
  workdirName?: string;
  /** Forward preview errors */
  forwardPreviewErrors?: boolean | 'exceptions-only';
  /**
   * Format for shareable preview URLs emitted by `server-ready`.
   *
   *   - `'path'` (default): `{origin}/_container/{port}/` — works without
   *     wildcard DNS; the Service Worker routes based on the URL path.
   *   - `'subdomain'`: `{protocol}//{port}.{hostname}` — requires wildcard
   *     DNS to point all `*.{hostname}` to the host page.
   *   - `'localhost'`: `http://localhost:{port}` — legacy behaviour.
   *
   * Override on a per-call basis via `container.previewUrl(port, format)`.
   */
  previewUrlFormat?: 'path' | 'subdomain' | 'localhost';
  /**
   * How to sandbox the runtime from the host page.
   *
   *   - `'none'` (default): runs in the same JS realm as the host — no
   *     security boundary. Guest code can read host cookies, storage, and
   *     DOM. Only safe for code you fully trust.
   *   - `'iframe'`: runs the runtime inside a sandboxed iframe with an
   *     opaque origin. Guest code cannot reach host cookies, storage, or
   *     DOM. Required when running untrusted code (AI-generated,
   *     user-pasted, arbitrary npm packages).
   *
   * See the "Security" section of the README.
   */
  isolation?: 'none' | 'iframe';
}

// -- File System Types --

export type BufferEncoding =
  | 'ascii'
  | 'utf8'
  | 'utf-8'
  | 'utf16le'
  | 'ucs2'
  | 'ucs-2'
  | 'base64'
  | 'base64url'
  | 'latin1'
  | 'binary'
  | 'hex';

export interface DirEnt<T = string> {
  readonly name: T;
  isDirectory(): boolean;
  isFile(): boolean;
}

export interface FileNode {
  file: {
    contents: string | Uint8Array;
  };
}

export interface DirectoryNode {
  directory: FileSystemTree;
}

export interface SymlinkNode {
  file: {
    symlink: string;
  };
}

export type FileSystemTreeNode = FileNode | DirectoryNode | SymlinkNode;

export interface FileSystemTree {
  [name: string]: FileSystemTreeNode;
}

export interface MountOptions {
  mountPoint?: string;
}

export interface ExportOptions {
  format?: 'json' | 'binary' | 'zip';
  includes?: string[];
  excludes?: string[];
}

export interface WriteFileOptions {
  encoding?: BufferEncoding;
}

export interface ReaddirOptions {
  encoding?: BufferEncoding | null;
  withFileTypes?: boolean;
}

export interface Watcher {
  close(): void;
}

export type WatchListener = (
  event: 'rename' | 'change',
  filename: string
) => void;

// -- File System API --

export interface FileSystemAPI {
  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: BufferEncoding): Promise<string>;
  readFile(
    path: string,
    encoding?: BufferEncoding | null
  ): Promise<Uint8Array | string>;

  writeFile(
    path: string,
    data: string | Uint8Array,
    options?: string | WriteFileOptions | null
  ): Promise<void>;

  readdir(path: string): Promise<string[]>;
  readdir(
    path: string,
    options: { withFileTypes: true } & ReaddirOptions
  ): Promise<DirEnt[]>;
  readdir(
    path: string,
    options?: ReaddirOptions
  ): Promise<string[] | DirEnt[]>;

  mkdir(path: string, options: { recursive: true }): Promise<string>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void>;

  rm(
    path: string,
    options?: { force?: boolean; recursive?: boolean }
  ): Promise<void>;

  rename(oldPath: string, newPath: string): Promise<void>;

  watch(
    path: string,
    options: { encoding?: BufferEncoding | null; recursive?: boolean },
    listener: WatchListener
  ): Watcher;
  watch(path: string, listener: WatchListener): Watcher;
}

// -- Process Types --

export interface SpawnOptions {
  /** Working directory relative to the container workdir */
  cwd?: string;
  /** Environment variables */
  env?: Record<string, string | number | boolean>;
  /** Whether to capture output (default: true) */
  output?: boolean;
  /** Terminal dimensions for PTY mode */
  terminal?: { cols: number; rows: number };
  /**
   * Kill the process after this many milliseconds. The returned
   * process.exit resolves with the kill's exit code (typically 143).
   */
  timeout?: number;
  /**
   * AbortSignal — if aborted, the process is killed. Safe to reuse
   * across multiple spawns; the listener is removed when the process exits.
   */
  signal?: AbortSignal;
}

export interface WebContainerProcess {
  /** Promise that resolves with the exit code when the process terminates */
  readonly exit: Promise<number>;
  /** Writable stream for stdin */
  readonly input: WritableStream<string>;
  /** Readable stream for combined stdout/stderr */
  readonly output: ReadableStream<string>;
  /** Kill the process */
  kill(): void;
  /** Resize the terminal */
  resize(dimensions: { cols: number; rows: number }): void;
}

// -- Event Types --

export type ServerReadyListener = (port: number, url: string) => void;
export type PortListener = (
  port: number,
  type: 'open' | 'close',
  url: string
) => void;
export type ErrorListener = (error: { message: string }) => void;
export interface PreviewMessage {
  port: number;
  url?: string;
  type?: string;
  [key: string]: unknown;
}

export type PreviewMessageListener = (message: PreviewMessage) => void;
export type XdgOpenListener = (url: string) => void;
export type CodeListener = (file: string, line?: number, column?: number) => void;

export interface PreviewScriptOptions {
  url?: string | RegExp;
}

export type EventMap = {
  'server-ready': ServerReadyListener;
  port: PortListener;
  error: ErrorListener;
  'preview-message': PreviewMessageListener;
  'xdg-open': XdgOpenListener;
  code: CodeListener;
};

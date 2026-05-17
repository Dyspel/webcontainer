/**
 * Structural type for StackBlitz's WebContainer surface.
 *
 * We deliberately do NOT import `@webcontainer/api` here:
 *   1. The real package only loads in browser-with-COOP/COEP environments
 *      and pulls in SharedArrayBuffer / WASM that explodes in Node tests.
 *   2. Keeping it structural lets us test with a tiny in-memory fixture.
 *   3. Users still pass the real `WebContainer` instance — duck typing
 *      lines up at runtime.
 *
 * This is the subset we actually call into. Methods marked optional are
 * version-dependent in StackBlitz; we feature-detect at runtime.
 */

export interface SbDirent {
  name: string;
  isFile(): boolean;
  isDirectory(): boolean;
  isSymbolicLink?(): boolean;
}

export interface SbFs {
  readFile(path: string): Promise<Uint8Array>;
  readFile(path: string, encoding: 'utf-8' | 'utf8'): Promise<string>;
  writeFile(
    path: string,
    contents: string | Uint8Array,
    options?: { encoding?: string } | string,
  ): Promise<void>;
  readdir(path: string): Promise<string[]>;
  readdir(
    path: string,
    options: { withFileTypes: true; encoding?: string },
  ): Promise<SbDirent[]>;
  mkdir(path: string, options?: { recursive?: boolean }): Promise<void | string>;
  rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  readlink?(path: string): Promise<string>;
  symlink?(target: string, link: string): Promise<void>;
}

export interface SbProcess {
  pid?: number;
  exit: Promise<number>;
  kill(): void;
}

export type SbPortListener = (port: number, type: 'open' | 'close', url: string) => void;

export interface SbWebContainer {
  fs: SbFs;
  workdir?: string;
  spawn(
    command: string,
    args?: string[],
    options?: { cwd?: string; env?: Record<string, string>; output?: boolean },
  ): Promise<SbProcess>;
  on(event: 'port', listener: SbPortListener): () => void;
  on(event: 'server-ready', listener: (port: number, url: string) => void): () => void;
  on(event: string, listener: (...args: unknown[]) => void): () => void;
  mount?(tree: unknown, options?: { mountPoint?: string }): Promise<void>;
}

/**
 * Minimal in-memory implementation of the SbWebContainer surface we use.
 * Intended for tests; not a real WebContainer.
 *
 * Files live in a flat Map keyed by absolute path. Directories are
 * implied by paths under them but also explicit in `dirs` so empty dirs
 * round-trip. Symlinks tracked separately.
 */

import { Buffer } from 'node:buffer';
import type {
  SbDirent,
  SbFs,
  SbPortListener,
  SbProcess,
  SbWebContainer,
} from '../../src/types.js';

interface EmittedPort {
  port: number;
  type: 'open' | 'close';
  url: string;
}

export class StubContainer implements SbWebContainer {
  files = new Map<string, Uint8Array>();
  dirs = new Set<string>(['/']);
  symlinks = new Map<string, string>();
  workdir = '/';

  private portListeners = new Set<SbPortListener>();
  /** Anything spawned by tests is tracked here. */
  spawnCalls: Array<{ command: string; args: string[]; options: unknown }> = [];

  fs: SbFs = {
    readFile: ((path: string, encoding?: string) => {
      const b = this.files.get(path);
      if (!b) return Promise.reject(new Error(`ENOENT: ${path}`));
      if (encoding === 'utf-8' || encoding === 'utf8') {
        return Promise.resolve(new TextDecoder().decode(b)) as never;
      }
      return Promise.resolve(b) as never;
    }) as SbFs['readFile'],

    writeFile: async (
      path: string,
      contents: string | Uint8Array,
      _options?: { encoding?: string } | string,
    ) => {
      this.ensureParents(path);
      const bytes =
        typeof contents === 'string'
          ? new TextEncoder().encode(contents)
          : new Uint8Array(contents);
      this.files.set(path, bytes);
    },

    readdir: ((path: string, options?: { withFileTypes?: boolean }) => {
      const prefix = path === '/' ? '/' : path + '/';
      const names = new Set<string>();
      for (const f of this.files.keys()) {
        if (f.startsWith(prefix)) {
          const rest = f.slice(prefix.length);
          const head = rest.split('/')[0];
          if (head) names.add(head);
        }
      }
      for (const d of this.dirs) {
        if (d === path) continue;
        if (d.startsWith(prefix)) {
          const rest = d.slice(prefix.length);
          const head = rest.split('/')[0];
          if (head) names.add(head);
        }
      }
      for (const s of this.symlinks.keys()) {
        if (s.startsWith(prefix)) {
          const rest = s.slice(prefix.length);
          const head = rest.split('/')[0];
          if (head) names.add(head);
        }
      }
      if (!options?.withFileTypes) {
        return Promise.resolve([...names].sort());
      }
      const out: SbDirent[] = [];
      for (const name of [...names].sort()) {
        const full = prefix + name;
        const isSym = this.symlinks.has(full);
        const isDir = !isSym && (this.dirs.has(full) || this.hasChildren(full));
        const isFile = !isSym && !isDir && this.files.has(full);
        out.push({
          name,
          isFile: () => isFile,
          isDirectory: () => isDir,
          isSymbolicLink: () => isSym,
        });
      }
      return Promise.resolve(out);
    }) as SbFs['readdir'],

    mkdir: async (path: string, options?: { recursive?: boolean }) => {
      if (options?.recursive) this.ensureParents(path);
      this.dirs.add(path);
    },

    rm: async (path: string, options?: { recursive?: boolean; force?: boolean }) => {
      if (options?.recursive) {
        const prefix = path === '/' ? '/' : path + '/';
        for (const p of this.files.keys()) {
          if (p === path || p.startsWith(prefix)) this.files.delete(p);
        }
        for (const d of this.dirs) {
          if (d === path || d.startsWith(prefix)) this.dirs.delete(d);
        }
        for (const s of this.symlinks.keys()) {
          if (s === path || s.startsWith(prefix)) this.symlinks.delete(s);
        }
        return;
      }
      this.files.delete(path);
      this.dirs.delete(path);
      this.symlinks.delete(path);
    },

    rename: async (from: string, to: string) => {
      const f = this.files.get(from);
      if (f !== undefined) {
        this.ensureParents(to);
        this.files.set(to, f);
        this.files.delete(from);
        return;
      }
      const s = this.symlinks.get(from);
      if (s !== undefined) {
        this.symlinks.set(to, s);
        this.symlinks.delete(from);
        return;
      }
      if (this.dirs.has(from)) {
        this.dirs.delete(from);
        this.dirs.add(to);
        return;
      }
      throw new Error(`ENOENT: ${from}`);
    },

    readlink: async (p: string) => {
      const t = this.symlinks.get(p);
      if (!t) throw new Error(`EINVAL: not a symlink ${p}`);
      return t;
    },

    symlink: async (target: string, link: string) => {
      this.symlinks.set(link, target);
    },
  };

  spawn = (async (
    command: string,
    args: string[] = [],
    options: { cwd?: string; env?: Record<string, string>; output?: boolean } = {},
  ): Promise<SbProcess> => {
    this.spawnCalls.push({ command, args, options });
    let resolveExit!: (code: number) => void;
    const exit = new Promise<number>((r) => (resolveExit = r));
    const proc: SbProcess & { _exit: (code: number) => void } = {
      pid: this.spawnCalls.length,
      exit,
      kill() {
        resolveExit(143);
      },
      _exit: resolveExit,
    };
    return proc;
  }) as SbWebContainer['spawn'];

  on(event: 'port', listener: SbPortListener): () => void;
  on(event: 'server-ready', listener: (port: number, url: string) => void): () => void;
  on(event: string, listener: (...args: unknown[]) => void): () => void;
  on(event: string, listener: (...args: unknown[]) => void): () => void {
    if (event === 'port') {
      this.portListeners.add(listener as SbPortListener);
      return () => this.portListeners.delete(listener as SbPortListener);
    }
    return () => {};
  }

  // ───── test helpers ─────

  emitPort(p: EmittedPort): void {
    for (const l of this.portListeners) l(p.port, p.type, p.url);
  }

  preload(path: string, contents: string | Uint8Array): void {
    this.ensureParents(path);
    this.files.set(
      path,
      typeof contents === 'string' ? new TextEncoder().encode(contents) : new Uint8Array(contents),
    );
  }

  preloadBinary(path: string, hex: string): void {
    this.ensureParents(path);
    this.files.set(path, Buffer.from(hex, 'hex'));
  }

  private hasChildren(p: string): boolean {
    const prefix = p + '/';
    for (const f of this.files.keys()) if (f.startsWith(prefix)) return true;
    for (const d of this.dirs) if (d.startsWith(prefix)) return true;
    for (const s of this.symlinks.keys()) if (s.startsWith(prefix)) return true;
    return false;
  }

  private ensureParents(p: string): void {
    const parts = p.split('/').filter(Boolean);
    parts.pop();
    let cur = '';
    for (const part of parts) {
      cur += '/' + part;
      this.dirs.add(cur);
    }
  }
}

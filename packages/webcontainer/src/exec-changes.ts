/**
 * Files a command changed, for `container.exec()`.
 *
 * Every write a JavaScript caller makes reaches the VFS through one of the
 * kernel's mutating methods: the node runtime's `fs` (main thread and worker
 * threads), npm's package.json / lockfile writes, git, and the host's
 * `container.fs`. While a tracker is active those methods are wrapped, and
 * each path is looked at once, just before its first change: whether it was
 * a file and a hash of its bytes. At the end the path is looked at again.
 * Nothing is read for paths nobody touched.
 *
 * Three kernel calls change files out of sight: `shell_execute` (the shell's
 * own `>`, `mkdir`, `rm`, `cp`, `mv`), `npm_install` and `mount`. Those alone
 * are covered by a before/after hash of the tree they could have touched,
 * taken around the synchronous call.
 *
 * `node_modules` is skipped unless asked for, and `.git` always is: neither is
 * the project's own source, and both see thousands of writes per install or
 * commit. Changes from anything else running at the same time are counted
 * too: the VFS does not know which process wrote.
 */
import type { KernelWasm } from './kernel-bridge.js';

/** Files created, modified and deleted, workdir-relative and sorted. */
export interface ExecFileChanges {
  created: string[];
  modified: string[];
  deleted: string[];
}

export interface ChangeTracker {
  /** The changes so far. */
  current(): ExecFileChanges;
  /** The changes so far; the tracker stops watching. */
  stop(): ExecFileChanges;
}

interface Before {
  /** Hash of the file's bytes before its first change; null when it was not a file. */
  hash: string | null;
}

interface Session {
  workdir: string;
  includeNodeModules: boolean;
  before: Map<string, Before>;
}

type Mutator = (...args: never[]) => unknown;

interface Hub {
  sessions: Set<Session>;
  /** Unwrapped kernel methods, for reads made from inside a wrapper. */
  orig: Pick<KernelWasm, 'fs_read_file' | 'fs_readdir_with_types'>;
}

const hubs = new WeakMap<KernelWasm, Hub>();

function normalizeAbs(path: string): string {
  const out: string[] = [];
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

/** FNV-1a over the bytes, with the length: enough to tell an edit apart. */
function hashBytes(bytes: Uint8Array): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return `${bytes.length}:${(h >>> 0).toString(16)}`;
}

function skipped(session: Session, abs: string): boolean {
  const root = session.workdir === '/' ? '' : session.workdir;
  if (abs !== root && !abs.startsWith(root + '/')) return true;
  const rel = abs.slice(root.length + 1);
  const segs = rel.split('/');
  if (segs.includes('.git')) return true;
  return !session.includeNodeModules && segs.includes('node_modules');
}

/** Hash of a regular file's bytes (a symlink: of its target), or null. */
function hashOf(hub: Hub, abs: string): string | null {
  try {
    return hashBytes(hub.orig.fs_read_file(abs));
  } catch {
    return null; // absent, or a directory
  }
}

interface DirEntry { name: string; isFile?: boolean; isDirectory?: boolean; isSymlink?: boolean }

function readdirTypes(hub: Hub, abs: string): DirEntry[] | null {
  try {
    return JSON.parse(hub.orig.fs_readdir_with_types(abs)) as DirEntry[];
  } catch {
    return null;
  }
}

/** Under the workdir; a directory above it (`rm -r /home`) holds it, so it counts. */
function relevant(session: Session, abs: string): boolean {
  const w = session.workdir;
  return abs === w || abs.startsWith(w === '/' ? '/' : w + '/') || w.startsWith(abs === '/' ? '/' : abs + '/');
}

/** Every file at or under `abs` that the session looks at. */
function filesUnder(hub: Hub, session: Session, abs: string, out: string[] = []): string[] {
  if (!relevant(session, abs)) return out;
  const inside = !skipped(session, abs);
  const entries = readdirTypes(hub, abs);
  if (entries === null) {
    if (inside) out.push(abs); // a file, or nothing there
    return out;
  }
  const below = abs === '/' ? '' : abs;
  for (const e of entries) {
    const child = `${below}/${e.name}`;
    if (e.isDirectory && !e.isSymlink) {
      if (relevant(session, child) && (!skipped(session, child) || session.workdir.startsWith(child + '/'))) filesUnder(hub, session, child, out);
    } else if (!skipped(session, child)) {
      out.push(child);
    }
  }
  return out;
}

function note(hub: Hub, session: Session, abs: string): void {
  if (session.before.has(abs) || skipped(session, abs)) return;
  session.before.set(abs, { hash: hashOf(hub, abs) });
}

/** Path → hash of every file the session looks at (for the opaque calls). */
function scan(hub: Hub, session: Session): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of filesUnder(hub, session, session.workdir)) {
    const h = hashOf(hub, f);
    if (h !== null) out.set(f, h);
  }
  return out;
}

function install(kernel: KernelWasm): Hub {
  const k = kernel as unknown as Record<string, Mutator>;
  const bind = <T extends Mutator>(name: string): T => {
    const fn = k[name];
    return (typeof fn === 'function' ? fn.bind(kernel) : (() => { throw new Error(`kernel.${name} is missing`); })) as T;
  };
  const hub: Hub = {
    sessions: new Set(),
    orig: {
      fs_read_file: bind('fs_read_file'),
      fs_readdir_with_types: bind('fs_readdir_with_types'),
    },
  };
  const abs = (p: unknown) => normalizeAbs(String(p).startsWith('/') ? String(p) : `${kernel.workdir}/${String(p)}`);

  const wrap = (name: string, before: (args: unknown[]) => (() => void) | void) => {
    const original = k[name];
    if (typeof original !== 'function') return;
    k[name] = function (this: unknown, ...args: unknown[]) {
      if (hub.sessions.size === 0) return (original as (...a: unknown[]) => unknown).apply(kernel, args);
      let after: (() => void) | void = undefined;
      try { after = before(args); } catch { /* never fail the write over bookkeeping */ }
      const result = (original as (...a: unknown[]) => unknown).apply(kernel, args);
      try { after?.(); } catch { /* as above */ }
      return result;
    } as Mutator;
  };

  const notePaths = (paths: string[]) => {
    for (const s of hub.sessions) for (const p of paths) note(hub, s, p);
  };
  const noteTree = (root: string) => {
    for (const s of hub.sessions) for (const p of filesUnder(hub, s, root)) note(hub, s, p);
  };

  wrap('fs_write_file', (a) => notePaths([abs(a[0])]));
  wrap('fs_write_file_str', (a) => notePaths([abs(a[0])]));
  wrap('fs_symlink', (a) => notePaths([abs(a[1])]));
  wrap('fs_rm', (a) => noteTree(abs(a[0])));
  wrap('fs_rename', (a) => {
    const from = abs(a[0]);
    const to = abs(a[1]);
    // Each file under the old name, and the same name under the new one.
    for (const s of hub.sessions) {
      for (const p of filesUnder(hub, s, from)) {
        note(hub, s, p);
        note(hub, s, to + p.slice(from.length));
      }
      for (const p of filesUnder(hub, s, to)) note(hub, s, p);
    }
  });
  // Calls that change files the wrappers cannot see one by one.
  const opaque = () => {
    const snaps = new Map<Session, Map<string, string>>();
    for (const s of hub.sessions) snaps.set(s, scan(hub, s));
    return () => {
      for (const [s, beforeMap] of snaps) {
        const afterMap = scan(hub, s);
        for (const [p, h] of beforeMap) {
          if (afterMap.get(p) !== h && !s.before.has(p)) s.before.set(p, { hash: h });
        }
        for (const p of afterMap.keys()) {
          if (!beforeMap.has(p) && !s.before.has(p)) s.before.set(p, { hash: null });
        }
      }
    };
  };
  wrap('shell_execute', opaque);
  wrap('npm_install', opaque);
  wrap('mount', opaque);
  return hub;
}

/**
 * Start recording the files changed under `workdir`. Paths in the result are
 * relative to it.
 */
export function trackFileChanges(
  kernel: KernelWasm,
  options: { workdir?: string; includeNodeModules?: boolean } = {},
): ChangeTracker {
  let hub = hubs.get(kernel);
  if (!hub) {
    hub = install(kernel);
    hubs.set(kernel, hub);
  }
  const session: Session = {
    workdir: normalizeAbs(options.workdir ?? kernel.workdir),
    includeNodeModules: options.includeNodeModules === true,
    before: new Map(),
  };
  hub.sessions.add(session);
  const h = hub;
  const collect = (): ExecFileChanges => {
    const created: string[] = [];
    const modified: string[] = [];
    const deleted: string[] = [];
    const root = session.workdir === '/' ? '' : session.workdir;
    for (const [p, b] of session.before) {
      const now = hashOf(h, p);
      const rel = p.slice(root.length + 1);
      if (b.hash === null && now !== null) created.push(rel);
      else if (b.hash !== null && now === null) deleted.push(rel);
      else if (b.hash !== null && now !== null && b.hash !== now) modified.push(rel);
    }
    return { created: created.sort(), modified: modified.sort(), deleted: deleted.sort() };
  };
  return {
    current: collect,
    stop: () => {
      h.sessions.delete(session);
      return collect();
    },
  };
}

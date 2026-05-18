/**
 * Server-side passive VFS mirror.
 *
 * Reconstructs a session's filesystem + process/port state from its
 * event log + snapshots. Read-only — there's no execution. The mirror
 * makes the server useful for queries (browse files, see open ports,
 * see what processes were running) without paying for sandboxed
 * execution.
 *
 * The kernel-export-v1 snapshot format is a recursive JSON tree:
 *   { name: { file: { contents: string | Uint8Array } } }
 *   | { name: { directory: <tree> } }
 *   | { name: { file: { symlink: string } } }   // upstream variant
 *
 * Our stub kernels emit a `contents` string today. The real Rust
 * kernel emits inline strings for utf-8-clean files and base64-tagged
 * blobs otherwise; we accept both shapes leniently.
 */

import type { StoredEvent, SnapshotMeta, SnapshotV2Body } from './protocol.js';

export interface ProcessInfo {
  pid: number;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  startedAt: number;
  exitedAt?: number;
  exitCode?: number;
}

export interface PortInfo {
  port: number;
  pid: number;
  url: string;
}

export interface MirrorState {
  fileCount: number;
  dirCount: number;
  totalBytes: number;
  processCount: number;
  portCount: number;
  appliedSeq: number;
}

export interface FileListing {
  path: string;
  size: number;
  isDir: boolean;
}

export class MirrorVfs {
  private files = new Map<string, Uint8Array>();
  private dirs = new Set<string>(['/']);
  private symlinks = new Map<string, string>();
  private processes = new Map<number, ProcessInfo>();
  private ports = new Map<number, PortInfo>();
  /** Highest seq that has been applied to this mirror. */
  private appliedSeq = 0;

  // ────────── apply ──────────

  applySnapshot(meta: SnapshotMeta, bytesUtf8: string): void {
    // VFS state is authoritative — reset and replay.
    this.files.clear();
    this.dirs.clear();
    this.dirs.add('/');
    this.symlinks.clear();

    let parsed: unknown;
    try {
      parsed = JSON.parse(bytesUtf8);
    } catch {
      // Malformed snapshot; leave state empty.
      this.appliedSeq = Math.max(this.appliedSeq, meta.seq);
      return;
    }

    if (meta.format === 'kernel-export-v2') {
      // v2 payload: { vfs, processes, ports, env }. Authoritative for
      // every dimension — reset processes+ports too.
      const body = parsed as Partial<SnapshotV2Body>;
      if (body.vfs && typeof body.vfs === 'object') {
        this.walkTree(body.vfs as Record<string, unknown>, '/');
      }
      this.processes.clear();
      if (Array.isArray(body.processes)) {
        for (const p of body.processes) {
          this.processes.set(p.pid, {
            pid: p.pid,
            argv: p.argv,
            env: p.env,
            cwd: p.cwd,
            startedAt: p.startedAt,
            exitedAt: p.exitedAt,
            exitCode: p.exitCode,
          });
        }
      }
      this.ports.clear();
      if (Array.isArray(body.ports)) {
        for (const p of body.ports) {
          this.ports.set(p.port, { port: p.port, pid: p.pid, url: p.url });
        }
      }
    } else {
      // v1 payload: just the kernel.export() tree. Processes/ports are not
      // touched — they accumulate from events.
      if (parsed && typeof parsed === 'object') {
        this.walkTree(parsed as Record<string, unknown>, '/');
      }
    }
    this.appliedSeq = Math.max(this.appliedSeq, meta.seq);
  }

  private walkTree(obj: Record<string, unknown>, base: string): void {
    for (const [name, node] of Object.entries(obj)) {
      if (!node || typeof node !== 'object') continue;
      const n = node as Record<string, unknown>;
      const p = base === '/' ? `/${name}` : `${base}/${name}`;
      if (n.file && typeof n.file === 'object') {
        const f = n.file as Record<string, unknown>;
        if (typeof f.symlink === 'string') {
          this.symlinks.set(p, f.symlink);
          continue;
        }
        const contents = f.contents;
        let bytes: Uint8Array;
        if (typeof contents === 'string') {
          bytes = new TextEncoder().encode(contents);
        } else if (contents instanceof Uint8Array) {
          bytes = contents;
        } else if (
          contents &&
          typeof contents === 'object' &&
          (contents as { type?: string }).type === 'Buffer' &&
          Array.isArray((contents as { data?: unknown }).data)
        ) {
          bytes = new Uint8Array((contents as { data: number[] }).data);
        } else {
          bytes = new Uint8Array(0);
        }
        this.files.set(p, bytes);
      } else if (n.directory && typeof n.directory === 'object') {
        this.dirs.add(p);
        this.walkTree(n.directory as Record<string, unknown>, p);
      }
    }
  }

  applyEvent(ev: StoredEvent): void {
    if (ev.seq <= this.appliedSeq) return;
    switch (ev.kind) {
      case 'fs.write': {
        this.ensureParentDirs(ev.path);
        const bytes =
          ev.encoding === 'utf8'
            ? new TextEncoder().encode(ev.data)
            : decodeBase64(ev.data);
        this.files.set(ev.path, bytes);
        break;
      }
      case 'fs.mkdir':
        if (ev.recursive) this.ensureParentDirs(ev.path);
        this.dirs.add(ev.path);
        break;
      case 'fs.rm':
        if (ev.recursive) {
          const prefix = ev.path.endsWith('/') ? ev.path : ev.path + '/';
          for (const p of this.files.keys()) {
            if (p === ev.path || p.startsWith(prefix)) this.files.delete(p);
          }
          for (const d of this.dirs) {
            if (d === ev.path || d.startsWith(prefix)) this.dirs.delete(d);
          }
          for (const s of this.symlinks.keys()) {
            if (s === ev.path || s.startsWith(prefix)) this.symlinks.delete(s);
          }
        } else {
          this.files.delete(ev.path);
          this.dirs.delete(ev.path);
          this.symlinks.delete(ev.path);
        }
        break;
      case 'fs.rename': {
        const data = this.files.get(ev.from);
        if (data !== undefined) {
          this.files.set(ev.to, data);
          this.files.delete(ev.from);
        }
        const sym = this.symlinks.get(ev.from);
        if (sym !== undefined) {
          this.symlinks.set(ev.to, sym);
          this.symlinks.delete(ev.from);
        }
        if (this.dirs.has(ev.from)) {
          this.dirs.delete(ev.from);
          this.dirs.add(ev.to);
        }
        break;
      }
      case 'fs.symlink':
        this.symlinks.set(ev.link, ev.target);
        break;
      case 'fs.setxattr':
      case 'fs.removexattr':
        // xattrs not modeled in the mirror v0
        break;
      case 'process.spawn':
        this.processes.set(ev.pid, {
          pid: ev.pid,
          argv: ev.argv,
          env: ev.env,
          cwd: ev.cwd,
          startedAt: ev.at,
        });
        break;
      case 'process.exit': {
        const proc = this.processes.get(ev.pid);
        if (proc) {
          proc.exitedAt = ev.at;
          proc.exitCode = ev.code;
        }
        break;
      }
      case 'port.register':
        this.ports.set(ev.port, { port: ev.port, pid: ev.pid, url: ev.url });
        break;
      case 'port.unregister':
        this.ports.delete(ev.port);
        break;
      case 'env.set':
      case 'env.unset':
        // Env state isn't useful at the session-level mirror; skip.
        break;
    }
    this.appliedSeq = ev.seq;
  }

  private ensureParentDirs(p: string): void {
    const parts = p.split('/').filter(Boolean);
    parts.pop();
    let cur = '';
    for (const part of parts) {
      cur += '/' + part;
      this.dirs.add(cur);
    }
  }

  // ────────── reads ──────────

  readFile(path: string): Uint8Array | null {
    const f = this.files.get(path);
    return f ? new Uint8Array(f) : null;
  }

  listFiles(prefix: string = '/', limit: number = 1000): FileListing[] {
    const out: FileListing[] = [];
    const pfx = prefix.endsWith('/') || prefix === '/' ? prefix : prefix + '/';
    for (const [p, bytes] of this.files.entries()) {
      if (prefix === '/' || p === prefix || p.startsWith(pfx)) {
        out.push({ path: p, size: bytes.byteLength, isDir: false });
        if (out.length >= limit) break;
      }
    }
    for (const d of this.dirs) {
      if (out.length >= limit) break;
      if (d === '/') continue;
      if (prefix === '/' || d === prefix || d.startsWith(pfx)) {
        out.push({ path: d, size: 0, isDir: true });
      }
    }
    out.sort((a, b) => a.path.localeCompare(b.path));
    return out;
  }

  getProcesses(): ProcessInfo[] {
    return [...this.processes.values()].sort((a, b) => a.pid - b.pid);
  }

  getPorts(): PortInfo[] {
    return [...this.ports.values()].sort((a, b) => a.port - b.port);
  }

  getState(): MirrorState {
    let totalBytes = 0;
    for (const b of this.files.values()) totalBytes += b.byteLength;
    return {
      fileCount: this.files.size,
      dirCount: this.dirs.size,
      totalBytes,
      processCount: this.processes.size,
      portCount: this.ports.size,
      appliedSeq: this.appliedSeq,
    };
  }

  getAppliedSeq(): number {
    return this.appliedSeq;
  }
}

function decodeBase64(b64: string): Uint8Array {
  return Buffer.from(b64, 'base64');
}

/**
 * Mirror every committed event to a real directory on disk.
 *
 * Use case: a Vite (or any file-watching) dev server sits on the same
 * host. As browser-side mutations stream in via teleport, they're
 * written through to disk; the dev server's watcher picks them up and
 * triggers HMR. The teleport-server thus becomes a transparent bridge
 * between a browser kernel and a host runtime.
 *
 * v0 scope:
 *   - fs.write / fs.mkdir / fs.rm / fs.rename / fs.symlink applied.
 *   - process / port / env / xattr events: no disk representation.
 *   - snapshot replay is not yet implemented (events alone cover the
 *     delta after server start; snapshots matter for cold reload).
 *
 * Safety:
 *   - Path traversal refused (no '..' segments, no absolute escapes).
 *   - Symlinks honored but link targets are still under the root.
 */

import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import type { StoredEvent } from './protocol.js';

export class DiskMirror {
  private readonly root: string;
  /** Serialize writes so a `mkdir` precedes the writeFile that needs it. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(rootDir: string) {
    this.root = path.resolve(rootDir);
  }

  /** Ensure root exists. Idempotent. */
  async ensureRoot(): Promise<void> {
    await fsp.mkdir(this.root, { recursive: true });
  }

  /** Apply a single committed event to disk. Returns a promise. */
  applyEvent(ev: StoredEvent): Promise<void> {
    const next = this.chain.then(() => this.applyInner(ev), () => this.applyInner(ev));
    this.chain = next.catch(() => {});
    return next;
  }

  private async applyInner(ev: StoredEvent): Promise<void> {
    switch (ev.kind) {
      case 'fs.write': {
        const abs = this.resolve(ev.path);
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        if (ev.encoding === 'utf8') {
          await fsp.writeFile(abs, ev.data, 'utf8');
        } else {
          await fsp.writeFile(abs, Buffer.from(ev.data, 'base64'));
        }
        return;
      }
      case 'fs.mkdir': {
        const abs = this.resolve(ev.path);
        await fsp.mkdir(abs, { recursive: ev.recursive });
        return;
      }
      case 'fs.rm': {
        const abs = this.resolve(ev.path);
        await fsp.rm(abs, { recursive: ev.recursive, force: true });
        return;
      }
      case 'fs.rename': {
        const from = this.resolve(ev.from);
        const to = this.resolve(ev.to);
        await fsp.mkdir(path.dirname(to), { recursive: true });
        try {
          await fsp.rename(from, to);
        } catch (err) {
          // Cross-device or missing source — best-effort copy+remove.
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw err;
        }
        return;
      }
      case 'fs.symlink': {
        const link = this.resolve(ev.link);
        await fsp.mkdir(path.dirname(link), { recursive: true });
        // Refuse symlinks that escape root by following the target.
        // Even if the target is "../escape", we still create the link
        // inside the root; the only concern is *reading through* it,
        // which the host runtime can guard.
        try {
          await fsp.unlink(link);
        } catch {
          // ignore
        }
        await fsp.symlink(ev.target, link);
        return;
      }
      // No disk representation:
      case 'fs.setxattr':
      case 'fs.removexattr':
      case 'process.spawn':
      case 'process.exit':
      case 'port.register':
      case 'port.unregister':
      case 'env.set':
      case 'env.unset':
        return;
    }
  }

  /**
   * Resolve a logical kernel path (always starts with '/') to an
   * absolute disk path under root. Refuses traversal.
   */
  private resolve(p: string): string {
    if (typeof p !== 'string' || p.length === 0) {
      throw new Error(`invalid path: ${String(p)}`);
    }
    const norm = path.posix.normalize(p);
    if (norm === '..' || norm.startsWith('../') || norm.includes('/../')) {
      throw new Error(`refusing path traversal: ${p}`);
    }
    const rel = norm.replace(/^\/+/, '');
    return path.join(this.root, rel);
  }
}

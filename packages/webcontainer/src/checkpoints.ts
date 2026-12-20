/**
 * Checkpoints and forks: the host side of the kernel's copy-on-write
 * filesystem snapshots (crates/vfs/src/snapshot.rs).
 *
 * The kernel does the work. A snapshot shares every inode and every file's
 * bytes with the live tree, so taking one is O(1) and keeping one costs
 * memory only for what changes after it. This module turns the kernel's
 * numeric ids and absolute paths into the public, JSON-only shapes in
 * types.ts.
 */

import type { KernelWasm } from './kernel-bridge.js';
import type { FsDiff, SnapshotId, SnapshotInfo } from './types.js';

/** The kernel exports behind checkpoints. The in-JS stub kernel has none. */
export interface CheckpointKernel {
  fs_snapshot(label?: string): number;
  /** JSON FsDiff of absolute paths, seen from the tree before the restore. */
  fs_snapshot_restore(id: number): string;
  /** JSON FsDiff of absolute paths at or under `path`. */
  fs_snapshot_diff(id: number, path?: string): string;
  fs_snapshot_delete(id: number): boolean;
  /** JSON `[{ id, label, createdAt, inodes }]`. */
  fs_snapshot_list(): string;
  fork(snapshotId?: number): KernelWasm;
}

export function checkpointKernel(kernel: KernelWasm): CheckpointKernel {
  const k = kernel as Partial<CheckpointKernel>;
  if (typeof k.fs_snapshot !== 'function' || typeof k.fork !== 'function') {
    throw new Error('snapshots and forks need the WASM kernel, which this container is not running');
  }
  return kernel as unknown as CheckpointKernel;
}

export function formatSnapshotId(n: number): SnapshotId {
  return `snap-${n}`;
}

/** `"snap-3"`, `"3"` and `3` all name snapshot 3. */
export function parseSnapshotId(id: SnapshotId | number): number {
  const m = /^(?:snap-)?(\d+)$/.exec(String(id).trim());
  if (!m) {
    throw Object.assign(new Error(`EINVAL: not a snapshot id: ${JSON.stringify(id)}`), { code: 'EINVAL' });
  }
  return Number(m[1]);
}

/** Run a kernel call that names snapshot `n`, as an Error with a code. */
export function withSnapshot<T>(n: number, call: () => T): T {
  try {
    return call();
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    if (text.includes('no snapshot')) {
      throw Object.assign(new Error(`ENOENT: no snapshot ${formatSnapshotId(n)}`), { code: 'ENOENT' });
    }
    throw err instanceof Error ? err : new Error(text);
  }
}

interface RawSnapshot {
  id: number;
  label?: string | null;
  createdAt: number;
  inodes: number;
}

export function listSnapshots(kernel: CheckpointKernel): SnapshotInfo[] {
  return (JSON.parse(kernel.fs_snapshot_list()) as RawSnapshot[]).map((raw) => {
    const info: SnapshotInfo = { id: formatSnapshotId(raw.id), createdAt: raw.createdAt, inodes: raw.inodes };
    if (raw.label != null) info.label = raw.label;
    return info;
  });
}

/** Absolute kernel paths under `workdir`, made workdir-relative; others dropped. */
export function relativeToWorkdir(diff: FsDiff, workdir: string): FsDiff {
  const prefix = workdir.replace(/\/+$/, '') + '/';
  const rel = (paths: string[]) =>
    paths.filter((p) => p.startsWith(prefix)).map((p) => p.slice(prefix.length));
  return { added: rel(diff.added), modified: rel(diff.modified), deleted: rel(diff.deleted) };
}

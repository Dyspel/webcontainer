/**
 * Walk a StackBlitz WebContainer's FS and produce a kernel-export-v1
 * snapshot — the same JSON tree shape the server's MirrorVfs already
 * understands. Re-uses the existing server-side recovery path; no
 * server changes required.
 *
 * Output tree:
 *   {
 *     "src": {
 *       "directory": {
 *         "App.tsx": { "file": { "contents": "<utf-8 text>" } }
 *       }
 *     },
 *     "logo.png": { "file": { "contents": { "type": "Buffer", "data": [...] } } }
 *   }
 *
 * Symlinks (when supported by the SDK version) appear as:
 *   "linkname": { "file": { "symlink": "<target>" } }
 *
 * Limitations:
 *   - vfs-only. Processes, ports, env are not captured (no StackBlitz
 *     surface to query them). Snapshot format is always 'kernel-export-v1',
 *     never v2.
 *   - We walk the whole FS. Pass `skipPaths` (defaults below) to elide
 *     huge dirs like `/node_modules` for size-bounded snapshots.
 *   - Read errors on individual files are logged via `onError` and the
 *     file is omitted from the tree rather than aborting the whole walk.
 */

import type { SnapshotMeta } from './protocol.js';
import { sha256Hex } from './sink.js';
import type { SbDirent, SbWebContainer } from './types.js';

export interface ExportOptions {
  /** Roots to skip entirely (matched as exact path prefixes). */
  skipPaths?: string[];
  /** Called on per-file read failures; the file is then skipped. */
  onError?: (path: string, err: unknown) => void;
}

const DEFAULT_SKIPS = ['/node_modules', '/.git'];

type TreeNode =
  | { file: { contents: string | { type: 'Buffer'; data: number[] } } }
  | { file: { symlink: string } }
  | { directory: Record<string, TreeNode> };

export async function exportStackblitzSnapshot(
  container: SbWebContainer,
  options: ExportOptions = {},
): Promise<{ meta: Omit<SnapshotMeta, 'seq'>; bytes: Uint8Array }> {
  const skips = new Set(options.skipPaths ?? DEFAULT_SKIPS);
  const onError = options.onError ?? (() => {});

  const tree = await walk(container, '/', skips, onError);
  const bytes = new TextEncoder().encode(JSON.stringify(tree));
  const sha = await sha256Hex(bytes);
  return {
    meta: {
      format: 'kernel-export-v1',
      compression: 'none',
      uncompressedSize: bytes.byteLength,
      sha256: sha,
      at: Date.now(),
    },
    bytes,
  };
}

async function walk(
  container: SbWebContainer,
  dir: string,
  skips: Set<string>,
  onError: (path: string, err: unknown) => void,
): Promise<Record<string, TreeNode>> {
  if (skips.has(dir)) return {};
  let entries: SbDirent[];
  try {
    entries = (await container.fs.readdir(dir, { withFileTypes: true })) as SbDirent[];
  } catch (err) {
    onError(dir, err);
    return {};
  }

  const out: Record<string, TreeNode> = {};
  for (const ent of entries) {
    const name = ent.name;
    if (name === '.' || name === '..') continue;
    const childPath = dir === '/' ? `/${name}` : `${dir}/${name}`;
    if (skips.has(childPath)) continue;

    if (typeof ent.isSymbolicLink === 'function' && ent.isSymbolicLink()) {
      try {
        const target = await container.fs.readlink?.(childPath);
        if (typeof target === 'string') {
          out[name] = { file: { symlink: target } };
          continue;
        }
      } catch (err) {
        onError(childPath, err);
        // Fall through to try a file read.
      }
    }

    if (ent.isDirectory()) {
      out[name] = { directory: await walk(container, childPath, skips, onError) };
      continue;
    }

    if (ent.isFile()) {
      try {
        const buf = await container.fs.readFile(childPath);
        const bytes = buf instanceof Uint8Array ? buf : new TextEncoder().encode(String(buf));
        const text = tryUtf8(bytes);
        out[name] = {
          file: {
            contents:
              text !== null ? text : { type: 'Buffer' as const, data: Array.from(bytes) },
          },
        };
      } catch (err) {
        onError(childPath, err);
      }
      continue;
    }
  }
  return out;
}

function tryUtf8(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

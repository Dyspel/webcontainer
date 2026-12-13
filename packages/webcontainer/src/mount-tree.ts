/**
 * Mount-tree normalisation shared by BOTH boot modes.
 *
 * Upstream `FileNode.contents` is `string | Uint8Array`. JSON.stringify turns a
 * Uint8Array into an index-keyed object the kernel rejects ("Unsupported
 * contents type"), so binary contents are base64-encoded with an `encoding`
 * marker the kernel decodes. The same-realm container and the isolated proxy
 * both serialise the tree to JSON, so both must normalise first — the proxy
 * did not, which is why this lives in its own module rather than in
 * webcontainer.ts.
 */
import type { FileSystemTree } from './types.js';

export function uint8ToBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

/**
 * Deep-walk a FileSystemTree; convert any FileNode with Uint8Array contents to
 * `{ contents: <base64>, encoding: 'base64' }` (the kernel's binary shape).
 * String contents, symlink nodes, and directories pass through. Non-mutating.
 */
export function normalizeTreeForMount(tree: FileSystemTree): FileSystemTree {
  const out: FileSystemTree = {};
  for (const [name, node] of Object.entries(tree)) {
    if (node && typeof node === 'object' && 'directory' in node) {
      out[name] = { directory: normalizeTreeForMount((node as { directory: FileSystemTree }).directory) };
    } else if (node && typeof node === 'object' && 'file' in node) {
      const file = (node as { file: { contents?: unknown; encoding?: string; symlink?: string } }).file;
      if (file && file.contents instanceof Uint8Array) {
        out[name] = { file: { contents: uint8ToBase64(file.contents), encoding: 'base64' } } as unknown as FileSystemTree[string];
      } else {
        out[name] = node;
      }
    } else {
      out[name] = node;
    }
  }
  return out;
}

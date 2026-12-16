/**
 * Resolve a path given to the public `fs`, `mount({ mountPoint })` or
 * `export(path)` API into the kernel's absolute path.
 *
 * Upstream roots these APIs at the workdir: `/package.json` and
 * `package.json` both mean `<workdir>/package.json`, and `..` cannot climb
 * above the workdir. One extension: an absolute path that already names a
 * location inside the workdir (`/home/project/src/x.ts`) is kept, so code
 * written against the full path keeps working.
 */
export function resolveFsPath(workdir: string, path: string): string {
  const root = workdir.replace(/\/+$/, '') || '/';
  if (path === root || path.startsWith(root + '/')) path = path.slice(root.length);
  const parts: string[] = [];
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  if (parts.length === 0) return root;
  return (root === '/' ? '' : root) + '/' + parts.join('/');
}

/**
 * The filesystem entry a unix socket server owns.
 *
 * In Node, `server.listen('/tmp/app.sock')` creates that path, and code
 * relies on it: nuxt chmods its vite-node socket right after listening, and
 * tools test `existsSync(socketPath)` to see whether a server is up. Our
 * sockets live in the in-memory network bridge, so net and http create a
 * placeholder file at the path on listen and remove it on close. The fs
 * builtin installs the two hooks (builtins/index.ts); until then, and for
 * paths outside the filesystem (Linux abstract `\0…` names, Windows pipes),
 * nothing is written, as in Node.
 */
export interface SocketFileHooks {
  create(path: string): void;
  remove(path: string): void;
}

let hooks: SocketFileHooks | null = null;

export function setSocketFileHooks(h: SocketFileHooks | null): void {
  hooks = h;
}

function onDisk(path: string): boolean {
  return path.length > 0 && path[0] !== '\0' && !path.startsWith('\\\\.\\pipe');
}

export function createSocketFile(path: string): void {
  if (!hooks || !onDisk(path)) return;
  try { hooks.create(path); } catch { /* e.g. the directory is missing: listen still succeeds here */ }
}

export function removeSocketFile(path: string): void {
  if (!hooks || !onDisk(path)) return;
  try { hooks.remove(path); } catch { /* already gone */ }
}

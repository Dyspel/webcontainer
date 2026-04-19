/**
 * Wire contract between the host-side IsolatedWebContainer and the
 * guest-side runtime-host. Kept in a shared module so both halves
 * import the exact same method names and payload shapes.
 *
 * The contract is intentionally minimal: enough to cover mount/spawn/fs/
 * export/event subscription. Anything not expressible through these
 * methods isn't supported in isolation mode.
 */

export interface MountPayload {
  treeJson: string;
  mountPoint?: string;
}

export interface SpawnPayload {
  id: number;
  command: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  terminal?: { cols: number; rows: number };
}

export interface FsReadPayload {
  path: string;
  encoding?: string;
}

export interface FsWritePayload {
  path: string;
  /** base64-encoded when Uint8Array, raw string when string. */
  data: string;
  isBinary: boolean;
}

export interface FsOpPayload {
  path: string;
  recursive?: boolean;
}

export interface FsRenamePayload {
  oldPath: string;
  newPath: string;
}

export interface ExportPayload {
  path?: string;
  format?: 'json' | 'binary' | 'zip';
}

export interface SpawnStdinPayload {
  id: number;
  data: string;
}

export interface SpawnKillPayload {
  id: number;
  signal?: string;
}

export interface SpawnResizePayload {
  id: number;
  cols: number;
  rows: number;
}

/** Method names, typed as a union so both halves can't drift. */
export const RPC = {
  Mount: 'mount',
  Spawn: 'spawn',
  SpawnStdin: 'spawn.stdin',
  SpawnKill: 'spawn.kill',
  SpawnResize: 'spawn.resize',
  FsReadFile: 'fs.readFile',
  FsWriteFile: 'fs.writeFile',
  FsReaddir: 'fs.readdir',
  FsMkdir: 'fs.mkdir',
  FsRm: 'fs.rm',
  FsRename: 'fs.rename',
  FsExists: 'fs.exists',
  Export: 'export',
  Teardown: 'teardown',
} as const;

/** Event topics emitted by the guest back to the host. */
export const EVT = {
  /** { id, chunk: string } — stdout/stderr from a spawned process. */
  SpawnOutput: 'spawn.output',
  /** { id, code: number } — process exit. */
  SpawnExit: 'spawn.exit',
  /** { port, pid, url } — a dev server started listening. */
  ServerReady: 'serverReady',
  /** { port, state: 'open' | 'close' } — raw port events. */
  Port: 'port',
} as const;

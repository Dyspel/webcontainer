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
  /** false: the process's output is discarded (SpawnOptions.output). */
  output?: boolean;
}

/**
 * `RPC.Exec` payload. The guest runs `container.exec()` itself, so file
 * tracking and error parsing happen next to the kernel, and the answer is
 * the ExecResult (plain data). `args` undefined: a shell command line.
 */
export interface ExecPayload {
  /** Host-assigned id: scopes ExecKill and the ExecDone event. */
  id: number;
  command: string;
  args?: string[];
  /** ExecOptions without `signal` (applied host-side as ExecKill). */
  options?: Omit<import('../types.js').ExecOptions, 'signal'>;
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
  /** String data only: the encoding the string is in (hex, base64, …). */
  encoding?: string;
}

export interface FsOpPayload {
  path: string;
  recursive?: boolean;
  /** rm only: a missing path is not an error. */
  force?: boolean;
  /** readdir only: answer with {@link FsDirEntPayload}s instead of names. */
  withFileTypes?: boolean;
}

/** One directory entry on the wire. A Dirent's `isFile()` / `isDirectory()`
 *  are functions and do not survive structured clone, so the answers are
 *  sent and the methods are rebuilt on the host side. */
export interface FsDirEntPayload {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
}

export interface FsRenamePayload {
  oldPath: string;
  newPath: string;
}

export interface ExportPayload {
  path?: string;
  format?: 'json' | 'binary' | 'zip';
  includes?: string[];
  excludes?: string[];
}

export interface SetPreviewScriptPayload {
  src: string;
  options?: { type?: string; defer?: boolean; async?: boolean };
}

export interface FsWatchPayload {
  /** Host-assigned watcher id — scopes FsUnwatch + FsWatch events. */
  id: number;
  path: string;
  recursive?: boolean;
}

export interface FsUnwatchPayload {
  id: number;
}

/** EVT.FsWatch payload — one VFS watch event, forwarded from the guest. */
export interface FsWatchEventPayload {
  id: number;
  eventType: 'rename' | 'change';
  /** Always the string form; the host re-encodes for encoding:'buffer'. */
  filename: string;
}

export interface PersistWritePayload {
  path: string;
  /** base64 bytes */
  data: string;
}

/** Host→guest: one HTTP request captured by the HOST page's Service
 * Worker, dispatched into the guest realm's NetworkBridge. */
export interface HttpDispatchPayload {
  requestId: number;
  method: string;
  url: string;
  path: string;
  headers: Record<string, string>;
  body: string | null;
  port: number;
}

export interface HttpDispatchResult {
  status: number;
  headers: Record<string, string>;
  body: string | null;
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
  /** host→guest: ExecPayload → ExecResult (see container.exec). */
  Exec: 'exec',
  /** host→guest: { id } — kill a process exec({ waitForPort }) left running. */
  ExecKill: 'exec.kill',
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
  /** The guest container's facts the host needs synchronously (workdir). */
  Info: 'info',
  SetPreviewScript: 'setPreviewScript',
  FsWatch: 'fs.watch',
  FsUnwatch: 'fs.unwatch',
  /** Full-VFS state string (kernel export JSON) — persistence backing. */
  PersistExport: 'persist.export',
  /** Restore full-VFS state from a kernel export JSON string. */
  PersistImport: 'persist.import',
  /** Raw file bytes as base64 — incremental persistence. */
  PersistReadFile: 'persist.readFile',
  PersistWriteFile: 'persist.writeFile',
  HttpDispatch: 'http.dispatch',
  /** host→guest: turn the outbound relay on/off in the guest realm. */
  SetOutboundRelay: 'outbound.setRelay',
  /** guest→host: perform one outbound request on the guest's behalf. */
  OutboundFetch: 'outbound.fetch',
  /** SnapshotOptions → SnapshotInfo. */
  Snapshot: 'snapshot',
  /** { id } → RestoreResult. */
  SnapshotRestore: 'snapshot.restore',
  /** → SnapshotInfo[]. */
  SnapshotList: 'snapshot.list',
  /** { id } → boolean. */
  SnapshotDelete: 'snapshot.delete',
  /** { id, path? } → FsDiff. */
  SnapshotDiff: 'snapshot.diff',
  /**
   * ForkPayload → void. The guest forks its container in its own realm (so
   * the copy is the kernel's O(1) copy-on-write fork) and serves the fork
   * on the MessagePort the host sent along.
   */
  Fork: 'fork',
  /** host→guest: a preview page opened a WebSocket (WsOpenPayload) → { ok }. */
  WsOpen: 'ws.open',
  /** host→guest: { wsId, data } — a frame from the preview page. */
  WsSend: 'ws.send',
  /** host→guest: { wsId } — the preview page closed its socket. */
  WsClose: 'ws.close',
  /** host→guest: one fetchPreview() request (PreviewFetchPayload) → PreviewFetchReply. */
  PreviewFetch: 'preview.fetch',
} as const;

/** `RPC.Fork` payload. `port` travels in the transfer list. */
export interface ForkPayload {
  port: MessagePort;
  from?: string | number;
}

/** `RPC.PreviewFetch` payload. The init is the JSON form (`previewInitToWire`). */
export interface PreviewFetchPayload {
  port: number;
  path?: string;
  init?: import('../preview-fetch.js').PreviewFetchWireInit;
}

/**
 * `RPC.PreviewFetch` reply. A failure is answered, not thrown, so its
 * `code` survives the channel (an RPC rejection carries only a message).
 */
export type PreviewFetchReply =
  | { ok: true; result: import('../preview-fetch.js').PreviewFetchResult }
  | { ok: false; error: { code: string; message: string; port?: number } };

/** `RPC.WsOpen` payload: the upgrade request from the Service Worker. */
export interface WsOpenPayload {
  wsId: number;
  /** Path and query inside the container. */
  url: string;
  port: number;
  headers: Record<string, string>;
}

/**
 * `RPC.OutboundFetch` payload — one guest-originated outbound request.
 * Body is base64 so the envelope stays structured-clone friendly, matching
 * the persist.* and fs binary legs.
 */
export interface OutboundFetchPayload {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** base64 request body, omitted for GET/HEAD. */
  bodyB64?: string;
}

/** `RPC.OutboundFetch` result — the host's response, body base64-encoded. */
export interface OutboundFetchResult {
  status: number;
  statusText?: string;
  headers?: Record<string, string>;
  bodyB64?: string;
}

/** Event topics emitted by the guest back to the host. */
export const EVT = {
  /** { id, chunk: string } — stdout/stderr from a spawned process. */
  SpawnOutput: 'spawn.output',
  /** { id, code: number } — process exit. */
  SpawnExit: 'spawn.exit',
  /** { id, result: ExecResult } — a process exec() left running has exited. */
  ExecDone: 'exec.done',
  /** { port, pid, url } — a dev server started listening. */
  ServerReady: 'serverReady',
  /** { port, state: 'open' | 'close' } — raw port events. */
  Port: 'port',
  /** FsWatchEventPayload — a guest VFS watch event (real, not polled). */
  FsWatch: 'fs.watch.event',
  /** { text } — a guest ran `xdg-open <text>`. */
  XdgOpen: 'xdg-open',
  /** { type, event } — a guest ran `code <file>` or `code --diff a b`. */
  Code: 'code',
  /** { message } — the guest container reported an internal error. */
  Error: 'error',
  /** { wsId, data } — a frame from the guest's WebSocket server. */
  WsMessage: 'ws.message',
  /** { wsId } — the guest closed the socket (or declined it). */
  WsClose: 'ws.close',
} as const;

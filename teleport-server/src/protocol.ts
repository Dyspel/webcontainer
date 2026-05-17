/**
 * Wire protocol for teleport-server.
 *
 * Two streams flow over a single WebSocket per session:
 *   1. KernelEvent — replayable mutations of the WebContainer kernel
 *      (fs / process / port / env). The server assigns a monotonic
 *      `seq` per session on ingest. Recovery = latest snapshot + tail.
 *   2. IntentRecord — user-level "what was running" metadata. Not
 *      replayed automatically; surfaced to the user on recovery as
 *      "restart these?" prompts.
 *
 * Plus a periodic Snapshot frame carrying the gzipped kernel.export()
 * payload, anchored to a seq.
 */

export const PROTOCOL_VERSION = 1;

// ───────────────────────── Kernel events ─────────────────────────

export type Encoding = 'utf8' | 'base64';

export type KernelEvent =
  | { kind: 'fs.write'; path: string; data: string; encoding: Encoding }
  | { kind: 'fs.mkdir'; path: string; recursive: boolean }
  | { kind: 'fs.rm'; path: string; recursive: boolean }
  | { kind: 'fs.rename'; from: string; to: string }
  | { kind: 'fs.symlink'; target: string; link: string }
  | { kind: 'fs.setxattr'; path: string; name: string; value: string }
  | { kind: 'fs.removexattr'; path: string; name: string }
  | { kind: 'process.spawn'; pid: number; argv: string[]; env: Record<string, string>; cwd: string }
  | { kind: 'process.exit'; pid: number; code: number }
  | { kind: 'port.register'; port: number; pid: number; url: string }
  | { kind: 'port.unregister'; port: number }
  | { kind: 'env.set'; key: string; value: string }
  | { kind: 'env.unset'; key: string };

export type StoredEvent = KernelEvent & {
  seq: number;
  at: number; // ms epoch, server-assigned
};

// ───────────────────────── Intent records ─────────────────────────

export type IntentRole =
  | 'dev-server'
  | 'build'
  | 'test'
  | 'shell'
  | 'repl'
  | 'install'
  | 'other';

export type IntentRecord =
  | {
      kind: 'intent.spawn';
      role: IntentRole;
      argv: string[];
      cwd: string;
      env: Record<string, string>;
      at: number;
    }
  | {
      kind: 'intent.port-bind';
      role: IntentRole;
      port: number;
      url: string;
      at: number;
    }
  | {
      kind: 'intent.terminal';
      terminalId: string;
      scrollback: string;
      at: number;
    };

export type StoredIntent = IntentRecord & { seq: number };

// ───────────────────────── Snapshot frame ─────────────────────────

export interface SnapshotMeta {
  /** Sequence the snapshot represents (state after applying events 1..seq). */
  seq: number;
  /**
   * Format of the snapshot blob:
   *   "kernel-export-v1" — bytes are raw JSON from kernel.export() (VFS only).
   *   "kernel-export-v2" — bytes are JSON: { vfs: <export>, processes: [...],
   *                        ports: [...], env: { ... } }. Captures process/port
   *                        state too, so a lazy-reloaded mirror doesn't drop
   *                        them.
   */
  format: 'kernel-export-v1' | 'kernel-export-v2';
  /** Compression of the blob bytes; "gzip" or "none". */
  compression: 'gzip' | 'none';
  /** Length of the decompressed payload in bytes. */
  uncompressedSize: number;
  /** sha256 of the decompressed payload, hex. */
  sha256: string;
  /** ms epoch the client cut the snapshot. */
  at: number;
}

/** Decoded body of a kernel-export-v2 snapshot. */
export interface SnapshotV2Body {
  /** kernel.export() output — same shape as v1's whole payload. */
  vfs: unknown;
  /** Currently-known processes (live or recently exited). */
  processes: Array<{
    pid: number;
    argv: string[];
    env: Record<string, string>;
    cwd: string;
    startedAt: number;
    exitedAt?: number;
    exitCode?: number;
  }>;
  /** Currently-registered ports. */
  ports: Array<{ port: number; pid: number; url: string }>;
  /** Process-scoped env at the time the snapshot was cut. */
  env: Record<string, string>;
}

// ───────────────────────── WS frames ─────────────────────────

/** First frame the client sends after socket open. */
export interface ClientHello {
  kind: 'hello';
  protocolVersion: number;
  sessionId: string;
  /** Last seq the client has durably observed via Ack. */
  lastKnownSeq: number;
  /** Free-form client identification — useful for debugging. */
  clientVersion: string;
}

/** Server's reply to Hello — carries any missed state. */
export interface ServerRecovered {
  kind: 'recovered';
  serverProtocolVersion: number;
  /** Latest snapshot, if any. Bytes are base64-encoded inline for v0; a
   *  later revision will move blobs to dedicated binary frames. */
  snapshot: (SnapshotMeta & { bytesB64: string }) | null;
  /** Events with seq > max(snapshot.seq, hello.lastKnownSeq), in order. */
  eventsSince: StoredEvent[];
  /** All recorded intents — small, ship them all. Server may trim later. */
  intents: StoredIntent[];
  /** Current server seq counter for this session (highest assigned). */
  serverSeq: number;
}

/** Batched event ingest. Client sends without seq; server assigns. */
export interface ClientEventBatch {
  kind: 'events';
  events: KernelEvent[];
  /** Client-side correlation id for the ack. */
  clientBatchId: number;
}

/** Batched intent ingest. */
export interface ClientIntentBatch {
  kind: 'intents';
  intents: IntentRecord[];
  clientBatchId: number;
}

/** Snapshot ingest (inline). Bytes are base64 in the JSON frame. */
export interface ClientSnapshot {
  kind: 'snapshot';
  meta: SnapshotMeta;
  /** Snapshot bytes, base64. Use ClientSnapshotBinaryHeader for large payloads. */
  bytesB64: string;
  clientBatchId: number;
}

/**
 * Snapshot binary-frame header. The client sends this JSON frame, then
 * immediately sends a single WS binary frame whose payload is the raw
 * snapshot bytes (decompressed). The server validates that
 * sha256(bytes) === meta.sha256 and meta.uncompressedSize === bytes.length.
 *
 * This avoids round-tripping multi-MB snapshots through base64-in-JSON,
 * which was a v0 OOM risk on the server (JSON.parse one shot).
 */
export interface ClientSnapshotBinaryHeader {
  kind: 'snapshot-binary';
  meta: SnapshotMeta;
  clientBatchId: number;
}

export interface ClientHeartbeat {
  kind: 'heartbeat';
  at: number;
}

export type ClientFrame =
  | ClientHello
  | ClientEventBatch
  | ClientIntentBatch
  | ClientSnapshot
  | ClientSnapshotBinaryHeader
  | ClientHeartbeat;

/** Server's ack of a client batch. */
export interface ServerAck {
  kind: 'ack';
  clientBatchId: number;
  /** Highest seq assigned by this batch (events/intents). For snapshots:
   *  the seq the snapshot is anchored to (echoed from meta.seq). */
  upToSeq: number;
}

export interface ServerError {
  kind: 'error';
  code:
    | 'protocol_version_mismatch'
    | 'unknown_session'
    | 'session_locked'
    | 'invalid_frame'
    | 'storage_error'
    | 'internal';
  message: string;
  /** Optional batch id this error refers to. */
  clientBatchId?: number;
}

export type ServerFrame = ServerRecovered | ServerAck | ServerError;

// ───────────────────────── Subscribe channel ─────────────────────────
//
// Read-only push channel on /v1/sessions/:id/subscribe — separate from
// the ingest channel. Multiple subscribers per session are allowed.

export interface SubscriberMirrorSummary {
  fileCount: number;
  dirCount: number;
  totalBytes: number;
  processCount: number;
  portCount: number;
  appliedSeq: number;
}

export interface SubscribeHello {
  kind: 'subscribe.hello';
  sessionId: string;
  protocolVersion: number;
  state: SubscriberMirrorSummary;
  serverSeq: number;
}

/** Pushed when a batch of events is appended (and applied to the mirror). */
export interface SubscribePushEvents {
  kind: 'subscribe.events';
  events: StoredEvent[];
}

/** Pushed when a snapshot is committed (bytes deliberately omitted). */
export interface SubscribePushSnapshot {
  kind: 'subscribe.snapshot';
  meta: SnapshotMeta;
}

/** Pushed when intents are appended. */
export interface SubscribePushIntents {
  kind: 'subscribe.intents';
  intents: StoredIntent[];
}

export type SubscribeFrame =
  | SubscribeHello
  | SubscribePushEvents
  | SubscribePushSnapshot
  | SubscribePushIntents;

// ───────────────────────── Type guards ─────────────────────────

export function isClientFrame(x: unknown): x is ClientFrame {
  if (typeof x !== 'object' || x === null) return false;
  const k = (x as { kind?: unknown }).kind;
  return (
    k === 'hello' ||
    k === 'events' ||
    k === 'intents' ||
    k === 'snapshot' ||
    k === 'snapshot-binary' ||
    k === 'heartbeat'
  );
}

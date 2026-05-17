/**
 * Wire protocol — mirrors @dyspel/teleport-server's protocol.ts.
 *
 * Duplicated rather than cross-imported to keep this package free of a
 * runtime dep on the server. Bump PROTOCOL_VERSION in both files in
 * lockstep when the schema changes.
 */

export const PROTOCOL_VERSION = 1;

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

export type StoredEvent = KernelEvent & { seq: number; at: number };

export type IntentRole =
  | 'dev-server' | 'build' | 'test' | 'shell' | 'repl' | 'install' | 'other';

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

export interface SnapshotMeta {
  seq: number;
  /** v1 = vfs-only JSON; v2 adds processes/ports/env. */
  format: 'kernel-export-v1' | 'kernel-export-v2';
  compression: 'gzip' | 'none';
  uncompressedSize: number;
  sha256: string;
  at: number;
}

export interface SnapshotV2Body {
  vfs: unknown;
  processes: Array<{
    pid: number;
    argv: string[];
    env: Record<string, string>;
    cwd: string;
    startedAt: number;
    exitedAt?: number;
    exitCode?: number;
  }>;
  ports: Array<{ port: number; pid: number; url: string }>;
  env: Record<string, string>;
}

export interface ClientHello {
  kind: 'hello';
  protocolVersion: number;
  sessionId: string;
  lastKnownSeq: number;
  clientVersion: string;
}

export interface ServerRecovered {
  kind: 'recovered';
  serverProtocolVersion: number;
  snapshot: (SnapshotMeta & { bytesB64: string }) | null;
  eventsSince: StoredEvent[];
  intents: StoredIntent[];
  serverSeq: number;
}

export interface ClientEventBatch {
  kind: 'events';
  events: KernelEvent[];
  clientBatchId: number;
}

export interface ClientIntentBatch {
  kind: 'intents';
  intents: IntentRecord[];
  clientBatchId: number;
}

export interface ClientSnapshot {
  kind: 'snapshot';
  meta: SnapshotMeta;
  bytesB64: string;
  clientBatchId: number;
}

/** Header for a follow-up binary WS frame carrying the snapshot bytes. */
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

export interface ServerAck {
  kind: 'ack';
  clientBatchId: number;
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
  clientBatchId?: number;
}

export type ServerFrame = ServerRecovered | ServerAck | ServerError;

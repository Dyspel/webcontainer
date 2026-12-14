/**
 * Wire protocol for the @dyspel/webcontainer remote-driver path.
 *
 * Goal: a thin browser client speaks the same WebContainer API surface
 * to a server-resident container over a single WebSocket. Every method
 * call becomes a request frame; the server replies with a result or
 * pushes follow-up event frames (process output, server-ready, etc.).
 *
 * NOT covered by this protocol:
 *   - Replay / event log. That belongs to a separate service — this is RPC.
 *   - Multi-tenant routing. One WS = one container, full stop. Layers
 *     above that (a connection-pool front-door, a session catalog) can
 *     decorate this; the wire stays simple.
 *   - Streaming request bodies. `fs.writeFile` and friends buffer the
 *     full payload in one frame. Real Node http has streaming bodies,
 *     but the in-container `http` module doesn't expose them either, so
 *     the RPC layer doesn't need to.
 */

export const REMOTE_PROTOCOL_VERSION = 2;

// ─── Binary frame envelope ─────────────────────────────────────────
//
// Binary WS frames carry a small JSON header followed by raw bytes:
//
//   [4 bytes BE u32: header length N]
//   [N bytes UTF-8 JSON header]
//   [remaining: payload bytes]
//
// Used for file contents (`fs.writeFile`, `fs.readFile` response),
// stdin chunks (`spawn.stdin`), and `process.output`. Avoids the 33%
// base64 bloat the v1 protocol incurred on every file I/O.
//
// Text WS frames remain plain JSON for all control traffic (events
// without bulk payload, lifecycle, errors).

export function encodeBinaryFrame(header: object, payload: Uint8Array): Uint8Array {
  const headerStr = JSON.stringify(header);
  const headerBytes = new TextEncoder().encode(headerStr);
  const out = new Uint8Array(4 + headerBytes.length + payload.byteLength);
  const view = new DataView(out.buffer);
  view.setUint32(0, headerBytes.length, false);
  out.set(headerBytes, 4);
  out.set(payload, 4 + headerBytes.length);
  return out;
}

export function decodeBinaryFrame(buf: Uint8Array): {
  header: unknown;
  payload: Uint8Array;
} {
  if (buf.byteLength < 4) {
    throw new Error('binary frame: truncated (less than 4-byte length prefix)');
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const headerLen = view.getUint32(0, false);
  const headerEnd = 4 + headerLen;
  if (headerEnd > buf.byteLength) {
    throw new Error(`binary frame: header length ${headerLen} exceeds payload size`);
  }
  const headerStr = new TextDecoder('utf-8').decode(buf.subarray(4, headerEnd));
  const header = JSON.parse(headerStr);
  const payload = buf.subarray(headerEnd);
  return { header, payload };
}

// ─── Frames sent from client → server ───────────────────────────────

export type ClientRequest =
  | { kind: 'mount'; id: number; tree: unknown; mountPoint?: string }
  /**
   * fs.writeFile: payload (bytes) carries the file contents and rides
   * on a binary WS frame. When `text` is true the bytes are UTF-8 and
   * the server writes them as a string (so the host can preserve
   * symlink/text vs. binary semantics — the kernel cares).
   */
  | { kind: 'fs.writeFile'; id: number; path: string; text: boolean }
  | { kind: 'fs.readFile'; id: number; path: string }
  | { kind: 'fs.readdir'; id: number; path: string }
  | { kind: 'fs.mkdir'; id: number; path: string; recursive: boolean }
  | { kind: 'fs.rm'; id: number; path: string; recursive: boolean }
  | { kind: 'fs.rename'; id: number; from: string; to: string }
  | { kind: 'spawn'; id: number; command: string; args: string[]; cwd?: string; env?: Record<string, string> }
  // Process control after spawn — pid is the one the server assigned.
  | { kind: 'spawn.kill'; id: number; pid: number; signal?: number }
  /**
   * spawn.stdin: bytes ride on a binary frame; `text` mirrors the
   * writeFile convention. Note: spawn.stdin is fire-and-forget — no
   * ack — to avoid head-of-line blocking on every keystroke.
   */
  | { kind: 'spawn.stdin'; pid: number; text: boolean }
  | { kind: 'spawn.stdin-end'; pid: number };

// ─── Frames sent from server → client ───────────────────────────────

/** Response keyed to a request `id`. `ok=false` carries an error message. */
export interface ServerResponse {
  kind: 'response';
  id: number;
  ok: boolean;
  /** Result payload, shape depends on the originating request. */
  result?: unknown;
  /** Error message when `ok=false`. */
  error?: string;
}

/**
 * Push frames sent without a corresponding request. Used for events on
 * the container (server-ready, port) and process lifecycle (output,
 * exit). Process events are keyed by `pid`.
 */
export type ServerEvent =
  | {
      kind: 'event.server-ready';
      port: number;
      /** The guest-visible URL (`http://localhost:PORT`). Browser code
       *  shouldn't fetch this directly — the kernel binds the listener
       *  inside the container, not on the host TCP stack. */
      url: string;
      /** The host-side URL the preview transport bound on for this port,
       *  if any. Browsers use THIS as the iframe src. Undefined when
       *  no preview transport is wired (the RPC server is operating
       *  as a pure protocol surface, without host-side network bridging). */
      hostUrl?: string;
    }
  | { kind: 'event.port'; port: number; type: 'open' | 'close'; url: string }
  | { kind: 'event.error'; message: string }
  /**
   * process.output: header rides on a binary WS frame; payload is the
   * UTF-8 stdout/stderr bytes. `text: true` lets the client decode as
   * a string without worrying about partial UTF-8 — the server only
   * sets it when it knows the source was textual.
   */
  | { kind: 'process.output'; pid: number; text: boolean }
  | { kind: 'process.exit'; pid: number; code: number };

export type ServerFrame = ServerResponse | ServerEvent;

// ─── Shared helpers ────────────────────────────────────────────────

/** Minimal type guard for client frames — narrows by `kind`. */
export function isClientRequest(x: unknown): x is ClientRequest {
  if (!x || typeof x !== 'object') return false;
  const k = (x as { kind?: unknown }).kind;
  return typeof k === 'string' && k.length > 0;
}

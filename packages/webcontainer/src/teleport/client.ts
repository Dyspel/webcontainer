/**
 * TeleportClient — connects a WebContainer kernel to a teleport-server.
 *
 * Responsibilities:
 *   - Implement KernelEventSink for the instrumented kernel.
 *   - Maintain a single WebSocket; auto-reconnect with backoff.
 *   - Batch outbound events on a short flush interval.
 *   - Track lastAckedSeq for durable RPO.
 *   - Schedule snapshots (after N events or T ms idle).
 *   - On first `recovered`: mount snapshot + replay events past snapshot
 *     into the *raw* kernel (no re-emission).
 *   - On reconnect `recovered`: only replay events the client hasn't seen.
 */

import type { KernelWasm } from '../kernel-bridge.js';
import type { KernelEventSink } from './sink.js';
import { base64ToUint8, sha256Hex } from './sink.js';
import {
  PROTOCOL_VERSION,
  type ClientFrame,
  type IntentRecord,
  type KernelEvent,
  type ServerFrame,
  type ServerRecovered,
  type SnapshotMeta,
  type StoredEvent,
  type StoredIntent,
} from './protocol.js';

export interface TeleportOptions {
  /** ws:// or wss:// URL of the teleport-server, *without* the path. */
  url: string;
  sessionId: string;
  /** Bearer token; appended as ?token= if set. */
  token?: string;
  /** Free-form client id for debugging. */
  clientVersion?: string;
  /** WebSocket constructor — defaults to globalThis.WebSocket. */
  WebSocket?: typeof WebSocket;
  /** Override the raw kernel used for recovery replay (default: same as wrapped). */
  rawKernel: KernelWasm;
  /** Flush interval for outbound event batches (ms). Default 50. */
  flushIntervalMs?: number;
  /** Cap on the outbound buffer; older events are dropped if exceeded. */
  maxBufferedEvents?: number;
  /** Snapshot every N events past the last snapshot. Default 200. */
  snapshotEveryEvents?: number;
  /** Or after this many ms of write idle (and at least 1 event pending). */
  snapshotIdleMs?: number;
  /** Optional logger; defaults to console.warn for errors only. */
  log?: (level: 'info' | 'warn' | 'error', msg: string, extra?: unknown) => void;
}

export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'recovering'
  | 'live'
  | 'reconnecting'
  | 'closed';

export class TeleportClient implements KernelEventSink {
  private readonly opts: Required<
    Omit<TeleportOptions, 'token' | 'log' | 'clientVersion' | 'WebSocket'>
  > & {
    token?: string;
    log: NonNullable<TeleportOptions['log']>;
    clientVersion: string;
    WebSocket: typeof WebSocket;
  };

  private ws: WebSocket | null = null;
  private state: ConnectionState = 'idle';
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private outboundEvents: KernelEvent[] = [];
  private outboundIntents: IntentRecord[] = [];
  private nextBatchId = 1;
  private inFlightBatches = new Map<number, { kind: 'events' | 'intents' | 'snapshot'; count: number }>();

  /** Server-assigned seq we've durably observed (via ack). */
  private lastAckedSeq = 0;
  /** Highest event seq currently in flight (sent, ack pending). */
  private lastSentEventSeqEstimate = 0;
  /** Set to true after first recovered payload has been applied. */
  private recoveryApplied = false;
  /** Intents from server, exposed to host for the "Resume?" UI. */
  private recoveredIntents: StoredIntent[] = [];

  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private snapshotIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private eventsSinceLastSnapshot = 0;
  /** Promise resolved when the first recovery completes (or rejects on close). */
  private firstRecoveryResolve?: (rec: ServerRecovered) => void;
  private firstRecoveryReject?: (err: Error) => void;
  readonly firstRecovery: Promise<ServerRecovered>;
  /** Bulk-mutation signal: when set, schedule a snapshot ASAP. */
  private bulkPending = false;

  constructor(opts: TeleportOptions) {
    const log = opts.log ?? ((level, msg, extra) => {
      if (level === 'error' || level === 'warn') {
        console[level](`[teleport-client] ${msg}`, extra ?? '');
      }
    });
    this.opts = {
      url: opts.url.replace(/\/$/, ''),
      sessionId: opts.sessionId,
      token: opts.token,
      clientVersion: opts.clientVersion ?? '@dyspel/webcontainer',
      WebSocket: opts.WebSocket ?? (globalThis as { WebSocket: typeof WebSocket }).WebSocket,
      rawKernel: opts.rawKernel,
      flushIntervalMs: opts.flushIntervalMs ?? 50,
      maxBufferedEvents: opts.maxBufferedEvents ?? 10_000,
      snapshotEveryEvents: opts.snapshotEveryEvents ?? 200,
      snapshotIdleMs: opts.snapshotIdleMs ?? 30_000,
      log,
    };
    this.firstRecovery = new Promise((resolve, reject) => {
      this.firstRecoveryResolve = resolve;
      this.firstRecoveryReject = reject;
    });
  }

  // ───── Public lifecycle ─────

  start(): void {
    if (this.state !== 'idle' && this.state !== 'closed') return;
    this.connect();
    if (!this.flushTimer) {
      this.flushTimer = setInterval(() => this.flush(), this.opts.flushIntervalMs);
    }
  }

  async stop(): Promise<void> {
    this.state = 'closed';
    if (this.flushTimer) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.snapshotIdleTimer) {
      clearTimeout(this.snapshotIdleTimer);
      this.snapshotIdleTimer = null;
    }
    this.firstRecoveryReject?.(new Error('client stopped before recovery'));
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try {
        ws.close(1000, 'client stop');
      } catch {
        // ignore
      }
    }
  }

  /** Intents from the most recent recovery — for "Resume which of these?" UI. */
  getRecoveredIntents(): StoredIntent[] {
    return this.recoveredIntents.slice();
  }

  getState(): ConnectionState {
    return this.state;
  }

  // ───── KernelEventSink ─────

  emitEvent(event: KernelEvent): void {
    if (this.state === 'closed') return;
    this.outboundEvents.push(event);
    if (this.outboundEvents.length > this.opts.maxBufferedEvents) {
      // Drop oldest. Crude backpressure for v0; better: pause kernel.
      const drop = this.outboundEvents.length - this.opts.maxBufferedEvents;
      this.outboundEvents.splice(0, drop);
      this.opts.log('warn', `outbound buffer full, dropped ${drop} events`);
    }
    this.eventsSinceLastSnapshot++;
    this.armSnapshotIdle();
  }

  emitIntent(intent: IntentRecord): void {
    if (this.state === 'closed') return;
    this.outboundIntents.push(intent);
  }

  /** Host signal: a bulk operation (mount/npm_install) just ran. */
  notifyBulkMutation(): void {
    this.bulkPending = true;
  }

  /** Force a snapshot now (waits for queued events to ack first). */
  async requestSnapshot(): Promise<void> {
    // First flush any pending events so the snapshot's anchor seq is correct.
    this.flush();
    // Wait briefly for in-flight acks. v0: poll lastAckedSeq up to 2s.
    const deadline = Date.now() + 2000;
    while (this.inFlightBatches.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await this.cutSnapshot();
  }

  /** Current durable seq (last ack from server). */
  getLastAckedSeq(): number {
    return this.lastAckedSeq;
  }

  // ───── Internal: connection ─────

  private connect(): void {
    if (this.state === 'closed') return;
    this.state = this.recoveryApplied ? 'reconnecting' : 'connecting';
    let url = `${this.opts.url}/v1/sessions/${this.opts.sessionId}/stream`;
    if (this.opts.token) {
      url += `?token=${encodeURIComponent(this.opts.token)}`;
    }
    let ws: WebSocket;
    try {
      ws = new this.opts.WebSocket(url);
    } catch (err) {
      this.opts.log('error', 'WebSocket constructor failed', err);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.onopen = () => {
      this.send({
        kind: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.opts.sessionId,
        lastKnownSeq: this.lastAckedSeq,
        clientVersion: this.opts.clientVersion,
      });
      this.state = 'recovering';
    };

    ws.onmessage = (ev) => {
      this.handleMessage(ev.data).catch((err) =>
        this.opts.log('error', 'handleMessage failed', err),
      );
    };

    ws.onerror = (err) => {
      this.opts.log('warn', 'ws error', err);
    };

    ws.onclose = (ev) => {
      this.ws = null;
      if (this.state === 'closed') return;
      this.opts.log('info', `ws closed code=${ev.code} reason=${ev.reason}`);
      // Drop in-flight batch tracking; we'll re-send on reconnect by way
      // of the events that never got acked staying in outbound queue.
      // (For v0, we don't re-queue sent-but-unacked events because the
      //  server's seq is authoritative — if it ack'd a batch we got the
      //  seq, if it didn't we lose those events. A v1 enhancement would
      //  hold a sent-buffer until ack.)
      this.inFlightBatches.clear();
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.state === 'closed') return;
    this.reconnectAttempt++;
    const delay = Math.min(30_000, 100 * 2 ** Math.min(this.reconnectAttempt, 8));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

  // ───── Internal: incoming frames ─────

  private async handleMessage(data: unknown): Promise<void> {
    let text: string;
    if (typeof data === 'string') text = data;
    else if (data instanceof ArrayBuffer) text = new TextDecoder().decode(new Uint8Array(data));
    else if (data && typeof (data as { toString: () => string }).toString === 'function') {
      text = (data as { toString: () => string }).toString();
    } else {
      this.opts.log('warn', 'unknown ws message type');
      return;
    }
    let frame: ServerFrame;
    try {
      frame = JSON.parse(text) as ServerFrame;
    } catch {
      this.opts.log('warn', 'malformed server frame');
      return;
    }

    if (frame.kind === 'recovered') {
      await this.handleRecovered(frame);
      return;
    }
    if (frame.kind === 'ack') {
      this.handleAck(frame.clientBatchId, frame.upToSeq);
      return;
    }
    if (frame.kind === 'error') {
      this.opts.log(
        'error',
        `server error: ${frame.code} ${frame.message}`,
        frame.clientBatchId,
      );
      if (frame.code === 'protocol_version_mismatch' || frame.code === 'unknown_session') {
        this.state = 'closed';
        this.firstRecoveryReject?.(new Error(`${frame.code}: ${frame.message}`));
      }
      return;
    }
  }

  private async handleRecovered(rec: ServerRecovered): Promise<void> {
    this.recoveredIntents = rec.intents;

    // Snapshot: apply only if we don't already have at least this much state.
    if (rec.snapshot && rec.snapshot.seq > this.lastAckedSeq) {
      try {
        const bytes = base64ToUint8(rec.snapshot.bytesB64);
        // Integrity check (v0: skip on hash mismatch with a warning;
        //  later: reject).
        const hash = await sha256Hex(bytes);
        if (hash !== rec.snapshot.sha256) {
          this.opts.log('warn', 'snapshot sha256 mismatch — applying anyway');
        }
        const json = new TextDecoder().decode(bytes);
        this.opts.rawKernel.mount(json);
        this.lastAckedSeq = rec.snapshot.seq;
      } catch (err) {
        this.opts.log('error', 'failed to apply snapshot', err);
      }
    }

    // Events: only those past lastAckedSeq get replayed.
    for (const ev of rec.eventsSince) {
      if (ev.seq <= this.lastAckedSeq) continue;
      try {
        this.applyEventToRawKernel(ev);
      } catch (err) {
        this.opts.log('error', `failed to apply event seq=${ev.seq}`, err);
      }
      this.lastAckedSeq = ev.seq;
    }

    this.state = 'live';
    this.reconnectAttempt = 0;
    if (!this.recoveryApplied) {
      this.recoveryApplied = true;
      this.firstRecoveryResolve?.(rec);
    }
    // Kick a flush in case events were buffered during recovery.
    this.flush();
  }

  private handleAck(batchId: number, upToSeq: number): void {
    const inFlight = this.inFlightBatches.get(batchId);
    if (inFlight) this.inFlightBatches.delete(batchId);
    if (upToSeq > this.lastAckedSeq) this.lastAckedSeq = upToSeq;
  }

  // ───── Internal: replay events into raw kernel ─────

  private applyEventToRawKernel(ev: StoredEvent): void {
    const k = this.opts.rawKernel;
    switch (ev.kind) {
      case 'fs.write':
        if (ev.encoding === 'utf8') k.fs_write_file_str(ev.path, ev.data);
        else k.fs_write_file(ev.path, base64ToUint8(ev.data));
        return;
      case 'fs.mkdir':
        k.fs_mkdir(ev.path, ev.recursive);
        return;
      case 'fs.rm':
        k.fs_rm(ev.path, ev.recursive);
        return;
      case 'fs.rename':
        k.fs_rename(ev.from, ev.to);
        return;
      case 'fs.symlink':
        k.fs_symlink(ev.target, ev.link);
        return;
      case 'fs.setxattr':
      case 'fs.removexattr':
        // Kernel interface in JS bridge doesn't expose these yet; events
        // can still be transported but replay is a no-op.
        return;
      case 'process.spawn':
        // We don't re-run processes on recovery — that's an *intent*
        // decision (the user sees "Resume dev server?"). The spawn event
        // is logged for auditability but not replayed.
        return;
      case 'process.exit':
        return;
      case 'port.register':
      case 'port.unregister':
        // Ports are tied to live processes; nothing to replay until the
        // process is re-spawned by the user.
        return;
      case 'env.set':
      case 'env.unset':
        // Env is process-scoped; no replay against the kernel.
        return;
    }
  }

  // ───── Internal: flushing and snapshots ─────

  private flush(): void {
    if (this.state !== 'live' && this.state !== 'recovering') return;
    if (!this.ws || this.ws.readyState !== 1 /* OPEN */) return;

    if (this.outboundEvents.length > 0) {
      const events = this.outboundEvents.splice(0);
      const clientBatchId = this.nextBatchId++;
      this.inFlightBatches.set(clientBatchId, { kind: 'events', count: events.length });
      this.lastSentEventSeqEstimate += events.length;
      this.send({ kind: 'events', events, clientBatchId });
    }

    if (this.outboundIntents.length > 0) {
      const intents = this.outboundIntents.splice(0);
      const clientBatchId = this.nextBatchId++;
      this.inFlightBatches.set(clientBatchId, { kind: 'intents', count: intents.length });
      this.send({ kind: 'intents', intents, clientBatchId });
    }

    if (
      this.bulkPending ||
      this.eventsSinceLastSnapshot >= this.opts.snapshotEveryEvents
    ) {
      this.bulkPending = false;
      void this.cutSnapshot();
    }
  }

  private armSnapshotIdle(): void {
    if (this.snapshotIdleTimer) clearTimeout(this.snapshotIdleTimer);
    this.snapshotIdleTimer = setTimeout(() => {
      this.snapshotIdleTimer = null;
      if (this.eventsSinceLastSnapshot > 0) void this.cutSnapshot();
    }, this.opts.snapshotIdleMs);
  }

  private snapshotInProgress = false;

  private async cutSnapshot(): Promise<void> {
    if (this.snapshotInProgress) return;
    if (this.state !== 'live') return;
    this.snapshotInProgress = true;
    try {
      // Anchor to the highest seq durably observed.
      const seq = this.lastAckedSeq;
      const exported = this.opts.rawKernel.export();
      const bytes = new TextEncoder().encode(exported);
      const sha = await sha256Hex(bytes);
      const meta: SnapshotMeta = {
        seq,
        format: 'kernel-export-v1',
        compression: 'none',
        uncompressedSize: bytes.length,
        sha256: sha,
        at: Date.now(),
      };
      // Encode bytes to base64 inline (v0 — see protocol comments).
      const { uint8ToBase64 } = await import('./sink.js');
      const bytesB64 = uint8ToBase64(bytes);
      const clientBatchId = this.nextBatchId++;
      this.inFlightBatches.set(clientBatchId, { kind: 'snapshot', count: 0 });
      this.send({ kind: 'snapshot', meta, bytesB64, clientBatchId });
      this.eventsSinceLastSnapshot = 0;
    } catch (err) {
      this.opts.log('error', 'cutSnapshot failed', err);
    } finally {
      this.snapshotInProgress = false;
    }
  }

  private send(frame: ClientFrame): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    try {
      this.ws.send(JSON.stringify(frame));
    } catch (err) {
      this.opts.log('warn', 'ws.send failed', err);
    }
  }
}

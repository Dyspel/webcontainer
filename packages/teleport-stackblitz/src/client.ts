/**
 * StackblitzTeleportClient — one-way bridge from a StackBlitz WebContainer
 * to a @dyspel/teleport-server.
 *
 * Design departures from packages/webcontainer's TeleportClient:
 *
 *   - No raw kernel to replay events into on recovery. StackBlitz already
 *     runs the user's code; we can't "re-mutate" it from outside. Recovery
 *     payloads are exposed to the host via `onRecovered` so the host can
 *     decide what to do (typical: log + ignore; if priming a fresh
 *     container, call `container.mount(recovered.snapshotTree)`).
 *
 *   - Snapshots always use kernel-export-v1 (vfs only). There's no
 *     reliable way to capture StackBlitz process/port/env state.
 *
 *   - Snapshot anchor seq uses lastAckedSeq, same as the kernel client.
 *
 * Lifecycle: `start()` → connects, sends hello, awaits `recovered` →
 * `firstRecovery` resolves. Callers must `await client.firstRecovery`
 * before driving the instrumented container, mirroring the kernel client's
 * invariant.
 */

import {
  PROTOCOL_VERSION,
  type ClientFrame,
  type IntentRecord,
  type KernelEvent,
  type ServerFrame,
  type ServerRecovered,
  type SnapshotMeta,
  type SnapshotV2Body,
  type StoredIntent,
} from './protocol.js';
import { sha256Hex, uint8ToBase64, type KernelEventSink } from './sink.js';
import { exportStackblitzSnapshot, type ExportOptions } from './snapshot.js';
import type { SbWebContainer } from './types.js';

export type ConnectionState =
  | 'idle'
  | 'connecting'
  | 'recovering'
  | 'live'
  | 'reconnecting'
  | 'closed';

export interface StackblitzTeleportOptions {
  /** ws:// or wss:// base URL of teleport-server (no path). */
  url: string;
  sessionId: string;
  /** The instrumented or raw container — used only for snapshots. */
  container: SbWebContainer;
  /** Bearer token; appended as ?token= if set. */
  token?: string;
  /** Free-form client id for debugging. */
  clientVersion?: string;
  /** WebSocket constructor — defaults to globalThis.WebSocket. */
  WebSocket?: typeof WebSocket;
  /** Flush interval for outbound event batches (ms). Default 50. */
  flushIntervalMs?: number;
  /** Cap on the outbound buffer; emit throws once exceeded. Default 10000. */
  maxBufferedEvents?: number;
  /** Snapshot every N events past the last snapshot. Default 200. */
  snapshotEveryEvents?: number;
  /** Or after this many ms of write idle (and at least 1 event pending). */
  snapshotIdleMs?: number;
  /** Max reconnect attempts before giving up. Default 8. */
  maxReconnectAttempts?: number;
  /** Use binary WS frame for snapshots (default true). */
  useBinarySnapshots?: boolean;
  /** Snapshot export options (skip paths, error handler). */
  snapshotOptions?: ExportOptions;
  /** Called once the first `recovered` frame arrives. */
  onRecovered?: (rec: ServerRecovered) => void;
  /** Optional logger; defaults to console.warn for errors only. */
  log?: (level: 'info' | 'warn' | 'error', msg: string, extra?: unknown) => void;
}

export class StackblitzTeleportClient implements KernelEventSink {
  private readonly opts: Required<
    Omit<
      StackblitzTeleportOptions,
      'token' | 'log' | 'clientVersion' | 'WebSocket' | 'onRecovered' | 'snapshotOptions'
    >
  > & {
    token?: string;
    log: NonNullable<StackblitzTeleportOptions['log']>;
    clientVersion: string;
    WebSocket: typeof WebSocket;
    onRecovered?: (rec: ServerRecovered) => void;
    snapshotOptions: ExportOptions;
  };

  private ws: WebSocket | null = null;
  private state: ConnectionState = 'idle';
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private outboundEvents: KernelEvent[] = [];
  private outboundIntents: IntentRecord[] = [];
  private nextBatchId = 1;
  private inFlightBatches = new Map<number, 'events' | 'intents' | 'snapshot'>();

  private lastAckedSeq = 0;
  private recoveryApplied = false;
  private recoveredIntents: StoredIntent[] = [];

  // Client-side mirror of process/port/env state, kept in sync with
  // every emitted event so cutSnapshot can produce a v2 body that
  // includes these dimensions. StackBlitz doesn't surface this state
  // through any read API, and the v1 vfs-only snapshot would lose it
  // on compaction. Pids are synthesized by instrumentStackblitz;
  // port pid is always 0 (StackBlitz doesn't attribute ports).
  private localProcesses = new Map<number, SnapshotV2Body['processes'][number]>();
  private localPorts = new Map<number, SnapshotV2Body['ports'][number]>();
  private localEnv: Record<string, string> = {};

  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private snapshotIdleTimer: ReturnType<typeof setTimeout> | null = null;
  private eventsSinceLastSnapshot = 0;
  private snapshotInProgress = false;
  private bulkPending = false;

  private firstRecoveryResolve?: (rec: ServerRecovered) => void;
  private firstRecoveryReject?: (err: Error) => void;
  readonly firstRecovery: Promise<ServerRecovered>;

  constructor(opts: StackblitzTeleportOptions) {
    const log =
      opts.log ??
      ((level, msg, extra) => {
        if (level === 'error' || level === 'warn') {
          console[level](`[teleport-stackblitz] ${msg}`, extra ?? '');
        }
      });
    this.opts = {
      url: opts.url.replace(/\/$/, ''),
      sessionId: opts.sessionId,
      container: opts.container,
      token: opts.token,
      clientVersion: opts.clientVersion ?? '@dyspel/teleport-stackblitz',
      WebSocket: opts.WebSocket ?? (globalThis as { WebSocket: typeof WebSocket }).WebSocket,
      flushIntervalMs: opts.flushIntervalMs ?? 50,
      maxBufferedEvents: opts.maxBufferedEvents ?? 10_000,
      snapshotEveryEvents: opts.snapshotEveryEvents ?? 200,
      snapshotIdleMs: opts.snapshotIdleMs ?? 30_000,
      maxReconnectAttempts: opts.maxReconnectAttempts ?? 8,
      useBinarySnapshots: opts.useBinarySnapshots ?? true,
      onRecovered: opts.onRecovered,
      snapshotOptions: opts.snapshotOptions ?? {},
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

  getRecoveredIntents(): StoredIntent[] {
    return this.recoveredIntents.slice();
  }

  getState(): ConnectionState {
    return this.state;
  }

  getLastAckedSeq(): number {
    return this.lastAckedSeq;
  }

  // ───── KernelEventSink ─────

  emitEvent(event: KernelEvent): void {
    if (this.state === 'closed') return;
    if (!this.recoveryApplied) {
      throw new Error(
        'StackblitzTeleportClient: emitEvent before firstRecovery resolved. ' +
          'Await `client.firstRecovery` before driving container mutations.',
      );
    }
    if (this.outboundEvents.length >= this.opts.maxBufferedEvents) {
      throw new Error(
        `StackblitzTeleportClient: outbound buffer full ` +
          `(${this.outboundEvents.length}/${this.opts.maxBufferedEvents}). ` +
          'Server is too slow or disconnected.',
      );
    }
    this.outboundEvents.push(event);
    this.applyToLocalState(event);
    this.eventsSinceLastSnapshot++;
    this.armSnapshotIdle();
  }

  private applyToLocalState(ev: KernelEvent): void {
    switch (ev.kind) {
      case 'process.spawn':
        this.localProcesses.set(ev.pid, {
          pid: ev.pid,
          argv: ev.argv,
          env: ev.env,
          cwd: ev.cwd,
          startedAt: Date.now(),
        });
        return;
      case 'process.exit': {
        const p = this.localProcesses.get(ev.pid);
        if (p) {
          p.exitedAt = Date.now();
          p.exitCode = ev.code;
        }
        return;
      }
      case 'port.register':
        this.localPorts.set(ev.port, { port: ev.port, pid: ev.pid, url: ev.url });
        return;
      case 'port.unregister':
        this.localPorts.delete(ev.port);
        return;
      case 'env.set':
        this.localEnv[ev.key] = ev.value;
        return;
      case 'env.unset':
        delete this.localEnv[ev.key];
        return;
      default:
        return;
    }
  }

  emitIntent(intent: IntentRecord): void {
    if (this.state === 'closed') return;
    this.outboundIntents.push(intent);
  }

  /** Host signal: a spawn/mount just ran; trigger snapshot on next flush. */
  notifyBulkMutation(): void {
    this.bulkPending = true;
  }

  /** Force snapshot now; resolves after server acks it. */
  async requestSnapshot(): Promise<void> {
    this.flush();
    const eventDeadline = Date.now() + 2000;
    while (this.inFlightBatches.size > 0 && Date.now() < eventDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const batchId = await this.cutSnapshot();
    if (batchId !== null) await this.waitForBatchAck(batchId, 5000);
  }

  private async waitForBatchAck(batchId: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.inFlightBatches.has(batchId) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  // ───── Internal: connection ─────

  private connect(): void {
    if (this.state === 'closed') return;
    this.state = this.recoveryApplied ? 'reconnecting' : 'connecting';
    let url = `${this.opts.url}/v1/sessions/${this.opts.sessionId}/stream`;
    if (this.opts.token) url += `?token=${encodeURIComponent(this.opts.token)}`;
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
      if (ws.readyState !== 1) return;
      const hello: ClientFrame = {
        kind: 'hello',
        protocolVersion: PROTOCOL_VERSION,
        sessionId: this.opts.sessionId,
        lastKnownSeq: this.lastAckedSeq,
        clientVersion: this.opts.clientVersion,
      };
      try {
        ws.send(JSON.stringify(hello));
      } catch (err) {
        this.opts.log('warn', 'hello send failed', err);
        return;
      }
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
      this.inFlightBatches.clear();
      this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    if (this.state === 'closed') return;
    this.reconnectAttempt++;
    if (this.reconnectAttempt > this.opts.maxReconnectAttempts) {
      this.opts.log('error', `giving up after ${this.reconnectAttempt - 1} attempts`);
      this.state = 'closed';
      this.firstRecoveryReject?.(new Error('reconnect attempts exhausted'));
      return;
    }
    const delay = Math.min(30_000, 100 * 2 ** Math.min(this.reconnectAttempt, 8));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
  }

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
      this.handleRecovered(frame);
      return;
    }
    if (frame.kind === 'ack') {
      this.handleAck(frame.clientBatchId, frame.upToSeq);
      return;
    }
    if (frame.kind === 'error') {
      this.opts.log('error', `server error: ${frame.code} ${frame.message}`, frame.clientBatchId);
      if (frame.code === 'protocol_version_mismatch' || frame.code === 'unknown_session') {
        this.state = 'closed';
        this.firstRecoveryReject?.(new Error(`${frame.code}: ${frame.message}`));
      }
      return;
    }
  }

  private handleRecovered(rec: ServerRecovered): void {
    this.recoveredIntents = rec.intents;
    // Track the highest seq the server already knows about so subsequent
    // local emits don't try to re-send the same range.
    if (rec.snapshot && rec.snapshot.seq > this.lastAckedSeq) {
      this.lastAckedSeq = rec.snapshot.seq;
    }
    for (const ev of rec.eventsSince) {
      if (ev.seq > this.lastAckedSeq) this.lastAckedSeq = ev.seq;
    }
    this.state = 'live';
    this.reconnectAttempt = 0;
    if (!this.recoveryApplied) {
      this.recoveryApplied = true;
      this.firstRecoveryResolve?.(rec);
    }
    try {
      this.opts.onRecovered?.(rec);
    } catch (err) {
      this.opts.log('warn', 'onRecovered handler threw', err);
    }
    this.flush();
  }

  private handleAck(batchId: number, upToSeq: number): void {
    this.inFlightBatches.delete(batchId);
    if (upToSeq > this.lastAckedSeq) this.lastAckedSeq = upToSeq;
  }

  // ───── Flushing + snapshots ─────

  private flush(): void {
    if (this.state !== 'live' && this.state !== 'recovering') return;
    if (!this.ws || this.ws.readyState !== 1) return;

    if (this.outboundEvents.length > 0) {
      const events = this.outboundEvents.splice(0);
      const clientBatchId = this.nextBatchId++;
      this.inFlightBatches.set(clientBatchId, 'events');
      this.send({ kind: 'events', events, clientBatchId });
    }

    if (this.outboundIntents.length > 0) {
      const intents = this.outboundIntents.splice(0);
      const clientBatchId = this.nextBatchId++;
      this.inFlightBatches.set(clientBatchId, 'intents');
      this.send({ kind: 'intents', intents, clientBatchId });
    }

    if (this.bulkPending || this.eventsSinceLastSnapshot >= this.opts.snapshotEveryEvents) {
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

  private async cutSnapshot(): Promise<number | null> {
    if (this.snapshotInProgress) return null;
    if (this.state !== 'live') return null;
    this.snapshotInProgress = true;
    try {
      const seq = this.lastAckedSeq;
      // Walk the FS for the vfs portion.
      const { bytes: vfsBytes } = await exportStackblitzSnapshot(
        this.opts.container,
        this.opts.snapshotOptions,
      );
      const vfs = JSON.parse(new TextDecoder().decode(vfsBytes));
      // Wrap into v2 body so processes/ports/env survive log compaction.
      const body: SnapshotV2Body = {
        vfs,
        processes: [...this.localProcesses.values()],
        ports: [...this.localPorts.values()],
        env: { ...this.localEnv },
      };
      const bytes = new TextEncoder().encode(JSON.stringify(body));
      const sha = await sha256Hex(bytes);
      const meta: SnapshotMeta = {
        seq,
        format: 'kernel-export-v2',
        compression: 'none',
        uncompressedSize: bytes.byteLength,
        sha256: sha,
        at: Date.now(),
      };
      const clientBatchId = this.nextBatchId++;
      this.inFlightBatches.set(clientBatchId, 'snapshot');
      if (this.opts.useBinarySnapshots) {
        this.send({ kind: 'snapshot-binary', meta, clientBatchId });
        if (this.ws && this.ws.readyState === 1) {
          try {
            this.ws.send(bytes);
          } catch (err) {
            this.opts.log('warn', 'binary snapshot send failed', err);
          }
        }
      } else {
        const bytesB64 = uint8ToBase64(bytes);
        this.send({ kind: 'snapshot', meta, bytesB64, clientBatchId });
      }
      this.eventsSinceLastSnapshot = 0;
      return clientBatchId;
    } catch (err) {
      this.opts.log('error', 'cutSnapshot failed', err);
      return null;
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

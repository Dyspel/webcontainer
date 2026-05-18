/**
 * HTTP control endpoints + WebSocket ingest/recovery for teleport-server.
 *
 * Endpoints (HTTP):
 *   POST   /v1/sessions             { id?, label? } -> SessionMeta
 *   GET    /v1/sessions             -> { sessions: SessionMeta[] }
 *   DELETE /v1/sessions/:id         -> { ok: true }
 *
 * WebSocket:
 *   /v1/sessions/:id/stream         bidirectional protocol.ts frames
 *
 * Auth: if env TELEPORT_TOKEN is set, every request (HTTP + WS) must
 *       carry Authorization: Bearer <token>. WS clients may alternatively
 *       use ?token=... since browser WS APIs can't set headers.
 *
 * Concurrency: at most one live WS per session id. A second connection
 * supersedes the first (the older socket is closed with code 4001).
 */

import * as http from 'node:http';
import { URL } from 'node:url';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import * as process from 'node:process';
import { WebSocketServer, WebSocket } from 'ws';
import {
  PROTOCOL_VERSION,
  type ClientFrame,
  type ServerAck,
  type ServerError,
  type ServerRecovered,
  type StoredEvent,
  type StoredIntent,
  type SnapshotMeta,
  type SubscribeFrame,
  isClientFrame,
} from './protocol.js';
import { SessionStore, type SessionMeta } from './storage.js';
import { MirrorVfs } from './mirror.js';
import { createMetrics, type MetricsRegistry } from './metrics.js';
import { DiskMirror } from './disk-mirror.js';

export interface ServerConfig {
  port: number;
  host?: string;
  dataDir: string;
  /** Bearer token required for all requests. If undefined, auth is disabled. */
  authToken?: string;
  /**
   * Optional handler invoked before the built-in HTTP routes. Return
   * true to indicate the request was consumed (i.e. you wrote a
   * response). Falsey return passes the request through to the JSON
   * API. Used by the demo runner to serve a static HTML viewer from
   * the same origin (avoids CORS).
   */
  customHttpHandler?: (
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ) => Promise<boolean> | boolean;
  /**
   * Per-session ingest rate limit. Token bucket: `rateLimitBurst` tokens
   * max, refilled at `rateLimitRefillPerSec` per second. Each event /
   * intent / snapshot frame costs 1 token. Default 500 burst, 100/sec
   * refill — well above realistic UI activity but bounds runaway clients.
   * Set rateLimitBurst to 0 to disable.
   */
  rateLimitBurst?: number;
  rateLimitRefillPerSec?: number;
  /** WS heartbeat interval (ms). Server pings clients and closes if no pong. Default 15000. */
  heartbeatIntervalMs?: number;
  /** Heartbeat grace (ms) — how long to wait for a pong before closing. Default 30000. */
  heartbeatTimeoutMs?: number;
  /**
   * If set, every committed event is also written to this directory on
   * the host filesystem. Lets a real file-watching dev server (Vite,
   * Next, etc.) running on the host serve a live preview of the
   * browser-side WebContainer's state.
   *
   * Caveat: the directory is treated as the event log's downstream — it
   * gets overwritten by every fs.* event. Don't point this at user code
   * you care about. Per-session subdirectories are not v0; the single
   * dir tracks the most recently active session's events.
   */
  diskMirrorDir?: string;
}

export interface RunningServer {
  http: http.Server;
  wss: WebSocketServer;
  store: SessionStore;
  mirrors: MirrorRegistry;
  subscribers: SubscribeRegistry;
  metrics: MetricsRegistry;
  close(): Promise<void>;
}

/**
 * Per-session passive VFS mirror cache. A mirror is built lazily on
 * first access by replaying the latest snapshot + events log from disk,
 * then kept up to date as new events / snapshots arrive over the WS.
 */
export class MirrorRegistry {
  private cache = new Map<string, MirrorVfs>();
  private loading = new Map<string, Promise<MirrorVfs>>();

  constructor(private readonly store: SessionStore) {}

  async get(sessionId: string): Promise<MirrorVfs> {
    const cached = this.cache.get(sessionId);
    if (cached) return cached;
    const inFlight = this.loading.get(sessionId);
    if (inFlight) return inFlight;
    const p = this.load(sessionId);
    this.loading.set(sessionId, p);
    try {
      const m = await p;
      this.cache.set(sessionId, m);
      return m;
    } finally {
      this.loading.delete(sessionId);
    }
  }

  /** Get without loading from disk. Returns null if not yet cached. */
  peek(sessionId: string): MirrorVfs | null {
    return this.cache.get(sessionId) ?? null;
  }

  private async load(sessionId: string): Promise<MirrorVfs> {
    const m = new MirrorVfs();
    const snap = await this.store.readLatestSnapshot(sessionId);
    if (snap) {
      const bytes = Buffer.from(snap.bytesB64, 'base64').toString('utf8');
      m.applySnapshot(snap.meta, bytes);
    }
    const events = await this.store.readEventsSince(
      sessionId,
      snap?.meta.seq ?? 0,
    );
    for (const ev of events) m.applyEvent(ev);
    return m;
  }

  /** Drop a session from cache — call on archive. */
  forget(sessionId: string): void {
    this.cache.delete(sessionId);
    this.loading.delete(sessionId);
  }
}

/**
 * Per-session set of WebSocket subscribers. Each receives every event
 * batch, snapshot, and intent batch as it's committed.
 */
export class SubscribeRegistry {
  private subs = new Map<string, Set<WebSocket>>();

  add(sessionId: string, ws: WebSocket): void {
    let set = this.subs.get(sessionId);
    if (!set) {
      set = new Set();
      this.subs.set(sessionId, set);
    }
    set.add(ws);
  }

  remove(sessionId: string, ws: WebSocket): void {
    const set = this.subs.get(sessionId);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) this.subs.delete(sessionId);
  }

  count(sessionId: string): number {
    return this.subs.get(sessionId)?.size ?? 0;
  }

  /** Send a frame to every subscriber for this session. Best-effort. */
  broadcast(sessionId: string, frame: SubscribeFrame): void {
    const set = this.subs.get(sessionId);
    if (!set || set.size === 0) return;
    const json = JSON.stringify(frame);
    for (const ws of set) {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(json);
        } catch {
          // ignore; close handler will remove
        }
      }
    }
  }

  /** Drop all subscribers for a session (archive / shutdown). */
  forget(sessionId: string): void {
    const set = this.subs.get(sessionId);
    if (!set) return;
    for (const ws of set) {
      try {
        ws.close(1001, 'session archived');
      } catch {
        // ignore
      }
    }
    this.subs.delete(sessionId);
  }

  closeAll(): void {
    for (const set of this.subs.values()) {
      for (const ws of set) {
        try {
          ws.close(1001, 'shutdown');
        } catch {
          // ignore
        }
      }
    }
    this.subs.clear();
  }
}

/** Token bucket for ingest rate limiting. */
class TokenBucket {
  private tokens: number;
  private last: number;
  constructor(private readonly burst: number, private readonly refillPerSec: number) {
    this.tokens = burst;
    this.last = Date.now();
  }
  take(cost: number): boolean {
    if (this.burst === 0) return true;
    const now = Date.now();
    const elapsed = (now - this.last) / 1000;
    this.tokens = Math.min(this.burst, this.tokens + elapsed * this.refillPerSec);
    this.last = now;
    if (this.tokens >= cost) {
      this.tokens -= cost;
      return true;
    }
    return false;
  }
}

/**
 * Acquire an exclusive lock on the data directory by writing
 * <dataDir>/teleport.lock with our PID. A second process attempting to
 * start on the same dir will see the existing lock and refuse (unless
 * the recorded PID is no longer alive, in which case we steal it).
 */
async function acquireDataDirLock(dataDir: string): Promise<() => Promise<void>> {
  await fsp.mkdir(dataDir, { recursive: true });
  const lockPath = path.join(dataDir, 'teleport.lock');
  const myPid = process.pid;
  let existing: string | null = null;
  try {
    existing = await fsp.readFile(lockPath, 'utf8');
  } catch {
    // No prior lock.
  }
  if (existing) {
    const pid = Number(existing.trim());
    if (Number.isFinite(pid) && pid > 0 && isPidAlive(pid)) {
      throw new Error(
        `data dir ${dataDir} is locked by pid ${pid} (running). Refusing to start.`,
      );
    }
    // Stale — overwrite below.
  }
  await fsp.writeFile(lockPath, String(myPid), 'utf8');
  return async () => {
    // Only remove if it still names us.
    try {
      const cur = await fsp.readFile(lockPath, 'utf8');
      if (Number(cur.trim()) === myPid) await fsp.unlink(lockPath);
    } catch {
      // ignore
    }
  };
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function startServer(cfg: ServerConfig): Promise<RunningServer> {
  const releaseLock = await acquireDataDirLock(cfg.dataDir);

  const store = new SessionStore(cfg.dataDir);
  await store.ensureRoot();
  const mirrors = new MirrorRegistry(store);
  const subscribers = new SubscribeRegistry();
  const metrics = createMetrics();
  let diskMirror: DiskMirror | null = null;
  if (cfg.diskMirrorDir) {
    diskMirror = new DiskMirror(cfg.diskMirrorDir);
    await diskMirror.ensureRoot();
  }
  const rateBuckets = new Map<string, TokenBucket>();
  const rlBurst = cfg.rateLimitBurst ?? 500;
  const rlRefill = cfg.rateLimitRefillPerSec ?? 100;
  function bucketFor(sessionId: string): TokenBucket {
    let b = rateBuckets.get(sessionId);
    if (!b) {
      b = new TokenBucket(rlBurst, rlRefill);
      rateBuckets.set(sessionId, b);
    }
    return b;
  }

  const heartbeatMs = cfg.heartbeatIntervalMs ?? 15_000;
  const heartbeatTimeout = cfg.heartbeatTimeoutMs ?? 30_000;
  // Track per-socket last-pong timestamps for the heartbeat sweep.
  const lastPong = new WeakMap<WebSocket, number>();

  const activeSockets = new Map<string, WebSocket>();

  const httpServer = http.createServer((req, res) => {
    (async () => {
      if (cfg.customHttpHandler) {
        try {
          const consumed = await cfg.customHttpHandler(req, res);
          if (consumed) return;
        } catch (err) {
          sendJson(res, 500, { error: 'internal', message: String((err as Error).message) });
          return;
        }
      }
      await handleHttp(req, res, store, mirrors, subscribers, metrics, cfg);
    })().catch((err) => {
      sendJson(res, 500, { error: 'internal', message: String(err?.message ?? err) });
    });
  });

  const wss = new WebSocketServer({ noServer: true });

  httpServer.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const streamM = /^\/v1\/sessions\/([A-Za-z0-9_-]{1,128})\/stream$/.exec(url.pathname);
    const subM = /^\/v1\/sessions\/([A-Za-z0-9_-]{1,128})\/subscribe$/.exec(url.pathname);

    if (!streamM && !subM) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    if (!checkAuthWs(req, url, cfg)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    if (streamM) {
      const sessionId = streamM[1];
      wss.handleUpgrade(req, socket, head, (ws) => {
        trackHeartbeat(ws, lastPong);
        metrics.ingestConnectionsOpenedTotal.inc();
        attachSession(ws, sessionId, store, mirrors, subscribers, activeSockets, bucketFor(sessionId), metrics, diskMirror).catch((err) => {
          sendError(ws, 'internal', String(err?.message ?? err));
          ws.close(1011, 'internal');
        });
      });
      return;
    }

    if (subM) {
      const sessionId = subM[1];
      wss.handleUpgrade(req, socket, head, (ws) => {
        trackHeartbeat(ws, lastPong);
        metrics.subscribeConnectionsOpenedTotal.inc();
        attachSubscriber(ws, sessionId, store, mirrors, subscribers).catch((err) => {
          try {
            ws.close(1011, 'internal');
          } catch {
            // ignore
          }
          console.warn('[teleport-server] attachSubscriber failed:', err);
        });
      });
      return;
    }
  });

  await new Promise<void>((resolve) => {
    httpServer.listen(cfg.port, cfg.host ?? '0.0.0.0', () => resolve());
  });

  // WS heartbeat sweep: ping every interval, close sockets that haven't
  // ponged within the grace window. Catches half-open TCP connections.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    const sweep = (ws: WebSocket): void => {
      const last = lastPong.get(ws) ?? now;
      if (ws.readyState !== WebSocket.OPEN) return;
      if (now - last > heartbeatTimeout) {
        try {
          ws.terminate();
        } catch {
          // ignore
        }
        return;
      }
      try {
        ws.ping();
      } catch {
        // ignore
      }
    };
    for (const ws of activeSockets.values()) sweep(ws);
    for (const set of (subscribers as unknown as { subs: Map<string, Set<WebSocket>> }).subs.values()) {
      for (const ws of set) sweep(ws);
    }
  }, heartbeatMs);

  return {
    http: httpServer,
    wss,
    store,
    mirrors,
    subscribers,
    metrics,
    async close() {
      clearInterval(heartbeat);
      for (const ws of activeSockets.values()) ws.close(1001, 'shutdown');
      activeSockets.clear();
      subscribers.closeAll();
      wss.close();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
      await releaseLock();
    },
  };
}

/** Mark a fresh socket as healthy + wire pong handler. Called by attach*. */
function trackHeartbeat(ws: WebSocket, lastPong: WeakMap<WebSocket, number>): void {
  lastPong.set(ws, Date.now());
  ws.on('pong', () => lastPong.set(ws, Date.now()));
}

// ─────────────────────────── HTTP ───────────────────────────

async function handleHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  store: SessionStore,
  mirrors: MirrorRegistry,
  subscribers: SubscribeRegistry,
  metrics: MetricsRegistry,
  cfg: ServerConfig,
): Promise<void> {
  if (!checkAuthHttp(req, cfg)) {
    sendJson(res, 401, { error: 'unauthorized' });
    return;
  }

  const url = new URL(req.url ?? '/', 'http://localhost');

  if (req.method === 'POST' && url.pathname === '/v1/sessions') {
    const body = await readJsonBody(req);
    const id = typeof body?.id === 'string' ? body.id : newSessionId();
    const label = typeof body?.label === 'string' ? body.label : undefined;
    try {
      const meta = await store.create(id, label);
      sendJson(res, 201, meta);
    } catch (err) {
      sendJson(res, 409, { error: 'conflict', message: String((err as Error).message) });
    }
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/sessions') {
    const sessions = await store.listSessions();
    sendJson(res, 200, { sessions });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/health') {
    sendJson(res, 200, { ok: true, protocolVersion: PROTOCOL_VERSION });
    return;
  }

  if (req.method === 'GET' && url.pathname === '/v1/metrics') {
    // Plain-text Prometheus exposition. Active-connection gauges are
    // refreshed from the registries before rendering so they're current.
    metrics.setActiveIngest(/* approximate: count of activeSockets */
      (Reflect.get(handleHttp, '_lastActive') as number | undefined) ?? metrics.activeIngestConnections());
    res.statusCode = 200;
    res.setHeader('content-type', 'text/plain; version=0.0.4');
    res.end(metrics.render());
    return;
  }

  const del = /^\/v1\/sessions\/([A-Za-z0-9_-]{1,128})$/.exec(url.pathname);
  if (req.method === 'DELETE' && del) {
    try {
      await store.archive(del[1]);
      mirrors.forget(del[1]);
      subscribers.forget(del[1]);
      sendJson(res, 200, { ok: true });
    } catch (err) {
      sendJson(res, 404, { error: 'not_found', message: String((err as Error).message) });
    }
    return;
  }

  // ── Mirror read endpoints ──
  const state = /^\/v1\/sessions\/([A-Za-z0-9_-]{1,128})\/state$/.exec(url.pathname);
  if (req.method === 'GET' && state) {
    try {
      const m = await mirrors.get(state[1]);
      sendJson(res, 200, {
        sessionId: state[1],
        ...m.getState(),
        processes: m.getProcesses(),
        ports: m.getPorts(),
      });
    } catch (err) {
      sendJson(res, 404, { error: 'not_found', message: String((err as Error).message) });
    }
    return;
  }

  const files = /^\/v1\/sessions\/([A-Za-z0-9_-]{1,128})\/files$/.exec(url.pathname);
  if (req.method === 'GET' && files) {
    try {
      const m = await mirrors.get(files[1]);
      const prefix = url.searchParams.get('prefix') ?? '/';
      const limit = Math.min(10_000, Number(url.searchParams.get('limit') ?? 1000));
      const list = m.listFiles(prefix, limit);
      sendJson(res, 200, { sessionId: files[1], prefix, entries: list });
    } catch (err) {
      sendJson(res, 404, { error: 'not_found', message: String((err as Error).message) });
    }
    return;
  }

  const fileOne = /^\/v1\/sessions\/([A-Za-z0-9_-]{1,128})\/file$/.exec(url.pathname);
  if (req.method === 'GET' && fileOne) {
    const p = url.searchParams.get('path');
    if (!p) {
      sendJson(res, 400, { error: 'invalid_request', message: 'path required' });
      return;
    }
    try {
      const m = await mirrors.get(fileOne[1]);
      const bytes = m.readFile(p);
      if (bytes === null) {
        sendJson(res, 404, { error: 'not_found', message: `no file at ${p}` });
        return;
      }
      res.statusCode = 200;
      res.setHeader('content-type', 'application/octet-stream');
      res.setHeader('content-length', String(bytes.byteLength));
      res.end(Buffer.from(bytes));
    } catch (err) {
      sendJson(res, 404, { error: 'not_found', message: String((err as Error).message) });
    }
    return;
  }

  sendJson(res, 404, { error: 'not_found' });
}

// ─────────────────────────── WebSocket session ───────────────────────────

/** Pending snapshot waiting for its binary frame to arrive. */
interface PendingBinarySnapshot {
  meta: import('./protocol.js').SnapshotMeta;
  clientBatchId: number;
  // When the header was received; bail if no binary arrives within a few seconds.
  receivedAt: number;
}

async function attachSession(
  ws: WebSocket,
  sessionId: string,
  store: SessionStore,
  mirrors: MirrorRegistry,
  subscribers: SubscribeRegistry,
  activeSockets: Map<string, WebSocket>,
  bucket: TokenBucket,
  metrics: MetricsRegistry,
  diskMirror: DiskMirror | null,
): Promise<void> {
  // CRITICAL: attach the 'message' listener SYNCHRONOUSLY before any
  // await. The Node `ws` library's EventEmitter doesn't buffer messages
  // fired before listeners are attached — they're silently dropped. The
  // client sends `hello` as the first message immediately on WS open;
  // if we await even briefly before listening, hello disappears and the
  // next frame trips the "hello must precede other frames" guard.

  // Supersede any existing socket synchronously to avoid races.
  const prev = activeSockets.get(sessionId);
  if (prev && prev.readyState === WebSocket.OPEN) {
    prev.close(4001, 'superseded');
    metrics.ingestConnectionsSupersededTotal.inc();
  }
  activeSockets.set(sessionId, ws);
  metrics.setActiveIngest(activeSockets.size);
  ws.addListener('close', () => metrics.setActiveIngest(activeSockets.size));

  let helloSeen = false;
  let sessionConfirmed = false;
  let pendingBinary: PendingBinarySnapshot | null = null;

  ws.on('close', () => {
    if (activeSockets.get(sessionId) === ws) activeSockets.delete(sessionId);
  });

  // Kick off the existence check; the first frame will await its result.
  const existsPromise = store.currentSeq(sessionId).then(
    () => true,
    () => false,
  );

  ws.on('message', async (raw, isBinary) => {
    if (!sessionConfirmed) {
      const ok = await existsPromise;
      if (!ok) {
        sendError(ws, 'unknown_session', `no such session ${sessionId}`);
        ws.close(4004, 'unknown_session');
        return;
      }
      sessionConfirmed = true;
    }
    if (isBinary) {
      if (!pendingBinary) {
        sendError(ws, 'invalid_frame', 'binary frame without snapshot-binary header');
        return;
      }
      const { meta, clientBatchId } = pendingBinary;
      pendingBinary = null;
      try {
        // Type-narrow the raw payload to Buffer (ws library default).
        const buf = Buffer.isBuffer(raw)
          ? raw
          : Buffer.from(raw as ArrayBuffer);
        if (buf.length !== meta.uncompressedSize) {
          throw new Error(
            `binary length ${buf.length} != meta.uncompressedSize ${meta.uncompressedSize}`,
          );
        }
        // Hash check — must match meta.sha256 before we accept the snapshot.
        const hash = createHash('sha256').update(buf).digest('hex');
        if (hash !== meta.sha256) {
          throw new Error(`snapshot sha256 mismatch: meta=${meta.sha256} actual=${hash}`);
        }
        // Hand off to existing writeSnapshot path. We still base64 the bytes
        // for on-disk storage; that's a follow-up (content-addressed blob
        // store) — the win here is avoiding JSON.parse on the wire.
        const bytesB64 = buf.toString('base64');
        await store.writeSnapshot(sessionId, meta, bytesB64);
        metrics.snapshotsTotal.inc();
        metrics.snapshotBytesTotal.inc(meta.uncompressedSize);
        const m = mirrors.peek(sessionId);
        if (m) {
          m.applySnapshot(meta, buf.toString('utf8'));
        }
        if (subscribers.count(sessionId) > 0) {
          subscribers.broadcast(sessionId, { kind: 'subscribe.snapshot', meta });
        }
        sendAck(ws, clientBatchId, meta.seq);
      } catch (err) {
        sendError(ws, 'storage_error', String((err as Error).message), clientBatchId);
      }
      return;
    }
    let frame: unknown;
    try {
      frame = JSON.parse(raw.toString());
    } catch {
      sendError(ws, 'invalid_frame', 'malformed json');
      return;
    }
    if (!isClientFrame(frame)) {
      sendError(ws, 'invalid_frame', 'unknown frame kind');
      return;
    }

    // Intercept snapshot-binary header: stash and wait for the binary frame.
    if (frame.kind === 'snapshot-binary') {
      if (!helloSeen) {
        sendError(ws, 'invalid_frame', 'hello must precede other frames');
        return;
      }
      pendingBinary = {
        meta: frame.meta,
        clientBatchId: frame.clientBatchId,
        receivedAt: Date.now(),
      };
      return;
    }

    try {
      await handleFrame(ws, sessionId, frame, store, mirrors, subscribers, bucket, metrics, diskMirror, () => helloSeen, () => {
        helloSeen = true;
      });
    } catch (err) {
      sendError(ws, 'storage_error', String((err as Error).message), getBatchId(frame));
    }
  });
}

/** Read-only subscriber that receives push frames as events commit. */
async function attachSubscriber(
  ws: WebSocket,
  sessionId: string,
  store: SessionStore,
  mirrors: MirrorRegistry,
  subscribers: SubscribeRegistry,
): Promise<void> {
  // Confirm session exists.
  try {
    await store.currentSeq(sessionId);
  } catch {
    try {
      ws.send(JSON.stringify({ kind: 'error', code: 'unknown_session', message: sessionId }));
    } catch {
      // ignore
    }
    ws.close(4004, 'unknown_session');
    return;
  }

  subscribers.add(sessionId, ws);
  ws.on('close', () => subscribers.remove(sessionId, ws));
  // We deliberately ignore inbound frames; subscribers are read-only.

  // Send the initial hello carrying current mirror state.
  const m = await mirrors.get(sessionId);
  const serverSeq = await store.currentSeq(sessionId);
  const hello: SubscribeFrame = {
    kind: 'subscribe.hello',
    sessionId,
    protocolVersion: PROTOCOL_VERSION,
    state: m.getState(),
    serverSeq,
  };
  try {
    ws.send(JSON.stringify(hello));
  } catch {
    // socket may already be closed
  }
}

async function handleFrame(
  ws: WebSocket,
  sessionId: string,
  frame: ClientFrame,
  store: SessionStore,
  mirrors: MirrorRegistry,
  subscribers: SubscribeRegistry,
  bucket: TokenBucket,
  metrics: MetricsRegistry,
  diskMirror: DiskMirror | null,
  getHello: () => boolean,
  markHello: () => void,
): Promise<void> {
  if (frame.kind === 'hello') {
    if (frame.protocolVersion !== PROTOCOL_VERSION) {
      sendError(
        ws,
        'protocol_version_mismatch',
        `server speaks v${PROTOCOL_VERSION}, client sent v${frame.protocolVersion}`,
      );
      ws.close(4002, 'protocol_version_mismatch');
      return;
    }
    if (frame.sessionId !== sessionId) {
      sendError(ws, 'invalid_frame', 'sessionId mismatch with URL');
      ws.close(4003, 'invalid_frame');
      return;
    }
    markHello();
    const recovered = await buildRecovery(sessionId, frame.lastKnownSeq, store);
    sendJson_ws(ws, recovered);
    return;
  }

  if (!getHello()) {
    sendError(ws, 'invalid_frame', 'hello must precede other frames');
    return;
  }

  if (frame.kind === 'heartbeat') {
    return; // no-op v0; future: liveness tracking
  }

  if (frame.kind === 'events') {
    // Rate limit: 1 token per event.
    if (!bucket.take(frame.events.length)) {
      metrics.eventsRateLimitedTotal.inc(frame.events.length);
      sendError(ws, 'internal', 'rate limit exceeded', frame.clientBatchId);
      return;
    }
    const stored: StoredEvent[] = await store.appendEvents(sessionId, frame.events);
    metrics.eventsIngestedTotal.inc(stored.length);
    // Update the mirror in lockstep — only if it's already cached
    // (don't force-load on every event arrival; lazy-load on first read).
    const m = mirrors.peek(sessionId);
    if (m) for (const ev of stored) m.applyEvent(ev);
    // Fire-and-forget disk mirror; failures are non-fatal (the durable
    // log is still on disk in the session store).
    if (diskMirror) {
      for (const ev of stored) {
        diskMirror.applyEvent(ev).catch((err) => {
          console.warn('[teleport-server] diskMirror.applyEvent failed:', err.message);
        });
      }
    }
    if (subscribers.count(sessionId) > 0 && stored.length > 0) {
      subscribers.broadcast(sessionId, { kind: 'subscribe.events', events: stored });
    }
    const top = stored.length ? stored[stored.length - 1].seq : await store.currentSeq(sessionId);
    sendAck(ws, frame.clientBatchId, top);
    return;
  }

  if (frame.kind === 'intents') {
    if (!bucket.take(frame.intents.length)) {
      metrics.eventsRateLimitedTotal.inc(frame.intents.length);
      sendError(ws, 'internal', 'rate limit exceeded', frame.clientBatchId);
      return;
    }
    const stored: StoredIntent[] = await store.appendIntents(sessionId, frame.intents);
    metrics.intentsIngestedTotal.inc(stored.length);
    if (subscribers.count(sessionId) > 0 && stored.length > 0) {
      subscribers.broadcast(sessionId, { kind: 'subscribe.intents', intents: stored });
    }
    const top = stored.length ? stored[stored.length - 1].seq : await store.currentSeq(sessionId);
    sendAck(ws, frame.clientBatchId, top);
    return;
  }

  if (frame.kind === 'snapshot') {
    if (!bucket.take(1)) {
      metrics.eventsRateLimitedTotal.inc();
      sendError(ws, 'internal', 'rate limit exceeded', frame.clientBatchId);
      return;
    }
    await store.writeSnapshot(sessionId, frame.meta, frame.bytesB64);
    metrics.snapshotsTotal.inc();
    metrics.snapshotBytesTotal.inc(frame.meta.uncompressedSize);
    const m = mirrors.peek(sessionId);
    if (m) {
      const bytes = Buffer.from(frame.bytesB64, 'base64').toString('utf8');
      m.applySnapshot(frame.meta, bytes);
    }
    if (subscribers.count(sessionId) > 0) {
      const metaForPush: SnapshotMeta = frame.meta;
      subscribers.broadcast(sessionId, { kind: 'subscribe.snapshot', meta: metaForPush });
    }
    sendAck(ws, frame.clientBatchId, frame.meta.seq);
    return;
  }
}

async function buildRecovery(
  sessionId: string,
  clientLastKnownSeq: number,
  store: SessionStore,
): Promise<ServerRecovered> {
  const snapshot = await store.readLatestSnapshot(sessionId);
  const since = Math.max(clientLastKnownSeq, snapshot?.meta.seq ?? 0);
  const events = await store.readEventsSince(sessionId, since);
  const intents = await store.readAllIntents(sessionId);
  const serverSeq = await store.currentSeq(sessionId);
  return {
    kind: 'recovered',
    serverProtocolVersion: PROTOCOL_VERSION,
    snapshot: snapshot
      ? { ...snapshot.meta, bytesB64: snapshot.bytesB64 }
      : null,
    eventsSince: events,
    intents,
    serverSeq,
  };
}

// ─────────────────────────── helpers ───────────────────────────

function checkAuthHttp(req: http.IncomingMessage, cfg: ServerConfig): boolean {
  if (!cfg.authToken) return true;
  const h = req.headers.authorization;
  if (typeof h !== 'string') return false;
  return h === `Bearer ${cfg.authToken}`;
}

function checkAuthWs(req: http.IncomingMessage, url: URL, cfg: ServerConfig): boolean {
  if (!cfg.authToken) return true;
  const h = req.headers.authorization;
  if (typeof h === 'string' && h === `Bearer ${cfg.authToken}`) return true;
  const q = url.searchParams.get('token');
  return q === cfg.authToken;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    chunks.push(chunk as Buffer);
    total += (chunk as Buffer).length;
    if (total > 1_000_000) throw new Error('request body too large');
  }
  if (total === 0) return null;
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(body));
}

function sendJson_ws(ws: WebSocket, frame: unknown): void {
  ws.send(JSON.stringify(frame));
}

function sendAck(ws: WebSocket, clientBatchId: number, upToSeq: number): void {
  const ack: ServerAck = { kind: 'ack', clientBatchId, upToSeq };
  sendJson_ws(ws, ack);
}

function sendError(
  ws: WebSocket,
  code: ServerError['code'],
  message: string,
  clientBatchId?: number,
): void {
  const err: ServerError = { kind: 'error', code, message, clientBatchId };
  sendJson_ws(ws, err);
}

function getBatchId(frame: ClientFrame): number | undefined {
  if (frame.kind === 'events' || frame.kind === 'intents' || frame.kind === 'snapshot') {
    return frame.clientBatchId;
  }
  return undefined;
}

function newSessionId(): string {
  // Compact, URL-safe, easy to grep in logs.
  try {
    return randomUUID().replace(/-/g, '');
  } catch {
    return randomBytes(16).toString('hex');
  }
}

// Re-export for callers
export type { SessionMeta };

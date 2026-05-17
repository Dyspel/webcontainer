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
}

export interface RunningServer {
  http: http.Server;
  wss: WebSocketServer;
  store: SessionStore;
  mirrors: MirrorRegistry;
  subscribers: SubscribeRegistry;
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

export async function startServer(cfg: ServerConfig): Promise<RunningServer> {
  const store = new SessionStore(cfg.dataDir);
  await store.ensureRoot();
  const mirrors = new MirrorRegistry(store);
  const subscribers = new SubscribeRegistry();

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
      await handleHttp(req, res, store, mirrors, subscribers, cfg);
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
        attachSession(ws, sessionId, store, mirrors, subscribers, activeSockets).catch((err) => {
          sendError(ws, 'internal', String(err?.message ?? err));
          ws.close(1011, 'internal');
        });
      });
      return;
    }

    if (subM) {
      const sessionId = subM[1];
      wss.handleUpgrade(req, socket, head, (ws) => {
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

  return {
    http: httpServer,
    wss,
    store,
    mirrors,
    subscribers,
    async close() {
      for (const ws of activeSockets.values()) ws.close(1001, 'shutdown');
      activeSockets.clear();
      subscribers.closeAll();
      wss.close();
      await new Promise<void>((resolve, reject) => {
        httpServer.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

// ─────────────────────────── HTTP ───────────────────────────

async function handleHttp(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  store: SessionStore,
  mirrors: MirrorRegistry,
  subscribers: SubscribeRegistry,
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
): Promise<void> {
  // Confirm session exists; if not, fail before we accept any frames.
  try {
    await store.currentSeq(sessionId);
  } catch {
    sendError(ws, 'unknown_session', `no such session ${sessionId}`);
    ws.close(4004, 'unknown_session');
    return;
  }

  // Supersede any existing socket for this session.
  const prev = activeSockets.get(sessionId);
  if (prev && prev.readyState === WebSocket.OPEN) {
    prev.close(4001, 'superseded');
  }
  activeSockets.set(sessionId, ws);

  let helloSeen = false;
  // The most recent snapshot-binary header that hasn't yet received its
  // bytes. Per-connection, since binary frames have no payload key.
  let pendingBinary: PendingBinarySnapshot | null = null;

  ws.on('close', () => {
    if (activeSockets.get(sessionId) === ws) activeSockets.delete(sessionId);
  });

  ws.on('message', async (raw, isBinary) => {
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
      await handleFrame(ws, sessionId, frame, store, mirrors, subscribers, () => helloSeen, () => {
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
    const stored: StoredEvent[] = await store.appendEvents(sessionId, frame.events);
    // Update the mirror in lockstep — only if it's already cached
    // (don't force-load on every event arrival; lazy-load on first read).
    const m = mirrors.peek(sessionId);
    if (m) for (const ev of stored) m.applyEvent(ev);
    if (subscribers.count(sessionId) > 0 && stored.length > 0) {
      subscribers.broadcast(sessionId, { kind: 'subscribe.events', events: stored });
    }
    const top = stored.length ? stored[stored.length - 1].seq : await store.currentSeq(sessionId);
    sendAck(ws, frame.clientBatchId, top);
    return;
  }

  if (frame.kind === 'intents') {
    const stored: StoredIntent[] = await store.appendIntents(sessionId, frame.intents);
    if (subscribers.count(sessionId) > 0 && stored.length > 0) {
      subscribers.broadcast(sessionId, { kind: 'subscribe.intents', intents: stored });
    }
    const top = stored.length ? stored[stored.length - 1].seq : await store.currentSeq(sessionId);
    sendAck(ws, frame.clientBatchId, top);
    return;
  }

  if (frame.kind === 'snapshot') {
    await store.writeSnapshot(sessionId, frame.meta, frame.bytesB64);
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

/**
 * Per-session file-backed storage.
 *
 * Layout under DATA_DIR:
 *
 *   sessions/<id>/
 *     meta.json                       session metadata
 *     events.log                      ndjson, append-only (StoredEvent per line)
 *     intents.log                     ndjson, append-only (StoredIntent per line)
 *     snapshots/<seq>.snapshot.json   { meta: SnapshotMeta, bytesB64 }
 *
 * v0 is single-process, single-writer-per-session (in-memory mutex).
 * Cross-process locking is out of scope.
 */

import { promises as fs } from 'node:fs';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import * as path from 'node:path';
import {
  type KernelEvent,
  type StoredEvent,
  type IntentRecord,
  type StoredIntent,
  type SnapshotMeta,
} from './protocol.js';

export interface SessionMeta {
  id: string;
  createdAt: number;
  lastActiveAt: number;
  /** Free-form label set by the client (e.g. project name). */
  label?: string;
}

interface PerSessionState {
  meta: SessionMeta;
  nextSeq: number;
  /** Serializes all writes for this session. */
  writeChain: Promise<unknown>;
}

export class SessionStore {
  private readonly root: string;
  private readonly cache = new Map<string, PerSessionState>();

  constructor(dataDir: string) {
    this.root = path.resolve(dataDir);
  }

  // ───────── lifecycle ─────────

  async ensureRoot(): Promise<void> {
    await fs.mkdir(path.join(this.root, 'sessions'), { recursive: true });
  }

  private sessionDir(id: string): string {
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) {
      throw new Error(`invalid session id: ${id}`);
    }
    return path.join(this.root, 'sessions', id);
  }

  async create(id: string, label?: string): Promise<SessionMeta> {
    const dir = this.sessionDir(id);
    await fs.mkdir(dir, { recursive: false }).catch((err) => {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error(`session ${id} already exists`);
      }
      throw err;
    });
    await fs.mkdir(path.join(dir, 'snapshots'), { recursive: true });
    const meta: SessionMeta = {
      id,
      createdAt: Date.now(),
      lastActiveAt: Date.now(),
      label,
    };
    await fs.writeFile(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    await fs.writeFile(path.join(dir, 'events.log'), '');
    await fs.writeFile(path.join(dir, 'intents.log'), '');
    this.cache.set(id, { meta, nextSeq: 1, writeChain: Promise.resolve() });
    return meta;
  }

  async listSessions(): Promise<SessionMeta[]> {
    await this.ensureRoot();
    const ids = await fs.readdir(path.join(this.root, 'sessions')).catch(() => []);
    const out: SessionMeta[] = [];
    for (const id of ids) {
      try {
        const raw = await fs.readFile(path.join(this.sessionDir(id), 'meta.json'), 'utf8');
        out.push(JSON.parse(raw) as SessionMeta);
      } catch {
        // skip half-initialized dirs
      }
    }
    return out;
  }

  async archive(id: string): Promise<void> {
    const dir = this.sessionDir(id);
    const dest = path.join(this.root, 'archived', `${id}.${Date.now()}`);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.rename(dir, dest);
    this.cache.delete(id);
  }

  // ───────── per-session loader ─────────

  private async load(id: string): Promise<PerSessionState> {
    const cached = this.cache.get(id);
    if (cached) return cached;

    const dir = this.sessionDir(id);
    const metaRaw = await fs.readFile(path.join(dir, 'meta.json'), 'utf8').catch(() => null);
    if (metaRaw === null) throw new Error(`unknown_session: ${id}`);
    const meta = JSON.parse(metaRaw) as SessionMeta;

    // Derive nextSeq from the max(events.log lastLine.seq, snapshots/<seq>.snapshot.json)
    const eventsLast = await tailLastJson(path.join(dir, 'events.log'));
    const intentsLast = await tailLastJson(path.join(dir, 'intents.log'));
    const snapMax = await maxSnapshotSeq(path.join(dir, 'snapshots'));

    const maxSeq = Math.max(
      eventsLast?.seq ?? 0,
      intentsLast?.seq ?? 0,
      snapMax,
    );

    const state: PerSessionState = {
      meta,
      nextSeq: maxSeq + 1,
      writeChain: Promise.resolve(),
    };
    this.cache.set(id, state);
    return state;
  }

  /** Serialize all writes for a session through its writeChain. */
  private withLock<T>(state: PerSessionState, fn: () => Promise<T>): Promise<T> {
    const next = state.writeChain.then(fn, fn);
    state.writeChain = next.catch(() => {});
    return next;
  }

  // ───────── event ingest ─────────

  async appendEvents(id: string, events: KernelEvent[]): Promise<StoredEvent[]> {
    if (events.length === 0) return [];
    const state = await this.load(id);
    return this.withLock(state, async () => {
      const now = Date.now();
      const out: StoredEvent[] = events.map((e) => {
        const seq = state.nextSeq++;
        return { ...e, seq, at: now };
      });
      const lines = out.map((e) => JSON.stringify(e)).join('\n') + '\n';
      await fs.appendFile(path.join(this.sessionDir(id), 'events.log'), lines);
      await this.touch(state);
      return out;
    });
  }

  async appendIntents(id: string, intents: IntentRecord[]): Promise<StoredIntent[]> {
    if (intents.length === 0) return [];
    const state = await this.load(id);
    return this.withLock(state, async () => {
      const out: StoredIntent[] = intents.map((i) => ({ ...i, seq: state.nextSeq++ }));
      const lines = out.map((i) => JSON.stringify(i)).join('\n') + '\n';
      await fs.appendFile(path.join(this.sessionDir(id), 'intents.log'), lines);
      await this.touch(state);
      return out;
    });
  }

  // ───────── snapshot ingest ─────────

  async writeSnapshot(id: string, meta: SnapshotMeta, bytesB64: string): Promise<void> {
    const state = await this.load(id);
    return this.withLock(state, async () => {
      // Snapshot doesn't consume a seq; it's anchored to meta.seq (which
      // must be <= the highest event seq the client has seen acked).
      if (meta.seq >= state.nextSeq) {
        throw new Error(
          `snapshot seq ${meta.seq} ahead of next event seq ${state.nextSeq}`,
        );
      }
      const dir = path.join(this.sessionDir(id), 'snapshots');
      const tmpPath = path.join(dir, `${meta.seq}.snapshot.json.tmp`);
      const finalPath = path.join(dir, `${meta.seq}.snapshot.json`);
      await fs.writeFile(tmpPath, JSON.stringify({ meta, bytesB64 }));
      await fs.rename(tmpPath, finalPath);
      await this.touch(state);
    });
  }

  // ───────── reads ─────────

  async readLatestSnapshot(
    id: string,
  ): Promise<{ meta: SnapshotMeta; bytesB64: string } | null> {
    const dir = path.join(this.sessionDir(id), 'snapshots');
    const seq = await maxSnapshotSeq(dir);
    if (seq === 0) return null;
    const raw = await fs.readFile(path.join(dir, `${seq}.snapshot.json`), 'utf8');
    return JSON.parse(raw) as { meta: SnapshotMeta; bytesB64: string };
  }

  async readEventsSince(id: string, sinceSeq: number): Promise<StoredEvent[]> {
    await this.load(id);
    const out: StoredEvent[] = [];
    const filePath = path.join(this.sessionDir(id), 'events.log');
    for await (const line of readLines(filePath)) {
      if (!line) continue;
      const ev = JSON.parse(line) as StoredEvent;
      if (ev.seq > sinceSeq) out.push(ev);
    }
    return out;
  }

  async readAllIntents(id: string): Promise<StoredIntent[]> {
    await this.load(id);
    const out: StoredIntent[] = [];
    const filePath = path.join(this.sessionDir(id), 'intents.log');
    for await (const line of readLines(filePath)) {
      if (!line) continue;
      out.push(JSON.parse(line) as StoredIntent);
    }
    return out;
  }

  async currentSeq(id: string): Promise<number> {
    const state = await this.load(id);
    return state.nextSeq - 1;
  }

  // ───────── helpers ─────────

  private async touch(state: PerSessionState): Promise<void> {
    state.meta.lastActiveAt = Date.now();
    await fs
      .writeFile(
        path.join(this.sessionDir(state.meta.id), 'meta.json'),
        JSON.stringify(state.meta, null, 2),
      )
      .catch(() => {
        // best-effort
      });
  }
}

// ───────── module-private helpers ─────────

async function* readLines(filePath: string): AsyncGenerator<string> {
  let stream;
  try {
    stream = createReadStream(filePath, { encoding: 'utf8' });
  } catch {
    return;
  }
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) yield line;
}

async function tailLastJson(filePath: string): Promise<{ seq: number } | null> {
  let last: string | null = null;
  for await (const line of readLines(filePath)) {
    if (line) last = line;
  }
  if (last === null) return null;
  try {
    return JSON.parse(last) as { seq: number };
  } catch {
    return null;
  }
}

async function maxSnapshotSeq(dir: string): Promise<number> {
  const entries = await fs.readdir(dir).catch(() => []);
  let max = 0;
  for (const name of entries) {
    const m = /^(\d+)\.snapshot\.json$/.exec(name);
    if (!m) continue;
    const n = Number(m[1]);
    if (n > max) max = n;
  }
  return max;
}

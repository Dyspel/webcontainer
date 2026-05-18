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
import { createHash } from 'node:crypto';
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
  /**
   * Highest seq that has been durably appended to either log. Persisted
   * atomically alongside meta so load() is O(1) instead of tail-scanning
   * the whole events.log. Optional for backward compat — fall back to
   * tail-scan if absent.
   */
  maxSeq?: number;
  /** Anchor seq of the latest snapshot, if any. */
  snapshotSeq?: number;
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
      maxSeq: 0,
    };
    await writeFileWithFsync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2));
    await writeFileWithFsync(path.join(dir, 'events.log'), '');
    await writeFileWithFsync(path.join(dir, 'intents.log'), '');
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

    // Prefer the atomically-persisted maxSeq; if absent (older sessions /
    // crashed mid-write), fall back to tail-scanning the validated logs.
    let maxSeq = typeof meta.maxSeq === 'number' ? meta.maxSeq : -1;
    if (maxSeq < 0) {
      const eventsLast = await tailLastValidatedSeq(path.join(dir, 'events.log'));
      const intentsLast = await tailLastValidatedSeq(path.join(dir, 'intents.log'));
      const snapMax = await maxSnapshotSeq(path.join(dir, 'snapshots'));
      maxSeq = Math.max(eventsLast, intentsLast, snapMax);
    }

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
      const lines = out.map((e) => formatChecksummedLine(e)).join('');
      await appendWithFsync(path.join(this.sessionDir(id), 'events.log'), lines);
      // Update maxSeq atomically so a crash here doesn't reuse seqs.
      state.meta.maxSeq = state.nextSeq - 1;
      await this.persistMeta(state);
      state.meta.lastActiveAt = Date.now();
      return out;
    });
  }

  async appendIntents(id: string, intents: IntentRecord[]): Promise<StoredIntent[]> {
    if (intents.length === 0) return [];
    const state = await this.load(id);
    return this.withLock(state, async () => {
      const out: StoredIntent[] = intents.map((i) => ({ ...i, seq: state.nextSeq++ }));
      const lines = out.map((i) => formatChecksummedLine(i)).join('');
      await appendWithFsync(path.join(this.sessionDir(id), 'intents.log'), lines);
      state.meta.maxSeq = state.nextSeq - 1;
      await this.persistMeta(state);
      state.meta.lastActiveAt = Date.now();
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
      await writeFileWithFsync(tmpPath, JSON.stringify({ meta, bytesB64 }));
      await fs.rename(tmpPath, finalPath);

      state.meta.snapshotSeq = meta.seq;
      await this.persistMeta(state);

      // Compaction: drop events whose seq <= meta.seq. The log is now
      // superseded for recovery purposes (snapshot replaces them).
      // Older snapshots are also retired to save disk.
      await this.compactEventLog(id, meta.seq).catch((err) => {
        // Compaction failure is non-fatal: events.log just stays larger.
        // We never delete a snapshot we haven't successfully written.
        console.warn('[teleport-server] compaction failed:', err);
      });
      await this.retireOldSnapshots(id, meta.seq).catch(() => {
        // Best-effort.
      });
      state.meta.lastActiveAt = Date.now();
    });
  }

  /**
   * Drop events with seq <= cutoff from events.log + intents.log.
   * Atomic via tmp+rename. Recovery against the latest snapshot only
   * needs events with seq > cutoff.
   */
  private async compactEventLog(id: string, cutoff: number): Promise<void> {
    const dir = this.sessionDir(id);
    for (const name of ['events.log', 'intents.log'] as const) {
      const src = path.join(dir, name);
      const tmp = src + '.compact.tmp';
      const kept: string[] = [];
      for await (const parsed of readChecksummedLines(src)) {
        if (!parsed) continue;
        const seq = (parsed as { seq?: unknown }).seq;
        if (typeof seq === 'number' && seq > cutoff) {
          kept.push(formatChecksummedLine(parsed));
        }
      }
      await writeFileWithFsync(tmp, kept.join(''));
      await fs.rename(tmp, src);
    }
  }

  /** Keep only the latest snapshot file. Older are removed. */
  private async retireOldSnapshots(id: string, latestSeq: number): Promise<void> {
    const dir = path.join(this.sessionDir(id), 'snapshots');
    const entries = await fs.readdir(dir).catch(() => []);
    for (const name of entries) {
      const m = /^(\d+)\.snapshot\.json$/.exec(name);
      if (!m) continue;
      const n = Number(m[1]);
      if (n < latestSeq) {
        await fs.unlink(path.join(dir, name)).catch(() => undefined);
      }
    }
  }

  // ───────── reads ─────────

  async readLatestSnapshot(
    id: string,
  ): Promise<{ meta: SnapshotMeta; bytesB64: string } | null> {
    const dir = path.join(this.sessionDir(id), 'snapshots');
    const seq = await maxSnapshotSeq(dir);
    if (seq < 0) return null;
    const raw = await fs.readFile(path.join(dir, `${seq}.snapshot.json`), 'utf8');
    return JSON.parse(raw) as { meta: SnapshotMeta; bytesB64: string };
  }

  async readEventsSince(id: string, sinceSeq: number): Promise<StoredEvent[]> {
    await this.load(id);
    const out: StoredEvent[] = [];
    const filePath = path.join(this.sessionDir(id), 'events.log');
    for await (const parsed of readChecksummedLines(filePath)) {
      if (!parsed) continue;
      const ev = parsed as StoredEvent;
      if (ev.seq > sinceSeq) out.push(ev);
    }
    return out;
  }

  async readAllIntents(id: string): Promise<StoredIntent[]> {
    await this.load(id);
    const out: StoredIntent[] = [];
    const filePath = path.join(this.sessionDir(id), 'intents.log');
    for await (const parsed of readChecksummedLines(filePath)) {
      if (!parsed) continue;
      out.push(parsed as StoredIntent);
    }
    return out;
  }

  async currentSeq(id: string): Promise<number> {
    const state = await this.load(id);
    return state.nextSeq - 1;
  }

  // ───────── helpers ─────────

  /** Atomically persist meta.json with fsync. */
  private async persistMeta(state: PerSessionState): Promise<void> {
    const dir = this.sessionDir(state.meta.id);
    const tmp = path.join(dir, 'meta.json.tmp');
    const final = path.join(dir, 'meta.json');
    await writeFileWithFsync(tmp, JSON.stringify(state.meta, null, 2));
    await fs.rename(tmp, final);
  }
}

// ───────── module-private helpers ─────────
//
// Log line format: `<sha8>\t<json>\n`
// - sha8: first 8 hex chars of sha256(json)
// - tab separator (single byte, not present in valid JSON outside strings)
// - json: the serialized record
// - LF terminator
//
// Torn writes are detected because the hash won't match the truncated
// payload; readers skip the bad line and continue.

function checksum8(payload: string): string {
  return createHash('sha256').update(payload).digest('hex').slice(0, 8);
}

export function formatChecksummedLine(record: unknown): string {
  const json = JSON.stringify(record);
  return `${checksum8(json)}\t${json}\n`;
}

export function parseChecksummedLine(line: string): unknown | null {
  // Format: 8 hex chars + '\t' + json
  if (line.length < 10 || line[8] !== '\t') return null;
  const sum = line.slice(0, 8);
  const payload = line.slice(9);
  if (checksum8(payload) !== sum) return null;
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

async function* readChecksummedLines(filePath: string): AsyncGenerator<unknown | null> {
  let stream;
  try {
    stream = createReadStream(filePath, { encoding: 'utf8' });
  } catch {
    return;
  }
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line) continue;
    yield parseChecksummedLine(line);
  }
}

/** Find the highest seq across all validated lines in the log. */
async function tailLastValidatedSeq(filePath: string): Promise<number> {
  let max = 0;
  for await (const parsed of readChecksummedLines(filePath)) {
    if (parsed && typeof (parsed as { seq?: unknown }).seq === 'number') {
      const s = (parsed as { seq: number }).seq;
      if (s > max) max = s;
    }
  }
  return max;
}

/** Return the highest seq among on-disk snapshots, or -1 if none. */
async function maxSnapshotSeq(dir: string): Promise<number> {
  const entries = await fs.readdir(dir).catch(() => []);
  let max = -1;
  for (const name of entries) {
    const m = /^(\d+)\.snapshot\.json$/.exec(name);
    if (!m) continue;
    const n = Number(m[1]);
    if (n > max) max = n;
  }
  return max;
}

/** Append `data` to `filePath` and fsync the result before resolving. */
async function appendWithFsync(filePath: string, data: string): Promise<void> {
  const fh = await fs.open(filePath, 'a');
  try {
    await fh.write(data, null, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Write `data` to `filePath` (overwriting), fsync, then close. */
async function writeFileWithFsync(filePath: string, data: string): Promise<void> {
  const fh = await fs.open(filePath, 'w');
  try {
    await fh.writeFile(data, 'utf8');
    await fh.sync();
  } finally {
    await fh.close();
  }
}

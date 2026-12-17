/**
 * Synchronous request/response across a real thread boundary.
 *
 * The problem this exists to solve: a real-thread `fork()` child needs
 * `require()` and `fs.*` to be SYNCHRONOUS (Node's contract), but the only
 * channel to the realm that owns the kernel is `postMessage`, which is
 * asynchronous. That mismatch is why real-fork children have had no fs or
 * require at all (`[wc:phase12] require(...) is not available`).
 *
 * The bridge closes it with the standard technique: a SharedArrayBuffer plus
 * `Atomics.wait`. The CHILD (a worker thread, where blocking is legal — the
 * main thread is not allowed to `Atomics.wait`) writes a request, notifies,
 * and blocks. The PARENT is on a different thread with a live event loop, so
 * it receives the request, does the work, writes the reply back into the
 * buffer and notifies, which wakes the child.
 *
 * Layout of the control SAB (Int32Array):
 *   [0] STATE   — 0 idle, 1 request pending, 2 response ready, 3 error
 *   [1] LENGTH  — byte length of the payload currently in the data buffer
 *   [2] FORMAT  — 0 JSON, 1 binary frame (see below); the reply uses the
 *                 request's format. Older children never write it, so they
 *                 keep getting JSON.
 *
 * Payload travels in a second SharedArrayBuffer so request and reply never
 * contend for the same region. Format 0 is UTF-8 JSON. Format 1 carries
 * Uint8Arrays as raw bytes: JSON in which each Uint8Array is replaced by
 * `{"__wcBin": i}`, then the bytes, laid out as
 *   u32 jsonLength · json · (u32 byteLength · bytes)*
 * so a file read never goes through a JSON number array.
 *
 * Where the platform has growable SharedArrayBuffers the data buffer grows
 * on demand up to {@link SYNC_DATA_MAX_BYTES} (both threads see the growth;
 * a payload such as rolldown's 10.9 MB .wasm does not fit the default
 * window). Anything larger than that is rejected explicitly rather than
 * silently truncated.
 *
 * Requires cross-origin isolation in the browser (COOP+COEP) for
 * SharedArrayBuffer to exist at all — the same prerequisite Phase 6's real
 * threads already carry (see worker/real-worker-browser.ts).
 */

export const SYNC_STATE_IDLE = 0;
export const SYNC_STATE_REQUEST = 1;
export const SYNC_STATE_RESPONSE = 2;
export const SYNC_STATE_ERROR = 3;

const IDX_STATE = 0;
const IDX_LENGTH = 1;
const IDX_FORMAT = 2;

export const SYNC_FORMAT_JSON = 0;
export const SYNC_FORMAT_BINARY = 1;

/** Default payload window: generous for module sources, bounded for safety. */
export const SYNC_DATA_BYTES = 8 * 1024 * 1024;
/** Ceiling a growable data buffer may reach. */
export const SYNC_DATA_MAX_BYTES = 512 * 1024 * 1024;

export interface SyncBridgeBuffers {
  control: SharedArrayBuffer;
  data: SharedArrayBuffer;
}

type GrowableSAB = SharedArrayBuffer & { growable?: boolean; maxByteLength?: number; grow?(n: number): void };

/**
 * Allocate the buffer pair. Returns null when SAB is unavailable. The data
 * buffer is growable up to `maxBytes` where the platform supports it, and a
 * fixed `dataBytes` window otherwise.
 */
export function createSyncBridgeBuffers(
  dataBytes = SYNC_DATA_BYTES,
  maxBytes = SYNC_DATA_MAX_BYTES,
): SyncBridgeBuffers | null {
  const SAB = (globalThis as { SharedArrayBuffer?: typeof SharedArrayBuffer }).SharedArrayBuffer;
  if (typeof SAB !== 'function') return null;
  let data: SharedArrayBuffer | null = null;
  if (maxBytes > dataBytes) {
    try {
      const d = new (SAB as unknown as new (n: number, o: { maxByteLength: number }) => GrowableSAB)(
        dataBytes, { maxByteLength: maxBytes });
      if (d.growable) data = d;
    } catch { /* no growable SAB, or the reservation failed: fixed window */ }
  }
  return { control: new SAB(16), data: data ?? new SAB(dataBytes) };
}

/** Make room for `needed` bytes, growing the buffer if it can. */
function ensureCapacity(data: SharedArrayBuffer, needed: number): void {
  if (needed <= data.byteLength) return;
  const g = data as GrowableSAB;
  if (g.growable && typeof g.grow === 'function' && needed <= (g.maxByteLength ?? 0)) {
    // Grow in 1 MB steps, at least doubling, so a run of growing payloads
    // does not grow on every call.
    const max = g.maxByteLength!;
    const target = Math.max(needed, data.byteLength * 2);
    g.grow(Math.min(max, Math.ceil(target / 1048576) * 1048576));
    return;
  }
  throw new Error(`sync-bridge: payload ${needed}B exceeds the ${data.byteLength}B window`);
}

function encodeJson(data: SharedArrayBuffer, value: unknown): number {
  const bytes = new TextEncoder().encode(JSON.stringify(value ?? null));
  ensureCapacity(data, bytes.length);
  new Uint8Array(data).set(bytes);
  return bytes.length;
}

function encodeBinary(data: SharedArrayBuffer, value: unknown): number {
  const blobs: Uint8Array[] = [];
  const json = new TextEncoder().encode(JSON.stringify(value ?? null, (_k, v) => {
    if (v instanceof Uint8Array) { blobs.push(v); return { __wcBin: blobs.length - 1 }; }
    return v;
  }));
  let total = 4 + json.length;
  for (const b of blobs) total += 4 + b.byteLength;
  ensureCapacity(data, total);
  const u8 = new Uint8Array(data);
  const dv = new DataView(data);
  dv.setUint32(0, json.length, true);
  u8.set(json, 4);
  let off = 4 + json.length;
  for (const b of blobs) {
    dv.setUint32(off, b.byteLength, true);
    u8.set(b, off + 4);
    off += 4 + b.byteLength;
  }
  return total;
}

function encodeInto(data: SharedArrayBuffer, value: unknown, format = SYNC_FORMAT_JSON): number {
  return format === SYNC_FORMAT_BINARY ? encodeBinary(data, value) : encodeJson(data, value);
}

function decodeFrom(data: SharedArrayBuffer, length: number, format = SYNC_FORMAT_JSON): unknown {
  if (length <= 0) return undefined;
  if (format !== SYNC_FORMAT_BINARY) {
    const slice = new Uint8Array(data).slice(0, length);
    return JSON.parse(new TextDecoder().decode(slice));
  }
  const dv = new DataView(data);
  const jsonLen = dv.getUint32(0, true);
  const json = new TextDecoder().decode(new Uint8Array(data).slice(4, 4 + jsonLen));
  const blobs: Uint8Array[] = [];
  let off = 4 + jsonLen;
  while (off < length) {
    const n = dv.getUint32(off, true);
    // slice() copies out of the shared buffer: the next call overwrites it.
    blobs.push(new Uint8Array(data).slice(off + 4, off + 4 + n));
    off += 4 + n;
  }
  return JSON.parse(json, (_k, v) => {
    if (v && typeof v === 'object' && typeof (v as { __wcBin?: unknown }).__wcBin === 'number') {
      return blobs[(v as { __wcBin: number }).__wcBin];
    }
    return v;
  });
}

/** What a failed handler looked like on the parent side. */
export interface SyncRemoteError {
  message: string;
  code?: string;
  /** 'string' when the handler threw a bare string (wasm-bindgen errors do). */
  thrown?: 'string' | 'error';
}

/**
 * CHILD side. Issues one request and BLOCKS until the parent replies.
 *
 * `notify` must deliver a wake-up to the parent thread (typically
 * `parentPort.postMessage(...)`); the parent then calls
 * {@link serveSyncRequest}. Throws if the parent reported an error, or if it
 * did not answer within `timeoutMs` — a hung parent must not wedge the child
 * forever.
 */
export function callSync(
  buffers: SyncBridgeBuffers,
  request: unknown,
  notify: () => void,
  timeoutMs = 30_000,
  format = SYNC_FORMAT_JSON,
): unknown {
  const ctl = new Int32Array(buffers.control);
  const length = encodeInto(buffers.data, request, format);
  if (ctl.length > IDX_FORMAT) Atomics.store(ctl, IDX_FORMAT, format);
  Atomics.store(ctl, IDX_LENGTH, length);
  Atomics.store(ctl, IDX_STATE, SYNC_STATE_REQUEST);
  Atomics.notify(ctl, IDX_STATE);

  notify();

  // Block this thread until the parent flips STATE away from REQUEST.
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = Atomics.load(ctl, IDX_STATE);
    if (state === SYNC_STATE_RESPONSE || state === SYNC_STATE_ERROR) break;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      Atomics.store(ctl, IDX_STATE, SYNC_STATE_IDLE);
      throw new Error(`sync-bridge: parent did not answer within ${timeoutMs}ms`);
    }
    Atomics.wait(ctl, IDX_STATE, SYNC_STATE_REQUEST, Math.min(remaining, 1000));
  }

  const state = Atomics.load(ctl, IDX_STATE);
  const value = decodeFrom(buffers.data, Atomics.load(ctl, IDX_LENGTH), format);
  Atomics.store(ctl, IDX_STATE, SYNC_STATE_IDLE);

  if (state === SYNC_STATE_ERROR) {
    const remote = (value ?? { message: 'unknown error' }) as SyncRemoteError;
    const err = new Error(`sync-bridge: ${remote.message ?? 'unknown error'}`) as Error & { remote?: SyncRemoteError };
    // The parent's error as it was thrown, for callers that must re-throw
    // it unchanged (the kernel proxy: fs shapes errors from their text).
    err.remote = remote;
    throw err;
  }
  return value;
}

/**
 * PARENT side. Reads the pending request, runs `handler`, writes the reply
 * and wakes the child. Safe to call when nothing is pending (returns false).
 *
 * The handler is synchronous by contract: everything it needs (the kernel,
 * the VFS) lives in the parent realm already, so there is nothing to await.
 */
export function serveSyncRequest(
  buffers: SyncBridgeBuffers,
  handler: (request: unknown) => unknown,
): boolean {
  const ctl = new Int32Array(buffers.control);
  if (Atomics.load(ctl, IDX_STATE) !== SYNC_STATE_REQUEST) return false;

  const format = ctl.length > IDX_FORMAT ? Atomics.load(ctl, IDX_FORMAT) : SYNC_FORMAT_JSON;
  let length: number;
  let state: number;
  try {
    const request = decodeFrom(buffers.data, Atomics.load(ctl, IDX_LENGTH), format);
    length = encodeInto(buffers.data, handler(request), format);
    state = SYNC_STATE_RESPONSE;
  } catch (err) {
    let remote: SyncRemoteError;
    if (err instanceof Error) {
      const code = (err as Error & { code?: unknown }).code;
      remote = { message: err.message, thrown: 'error', ...(typeof code === 'string' ? { code } : {}) };
    } else {
      remote = { message: String(err), thrown: 'string' };
    }
    length = encodeInto(buffers.data, remote, format);
    state = SYNC_STATE_ERROR;
  }
  Atomics.store(ctl, IDX_LENGTH, length);
  Atomics.store(ctl, IDX_STATE, state);
  Atomics.notify(ctl, IDX_STATE);
  return true;
}

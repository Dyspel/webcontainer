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
 *
 * Payload travels as UTF-8 JSON in a second, ordinary SharedArrayBuffer so
 * request and reply never contend for the same region. Payloads larger than
 * the data buffer are rejected explicitly rather than silently truncated.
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

/** Default payload window: generous for module sources, bounded for safety. */
export const SYNC_DATA_BYTES = 8 * 1024 * 1024;

export interface SyncBridgeBuffers {
  control: SharedArrayBuffer;
  data: SharedArrayBuffer;
}

/** Allocate the buffer pair. Returns null when SAB is unavailable. */
export function createSyncBridgeBuffers(dataBytes = SYNC_DATA_BYTES): SyncBridgeBuffers | null {
  const SAB = (globalThis as { SharedArrayBuffer?: typeof SharedArrayBuffer }).SharedArrayBuffer;
  if (typeof SAB !== 'function') return null;
  return { control: new SAB(8), data: new SAB(dataBytes) };
}

function encodeInto(data: SharedArrayBuffer, value: unknown): number {
  const bytes = new TextEncoder().encode(JSON.stringify(value ?? null));
  if (bytes.length > data.byteLength) {
    throw new Error(
      `sync-bridge: payload ${bytes.length}B exceeds the ${data.byteLength}B window`
    );
  }
  new Uint8Array(data).set(bytes);
  return bytes.length;
}

function decodeFrom(data: SharedArrayBuffer, length: number): unknown {
  if (length <= 0) return undefined;
  const slice = new Uint8Array(data).slice(0, length);
  return JSON.parse(new TextDecoder().decode(slice));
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
): unknown {
  const ctl = new Int32Array(buffers.control);
  const length = encodeInto(buffers.data, request);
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
  const value = decodeFrom(buffers.data, Atomics.load(ctl, IDX_LENGTH));
  Atomics.store(ctl, IDX_STATE, SYNC_STATE_IDLE);

  if (state === SYNC_STATE_ERROR) {
    const msg = (value as { message?: string } | undefined)?.message ?? 'unknown error';
    throw new Error(`sync-bridge: ${msg}`);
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

  const request = decodeFrom(buffers.data, Atomics.load(ctl, IDX_LENGTH));
  let length: number;
  let state: number;
  try {
    length = encodeInto(buffers.data, handler(request));
    state = SYNC_STATE_RESPONSE;
  } catch (err) {
    length = encodeInto(buffers.data, {
      message: err instanceof Error ? err.message : String(err),
    });
    state = SYNC_STATE_ERROR;
  }
  Atomics.store(ctl, IDX_LENGTH, length);
  Atomics.store(ctl, IDX_STATE, state);
  Atomics.notify(ctl, IDX_STATE);
  return true;
}

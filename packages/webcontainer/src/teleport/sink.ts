import type { KernelEvent, IntentRecord } from './protocol.js';

/** Sink that receives kernel mutation events from the instrumented kernel. */
export interface KernelEventSink {
  /** Best-effort, non-blocking. Sink may buffer or drop. */
  emitEvent(event: KernelEvent): void;
  /** Same delivery semantics as emitEvent. */
  emitIntent(intent: IntentRecord): void;
}

/** No-op sink — used when teleport is disabled. */
export const NULL_SINK: KernelEventSink = {
  emitEvent() {},
  emitIntent() {},
};

/**
 * Encode a Uint8Array to base64. Works in browser and Node.
 *
 * Browsers don't have Buffer; Node Buffer is fast but unavailable in the
 * SW context. Chunked btoa keeps the call stack bounded for large blobs.
 */
export function uint8ToBase64(bytes: Uint8Array): string {
  // Fast path: Node / wherever Buffer exists.
  const B = (globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } }).Buffer;
  if (B) return B.from(bytes).toString('base64');

  // Browser path: chunk to avoid call-stack blowups on large arrays.
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, i + CHUNK);
    binary += String.fromCharCode.apply(null, slice as unknown as number[]);
  }
  return btoa(binary);
}

export function base64ToUint8(b64: string): Uint8Array {
  const B = (globalThis as { Buffer?: { from(s: string, enc: string): Uint8Array } }).Buffer;
  if (B) return B.from(b64, 'base64');
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Compute SHA-256 of a Uint8Array, return hex. Uses WebCrypto. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  // crypto.subtle requires an ArrayBuffer-backed view; we re-wrap to a
  // fresh ArrayBuffer-backed view so TS narrows away SharedArrayBuffer.
  const ab = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(ab).set(bytes);
  const buf = await crypto.subtle.digest('SHA-256', ab);
  const view = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < view.length; i++) {
    out += view[i].toString(16).padStart(2, '0');
  }
  return out;
}

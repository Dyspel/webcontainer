/** What the generated Node stream code imports (scripts/build-node-stream.mjs). */
import { createBufferModule } from './buffer.js';

export { EventEmitter } from './events.js';
export { StringDecoder } from './string-decoder.js';

export const { Buffer } = createBufferModule();
export const Blob = globalThis.Blob;

export function nextTick(fn: (...args: unknown[]) => void, ...args: unknown[]): void {
  queueMicrotask(() => {
    // A listener may call process.exit(), which unwinds by throwing; the
    // runtime has recorded the exit by then.
    try { fn(...args); } catch (e) { if ((e as Error | undefined)?.name !== 'ProcessExitError') throw e; }
  });
}

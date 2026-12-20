/** What the generated Node stream code imports (scripts/build-node-stream.mjs). */
import { createBufferModule } from './buffer.js';
import { queueTick } from '../tick-queue.js';
import { bindToAsyncContext } from './async_hooks.js';

export { EventEmitter } from './events.js';
export { StringDecoder } from './string-decoder.js';

export const { Buffer } = createBufferModule();
export const Blob = globalThis.Blob;

/** process.nextTick: the callback keeps the async context it was queued in. */
export function nextTick(fn: (...args: unknown[]) => void, ...args: unknown[]): void {
  const bound = bindToAsyncContext(fn);
  queueTick(() => bound(...args));
}

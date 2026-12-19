/** What the generated Node stream code imports (scripts/build-node-stream.mjs). */
import { createBufferModule } from './buffer.js';
import { queueTick } from '../tick-queue.js';

export { EventEmitter } from './events.js';
export { StringDecoder } from './string-decoder.js';

export const { Buffer } = createBufferModule();
export const Blob = globalThis.Blob;

export function nextTick(fn: (...args: unknown[]) => void, ...args: unknown[]): void {
  queueTick(() => fn(...args));
}

/**
 * Public surface for the teleport client.
 *
 * Typical usage from inside the webcontainer host:
 *
 *   const rawKernel = await loadKernel();
 *   const teleport = new TeleportClient({
 *     url: 'wss://teleport.example.com',
 *     sessionId: 'abc123',
 *     rawKernel,
 *   });
 *   const wrapped = instrumentKernel(rawKernel, teleport, {
 *     onBulkMutation: () => teleport.notifyBulkMutation(),
 *   });
 *   teleport.start();
 *   await teleport.firstRecovery; // optional: wait for restore
 *   // ... use wrapped as the kernel going forward
 */

export { TeleportClient } from './client.js';
export type { TeleportOptions, ConnectionState } from './client.js';
export { instrumentKernel } from './instrument.js';
export type { InstrumentOptions } from './instrument.js';
export type { KernelEventSink } from './sink.js';
export { NULL_SINK, uint8ToBase64, base64ToUint8, sha256Hex } from './sink.js';
export * from './protocol.js';

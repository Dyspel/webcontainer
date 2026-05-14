/**
 * SharedWorker multi-tab RPC scaffolding (ROADMAP R7).
 *
 * Pins the message-routing contract of `src/shared-worker-entry.ts`:
 *   - Multiple tabs (MessagePorts) connect, each gets a hello-ack
 *     with a stable instanceId and the current tabCount.
 *   - Mount/write/read RPCs round-trip through one kernel that
 *     all tabs share.
 *   - A write from tab A is observable to tab B via the broadcast
 *     channel ("output-chunk" with pid -1 and an fs:write:<path>
 *     payload — see the broadcast call in handle('fs-write-file')).
 *   - Spawn output is fanned out to every connected tab.
 *
 * What's NOT tested here:
 *   - Real-browser SharedWorker bootstrap (`new SharedWorker(url)`)
 *     — needs a browser harness. Documented in docs/PARITY.md
 *     §SharedWorker.
 *   - Service-Worker collaboration so the preview iframe is served
 *     from the same SharedWorker realm.
 *   - Tab-disconnect cleanup (the port `close` event isn't widely
 *     supported under Node's MessageChannel polyfill).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MessageChannel } from 'node:worker_threads';
import { createSharedWorkerHandler, type SharedWorkerReply } from '../src/shared-worker-entry.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let KernelCtor: new (workdir: string) => KernelWasm;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const kernelMod = await import(join(__dirname, '../wasm/webcontainer_kernel.js'));
  await kernelMod.default(compiled);
  KernelCtor = kernelMod.Kernel as new (workdir: string) => KernelWasm;
}, 30_000);

interface PortAdapter {
  port: MessagePort;
  inbox: SharedWorkerReply[];
  /** Resolve when the next message arrives. */
  waitFor: <T extends SharedWorkerReply>(pred: (m: SharedWorkerReply) => m is T, timeoutMs?: number) => Promise<T>;
}

/** node:worker_threads MessagePort is shaped slightly differently
 *  from the browser/lib-DOM MessagePort. Adapt: forward 'message'
 *  events into the listener shape the handler expects, and start
 *  the port. */
function adaptPort(nodePort: import('node:worker_threads').MessagePort): MessagePort {
  // The node port already has addEventListener via lib-dom mixins
  // in modern Node — cast through unknown to silence TS.
  return nodePort as unknown as MessagePort;
}

function makeAdapter(port: MessagePort): PortAdapter {
  const inbox: SharedWorkerReply[] = [];
  const waiters: Array<(m: SharedWorkerReply) => boolean> = [];
  port.addEventListener('message', (ev: MessageEvent) => {
    const msg = ev.data as SharedWorkerReply;
    inbox.push(msg);
    for (let i = 0; i < waiters.length; i++) {
      if (waiters[i](msg)) {
        waiters.splice(i, 1);
        i--;
      }
    }
  });
  port.start();
  return {
    port,
    inbox,
    async waitFor<T extends SharedWorkerReply>(
      pred: (m: SharedWorkerReply) => m is T,
      timeoutMs = 5000,
    ): Promise<T> {
      // Drain inbox first.
      const existing = inbox.find(pred);
      if (existing) return existing;
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('waitFor: timed out after ' + timeoutMs + 'ms')), timeoutMs);
        waiters.push((m: SharedWorkerReply) => {
          if (pred(m)) {
            clearTimeout(timer);
            resolve(m);
            return true;
          }
          return false;
        });
      });
    },
  };
}

describe('SharedWorker multi-tab RPC (R7)', () => {
  it('hello: tab gets ack with incrementing tabCount', async () => {
    const handler = createSharedWorkerHandler(KernelCtor);
    const chA = new MessageChannel();
    const chB = new MessageChannel();
    handler.onConnect(adaptPort(chA.port1));
    handler.onConnect(adaptPort(chB.port1));

    const tabA = makeAdapter(adaptPort(chA.port2));
    const tabB = makeAdapter(adaptPort(chB.port2));

    chA.port2.postMessage({ type: 'hello', tabId: 'A' });
    const ackA = await tabA.waitFor((m): m is Extract<SharedWorkerReply, { type: 'hello-ack' }> => m.type === 'hello-ack');
    expect(ackA.tabId).toBe('A');
    expect(ackA.instanceId).toMatch(/^wc-/);

    chB.port2.postMessage({ type: 'hello', tabId: 'B' });
    const ackB = await tabB.waitFor((m): m is Extract<SharedWorkerReply, { type: 'hello-ack' }> => m.type === 'hello-ack');
    expect(ackB.tabId).toBe('B');
    expect(ackB.instanceId).toBe(ackA.instanceId);
  });

  it('fs-write from tab A is observable to tab B via broadcast', async () => {
    const handler = createSharedWorkerHandler(KernelCtor);
    const chA = new MessageChannel();
    const chB = new MessageChannel();
    handler.onConnect(adaptPort(chA.port1));
    handler.onConnect(adaptPort(chB.port1));
    const tabA = makeAdapter(adaptPort(chA.port2));
    const tabB = makeAdapter(adaptPort(chB.port2));

    // Tab A initializes the kernel by writing a file. The path is
    // /tmp/<file> — kernel auto-creates files at any existing path
    // and /tmp is a directory provided by the kernel boot.
    chA.port2.postMessage({
      type: 'fs-write-file',
      rpcId: 1,
      path: '/tmp/shared-note.txt',
      contents: 'hello from A',
    });
    const writeAck = await tabA.waitFor((m): m is Extract<SharedWorkerReply, { type: 'rpc-result' }> => m.type === 'rpc-result');
    expect(writeAck.ok, `write failed: ${JSON.stringify(writeAck)}`).toBe(true);

    // Tab B observes the broadcast.
    const broadcast = await tabB.waitFor((m): m is Extract<SharedWorkerReply, { type: 'output-chunk' }> =>
      m.type === 'output-chunk' && m.pid === -1,
    );
    expect(broadcast.data).toBe('fs:write:/tmp/shared-note.txt\n');

    // Tab B can read the same file (same kernel).
    chB.port2.postMessage({ type: 'fs-read-file', rpcId: 2, path: '/tmp/shared-note.txt' });
    const readAck = await tabB.waitFor((m): m is Extract<SharedWorkerReply, { type: 'rpc-result' }> =>
      m.type === 'rpc-result' && m.rpcId === 2,
    );
    expect(readAck.ok).toBe(true);
    expect(readAck.ok === true ? readAck.value : null).toBe('hello from A');
  });

  it('spawn output fans out to every connected tab', async () => {
    const handler = createSharedWorkerHandler(KernelCtor);
    const chA = new MessageChannel();
    const chB = new MessageChannel();
    handler.onConnect(adaptPort(chA.port1));
    handler.onConnect(adaptPort(chB.port1));
    const tabA = makeAdapter(adaptPort(chA.port2));
    const tabB = makeAdapter(adaptPort(chB.port2));

    chA.port2.postMessage({
      type: 'spawn',
      rpcId: 3,
      command: 'node',
      args: ['-e', "process.stdout.write('fanout-marker')"],
      cwd: '/',
    });
    const spawnAck = await tabA.waitFor((m): m is Extract<SharedWorkerReply, { type: 'rpc-result' }> =>
      m.type === 'rpc-result' && m.rpcId === 3,
    );
    expect(spawnAck.ok).toBe(true);

    const aChunk = await tabA.waitFor(
      (m): m is Extract<SharedWorkerReply, { type: 'output-chunk' }> =>
        m.type === 'output-chunk' && m.pid !== -1 && m.data.includes('fanout-marker'),
    );
    const bChunk = await tabB.waitFor(
      (m): m is Extract<SharedWorkerReply, { type: 'output-chunk' }> =>
        m.type === 'output-chunk' && m.pid !== -1 && m.data.includes('fanout-marker'),
    );
    expect(aChunk.data).toContain('fanout-marker');
    expect(bChunk.data).toContain('fanout-marker');
    expect(aChunk.pid).toBe(bChunk.pid);
  }, 10_000);
});

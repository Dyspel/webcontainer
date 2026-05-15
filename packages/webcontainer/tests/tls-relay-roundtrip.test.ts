/**
 * End-to-end TLS relay round-trip (R4 hard-prove).
 *
 * Boots `scripts/tls-relay.js` against a local plaintext-mode
 * (-no-tls) target and verifies that:
 *
 *   1. The guest's `tls.connect(opts)` → WebSocket → relay path
 *      reaches a real TCP echo server.
 *   2. Bytes written by the guest land on the echo server's
 *      socket and the echo back lands as 'data' events on the
 *      guest's TLSSocket.
 *
 * The `--no-tls` flag on the relay turns it into a plain
 * TCP-over-WebSocket proxy, which is what we need to test end-to-
 * end without a real cert. Production deploys leave the flag off
 * so the relay does real TLS to the target.
 *
 * Test environment requires the `ws` package + a Node-side net
 * stack — both available under the test runner. Skip when
 * scripts/tls-relay.js isn't present (e.g. truncated checkout).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type Server } from 'node:net';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const RELAY_SCRIPT = resolvePath(__dirname, '../../../scripts/tls-relay.js');
const fixtureAvailable = existsSync(RELAY_SCRIPT)
  && (
    existsSync(resolvePath(__dirname, '../../../node_modules/ws'))
    || existsSync(resolvePath(__dirname, '../node_modules/ws'))
  );

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  // The runtime's tls.connect reads globalThis.WebSocket to reach
  // the relay. Browser/Worker hosts have this natively; Node only
  // got it as default in 22.4 (we're on older Node here, see
  // `node -v`). Inject `ws` from the host as globalThis.WebSocket
  // so the runtime-globals hoist sees something to copy. Real
  // browser deploys don't need this.
  if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'undefined') {
    const ws = await import('ws');
    (globalThis as { WebSocket?: unknown }).WebSocket = (ws as { WebSocket?: unknown }).WebSocket
      ?? (ws as { default?: { WebSocket?: unknown } }).default?.WebSocket
      ?? (ws as { default?: unknown }).default;
  }
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

async function readAll(proc: { exit: Promise<number>; output: ReadableStream<string> }): Promise<string> {
  let out = '';
  const reader = proc.output.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  await proc.exit;
  return out;
}

interface RelayCtx {
  relayProc: ChildProcess;
  echoServer: Server;
  relayPort: number;
  echoPort: number;
}

/** Boot the echo server + relay process. Returns ports + handles
 *  so the test can configure WC_TLS_RELAY_URL and tear everything
 *  down afterwards. */
async function bootRelay(): Promise<RelayCtx> {
  // Echo server: writes incoming bytes back to the same socket.
  const echoServer = createServer((sock) => {
    sock.on('data', (chunk) => sock.write(chunk));
  });
  await new Promise<void>((res) => echoServer.listen(0, '127.0.0.1', () => res()));
  const echoPort = (echoServer.address() as { port: number }).port;

  // Relay: --no-tls so it does plain TCP to the target; --allow
  // includes '127.0.0.1' so the connect frame is accepted.
  // Use a fixed port so the WC_TLS_RELAY_URL is predictable; pick
  // a port unlikely to collide (0 → ephemeral isn't easy because
  // the relay doesn't print its port on startup yet).
  const relayPort = 18000 + Math.floor(Math.random() * 1000);
  const relayProc = spawn('node', [
    RELAY_SCRIPT,
    `--port=${relayPort}`,
    '--allow=127.0.0.1',
    '--no-tls',
  ], {
    // Spawn from packages/webcontainer so the relay's `import 'ws'`
    // resolves via the package's local node_modules. Repo root
    // doesn't have a node_modules; ws lives only here as a dev-dep.
    cwd: resolvePath(__dirname, '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Wait for the relay to print its listening banner.
  await new Promise<void>((res, rej) => {
    const timeout = setTimeout(() => rej(new Error('relay boot timeout')), 5000);
    relayProc.stdout!.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('listening on ws://')) {
        clearTimeout(timeout);
        res();
      }
    });
    relayProc.on('exit', () => {
      clearTimeout(timeout);
      rej(new Error('relay process exited before banner'));
    });
  });

  return { relayProc, echoServer, relayPort, echoPort };
}

async function tearDown(ctx: RelayCtx): Promise<void> {
  ctx.relayProc.kill();
  await new Promise<void>((res) => ctx.echoServer.close(() => res()));
}

describe.skipIf(!fixtureAvailable)('TLS relay end-to-end round-trip (R4)', () => {
  let ctx: RelayCtx;
  beforeAll(async () => {
    ctx = await bootRelay();
  }, 15_000);
  afterAll(async () => {
    if (ctx) await tearDown(ctx);
  });

  it('guest tls.connect → relay → echo server → bytes round-trip', async () => {
    const kernel = new kernelModule.Kernel('tls-rt');
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn(
      'node',
      ['-e', `
        const tls = require('tls');
        const socket = tls.connect({ host: '127.0.0.1', port: ${ctx.echoPort} });
        const received = [];
        socket.on('secureConnect', () => {
          socket.write('PING\\n');
        });
        socket.on('data', (chunk) => {
          received.push(typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk));
          const joined = received.join('');
          if (joined.includes('PING')) {
            process.stdout.write(JSON.stringify({ ok: true, echoed: joined }));
            process.exit(0);
          }
        });
        socket.on('error', (err) => {
          process.stdout.write(JSON.stringify({ ok: false, err: err.message }));
          process.exit(1);
        });
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ ok: false, timedOut: true, received }));
          process.exit(1);
        }, 5000);
      `],
      kernel.workdir,
      { WC_TLS_RELAY_URL: `ws://127.0.0.1:${ctx.relayPort}` },
    );
    const out = await readAll(proc);
    const parsed = JSON.parse(out.trim().split('\n').filter(Boolean).pop() ?? '{}');
    expect(parsed.ok, `got: ${out}`).toBe(true);
    expect(parsed.echoed).toContain('PING');
  }, 15_000);

  it('relay rejects connect to host not in --allow list', async () => {
    const kernel = new kernelModule.Kernel('tls-deny');
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn(
      'node',
      ['-e', `
        const tls = require('tls');
        const socket = tls.connect({ host: 'evil.example', port: 443 });
        socket.on('error', (err) => {
          process.stdout.write(JSON.stringify({ ok: true, errMsg: err.message }));
          process.exit(0);
        });
        socket.on('secureConnect', () => {
          process.stdout.write(JSON.stringify({ ok: false, leaked: true }));
          process.exit(1);
        });
        setTimeout(() => { process.stdout.write(JSON.stringify({ ok: false, timedOut: true })); process.exit(1); }, 5000);
      `],
      kernel.workdir,
      { WC_TLS_RELAY_URL: `ws://127.0.0.1:${ctx.relayPort}` },
    );
    const out = await readAll(proc);
    const parsed = JSON.parse(out.trim().split('\n').filter(Boolean).pop() ?? '{}');
    expect(parsed.ok, `got: ${out}`).toBe(true);
  }, 15_000);
});

// Suppress unused-import warning for these — they're only referenced
// via type position in the function above.
void [readdirSync, statSync];

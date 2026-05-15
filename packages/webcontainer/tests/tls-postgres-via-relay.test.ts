/**
 * Hard-prove: in-container `tls.connect` → relay → REAL PostgreSQL server.
 *
 * The "TLS to external DBs" goal in the parity matrix has a long-
 * standing OPEN status because the proof needed a real database.
 * This test stands one up (or skips when none is reachable):
 *
 *   1. The host runs a Postgres on 127.0.0.1:$PG_PORT (the test setup
 *      below probes for one — we look at $WC_PG_TEST_PORT first, then
 *      try the well-known 55432 we use in the dev setup).
 *   2. Boot scripts/tls-relay.js with --no-tls --allow=127.0.0.1.
 *   3. Spawn a guest node script that:
 *        - tls.connect({host, port}) routes through WC_TLS_RELAY_URL
 *        - sends the PostgreSQL SSLRequest packet (8 bytes; the
 *          well-known protocol-negotiation packet)
 *        - reads 1 byte response
 *        - asserts the response is 'S' or 'N' — either means
 *          a REAL Postgres server replied to our protocol bytes
 *          via the relay.
 *
 * SSLRequest is the canonical "is this a Postgres server" probe;
 * even if the server has SSL disabled, it always replies with 'N'.
 * Anything else proves we talked to something other than Postgres
 * (and the test fails).
 *
 * Skip cleanly if the fixture isn't available (relay script absent,
 * `ws` not installed, no postgres reachable).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { connect as netConnect } from 'node:net';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const RELAY_SCRIPT = resolvePath(__dirname, '../../../scripts/tls-relay.js');
// `ws` may be hoisted to the root node_modules OR live in the package's
// own node_modules (when installed as a dev-dep here directly). Probe both.
const HAS_WS =
  existsSync(resolvePath(__dirname, '../../../node_modules/ws'))
  || existsSync(resolvePath(__dirname, '../node_modules/ws'));
const HAS_RELAY = existsSync(RELAY_SCRIPT);

/** Probe the host for a reachable plain-TCP Postgres. Returns the
 *  port if one accepts TCP and replies to SSLRequest, else null. */
async function probePostgres(): Promise<number | null> {
  const candidates: number[] = [];
  const env = process.env.WC_PG_TEST_PORT;
  if (env) candidates.push(Number(env));
  candidates.push(55432);
  for (const port of candidates) {
    try {
      const got = await new Promise<string | null>((res) => {
        const sock = netConnect({ host: '127.0.0.1', port });
        const t = setTimeout(() => { try { sock.destroy(); } catch { /* */ } res(null); }, 1000);
        sock.on('connect', () => {
          // SSLRequest packet: length=8, code=80877103 (0x04d2162f)
          const buf = Buffer.alloc(8);
          buf.writeUInt32BE(8, 0);
          buf.writeUInt32BE(80877103, 4);
          sock.write(buf);
        });
        sock.on('data', (chunk: Buffer) => {
          clearTimeout(t);
          const ch = String.fromCharCode(chunk[0]);
          try { sock.destroy(); } catch { /* */ }
          res(ch);
        });
        sock.on('error', () => { clearTimeout(t); res(null); });
      });
      if (got === 'S' || got === 'N') return port;
    } catch { /* try next */ }
  }
  return null;
}

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };
let pgPort: number | null = null;

beforeAll(async () => {
  if (!HAS_WS || !HAS_RELAY) return;
  pgPort = await probePostgres();
  if (!pgPort) return;
  if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'undefined') {
    const ws = await import('ws');
    (globalThis as { WebSocket?: unknown }).WebSocket =
      (ws as { WebSocket?: unknown }).WebSocket
      ?? (ws as { default?: { WebSocket?: unknown } }).default?.WebSocket
      ?? (ws as { default?: unknown }).default;
  }
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 20_000);

interface RelayCtx { proc: ChildProcess; port: number }
let ctx: RelayCtx | null = null;

async function bootRelay(): Promise<RelayCtx> {
  const port = 18900 + Math.floor(Math.random() * 100);
  const proc = spawn('node', [
    RELAY_SCRIPT,
    `--port=${port}`,
    '--allow=127.0.0.1',
    '--no-tls',
  ], {
    cwd: resolvePath(__dirname, '..'),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error('relay boot timeout')), 5000);
    proc.stdout!.on('data', (chunk: Buffer) => {
      if (chunk.toString().includes('listening on ws://')) { clearTimeout(t); res(); }
    });
    proc.on('exit', () => { clearTimeout(t); rej(new Error('relay exited before banner')); });
  });
  return { proc, port };
}

afterAll(async () => {
  if (ctx) try { ctx.proc.kill(); } catch { /* */ }
});

const RUN = HAS_WS && HAS_RELAY;

describe.skipIf(!RUN)('PostgreSQL via in-container tls.connect → relay (real DB protocol round-trip)', () => {
  it('SSLRequest → "S" or "N" reply from a real Postgres server', async () => {
    if (!pgPort) {
      // No Postgres reachable on the host — surface a clear skip that
      // explains how to provide one (so devs running the suite locally
      // get an actionable hint instead of a silent pass).
      console.warn(
        '[skip] no Postgres reachable on 127.0.0.1:55432 (or $WC_PG_TEST_PORT). '
        + 'Start one to run this proof: docker run -d -p 55432:5432 -e POSTGRES_PASSWORD=secret postgres:16-alpine',
      );
      return;
    }
    ctx = await bootRelay();
    const kernel = new kernelModule.Kernel('pg-rt');
    const manager = new WorkerManager(kernel);

    /* Guest-side script: tls.connect → routes through WC_TLS_RELAY_URL
     * → relay forwards to 127.0.0.1:pgPort → real Postgres. We send
     * the 8-byte SSLRequest packet and wait for a 1-byte response. */
    const proc = manager.spawn('node', ['-e', `
      const tls = require('tls');
      const sock = tls.connect({ host: '127.0.0.1', port: ${pgPort} });
      let got = '';
      sock.on('secureConnect', () => {
        // SSLRequest: length=8 bytes, then code=80877103 (0x04d2162f).
        const Buffer = require('buffer').Buffer;
        const buf = Buffer.alloc(8);
        buf.writeUInt32BE(8, 0);
        buf.writeUInt32BE(80877103, 4);
        sock.write(buf);
      });
      sock.on('data', (chunk) => {
        const bytes = typeof chunk === 'string'
          ? new TextEncoder().encode(chunk)
          : chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk.buffer || chunk);
        for (const b of bytes) got += String.fromCharCode(b);
        if (got.length >= 1) {
          process.stdout.write(JSON.stringify({ ok: true, reply: got[0] }));
          process.exit(0);
        }
      });
      sock.on('error', (err) => {
        process.stdout.write(JSON.stringify({ ok: false, err: err.message }));
        process.exit(1);
      });
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ ok: false, timedOut: true, got }));
        process.exit(1);
      }, 8000);
    `], kernel.workdir, { WC_TLS_RELAY_URL: `ws://127.0.0.1:${ctx.port}` });

    let out = '';
    const reader = proc.output.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) out += value;
    }
    await proc.exit;

    const last = out.trim().split('\n').filter(Boolean).pop() ?? '{}';
    const parsed = JSON.parse(last) as { ok?: boolean; reply?: string; err?: string; timedOut?: boolean };
    expect(parsed.ok, `pg via relay (full output): ${out}`).toBe(true);
    expect(parsed.reply, `expected "S" or "N" from postgres SSLRequest, got ${JSON.stringify(parsed)}`).toMatch(/^[SN]$/);
  }, 25_000);
});

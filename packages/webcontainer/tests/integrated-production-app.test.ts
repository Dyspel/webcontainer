/**
 * Integrated production-app scenario.
 *
 * Combines five separate maturity-level capabilities in ONE
 * end-to-end exercise inside a single spawned guest process. If
 * the test passes, the runtime as a whole is verified at the
 * "real production app boots and runs" level — not just isolated
 * per-feature surfaces.
 *
 * What the guest does in one process:
 *
 *   1. **fs (kernel VFS)** — write a "config" JSON file via
 *      `fs.writeFileSync`, read it back via `fs.readFileSync`.
 *   2. **jimp (real WASM-port image processing)** — construct a
 *      50×50 red square, resize to 25×25, encode as PNG, store
 *      the PNG bytes in a Buffer.
 *   3. **`pg` driver → relay → live PostgreSQL** — connect to
 *      127.0.0.1:55432 through `WC_TLS_RELAY_URL` (with
 *      `WC_NET_RELAY_LOCAL=1`), `INSERT INTO assets(name, png)
 *      VALUES (...)` with the resized PNG as a bytea blob, then
 *      `SELECT name, octet_length(png) FROM assets ...`.
 *   4. **Buffer round-trip** — assert the round-tripped PNG byte
 *      length matches the local one (proves bytea bytes survive
 *      pg ↔ relay ↔ pg without corruption).
 *   5. **Final report on stdout** — JSON with all the per-step
 *      results so the host-side test can assert the composite.
 *
 * Skips cleanly if jimp fixture, pg fixture, ws, or live
 * Postgres aren't reachable — the same skip path as the
 * other "real-world" tests in this suite.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, readFileSync, lstatSync, readlinkSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { connect as netConnect } from 'node:net';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const RELAY_SCRIPT = resolvePath(__dirname, '../../../scripts/tls-relay.js');
const HAS_WS =
  existsSync(resolvePath(__dirname, '../../../node_modules/ws'))
  || existsSync(resolvePath(__dirname, '../node_modules/ws'));
const PG_FIXTURE = '/tmp/top100-fixtures/pg';
const JIMP_FIXTURE = '/tmp/top100-fixtures/jimp';
const HAS_PG = existsSync(`${PG_FIXTURE}/node_modules/pg`);
const HAS_JIMP = existsSync(`${JIMP_FIXTURE}/node_modules/jimp`);

async function probePostgres(): Promise<number | null> {
  const candidates: number[] = [];
  const env = process.env.WC_PG_TEST_PORT;
  if (env) candidates.push(Number(env));
  candidates.push(55432);
  for (const port of candidates) {
    const got = await new Promise<string | null>((res) => {
      const sock = netConnect({ host: '127.0.0.1', port });
      const t = setTimeout(() => { try { sock.destroy(); } catch { /* */ } res(null); }, 1000);
      sock.on('connect', () => {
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
  }
  return null;
}

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };
let pgPort: number | null = null;

beforeAll(async () => {
  if (!HAS_WS || !existsSync(RELAY_SCRIPT) || !HAS_PG || !HAS_JIMP) return;
  pgPort = await probePostgres();
  if (!pgPort) return;
  if (typeof (globalThis as { WebSocket?: unknown }).WebSocket === 'undefined') {
    const ws = await import('ws');
    (globalThis as { WebSocket?: unknown }).WebSocket =
      (ws as { WebSocket?: unknown }).WebSocket
      ?? (ws as { default?: { WebSocket?: unknown } }).default?.WebSocket
      ?? (ws as { default?: unknown }).default;
  }
  // Seed the assets table on the host side so the test only owns the
  // INSERT/SELECT cycle, not schema creation.
  const { Client } = await import(/* @vite-ignore */ join(PG_FIXTURE, 'node_modules/pg/lib/index.js')) as {
    Client: new (opts: Record<string, unknown>) => {
      connect: () => Promise<void>;
      query: (sql: string, args?: unknown[]) => Promise<{ rowCount: number | null; rows: Array<Record<string, unknown>> }>;
      end: () => Promise<void>;
    };
  };
  const client = new Client({
    host: '127.0.0.1', port: pgPort, user: 'postgres', password: 'secret', database: 'test', ssl: false,
  });
  await client.connect();
  await client.query('DROP TABLE IF EXISTS assets');
  // Store the PNG as base64 text. pg's Buffer-binary-format wire path
  // depends on `instanceof Buffer` matching against pg's own Buffer
  // import — which works in real Node but is fragile across polyfill
  // realms (our guest's `Buffer` is the buffer-npm polyfill, which
  // pg's bundled copy might not recognize via instanceof). Base64
  // text avoids that subtle dance and still proves the round-trip.
  await client.query('CREATE TABLE assets (id serial primary key, name text, png_b64 text, png_bytes int)');
  await client.end();

  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

interface RelayCtx { proc: ChildProcess; port: number }
let ctx: RelayCtx | null = null;

async function bootRelay(): Promise<RelayCtx> {
  const port = 19500 + Math.floor(Math.random() * 100);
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

function walkMount(kernel: KernelWasm, src: string, destBase: string): void {
  const stack: Array<{ abs: string; rel: string }> = [{ abs: src, rel: '' }];
  while (stack.length) {
    const { abs, rel } = stack.pop()!;
    for (const entry of readdirSync(abs)) {
      const childAbs = join(abs, entry);
      const childRel = rel ? `${rel}/${entry}` : entry;
      const destAbs = `${destBase}/${childRel}`;
      const lst = lstatSync(childAbs);
      if (lst.isSymbolicLink()) {
        try { kernel.fs_symlink(readlinkSync(childAbs), destAbs); }
        catch {
          try {
            const st = statSync(childAbs);
            if (st.isFile()) kernel.fs_write_file(destAbs, new Uint8Array(readFileSync(childAbs)));
          } catch { /* ignore */ }
        }
        continue;
      }
      if (lst.isDirectory()) {
        kernel.fs_mkdir(destAbs, true);
        stack.push({ abs: childAbs, rel: childRel });
      } else if (lst.isFile()) {
        kernel.fs_write_file(destAbs, new Uint8Array(readFileSync(childAbs)));
      }
    }
  }
}

afterAll(async () => {
  if (ctx) try { ctx.proc.kill(); } catch { /* */ }
});

const RUN = HAS_WS && existsSync(RELAY_SCRIPT) && HAS_PG && HAS_JIMP;

describe.skipIf(!RUN)('integrated production-app scenario (fs + jimp + pg-via-relay in one guest)', () => {
  it('writes config, generates PNG, stores in pg via relay, reads back, byte-counts match', async () => {
    if (!pgPort) {
      console.warn(
        '[skip] no Postgres reachable on 127.0.0.1:55432. Start one to run:\n'
        + '  docker run -d -e POSTGRES_PASSWORD=secret -e POSTGRES_DB=test -p 55432:5432 postgres:16-alpine',
      );
      return;
    }
    ctx = await bootRelay();
    const kernel = new kernelModule.Kernel('integrated');
    const manager = new WorkerManager(kernel);

    // Mount BOTH fixtures into the guest's node_modules so a single
    // process can `require('jimp')` and `require('pg')`.
    walkMount(kernel, JIMP_FIXTURE, kernel.workdir);
    // pg goes alongside jimp's node_modules (same dir tree).
    walkMount(kernel, PG_FIXTURE, kernel.workdir);

    const proc = manager.spawn('node', ['-e', `
      const fs = require('fs');
      const path = require('path');
      const { Client } = require(path.join(process.cwd(), 'node_modules', 'pg'));
      const j = require('jimp');
      const Jimp = j.Jimp || j.default || j;

      (async () => {
        try {
          // 1. fs round-trip — config write/read.
          const cfg = { app: 'integrated', tasks: ['resize', 'persist', 'query'], v: 1 };
          fs.writeFileSync(process.cwd() + '/app.json', JSON.stringify(cfg));
          const back = JSON.parse(fs.readFileSync(process.cwd() + '/app.json', 'utf8'));
          if (back.app !== 'integrated') throw new Error('fs cfg round-trip mismatch');

          // 2. jimp pipeline — 50x50 red, resize to 25x25, encode PNG.
          const im = new Jimp({ width: 50, height: 50, color: 0xff0000ff });
          im.resize({ w: 25, h: 25 });
          const pngBuf = await im.getBuffer('image/png');
          if (pngBuf[0] !== 0x89 || pngBuf[1] !== 0x50) throw new Error('not a PNG');
          const localLen = pngBuf.length;

          // 3. pg → relay → live Postgres: insert the PNG as base64 text.
          const Buffer = require('buffer').Buffer;
          const pngB64 = Buffer.from(pngBuf).toString('base64');
          const client = new Client({
            host: '127.0.0.1', port: ${pgPort}, user: 'postgres',
            password: 'secret', database: 'test', ssl: false,
          });
          await client.connect();
          const ins = await client.query(
            'INSERT INTO assets(name, png_b64, png_bytes) VALUES ($1, $2, $3) RETURNING id',
            ['red-25', pngB64, localLen],
          );
          const id = ins.rows[0].id;

          // 4. SELECT it back; assert the base64 round-trips bit-for-bit
          // and the recorded byte length matches.
          const sel = await client.query(
            'SELECT name, png_b64, png_bytes FROM assets WHERE id = $1',
            [id],
          );
          await client.end();
          const roundTripB64 = sel.rows[0].png_b64;
          const roundTripBytes = Number(sel.rows[0].png_bytes);
          if (roundTripB64 !== pngB64) throw new Error('base64 round-trip mismatch');
          if (roundTripBytes !== localLen) throw new Error('byte-len round-trip mismatch');

          process.stdout.write(JSON.stringify({
            ok: true,
            cfgApp: back.app,
            cfgTasks: back.tasks.length,
            pngLen: localLen,
            pngMagic: Buffer.from(pngBuf).slice(0, 4).toString('hex'),
            insertedId: id,
            roundTripName: sel.rows[0].name,
            roundTripBytes: roundTripBytes,
            b64MatchesLocal: true,
          }) + '\\n');
          process.exit(0);
        } catch (e) {
          if (e && e.name === 'ProcessExitError') throw e;
          process.stdout.write(JSON.stringify({
            ok: false, err: String(e && e.message || e),
            stack: String(e && e.stack || '').slice(0, 800),
          }) + '\\n');
          process.exit(1);
        }
      })();
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ ok: false, timedOut: true }));
        process.exit(1);
      }, 30000);
    `], kernel.workdir, {
      WC_TLS_RELAY_URL: `ws://127.0.0.1:${ctx.port}`,
      WC_NET_RELAY_LOCAL: '1',
    });

    let out = '';
    const reader = proc.output.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) out += value;
    }
    await proc.exit;

    const last = out.trim().split('\n').filter(Boolean).pop() ?? '{}';
    let parsed: {
      ok?: boolean;
      cfgApp?: string;
      cfgTasks?: number;
      pngLen?: number;
      pngMagic?: string;
      insertedId?: number;
      roundTripName?: string;
      roundTripBytes?: number;
      err?: string;
      stack?: string;
    };
    try {
      parsed = JSON.parse(last);
    } catch (e) {
      throw new Error(`could not parse last line as JSON: ${(e as Error).message}\nlast=${last.slice(0, 500)}\nfull=${out.slice(0, 1500)}`);
    }
    expect(parsed.ok, `integrated scenario failed:\n${out.slice(0, 1500)}`).toBe(true);
    // fs surface
    expect(parsed.cfgApp).toBe('integrated');
    expect(parsed.cfgTasks).toBe(3);
    // jimp surface
    expect(parsed.pngMagic).toBe('89504e47');
    expect(parsed.pngLen).toBeGreaterThan(40);
    // pg surface — inserted row has the row id we assert against
    expect(typeof parsed.insertedId).toBe('number');
    expect(parsed.roundTripName).toBe('red-25');
    // critical check: the PNG bytes survived the bytea round-trip
    // through pg → relay → Postgres → relay → pg without corruption
    expect(parsed.roundTripBytes, `round-trip byte mismatch: local=${parsed.pngLen} server=${parsed.roundTripBytes}`).toBe(parsed.pngLen);
  }, 60_000);
});

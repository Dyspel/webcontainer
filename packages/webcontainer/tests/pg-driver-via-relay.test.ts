/**
 * Hard-prove: in-container `pg` driver → relay → REAL PostgreSQL → SELECT.
 *
 * Builds on tests/tls-postgres-via-relay.test.ts (raw SSLRequest
 * round-trip) by exercising the FULL Postgres protocol through a
 * production driver:
 *
 *   1. The host runs Postgres on 127.0.0.1:55432 with a `pets`
 *      table seeded with two rows. Test setup PROBES for one (with
 *      a 1-second timeout per port) and skips cleanly when none is
 *      reachable; the skip prints the docker one-liner.
 *   2. Boot scripts/tls-relay.js with --no-tls --allow=127.0.0.1.
 *   3. Spawn a guest node script that:
 *        - require('pg').Client → conn.connect → query
 *        - Sets WC_TLS_RELAY_URL + WC_NET_RELAY_LOCAL=1 so even
 *          the 127.0.0.1 destination routes through the relay
 *          (mirrors the production path where the DB is remote).
 *        - SELECT id, name, kind FROM pets
 *        - Asserts the rows came back via JSON stdout.
 *
 * This is the proof-of-life for "pg/mongo/redis driver → real
 * external DB through the relay" that the matrix's lenient
 * require-only check can't show.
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
const HAS_PG_FIXTURE = existsSync(`${PG_FIXTURE}/node_modules/pg`);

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
  if (!HAS_WS || !existsSync(RELAY_SCRIPT) || !HAS_PG_FIXTURE) return;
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
}, 30_000);

interface RelayCtx { proc: ChildProcess; port: number }
let ctx: RelayCtx | null = null;

async function bootRelay(): Promise<RelayCtx> {
  const port = 19000 + Math.floor(Math.random() * 100);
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

/** Mount a host directory into the kernel VFS, preserving symlinks. */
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

const RUN = HAS_WS && existsSync(RELAY_SCRIPT) && HAS_PG_FIXTURE;

describe.skipIf(!RUN)('pg driver via in-container net.connect → relay → real PostgreSQL', () => {
  it('Client.connect + query("SELECT id, name, kind FROM pets") returns the seeded rows', async () => {
    if (!pgPort) {
      console.warn(
        '[skip] no Postgres reachable on 127.0.0.1:55432. Start one to run:\n'
        + '  docker run -d -e POSTGRES_PASSWORD=secret -e POSTGRES_DB=test -p 55432:5432 postgres:16-alpine\n'
        + '  PGPASSWORD=secret psql -h 127.0.0.1 -p 55432 -U postgres -d test \\\n'
        + '    -c "CREATE TABLE pets(id serial primary key, name text, kind text); '
        + 'INSERT INTO pets(name,kind) VALUES (\'mochi\',\'cat\'),(\'luna\',\'dog\');"',
      );
      return;
    }
    ctx = await bootRelay();
    const kernel = new kernelModule.Kernel('pg-driver');
    const manager = new WorkerManager(kernel);
    walkMount(kernel, PG_FIXTURE, kernel.workdir);

    const proc = manager.spawn('node', ['-e', `
      const path = require('path');
      // Resolve pg from the mounted node_modules.
      const { Client } = require(path.join(process.cwd(), 'node_modules', 'pg'));
      const client = new Client({
        host: '127.0.0.1',
        port: ${pgPort},
        user: 'postgres',
        password: 'secret',
        database: 'test',
        ssl: false,
      });
      (async () => {
        try {
          await client.connect();
          const result = await client.query('SELECT id, name, kind FROM pets ORDER BY id');
          process.stdout.write(JSON.stringify({
            ok: true,
            rowCount: result.rowCount,
            rows: result.rows,
          }) + '\\n');
          await client.end();
          process.exit(0);
        } catch (e) {
          // process.exit unwinds via ProcessExitError in our runtime;
          // ignore it so we don't double-emit a spurious error JSON
          // after a successful exit(0) above.
          if (e && e.name === 'ProcessExitError') throw e;
          process.stdout.write(JSON.stringify({
            ok: false,
            err: String(e && e.message || e),
            stack: String(e && e.stack || '').slice(0, 600),
          }) + '\\n');
          process.exit(1);
        }
      })();
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ ok: false, timedOut: true }));
        process.exit(1);
      }, 15000);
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

    const fs = await import('node:fs');
    fs.writeFileSync('/tmp/pgdriver-raw.txt', out);
    const last = out.trim().split('\n').filter(Boolean).pop() ?? '{}';
    let parsed: { ok?: boolean; rowCount?: number; rows?: Array<Record<string, unknown>>; err?: string; stack?: string; timedOut?: boolean };
    try {
      parsed = JSON.parse(last);
    } catch (e) {
      throw new Error(`could not parse last line as JSON: ${(e as Error).message}\nlast=${last.slice(0, 500)}\nfull /tmp/pgdriver-raw.txt`);
    }
    expect(parsed.ok, `pg driver via relay (full output, see /tmp/pgdriver-raw.txt):\n${out.slice(0,1500)}`).toBe(true);
    expect(parsed.rowCount, JSON.stringify(parsed)).toBe(2);
    expect(parsed.rows).toEqual([
      { id: 1, name: 'mochi', kind: 'cat' },
      { id: 2, name: 'luna', kind: 'dog' },
    ]);
  }, 45_000);
});

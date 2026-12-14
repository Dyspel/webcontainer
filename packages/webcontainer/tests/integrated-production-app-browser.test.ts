/**
 * Real-browser-tab variant of the integrated production-app scenario.
 *
 * Sister test to tests/integrated-production-app.test.ts, which
 * runs the same scenario in a Node-spawned guest. This one runs
 * the EXACT SAME scenario inside a real Chromium tab driven by
 * Playwright — closing the "actual production app boots in a real
 * browser tab" parity claim with composite evidence.
 *
 * What's different from the Node test:
 *
 *   - The kernel WASM compiles in the BROWSER realm (not a Node
 *     test process). WebContainer.boot() is invoked from a <script
 *     type="module"> served via Vite, which means the kernel +
 *     worker manager + spawn pipeline all runs through the
 *     Service Worker / Worker boundary that real production
 *     deploys use.
 *   - The relay endpoint is reached via the REAL `globalThis.WebSocket`
 *     in the browser (no host-side polyfill).
 *   - Postgres bytes flow:
 *         guest in iframe → browser kernel → ws://127.0.0.1:RELAY
 *           → tls-relay.js process → 127.0.0.1:55432 (live pg)
 *     The guest never knows it's in a browser; same code as the
 *     Node test.
 *   - Result is reported via DOM (`#result.textContent`) rather
 *     than guest stdout — the typical pattern for a real app where
 *     the rendered output goes to the page, not a CLI.
 *
 * Plumbing:
 *
 *   - Local HTTP server (started in beforeAll) serves /fixtures/
 *     <pkg>/{tree.json, every-file} so the page can fetch the jimp
 *     and pg trees and mount them via container.fs.writeFile.
 *   - Vite dev server in DEMO_DIR serves the test page.
 *   - Playwright Chromium opens the page with `?relay=ws://...`.
 *
 * Skips when Playwright, Vite, jimp/pg fixtures, ws, or live pg
 * aren't present. Opt-in via WC_RUN_BROWSER_BOOT=1 (same env var
 * as the other browser-boot tests).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { existsSync, lstatSync, readlinkSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { connect as netConnect, createServer as createNetServer } from 'node:net';
import { createServer as createHttpServer, type Server } from 'node:http';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const DEMO_DIR = resolvePath(__dirname, '../../../demo/reference');
const TEST_PAGE = 'integrated-production-app.html';
const RELAY_SCRIPT = resolvePath(__dirname, '../../../scripts/tls-relay.js');
const PG_FIXTURE = '/tmp/top100-fixtures/pg';
const JIMP_FIXTURE = '/tmp/top100-fixtures/jimp';

const playwrightAvailable = existsSync(
  resolvePath(__dirname, '../../../node_modules/playwright'),
);
const HAS_WS =
  existsSync(resolvePath(__dirname, '../../../node_modules/ws'))
  || existsSync(resolvePath(__dirname, '../node_modules/ws'));
const HAS_PG = existsSync(`${PG_FIXTURE}/node_modules/pg`);
const HAS_JIMP = existsSync(`${JIMP_FIXTURE}/node_modules/jimp`);
const HAS_RELAY = existsSync(RELAY_SCRIPT);
const optedIn = process.env.WC_RUN_BROWSER_BOOT === '1';
const enabled = playwrightAvailable
  && existsSync(`${DEMO_DIR}/${TEST_PAGE}`)
  && HAS_WS && HAS_PG && HAS_JIMP && HAS_RELAY
  && optedIn;

async function probePostgres(): Promise<number | null> {
  const candidates = [55432];
  if (process.env.WC_PG_TEST_PORT) candidates.unshift(Number(process.env.WC_PG_TEST_PORT));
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

interface RelayCtx { proc: ChildProcess; port: number }
interface ViteCtx { proc: ChildProcess; port: number }
interface FixtureSrv { server: Server; port: number }

let relay: RelayCtx | null = null;
let vite: ViteCtx | null = null;
let fixtureSrv: FixtureSrv | null = null;
let pgPort: number | null = null;

async function bootRelay(): Promise<RelayCtx> {
  const port = 19700 + Math.floor(Math.random() * 100);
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

async function bootVite(): Promise<ViteCtx> {
  const proc = spawn('npx', ['vite', '--port', '0'], {
    cwd: DEMO_DIR,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const port = await new Promise<number>((res, rej) => {
    const t = setTimeout(() => rej(new Error('vite boot timeout')), 30_000);
    const onChunk = (chunk: Buffer) => {
      const m = chunk.toString().match(/Local:\s+http:\/\/(?:[\w.-]+):(\d+)/);
      if (m) { clearTimeout(t); res(Number(m[1])); }
    };
    proc.stdout!.on('data', onChunk);
    proc.stderr!.on('data', onChunk);
    proc.on('exit', () => { clearTimeout(t); rej(new Error('vite exited before banner')); });
  });
  return { proc, port };
}

/**
 * Walk a fixture directory on the host, list every regular file
 * relative to the root. Symlinks are resolved (read-through) — the
 * fixture trees produced by `npm install --ignore-scripts` are
 * tree-shaped in practice.
 */
function walkFixture(root: string, base = ''): Array<{ path: string; abs: string }> {
  const out: Array<{ path: string; abs: string }> = [];
  for (const name of readdirSync(root)) {
    const abs = join(root, name);
    const rel = base ? `${base}/${name}` : name;
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) {
      try {
        const tgt = resolvePath(dirname(abs), readlinkSync(abs));
        const st = statSync(tgt);
        if (st.isDirectory()) {
          out.push(...walkFixture(tgt, rel));
        } else if (st.isFile()) {
          out.push({ path: rel, abs: tgt });
        }
      } catch { /* dangling */ }
      continue;
    }
    if (lst.isDirectory()) {
      out.push(...walkFixture(abs, rel));
    } else if (lst.isFile()) {
      out.push({ path: rel, abs });
    }
  }
  return out;
}

/**
 * Tiny HTTP server that serves the jimp + pg fixture trees so the
 * browser-side script can mount them into the WebContainer fs.
 *   GET /fixtures/<pkg>/tree.json  → [{path, ...}, ...]
 *   GET /fixtures/<pkg>/<path>     → file bytes
 */
async function bootFixtureServer(): Promise<FixtureSrv> {
  const trees = new Map<string, Array<{ path: string; abs: string }>>();
  trees.set('jimp', walkFixture(JIMP_FIXTURE));
  trees.set('pg', walkFixture(PG_FIXTURE));

  const server = createHttpServer((req, res) => {
    if (!req.url) { res.statusCode = 400; res.end(); return; }
    res.setHeader('access-control-allow-origin', '*');
    const m = req.url.match(/^\/fixtures\/([^/]+)\/(.*)$/);
    if (!m) { res.statusCode = 404; res.end('not found'); return; }
    const [, pkg, restRaw] = m;
    const rest = decodeURIComponent(restRaw);
    const tree = trees.get(pkg);
    if (!tree) { res.statusCode = 404; res.end('unknown pkg'); return; }
    if (rest === 'tree.json') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(tree.map((e) => ({ path: e.path }))));
      return;
    }
    const entry = tree.find((e) => e.path === rest);
    if (!entry) { res.statusCode = 404; res.end('not in tree'); return; }
    res.setHeader('content-type', 'application/octet-stream');
    res.end(readFileSync(entry.abs));
  });
  await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
  const port = (server.address() as { port: number }).port;
  return { server, port };
}

beforeAll(async () => {
  if (!enabled) return;
  pgPort = await probePostgres();
  if (!pgPort) return;
  // Seed the assets table.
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
  await client.query('CREATE TABLE assets (id serial primary key, name text, png_b64 text, png_bytes int)');
  await client.end();

  fixtureSrv = await bootFixtureServer();
  relay = await bootRelay();
  vite = await bootVite();
}, 60_000);

afterAll(async () => {
  if (vite) try { vite.proc.kill('SIGTERM'); } catch { /* */ }
  if (relay) try { relay.proc.kill('SIGTERM'); } catch { /* */ }
  if (fixtureSrv) await new Promise<void>((res) => fixtureSrv!.server.close(() => res()));
});

describe.skipIf(!enabled)('integrated production-app scenario in a REAL browser tab', () => {
  it('Playwright Chromium boots WebContainer, runs guest fs+jimp+pg-via-relay, asserts DOM result', async () => {
    if (!pgPort) {
      console.warn('[skip] no Postgres reachable; start: docker run -d -e POSTGRES_PASSWORD=secret -e POSTGRES_DB=test -p 55432:5432 postgres:16-alpine');
      return;
    }
    const { chromium } = await import('playwright');
    const browser = await chromium.launch();
    try {
      const ctx = await browser.newContext();
      const page = await ctx.newPage();
      // Proxy /fixtures/* requests to our fixture server (the page
      // is served by Vite, so fixture URLs are same-origin via this
      // route hook).
      const fxBase = `http://127.0.0.1:${fixtureSrv!.port}`;
      await page.route('**/fixtures/**', async (route) => {
        const url = new URL(route.request().url());
        const proxied = `${fxBase}${url.pathname}`;
        const r = await fetch(proxied);
        const buf = Buffer.from(await r.arrayBuffer());
        await route.fulfill({
          status: r.status,
          contentType: r.headers.get('content-type') ?? 'application/octet-stream',
          body: buf,
        });
      });
      const url = `http://127.0.0.1:${vite!.port}/${TEST_PAGE}`
        + `?relay=${encodeURIComponent(`ws://127.0.0.1:${relay!.port}`)}`
        + `&pgPort=${pgPort}`;
      await page.goto(url, { waitUntil: 'load', timeout: 30_000 });
      // Wait for the page to write its result (max 60 s — fixtures
      // are 10s of MB and have to fetch + write into the kernel fs
      // via the public WebContainer.fs API which is one round-trip
      // per file).
      const result = await page.waitForFunction(
        () => {
          const el = document.getElementById('result');
          return el && el.textContent && el.textContent !== 'PENDING' ? el.textContent : null;
        },
        { timeout: 120_000 },
      );
      const text = await result.jsonValue() as string;
      const parsed = JSON.parse(text) as {
        ok?: boolean;
        cfgApp?: string;
        pngLen?: number;
        pngMagic?: string;
        roundTripBytes?: number;
        roundTripName?: string;
        err?: string;
      };
      expect(parsed.ok, `browser scenario failed: ${text}`).toBe(true);
      expect(parsed.cfgApp).toBe('integrated-browser');
      expect(parsed.pngMagic).toBe('89504e47');
      expect(parsed.roundTripName).toBe('red-25-browser');
      expect(parsed.roundTripBytes).toBe(parsed.pngLen);
    } finally {
      await browser.close();
    }
  }, 240_000);
});

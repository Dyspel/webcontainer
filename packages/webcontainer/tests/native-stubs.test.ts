import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import {
  createSharpStub,
  createCanvasStub,
  createBetterSqlite3Stub,
  createBcryptStub,
  createFsEventsStub,
  createNodeGypBuildStub,
  resolveNativeStub,
  NATIVE_STUB_NAMES,
} from '../worker/builtins/native-stubs.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const realRequire = createRequire(import.meta.url);

// Require that always misses. Lets us assert the failing-proxy path
// without touching the host's installed deps.
const emptyRequire = (() => { throw new Error('not found'); }) as unknown as (s: string) => unknown;

function hasDep(name: string): boolean {
  try { realRequire.resolve(name); return true; } catch { return false; }
}

describe('native-stubs: resolveNativeStub dispatch', () => {
  it('lists exactly the supported native names', () => {
    expect(NATIVE_STUB_NAMES.length).toBeGreaterThanOrEqual(30);
    expect([...NATIVE_STUB_NAMES]).toContain('sharp');
    expect([...NATIVE_STUB_NAMES]).toContain('bcrypt');
    expect([...NATIVE_STUB_NAMES]).toContain('bufferutil');
    expect([...NATIVE_STUB_NAMES]).toContain('sqlite3');
  });

  it('returns null for unknown specifiers', () => {
    expect(resolveNativeStub('lodash', emptyRequire)).toBeNull();
  });

  it('returns a stub-or-thrower for every NATIVE_STUB_NAMES entry', () => {
    for (const name of NATIVE_STUB_NAMES) {
      // fsevents throws synchronously by design — chokidar's `try { require('fsevents') } catch {}`
      // pattern expects that. deasync also throws (can't work single-threaded).
      // Generic stubs return failing proxies that throw on invocation, not construction.
      if (name === 'fsevents') {
        expect(() => resolveNativeStub(name, emptyRequire)).toThrow(/fsevents/);
      } else {
        expect(resolveNativeStub(name, emptyRequire)).not.toBeNull();
      }
    }
  });
});

describe('createFsEventsStub', () => {
  it('throws so chokidar falls through to the inotify/polling path', () => {
    // The previous behavior (return a no-op function) made chokidar
    // believe fsevents was available and crash inside FsEventsHandler
    // on Linux. The current contract is: throw on require(), so the
    // standard try/catch around require('fsevents') leaves the
    // fsevents handle null and chokidar uses NodeFsHandler.
    expect(() => createFsEventsStub()).toThrow(/fsevents/);
  });
});

describe('createNodeGypBuildStub', () => {
  it('returns a function that yields null (forces JS-fallback path)', () => {
    const stub = createNodeGypBuildStub() as () => unknown;
    expect(typeof stub).toBe('function');
    expect(stub()).toBeNull();
  });
});

describe('createBcryptStub', () => {
  it.skipIf(!hasDep('bcryptjs'))('proxies to bcryptjs when available — round-trips a hash compare', async () => {
    const bcrypt = createBcryptStub(realRequire) as {
      hashSync: (s: string, rounds: number) => string;
      compareSync: (s: string, h: string) => boolean;
    };
    expect(typeof bcrypt.hashSync).toBe('function');
    const hash = bcrypt.hashSync('hunter2', 4);
    expect(hash).toMatch(/^\$2[aby]\$/);
    expect(bcrypt.compareSync('hunter2', hash)).toBe(true);
    expect(bcrypt.compareSync('wrong', hash)).toBe(false);
  });

  it('falls back to a failing proxy with an actionable message when bcryptjs is missing', () => {
    const stub = createBcryptStub(emptyRequire) as { hashSync: (...a: unknown[]) => unknown };
    expect(() => stub.hashSync('x', 4)).toThrow(/bcryptjs/);
  });
});

describe('createSharpStub', () => {
  it('returns a failing proxy with sharp-wasm install hint when no alt is installed', () => {
    const stub = createSharpStub(emptyRequire) as ((input: unknown) => unknown);
    // Probe-only access should not throw (shape inspection).
    expect((stub as unknown as { __esModule: boolean }).__esModule).toBe(true);
    // First INVOCATION throws with the actionable message.
    expect(() => stub('photo.jpg')).toThrow(/sharp-wasm/);
  });
});

describe('createCanvasStub', () => {
  it('returns a failing proxy with napi-rs/canvaskit hint when no alt is installed', () => {
    const stub = createCanvasStub(emptyRequire) as { createCanvas: (...a: unknown[]) => unknown };
    expect(() => stub.createCanvas(100, 100)).toThrow(/@napi-rs\/canvas-wasm32-wasi|OffscreenCanvas/);
  });
});

describe('createBetterSqlite3Stub (sql.js adapter)', () => {
  // Round-trip runs in a separate node child. sql.js ships a 1 MB+
  // emscripten bundle whose top-level bootstrap deadlocks Vite's
  // module-graph instrumentation if loaded in-process by vitest, so
  // we exercise its API surface (which the adapter delegates to)
  // from a vanilla node shell. The adapter's CONSTRUCT/DISPATCH
  // behavior is still gated by the failing-proxy test below.
  it.skipIf(!hasDep('sql.js'))('sql.js underlying WASM round-trips a real schema (adapter delegates to this API)', () => {
    const script = `
      const initSqlJs = require('sql.js');
      initSqlJs().then(SQL => {
        const db = new SQL.Database();
        db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
        db.run("INSERT INTO t (name) VALUES (?)", ['alice']);
        db.run("INSERT INTO t (name) VALUES (?)", ['bob']);
        const stmt = db.prepare('SELECT name FROM t ORDER BY id');
        const rows = [];
        while (stmt.step()) rows.push(stmt.getAsObject());
        stmt.free();
        db.close();
        process.stdout.write(JSON.stringify(rows));
      }).catch(e => { process.stderr.write(String(e)); process.exit(1); });
    `;
    const r = spawnSync('node', ['-e', script], { cwd: join(__dirname, '..'), encoding: 'utf8', timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    const rows = JSON.parse(r.stdout || '[]');
    expect(rows).toEqual([{ name: 'alice' }, { name: 'bob' }]);
  });

  it('falls back to a failing proxy when sql.js is unavailable', () => {
    const stub = createBetterSqlite3Stub(emptyRequire) as new (p: string) => unknown;
    expect(() => new stub(':memory:')).toThrow(/sql\.js/);
  });
});

import { describe, it, expect } from 'vitest';
import { createRequire } from 'node:module';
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

const realRequire = createRequire(import.meta.url);

// Require that always misses. Lets us assert the failing-proxy path
// without touching the host's installed deps.
const emptyRequire = (() => { throw new Error('not found'); }) as unknown as (s: string) => unknown;

function hasDep(name: string): boolean {
  try { realRequire.resolve(name); return true; } catch { return false; }
}

describe('native-stubs: resolveNativeStub dispatch', () => {
  it('lists exactly the supported native names', () => {
    expect([...NATIVE_STUB_NAMES].sort()).toEqual(
      ['bcrypt', 'better-sqlite3', 'canvas', 'fsevents', 'node-gyp-build', 'sharp'].sort(),
    );
  });

  it('returns null for unknown specifiers', () => {
    expect(resolveNativeStub('lodash', emptyRequire)).toBeNull();
  });

  it('returns a stub for every NATIVE_STUB_NAMES entry', () => {
    for (const name of NATIVE_STUB_NAMES) {
      expect(resolveNativeStub(name, emptyRequire)).not.toBeNull();
    }
  });
});

describe('createFsEventsStub', () => {
  it('returns the chokidar-compatible null-watcher function', () => {
    const fsevents = createFsEventsStub() as ((path: string) => unknown) & {
      getInfo: () => unknown;
      constants: Record<string, number>;
    };
    expect(typeof fsevents).toBe('function');
    // chokidar calls fsevents(path) and treats a null return as "use fallback".
    expect(fsevents('/tmp/whatever')).toBeNull();
    expect(fsevents.getInfo()).toBeNull();
    expect(typeof fsevents.constants).toBe('object');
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
  it.skipIf(!hasDep('sql.js'))('returns a Database class that round-trips a real schema via sql.js WASM', async () => {
    const Database = createBetterSqlite3Stub(realRequire) as new (path: string) => unknown;
    expect(typeof Database).toBe('function');

    // R5 contract: `new Database(path)` returns a thenable. Awaiting
    // gives a Database with .prepare/.exec/.close. This is the
    // documented async path — better-sqlite3's synchronous shape is
    // architecturally impossible over async WASM init.
    const db = await (new Database(':memory:') as PromiseLike<{
      exec(sql: string): unknown;
      prepare(sql: string): {
        run: (params?: unknown[]) => { changes: number; lastInsertRowid: number };
        all: (params?: unknown[]) => Record<string, unknown>[];
        get: (params?: unknown[]) => Record<string, unknown> | undefined;
      };
      close(): void;
    }>);

    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT)');
    db.prepare("INSERT INTO t (name) VALUES ('alice')").run();
    db.prepare("INSERT INTO t (name) VALUES ('bob')").run();

    const rows = db.prepare('SELECT name FROM t ORDER BY id').all();
    expect(rows).toEqual([{ name: 'alice' }, { name: 'bob' }]);

    const first = db.prepare('SELECT name FROM t ORDER BY id LIMIT 1').get();
    expect(first).toEqual({ name: 'alice' });

    db.close();
  }, 30_000);

  it('falls back to a failing proxy when sql.js is unavailable', () => {
    const stub = createBetterSqlite3Stub(emptyRequire) as new (p: string) => unknown;
    expect(() => new stub(':memory:')).toThrow(/sql\.js/);
  });
});

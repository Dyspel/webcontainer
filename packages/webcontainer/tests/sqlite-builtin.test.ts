/**
 * `node:sqlite` builtin — shape + sql.js peer-detection.
 *
 * The full WASM end-to-end (`new DatabaseSync(':memory:')` returns a
 * thenable, `db.exec/.prepare/.run/.all/.get`) is covered by the
 * sql.js fixture test when WC_RUN_SQLJS_E2E=1. Here we only verify
 * the surface contract and that the peer-detection error path fires
 * with an actionable message when sql.js isn't installed — required
 * by cc-wasm and any other guest that imports `node:sqlite`.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { createSqliteModule } from '../worker/builtins/sqlite.js';

describe('node:sqlite builtin shape', () => {
  it('exports DatabaseSync + StatementSync classes + __esModule flag', () => {
    const mod = createSqliteModule(((spec: string) => { throw new Error(`unexpected require(${spec})`); }) as never);
    expect(mod.DatabaseSync).toBeTypeOf('function');
    expect(mod.StatementSync).toBeTypeOf('function');
    expect(mod.__esModule).toBe(true);
  });

  it('without sql.js installed, awaiting `new DatabaseSync()` rejects with an actionable error', async () => {
    const mod = createSqliteModule(((spec: string) => {
      if (spec === 'sql.js') throw new Error(`Cannot find module 'sql.js'`);
      if (spec === 'fs') return { readFileSync: () => new Uint8Array(0), existsSync: () => false };
      throw new Error(`unexpected require(${spec})`);
    }) as never);
    const DB = mod.DatabaseSync as new (path: string) => unknown;
    const inst = new DB(':memory:') as { then: (a: unknown, b: unknown) => unknown };
    let err: Error | undefined;
    try {
      await (inst as unknown as Promise<unknown>);
    } catch (e) {
      err = e as Error;
    }
    expect(err, 'should reject without sql.js').toBeDefined();
    expect(err?.message).toContain('sql.js');
    expect(err?.message).toMatch(/npm i sql\.js|peer dep/i);
  });

  it('exec / prepare called before await throw a clear "not yet initialized" error', () => {
    const mod = createSqliteModule(((spec: string) => {
      if (spec === 'sql.js') throw new Error(`Cannot find module 'sql.js'`);
      if (spec === 'fs') return { readFileSync: () => new Uint8Array(0), existsSync: () => false };
      throw new Error(`unexpected require(${spec})`);
    }) as never);
    const DB = mod.DatabaseSync as new (path: string) => { exec: (s: string) => void };
    const db = new DB(':memory:');
    // Swallow the unhandled rejection that fires on construction
    // because sql.js isn't installed in this test; we're testing
    // the SYNC-method-before-await path here, not the missing-peer path.
    (db as unknown as { then: (a: unknown, b: unknown) => unknown }).then(
      () => undefined,
      () => undefined,
    );
    expect(() => db.exec('CREATE TABLE t (id INTEGER)')).toThrow(/not yet initialized/i);
  });
});

describe('node:sqlite registered as builtin', () => {
  // The first import of worker/builtins/index.js is a cold transform of the whole
  // builtins graph: 4.5–5.0 s when the full suite starts its workers together,
  // under 0.3 s alone. Done inside the test below it used 4.8 s of the 5 s test
  // budget on 45175e5 and tipped over once the graph grew. It is paid here, with
  // its own budget, so the test times its assertion and not the transformer.
  beforeAll(async () => { await import('../worker/builtins/index.js'); }, 60_000);
  it('createBuiltins exposes a `sqlite` entry with DatabaseSync', async () => {
    const { createBuiltins } = await import('../worker/builtins/index.js');
    const fakeRpc = { } as unknown as Parameters<typeof createBuiltins>[0];
    const fakeRuntime = {
      getCwd: () => '/home/project',
      getEnv: () => ({}),
      addHandle: () => {},
      removeHandle: () => {},
      require: (spec: string) => {
        if (spec === 'sql.js') throw new Error(`Cannot find module 'sql.js'`);
        if (spec === 'fs') return { readFileSync: () => new Uint8Array(0), existsSync: () => false };
        throw new Error(`unexpected require(${spec})`);
      },
    } as unknown as Parameters<typeof createBuiltins>[1];
    const builtins = createBuiltins(fakeRpc, fakeRuntime);
    expect(builtins.sqlite).toBeDefined();
    const mod = builtins.sqlite as { DatabaseSync?: unknown; StatementSync?: unknown };
    expect(mod.DatabaseSync).toBeTypeOf('function');
    expect(mod.StatementSync).toBeTypeOf('function');
  });
});

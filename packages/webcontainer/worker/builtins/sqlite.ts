/**
 * `node:sqlite` polyfill.
 *
 * Node 22+ ships an experimental built-in `node:sqlite` whose surface
 * is documented at https://nodejs.org/api/sqlite.html. The two main
 * classes are `DatabaseSync` and `StatementSync`. This polyfill maps
 * those onto sql.js (a WASM port of SQLite) for guests that need the
 * API but can't link against the C library.
 *
 * Required by cc-wasm, whose transcript-store reads
 *   import { DatabaseSync } from 'node:sqlite';
 *
 * Activation: this module is exposed as the `sqlite` builtin, which
 * means `require('node:sqlite')` and `require('sqlite')` both resolve
 * here (see node-runtime.ts's `node:` prefix strip).
 *
 * If `sql.js` is not installed in the project's node_modules, every
 * `new DatabaseSync(path)` throws an actionable error pointing at the
 * peer dependency.
 *
 * Limitations vs real node:sqlite:
 * - Async-only construction. `new DatabaseSync(':memory:')` returns a
 *   thenable; await it before calling methods. Real Node's is sync.
 * - No file-backed databases yet (sql.js stores everything in WASM
 *   linear memory). Pass `:memory:` only.
 * - No PRAGMA journal_mode etc. — sql.js doesn't expose them.
 * - No `iterate()` cursor (sql.js's prepare returns step-based,
 *   wrapped here for `all` / `get` / `run` only).
 */

type RequireFn = ((specifier: string) => unknown) & { resolve?: (s: string) => string };

interface SqlJsLike {
  Database: new (data?: Uint8Array) => SqlJsDatabaseLike;
}
interface SqlJsDatabaseLike {
  prepare: (sql: string) => SqlJsStatementLike;
  exec: (sql: string) => unknown[];
  run: (sql: string, args?: unknown[]) => SqlJsDatabaseLike;
  close: () => void;
}
interface SqlJsStatementLike {
  // sql.js accepts either positional (array) or named (record) params.
  bind: (args?: unknown[] | Record<string, unknown>) => boolean;
  step: () => boolean;
  getAsObject: (args?: unknown[] | Record<string, unknown>) => Record<string, unknown>;
  free: () => boolean;
}

type InitSqlJs = (opts?: { wasmBinary?: Uint8Array; locateFile?: (f: string) => string }) => Promise<SqlJsLike>;

export function createSqliteModule(req: RequireFn): Record<string, unknown> {
  let sqlPromise: Promise<SqlJsLike> | null = null;
  const getSql = (): Promise<SqlJsLike> => {
    if (sqlPromise) return sqlPromise;
    let initFn: InitSqlJs | undefined;
    try {
      const mod = req('sql.js') as
        | InitSqlJs
        | { default?: InitSqlJs }
        | undefined;
      initFn = typeof mod === 'function' ? mod : mod?.default;
    } catch {
      sqlPromise = Promise.reject(new Error(
        'node:sqlite: sql.js is not installed. Add it as a peer dep '
        + '(`npm i sql.js`) — it provides a WASM SQLite the polyfill '
        + 'wraps with the node:sqlite API.',
      ));
      return sqlPromise;
    }
    if (typeof initFn !== 'function') {
      sqlPromise = Promise.reject(new Error(
        'node:sqlite: sql.js was required but its default export is '
        + 'not a function. Reinstall sql.js.',
      ));
      return sqlPromise;
    }
    let wasmBinary: Uint8Array | undefined;
    try {
      const fs = req('fs') as {
        readFileSync: (p: string) => Uint8Array;
        existsSync: (p: string) => boolean;
      };
      const pkgJsonPath = req.resolve?.('sql.js/package.json');
      if (pkgJsonPath) {
        const pkgRoot = pkgJsonPath.replace(/\/package\.json$/, '');
        for (const p of [
          `${pkgRoot}/dist/sql-wasm.wasm`,
          `${pkgRoot}/dist/sql-wasm-browser.wasm`,
        ]) {
          if (fs.existsSync(p)) {
            const bytes = fs.readFileSync(p);
            wasmBinary = bytes instanceof Uint8Array
              ? bytes
              : new Uint8Array(bytes as ArrayBuffer);
            break;
          }
        }
      }
    } catch { /* fall back to default loader */ }
    sqlPromise = wasmBinary ? initFn({ wasmBinary }) : initFn();
    return sqlPromise;
  };

  /**
   * Wraps a sql.js statement with the node:sqlite `StatementSync`
   * surface: `all`, `get`, `run`. `iterate` is not yet supported.
   */
  class StatementSync {
    readonly sql: string;
    private db: SqlJsDatabaseLike;
    constructor(db: SqlJsDatabaseLike, sql: string) {
      this.db = db;
      this.sql = sql;
    }
    all(...params: unknown[]): Array<Record<string, unknown>> {
      const stmt = this.db.prepare(this.sql);
      stmt.bind(normalizeParams(params));
      const rows: Record<string, unknown>[] = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      stmt.free();
      return rows;
    }
    get(...params: unknown[]): Record<string, unknown> | undefined {
      const stmt = this.db.prepare(this.sql);
      stmt.bind(normalizeParams(params));
      const row = stmt.step() ? stmt.getAsObject() : undefined;
      stmt.free();
      return row;
    }
    run(...params: unknown[]): { changes: number; lastInsertRowid: number | bigint } {
      // sql.js's `run(sql, params)` takes positional only. If caller passed
      // a single object (named-params mode), defer to prepare/bind/step.
      const normalized = normalizeParams(params);
      if (Array.isArray(normalized)) {
        this.db.run(this.sql, normalized);
      } else {
        const stmt = this.db.prepare(this.sql);
        stmt.bind(normalized);
        while (stmt.step()) { /* drain */ }
        stmt.free();
      }
      return { changes: 0, lastInsertRowid: 0 };
    }
  }

  /**
   * node:sqlite `DatabaseSync` wrapping a sql.js Database. Construction
   * is async (returns a thenable) because sql.js init is async; await
   * before calling methods:
   *
   *     const db = await new DatabaseSync(':memory:');
   *     db.exec('CREATE TABLE t (id INTEGER, name TEXT)');
   *     db.prepare('INSERT INTO t VALUES (?, ?)').run(1, 'foo');
   */
  class DatabaseSync {
    private dbPromise: Promise<SqlJsDatabaseLike>;
    private db: SqlJsDatabaseLike | null = null;
    constructor(_location: string, _options?: unknown) {
      this.dbPromise = getSql().then((SQL) => {
        const db = new SQL.Database();
        this.db = db;
        return db;
      });
    }
    then<T>(onResolve: (v: DatabaseSync) => T, onReject?: (e: unknown) => unknown): Promise<T> {
      return this.dbPromise.then(() => onResolve(this), onReject) as Promise<T>;
    }
    private requireDb(): SqlJsDatabaseLike {
      if (!this.db) {
        throw new Error(
          'node:sqlite (sql.js adapter): Database not yet initialized. '
          + 'Await the constructor: `const db = await new DatabaseSync(path)`.',
        );
      }
      return this.db;
    }
    prepare(sql: string): StatementSync {
      return new StatementSync(this.requireDb(), sql);
    }
    exec(sql: string): void {
      this.requireDb().exec(sql);
    }
    close(): void {
      this.db?.close();
      this.db = null;
    }
  }

  return {
    DatabaseSync,
    StatementSync,
    // ESM interop: `import { DatabaseSync } from 'node:sqlite'` after
    // our ESM-AST transform reads `module.exports.DatabaseSync`.
    // `__esModule: true` keeps Babel-style `_interopRequireDefault`
    // from re-wrapping the exports object.
    __esModule: true,
  };
}

/**
 * sql.js's prepare/bind expects an Array (positional) or Record
 * (named) of params. node:sqlite takes variadic positional args.
 * When a single object is passed, treat it as named params.
 */
function normalizeParams(params: unknown[]): unknown[] | Record<string, unknown> {
  if (params.length === 1
    && params[0] !== null
    && typeof params[0] === 'object'
    && !Array.isArray(params[0])
    && !(params[0] instanceof Uint8Array)
    && !(params[0] instanceof ArrayBuffer)) {
    return params[0] as Record<string, unknown>;
  }
  return params as unknown[];
}

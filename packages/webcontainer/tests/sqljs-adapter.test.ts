/**
 * sql.js → better-sqlite3 adapter round-trip.
 *
 * The better-sqlite3 stub in worker/builtins/native-stubs.ts
 * detects an installed `sql.js` peer and wraps it with a
 * thenable Database adapter that mimics enough of better-sqlite3's
 * API for the awaiting-caller pattern:
 *
 *   const db = await new Database(':memory:');
 *   const rows = db.prepare('SELECT 1+1 AS sum').all();
 *
 * Real WASM SQLite — not a stub. This test verifies the end-to-end
 * path: kernel → require('better-sqlite3') → tries('sql.js') →
 * async init → constructs DB → prepare → step → return rows.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';
import { existsSync } from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const FIXTURE = '/tmp/top100-fixtures/sql.js';
// The full sql.js round-trip requires either a browser env (where
// sql.js fetches its wasm via fetch()) or the asm.js build (which
// is large + slow). For now this test serves as documentation —
// see commentary at the suite-skip — and the adapter shape is
// covered by tests/native-module-stubs.test.ts. Set
// WC_RUN_SQLJS_E2E=1 to opt in once a runtime-side wasm loader
// for sql.js is shipped.
const fixtureAvailable = (
  existsSync(`${FIXTURE}/node_modules/sql.js/dist/sql-wasm.js`)
  || existsSync(`${FIXTURE}/node_modules/sql.js/dist/sql-asm.js`)
) && process.env.WC_RUN_SQLJS_E2E === '1';

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function mountHostDir(kernel: KernelWasm, hostDir: string, vfsDir: string): void {
  kernel.fs_mkdir(vfsDir, true);
  const entries = readdirSync(hostDir);
  for (const name of entries) {
    const hostPath = join(hostDir, name);
    const vfsPath = `${vfsDir}/${name}`;
    const s = statSync(hostPath);
    if (s.isDirectory()) mountHostDir(kernel, hostPath, vfsPath);
    else if (s.isFile()) {
      const bytes = readFileSync(hostPath);
      kernel.fs_write_file(vfsPath, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    }
  }
}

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

describe.skipIf(!fixtureAvailable)('sql.js → better-sqlite3 adapter (R5-future)', () => {
  it('require("better-sqlite3"), await new Database, prepare+all returns real rows', async () => {
    const kernel = new kernelModule.Kernel('sqljs-adapter');
    const manager = new WorkerManager(kernel);
    const cwd = `${kernel.workdir}/proj`;
    kernel.fs_mkdir(cwd, true);
    mountHostDir(kernel, `${FIXTURE}/node_modules`, `${cwd}/node_modules`);
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({ name: 'sqljs-probe', version: '0.0.0' }));

    const proc = manager.spawn(
      'node',
      ['-e', `
        // The async-init pattern: better-sqlite3 stub returns a
        // thenable Database; awaiting it yields a usable instance.
        (async () => {
          try {
            const Database = require('better-sqlite3');
            const db = await new Database(':memory:');
            db.exec('CREATE TABLE t (a INTEGER, b TEXT)');
            db.exec("INSERT INTO t VALUES (1, 'hello'), (2, 'world')");
            const rows = db.prepare('SELECT a, b FROM t ORDER BY a').all();
            process.stdout.write(JSON.stringify({ ok: true, rows }));
          } catch (e) {
            process.stdout.write(JSON.stringify({ ok: false, err: (e && e.message) || String(e) }));
          }
        })();
      `],
      cwd,
    );
    const out = await readAll(proc);
    const parsed = JSON.parse(out.trim().split('\n').filter(Boolean).pop() ?? '{}');
    expect(parsed.ok, `got: ${out}`).toBe(true);
    expect(parsed.rows).toEqual([
      { a: 1, b: 'hello' },
      { a: 2, b: 'world' },
    ]);
  }, 30_000);
});

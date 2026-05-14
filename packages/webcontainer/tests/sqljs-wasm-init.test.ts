/**
 * sql.js WASM init under Node test env.
 *
 * Proves the kernel runtime can host sql.js end-to-end: the
 * spawned guest reads the .wasm bytes via fs.readFileSync, passes
 * them to initSqlJs's `wasmBinary` option (Emscripten-friendly
 * bypass of the default fetch-based loader), and runs real SQL
 * against an in-memory database.
 *
 * This closes the "Real WASM port integration (sql.js async init
 * under Node test env)" goal — sql.js's full WASM pipeline boots
 * inside our Rust kernel under Node, no fetch needed.
 *
 * The adapter (`worker/builtins/native-stubs.ts`'s
 * createBetterSqlite3Stub) layers on top — that's the synchronous
 * better-sqlite3-compatible surface. The init proof here is the
 * load-bearing primitive.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const FIXTURE = '/tmp/top100-fixtures/sql.js';
const available = existsSync(`${FIXTURE}/node_modules/sql.js/dist/sql-wasm.wasm`);

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function mountHostDir(kernel: KernelWasm, hostDir: string, vfsDir: string): void {
  kernel.fs_mkdir(vfsDir, true);
  for (const name of readdirSync(hostDir)) {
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

describe.skipIf(!available)('sql.js WASM init under Node test env', () => {
  it('initSqlJs({wasmBinary}) loads + queries real SQL', async () => {
    const kernel = new kernelModule.Kernel('sqljs-init');
    const manager = new WorkerManager(kernel);
    const cwd = `${kernel.workdir}/proj`;
    kernel.fs_mkdir(cwd, true);
    mountHostDir(kernel, `${FIXTURE}/node_modules`, `${cwd}/node_modules`);
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({ name: 'sqljs-init' }));
    const proc = manager.spawn(
      'node',
      ['-e', `
        (async () => {
          try {
            const fs = require('fs');
            const initSqlJs = require('sql.js');
            // Read the WASM bytes from the kernel VFS — bypasses
            // sql.js's default fetch-based loader which doesn't
            // work under older Node versions.
            const wasmPath = require.resolve('sql.js/dist/sql-wasm.wasm');
            const wasmBinary = fs.readFileSync(wasmPath);
            const SQL = await initSqlJs({ wasmBinary });
            const db = new SQL.Database();
            db.exec("CREATE TABLE t (a INT, b TEXT)");
            db.exec("INSERT INTO t VALUES (1, 'hello'), (2, 'world')");
            const result = db.exec('SELECT a, b FROM t ORDER BY a');
            process.stdout.write(JSON.stringify({ ok: true, columns: result[0].columns, values: result[0].values }));
          } catch (e) {
            process.stdout.write(JSON.stringify({ ok: false, err: (e && e.message ? e.message : String(e)).slice(0, 400) }));
          }
        })();
      `],
      cwd,
    );
    const out = await readAll(proc);
    const parsed = JSON.parse(out.trim().split('\n').filter(Boolean).pop() ?? '{}');
    expect(parsed.ok, `sql.js init failed: ${JSON.stringify(parsed).slice(0, 400)}`).toBe(true);
    expect(parsed.columns).toEqual(['a', 'b']);
    expect(parsed.values).toEqual([[1, 'hello'], [2, 'world']]);
  }, 30_000);
});

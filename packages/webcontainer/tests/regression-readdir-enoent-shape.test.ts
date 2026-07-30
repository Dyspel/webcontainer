/**
 * Regression lock (P11b): `fs.readdirSync` on a missing path must throw a
 * Node-shaped Error carrying `code === 'ENOENT'`, not a bare string.
 *
 * FOUND BY THE P11b ROW, NOT BY READING CODE. `next start` answered 503 on
 * every route while the production build was perfectly fine (exit 0, BUILD_ID,
 * full manifests). The chain:
 *
 *   next/dist/server/lib/router-utils/filesystem.js:164 probes the deprecated
 *   `<root>/static` directory and tolerates a miss with the guard every Node
 *   program writes:
 *
 *       catch (err) { if (err.code !== 'ENOENT') throw err }
 *
 *   The kernel RPC throws a bare STRING for a missing path and readdirSync
 *   passed it straight through. `'ENOENT: ...'.code` is `undefined`, so the
 *   guard never matched, the error was rethrown, `initialize()` died, and
 *   start-server.js called `process.exit(1)`. Our runtime suppressed the exit
 *   and marked the HTTP server dead — hence 503 on everything.
 *
 * The whole failure was one missing error shape. statSync already constructed
 * proper ENOENT errors; readdirSync never did, and nothing tested it.
 *
 * Asserts `code`/`syscall`/`path` rather than the message, because the message
 * was ALREADY correct — it was the only part that was, which is exactly why
 * this went unnoticed.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let kernel: KernelWasm; let manager: WorkerManager; let cwd: string;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wm = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (w: string) => KernelWasm; };
  await wm.default(compiled);
  kernel = new wm.Kernel('readdir-enoent-lock');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 60_000);

async function drain(proc: { output: ReadableStream<string> }, ms: number): Promise<string> {
  let out = ''; const reader = proc.output.getReader();
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const race = await Promise.race([
      reader.read(),
      new Promise<{ t: true }>((r) => setTimeout(() => r({ t: true }), 4000)),
    ]) as { t?: true; done?: boolean; value?: string };
    if (race.t || race.done) break;
    if (race.value) out += race.value;
    if (out.includes('RD-END')) break;
  }
  try { reader.releaseLock(); } catch { /* */ }
  return out;
}

describe('fs.readdirSync ENOENT shape (P11b)', () => {
  it('throws an Error with code ENOENT — not a string — on both branches', async () => {
    const probe = [
      "const fs = require('fs');",
      "const out = {};",
      "try { fs.readdirSync(process.cwd() + '/definitely-not-here'); out.threw = false; }",
      "catch (e) {",
      "  out.threw = true;",
      "  out.isError = e instanceof Error;",
      "  out.typeofErr = typeof e;",
      "  out.code = e && e.code;",
      "  out.syscall = e && e.syscall;",
      "  out.hasPath = !!(e && e.path);",
      // The guard every Node program actually writes — this is the assertion
      // that matters; a string throw fails it while looking fine in a log.
      "  out.guardMatches = (e && e.code) === 'ENOENT';",
      "}",
      "try { fs.readdirSync(process.cwd() + '/also-not-here', { withFileTypes: true }); }",
      "catch (e) { out.wtCode = e && e.code; out.wtIsError = e instanceof Error; }",
      "console.log('RD ' + JSON.stringify(out));",
      "console.log('RD-END');",
    ].join('\n');
    const proc = manager.spawn('node', ['-e', probe], cwd);
    const out = await drain(proc, 30_000);
    const line = out.split('\n').find((l) => l.startsWith('RD {'));
    expect(line, `probe produced no result; output=${out.slice(-800)}`).toBeTruthy();
    const r = JSON.parse(line!.slice(3)) as Record<string, unknown>;

    expect(r.threw, 'readdir of a missing dir must throw').toBe(true);
    expect(r.typeofErr, `threw a ${String(r.typeofErr)}, not an object`).toBe('object');
    expect(r.isError, 'must be an Error instance').toBe(true);
    expect(r.code, 'err.code must be ENOENT').toBe('ENOENT');
    expect(
      r.guardMatches,
      "the `if (err.code !== 'ENOENT')` guard every Node program writes must match",
    ).toBe(true);
    expect(r.syscall, 'Node reports scandir for readdir').toBe('scandir');
    expect(r.hasPath, 'err.path must be populated').toBe(true);

    // withFileTypes is a separate branch and failed identically.
    expect(r.wtIsError, 'withFileTypes branch must also throw an Error').toBe(true);
    expect(r.wtCode, 'withFileTypes branch must also carry ENOENT').toBe('ENOENT');
  }, 60_000);
});

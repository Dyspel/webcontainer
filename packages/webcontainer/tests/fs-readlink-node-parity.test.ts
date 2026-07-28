/**
 * Regression lock: fs.readlink/readlinkSync on a non-symlink must throw a
 * Node-EXACT error (code + errno + syscall + path), not a bare { code }.
 *
 * Found driving `next build`: webpack's enhanced-resolve probes symlinks via
 * fs.readlink and branches on err.code/errno/syscall; a readlink error
 * missing errno/syscall was mishandled. Node throws
 *   EINVAL: invalid argument, readlink '<p>'  { errno:-22, code:'EINVAL', syscall:'readlink', path }
 * on a regular file, and ENOENT (errno -2) on a missing path.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('rlink');
  manager = new WorkerManager(kernel);
}, 30_000);

async function collect(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try { while (true) { const { done, value } = await reader.read(); if (done) break; if (value) chunks.push(value); } }
  catch { /* closed */ }
  try { reader.releaseLock(); } catch { /* released */ }
  return chunks.join('');
}

describe('fs.readlink Node-parity error shape (non-symlink)', () => {
  it('readlinkSync on a regular file throws EINVAL with errno/syscall/path; missing → ENOENT', async () => {
    const wd = kernel.workdir;
    kernel.fs_write_file_str(`${wd}/reg.txt`, 'plain\n');
    const script =
      `const fs=require('fs');` +
      `try{fs.readlinkSync('${wd}/reg.txt');console.log('NO_THROW');}` +
      `catch(e){console.log('SYNC '+JSON.stringify({code:e.code,errno:e.errno,syscall:e.syscall,hasPath:typeof e.path==='string'}));}` +
      `try{fs.readlinkSync('${wd}/missing.txt');}` +
      `catch(e){console.log('MISS '+JSON.stringify({code:e.code,errno:e.errno,syscall:e.syscall}));}`;
    const proc = manager.spawn('node', ['-e', script], wd);
    const out = await collect(proc);
    await proc.exit;

    const sync = out.match(/SYNC (\{.*\})/);
    const miss = out.match(/MISS (\{.*\})/);
    expect(sync, `no SYNC line in output:\n${out}`).toBeTruthy();
    const s = JSON.parse(sync![1]) as { code: string; errno: number; syscall: string; hasPath: boolean };
    expect(s.code).toBe('EINVAL');
    expect(s.errno).toBe(-22);       // was: undefined (RED)
    expect(s.syscall).toBe('readlink'); // was: undefined (RED)
    expect(s.hasPath).toBe(true);

    expect(miss, `no MISS line in output:\n${out}`).toBeTruthy();
    const m = JSON.parse(miss![1]) as { code: string; errno: number; syscall: string };
    expect(m.code).toBe('ENOENT');
    expect(m.errno).toBe(-2);
    expect(m.syscall).toBe('readlink');
  });
});

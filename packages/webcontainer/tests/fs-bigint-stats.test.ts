/**
 * fs.stat* with `{ bigint: true }`, differentially against the host Node.
 *
 * @tybys/wasm-util's WASI (napi-rs wasm builds: rolldown, oxc) calls
 * `fs.statSync(path, { bigint: true })` on every path_filestat_get and writes
 * the fields with DataView.setBigUint64. The option was ignored here, so the
 * first stat in rolldown's resolver threw "Cannot convert 0 to a BigInt"
 * (vite 8 build, measured 2026-12-17).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import * as nodeFs from 'node:fs';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KernelWasm } from '../src/kernel-bridge.js';
import { createKernelRpc } from '../worker/kernel-rpc-adapter.js';
import { createFsModule } from '../worker/builtins/fs.js';

const HERE = dirname(fileURLToPath(import.meta.url));
let guestFs: Record<string, any>;
let guestFile: string;
let hostFile: string;

/** Per-key type map: what each field IS, which is what consumers depend on. */
function shape(st: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of ['dev', 'ino', 'mode', 'nlink', 'uid', 'gid', 'rdev', 'size', 'blksize', 'blocks',
    'atimeMs', 'mtimeMs', 'ctimeMs', 'birthtimeMs', 'atimeNs', 'mtimeNs', 'ctimeNs', 'birthtimeNs']) {
    out[k] = typeof st[k];
  }
  out.mtime = st.mtime instanceof Date ? 'Date' : typeof st.mtime;
  return out;
}

beforeAll(async () => {
  const compiled = await WebAssembly.compile(nodeFs.readFileSync(join(HERE, '../wasm/webcontainer_kernel_bg.wasm')));
  const mod = await import(/* @vite-ignore */ join(HERE, '../wasm/webcontainer_kernel.js')) as {
    default: (init: { module_or_path: WebAssembly.Module }) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await mod.default({ module_or_path: compiled });
  const kernel = new mod.Kernel('project');
  guestFile = `${kernel.workdir}/f.txt`;
  kernel.fs_write_file_str(guestFile, 'hello');
  guestFs = createFsModule(createKernelRpc(kernel), () => kernel.workdir) as unknown as Record<string, any>;
  const dir = mkdtempSync(join(tmpdir(), 'wc-bigint-'));
  hostFile = join(dir, 'f.txt');
  writeFileSync(hostFile, 'hello');
}, 60_000);

describe('fs.stat* { bigint: true } matches Node', () => {
  it('statSync / lstatSync / fstatSync return BigIntStats with the same field types', () => {
    const fd = guestFs.openSync(guestFile, 'r');
    const hostFd = nodeFs.openSync(hostFile, 'r');
    try {
      const cases: Array<[string, unknown, unknown]> = [
        ['statSync', guestFs.statSync(guestFile, { bigint: true }), nodeFs.statSync(hostFile, { bigint: true })],
        ['lstatSync', guestFs.lstatSync(guestFile, { bigint: true }), nodeFs.lstatSync(hostFile, { bigint: true })],
        ['fstatSync', guestFs.fstatSync(fd, { bigint: true }), nodeFs.fstatSync(hostFd, { bigint: true })],
      ];
      for (const [name, guest, host] of cases) {
        const g = guest as Record<string, any>;
        const h = host as unknown as Record<string, any>;
        expect(shape(g), name).toEqual(shape(h));
        expect(g.size, name).toBe(5n);
        expect(g.isFile(), name).toBe(h.isFile());
        expect(g.isDirectory(), name).toBe(h.isDirectory());
        expect(g instanceof guestFs.Stats, `${name} instanceof Stats`).toBe(h instanceof nodeFs.Stats);
      }
    } finally {
      guestFs.closeSync(fd);
      nodeFs.closeSync(hostFd);
    }
  });

  it('without the option, numbers as before', () => {
    // (Plain stats here lack rdev/blksize/blocks — a separate, older gap —
    // so this checks the option's effect, not the full plain shape.)
    const st = guestFs.statSync(guestFile);
    expect([typeof st.size, typeof st.mtimeMs, typeof st.dev]).toEqual(['number', 'number', 'number']);
    expect('mtimeNs' in st).toBe('mtimeNs' in nodeFs.statSync(hostFile));
    expect(st instanceof guestFs.Stats).toBe(true);
  });

  it('callback and promise forms take the options argument', async () => {
    const viaCb = await new Promise<Record<string, unknown>>((res, rej) =>
      guestFs.stat(guestFile, { bigint: true }, (e: Error | null, st: Record<string, unknown>) => (e ? rej(e) : res(st))));
    expect(typeof viaCb.size).toBe('bigint');
    const viaLcb = await new Promise<Record<string, unknown>>((res, rej) =>
      guestFs.lstat(guestFile, { bigint: true }, (e: Error | null, st: Record<string, unknown>) => (e ? rej(e) : res(st))));
    expect(typeof viaLcb.size).toBe('bigint');
    const plainCb = await new Promise<Record<string, unknown>>((res, rej) =>
      guestFs.stat(guestFile, (e: Error | null, st: Record<string, unknown>) => (e ? rej(e) : res(st))));
    expect(typeof plainCb.size).toBe('number');
    expect(typeof (await guestFs.promises.stat(guestFile, { bigint: true })).size).toBe('bigint');
    expect(typeof (await guestFs.promises.lstat(guestFile, { bigint: true })).size).toBe('bigint');
  });
});

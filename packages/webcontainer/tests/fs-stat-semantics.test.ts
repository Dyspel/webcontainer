/**
 * fs.statSync semantics that webpack/watchpack snapshotting depends on.
 *
 * Pre-fix, statSync returned `mtime: new Date()` — the CURRENT time on
 * every call — so webpack's snapshot layers saw every file as "just
 * modified": nothing was cacheable, watch mode saw perpetual change,
 * and the Next.js app-route compile ran away (renderer >3.3GB, tab
 * crash). statSync also read FULL file content per call just to derive
 * isFile/size, and probed every path prefix with fsExists+fsReadFile —
 * a resolver stat-storm multiplier.
 *
 * Locks: stable mtimes for unmodified files, write-updates-mtime,
 * *Ms numeric fields, lazy-but-correct size, and the navigability
 * guarantee (intermediate FILE component → path treated as absent).
 *
 * Same boot/probe harness as require-cache-live.test.ts.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernel: KernelWasm;
let manager: WorkerManager;
let cwd: string;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('fs-stat-semantics');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 30_000);

async function readAllOutput(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch { /* closed */ }
  reader.releaseLock();
  return chunks.join('');
}

async function probe(body: string): Promise<Record<string, unknown>> {
  const code = `
    const out = {};
    (async () => {
      try { ${body} } catch (e) { out.__err = String((e && e.stack) || e); }
      process.stdout.write('@@WCRES@@' + JSON.stringify(out) + '@@WCEND@@');
    })();
  `;
  const proc = manager.spawn('node', ['-e', code], cwd);
  const raw = await readAllOutput(proc);
  const matches = [...raw.matchAll(/@@WCRES@@([\s\S]*?)@@WCEND@@/g)];
  if (matches.length === 0) {
    throw new Error('probe produced no framed result; tail: ' + raw.slice(-400));
  }
  return JSON.parse(matches[matches.length - 1][1]) as Record<string, unknown>;
}

describe('fs.statSync snapshot semantics', () => {
  it('mtime is STABLE across calls for an unmodified file; write bumps it', async () => {
    const r = await probe(`
      const fs = require('fs');
      const p = process.cwd() + '/stat-stable.txt';
      fs.writeFileSync(p, 'v1');
      const s1 = fs.statSync(p);
      await new Promise((res) => setTimeout(res, 30));
      const s2 = fs.statSync(p);
      out.stableMs = s1.mtimeMs === s2.mtimeMs;
      out.stableDate = +s1.mtime === +s2.mtime;
      out.hasMsFields = typeof s1.mtimeMs === 'number' && typeof s1.ctimeMs === 'number';
      // Read .size immediately after stat (the realistic consumer
      // pattern) — size is a lazy first-access getter, not a snapshot.
      const size1 = s1.size;
      await new Promise((res) => setTimeout(res, 10));
      fs.writeFileSync(p, 'v2-longer');
      const s3 = fs.statSync(p);
      out.writeBumps = s3.mtimeMs > s1.mtimeMs;
      out.sizeTracks = s3.size === 'v2-longer'.length && size1 === 2;
    `);
    expect(r.__err).toBeUndefined();
    expect(r.stableMs).toBe(true);
    expect(r.stableDate).toBe(true);
    expect(r.hasMsFields).toBe(true);
    expect(r.writeBumps).toBe(true);
    expect(r.sizeTracks).toBe(true);
  });

  it('directory stats: isDirectory + stable mtime; new entries visible immediately', async () => {
    const r = await probe(`
      const fs = require('fs');
      const d = process.cwd() + '/stat-dir';
      fs.mkdirSync(d, { recursive: true });
      const s1 = fs.statSync(d);
      out.isDir = s1.isDirectory() && !s1.isFile();
      await new Promise((res) => setTimeout(res, 25));
      out.stable = fs.statSync(d).mtimeMs === s1.mtimeMs;
      // Mutation visibility through the listing cache:
      fs.writeFileSync(d + '/fresh.txt', 'x');
      out.freshVisible = fs.existsSync(d + '/fresh.txt') && fs.statSync(d + '/fresh.txt').isFile();
      fs.unlinkSync(d + '/fresh.txt');
      out.goneAfterUnlink = !fs.existsSync(d + '/fresh.txt');
    `);
    expect(r.__err).toBeUndefined();
    expect(r.isDir).toBe(true);
    expect(r.stable).toBe(true);
    expect(r.freshVisible).toBe(true);
    expect(r.goneAfterUnlink).toBe(true);
  });

  it('fs.promises.opendir: async-iterable Dir (Next metadata discovery contract)', async () => {
    // next/dist/lib/get-files-in-dir.js: for await over opendir, with
    // isSymbolicLink()/isFile() probing per dirent. opendir was missing
    // entirely — every app-router metadata probe threw (uncached) inside
    // the compile. Locks the exact usage pattern.
    const r = await probe(`
      const fs = require('fs');
      const d = process.cwd() + '/odir';
      fs.mkdirSync(d + '/sub', { recursive: true });
      fs.writeFileSync(d + '/icon.png', 'x');
      fs.writeFileSync(d + '/page.js', 'y');
      const dir = await fs.promises.opendir(d);
      const names = [];
      for await (const ent of dir) {
        if (ent.isSymbolicLink()) continue;
        if (ent.isFile()) names.push(ent.name);
      }
      out.files = names.sort().join(',');
      // read()/close() surface too
      const dir2 = await fs.promises.opendir(d);
      const first = await dir2.read();
      out.readWorks = first !== null && typeof first.name === 'string';
      await dir2.close();
      out.closed = true;
    `);
    expect(r.__err).toBeUndefined();
    expect(r.files).toBe('icon.png,page.js');
    expect(r.readWorks).toBe(true);
    expect(r.closed).toBe(true);
  });

  it('navigability: a FILE as intermediate component makes the path absent', async () => {
    const r = await probe(`
      const fs = require('fs');
      const f = process.cwd() + '/leaf.mjs';
      fs.writeFileSync(f, 'export {}');
      out.bogusExists = fs.existsSync(f + '/package.json');
      out.bogusStat = 'no-throw';
      try { fs.statSync(f + '/package.json'); } catch (e) { out.bogusStat = e.code; }
      out.throwIfNoEntry = fs.statSync(f + '/package.json', { throwIfNoEntry: false }) === undefined;
    `);
    expect(r.__err).toBeUndefined();
    expect(r.bogusExists).toBe(false);
    expect(r.bogusStat).toBe('ENOENT');
    expect(r.throwIfNoEntry).toBe(true);
  });
});

/**
 * fd-based file I/O and the fs entry points the built-in surface census
 * (tests/builtin-surface-census.test.ts) found missing.
 *
 * Before this file: openSync(path, 'r') returned the constant 42, readSync
 * always returned 0, fstatSync reported size 0, callback fs.close never
 * flushed, and fs.read / fs.write / fs.rename (callback forms), symlinkSync,
 * linkSync, mkdtempSync, opendirSync did not exist. The "open, fstat, read
 * into a buffer of that size, close" idiom therefore read nothing, silently.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let kernel: KernelWasm;
let manager: WorkerManager;
let cwd: string;

beforeAll(async () => {
  const compiled = await WebAssembly.compile(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('fs-fd-io');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 30_000);

async function probe(body: string): Promise<Record<string, unknown>> {
  const code = [
    "const fs = require('fs'); const out = {};",
    '(async () => {',
    '  try { ' + body + ' } catch (e) { out.__err = String((e && e.code ? e.code + ": " : "") + ((e && e.message) || e)); }',
    "  process.stdout.write('@@WCRES@@' + JSON.stringify(out) + '@@WCEND@@');",
    '  process.exit(0);',
    '})();',
  ].join('\n');
  const proc = manager.spawn('node', ['-e', code], cwd);
  const reader = (proc.output as ReadableStream<string>).getReader();
  let raw = '';
  for (;;) { const { done, value } = await reader.read(); if (done) break; if (value) raw += value; }
  const m = [...raw.matchAll(/@@WCRES@@([\s\S]*?)@@WCEND@@/g)];
  if (!m.length) throw new Error('no framed result; raw=' + raw.slice(0, 400));
  return JSON.parse(m[m.length - 1][1]) as Record<string, unknown>;
}

describe('reading through a file descriptor', () => {
  it('open → fstat → readSync loop → close reads the whole file and leaves it intact', async () => {
    const out = await probe(`
      const bytes = Buffer.alloc(10000); for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) % 251;
      fs.writeFileSync('fd-read.bin', bytes);
      const fd = fs.openSync('fd-read.bin', 'r');
      out.fdType = typeof fd; out.size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(out.size); let off = 0, n;
      while (off < buf.length && (n = fs.readSync(fd, buf, off, Math.min(4096, buf.length - off), null)) > 0) off += n;
      out.read = off; out.eof = fs.readSync(fd, Buffer.alloc(8), 0, 8, null);
      fs.closeSync(fd);
      out.same = buf.equals(bytes); out.after = fs.readFileSync('fd-read.bin').length;`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ fdType: 'number', size: 10000, read: 10000, eof: 0, same: true, after: 10000 });
  });

  it('a positional read does not move the cursor; the options form works', async () => {
    const out = await probe(`
      fs.writeFileSync('fd-pos.txt', '0123456789abcdef');
      const fd = fs.openSync('fd-pos.txt', 'r'); const b = Buffer.alloc(4);
      fs.readSync(fd, b, 0, 4, 10); out.at10 = b.toString();
      fs.readSync(fd, b, 0, 4, null); out.cursor0 = b.toString();
      fs.readSync(fd, b, 0, 4); out.cursor4 = b.toString();
      const c = Buffer.alloc(3); out.n = fs.readSync(fd, c, { position: 5, length: 3 }); out.opts = c.toString();
      fs.closeSync(fd);`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ at10: 'abcd', cursor0: '0123', cursor4: '4567', n: 3, opts: '567' });
  });

  it('two descriptors on one file have independent cursors', async () => {
    const out = await probe(`
      fs.writeFileSync('fd-two.txt', 'ABCDEFGH');
      const a = fs.openSync('fd-two.txt', 'r'), b = fs.openSync('fd-two.txt', 'r'); out.distinct = a !== b;
      const x = Buffer.alloc(3), y = Buffer.alloc(3);
      fs.readSync(a, x, 0, 3, null); fs.readSync(a, x, 0, 3, null); fs.readSync(b, y, 0, 3, null);
      out.a = x.toString(); out.b = y.toString(); fs.closeSync(a); fs.closeSync(b);`);
    expect(out).toMatchObject({ distinct: true, a: 'DEF', b: 'ABC' });
  });

  it('callback fs.read delivers (err, bytesRead, buffer), asynchronously', async () => {
    const out = await probe(`
      fs.writeFileSync('fd-cb.txt', 'callback-read');
      const fd = fs.openSync('fd-cb.txt', 'r'); let sync = true;
      await new Promise((res, rej) => fs.read(fd, Buffer.alloc(8), 0, 8, 0, (err, n, buf) => { out.sync = sync; if (err) return rej(err); out.n = n; out.text = buf.toString(); res(); }));
      sync = false;
      await new Promise((res, rej) => fs.read(fd, { buffer: Buffer.alloc(4), position: 9 }, (err, n, buf) => err ? rej(err) : (out.optText = buf.toString('utf8', 0, n), res())));
      fs.closeSync(fd);`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ n: 8, text: 'callback', optText: 'read' });
  });

  it('readSync on a descriptor that was never opened throws EBADF', async () => {
    const out = await probe(`try { fs.readSync(987654, Buffer.alloc(1), 0, 1, null); out.threw = false; } catch (e) { out.threw = true; out.code = e.code; }`);
    expect(out).toMatchObject({ threw: true, code: 'EBADF' });
  });
});

describe('writing through a file descriptor', () => {
  it('callback open → write → close actually writes the file', async () => {
    const out = await probe(`
      await new Promise((res, rej) => fs.open('fd-wcb.txt', 'w', (e, fd) => e ? rej(e) :
        fs.write(fd, 'written-by-callbacks', (e2, n) => e2 ? rej(e2) : (out.n = n, fs.close(fd, (e3) => e3 ? rej(e3) : res())))));
      out.text = fs.readFileSync('fd-wcb.txt', 'utf8');`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ n: 20, text: 'written-by-callbacks' });
  });

  it('writeSync(fd, buffer, offset, length) writes only that slice, and copies it', async () => {
    const out = await probe(`
      const fd = fs.openSync('fd-slice.txt', 'w'); const b = Buffer.from('XXhelloYY');
      out.n = fs.writeSync(fd, b, 2, 5); b.fill(0x21);          // caller reuses the buffer
      fs.closeSync(fd); out.text = fs.readFileSync('fd-slice.txt', 'utf8');`);
    expect(out).toMatchObject({ n: 5, text: 'hello' });
  });

  it("'r+' overwrites in place at a position and keeps the rest", async () => {
    const out = await probe(`
      fs.writeFileSync('fd-rw.txt', 'hello world');
      const fd = fs.openSync('fd-rw.txt', 'r+');
      fs.writeSync(fd, 'J', 0); fs.writeSync(fd, Buffer.from('W'), 0, 1, 6);
      const b = Buffer.alloc(5); fs.readSync(fd, b, 0, 5, 0); out.readBack = b.toString();
      fs.closeSync(fd); out.text = fs.readFileSync('fd-rw.txt', 'utf8');`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ readBack: 'Jello', text: 'Jello World' });
  });

  it('numeric open flags are honoured (O_WRONLY|O_CREAT|O_TRUNC, O_RDONLY)', async () => {
    const out = await probe(`
      const c = fs.constants; fs.writeFileSync('fd-num.txt', 'old-old-old');
      const w = fs.openSync('fd-num.txt', c.O_WRONLY | c.O_CREAT | c.O_TRUNC); fs.writeSync(w, 'new'); fs.closeSync(w);
      const r = fs.openSync('fd-num.txt', c.O_RDONLY); const b = Buffer.alloc(16); out.n = fs.readSync(r, b, 0, 16, null); fs.closeSync(r);
      out.text = b.toString('utf8', 0, out.n);`);
    expect(out).toMatchObject({ n: 3, text: 'new' });
  });
});

describe('fs entry points that did not exist', () => {
  it('callback rename', async () => {
    const out = await probe(`
      fs.writeFileSync('rn-a.txt', 'moved');
      await new Promise((res, rej) => fs.rename('rn-a.txt', 'rn-b.txt', (e) => e ? rej(e) : res()));
      out.gone = !fs.existsSync('rn-a.txt'); out.text = fs.readFileSync('rn-b.txt', 'utf8');
      await new Promise((res) => fs.rename('rn-missing.txt', 'x', (e) => { out.code = e && e.code; res(); }));`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ gone: true, text: 'moved', code: 'ENOENT' });
  });

  it('symlinkSync + readlinkSync + read through the link; EEXIST on a taken path', async () => {
    const out = await probe(`
      fs.writeFileSync('ln-target.txt', 'through-link');
      fs.symlinkSync('ln-target.txt', 'ln-link.txt');
      out.link = fs.readlinkSync('ln-link.txt'); out.text = fs.readFileSync('ln-link.txt', 'utf8');
      out.isLink = fs.lstatSync('ln-link.txt').isSymbolicLink();
      try { fs.symlinkSync('ln-target.txt', 'ln-link.txt'); } catch (e) { out.code = e.code; }
      await new Promise((res, rej) => fs.symlink('ln-target.txt', 'ln-link2.txt', (e) => e ? rej(e) : res()));
      out.viaCb = fs.readlinkSync('ln-link2.txt');`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ link: 'ln-target.txt', text: 'through-link', code: 'EEXIST', viaCb: 'ln-target.txt' });
  });

  it('linkSync makes the new path readable; ENOENT / EEXIST like Node', async () => {
    const out = await probe(`
      fs.writeFileSync('hl-a.txt', 'hard-linked');
      fs.linkSync('hl-a.txt', 'hl-b.txt'); out.text = fs.readFileSync('hl-b.txt', 'utf8');
      try { fs.linkSync('hl-missing.txt', 'hl-c.txt'); } catch (e) { out.missing = e.code; }
      try { fs.linkSync('hl-a.txt', 'hl-b.txt'); } catch (e) { out.taken = e.code; }
      await fs.promises.link('hl-a.txt', 'hl-d.txt'); out.viaPromise = fs.readFileSync('hl-d.txt', 'utf8');`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ text: 'hard-linked', missing: 'ENOENT', taken: 'EEXIST', viaPromise: 'hard-linked' });
  });

  it('mkdtempSync creates a unique directory under the prefix', async () => {
    const out = await probe(`
      fs.mkdirSync('tmp-root');
      const a = fs.mkdtempSync('tmp-root/job-'), b = fs.mkdtempSync('tmp-root/job-');
      out.prefix = a.startsWith('tmp-root/job-') && a.length === 'tmp-root/job-'.length + 6; out.unique = a !== b;
      out.isDir = fs.statSync(a).isDirectory() && fs.statSync(b).isDirectory();
      try { fs.mkdtempSync('no-such-parent/job-'); } catch (e) { out.code = e.code; }
      out.cb = await new Promise((res, rej) => fs.mkdtemp('tmp-root/cb-', (e, d) => e ? rej(e) : res(fs.statSync(d).isDirectory())));`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ prefix: true, unique: true, isDir: true, code: 'ENOENT', cb: true });
  });

  it('opendirSync iterates entries synchronously and asynchronously', async () => {
    const out = await probe(`
      fs.mkdirSync('od'); fs.writeFileSync('od/a.txt', '1'); fs.mkdirSync('od/sub');
      const d = fs.opendirSync('od'); const names = []; let e;
      while ((e = d.readSync()) !== null) names.push(e.name + (e.isDirectory() ? '/' : '')); d.closeSync();
      out.sync = names.sort(); const viaIter = [];
      for await (const x of fs.opendirSync('od')) viaIter.push(x.name); out.iter = viaIter.sort();
      out.isDir = fs.opendirSync('od') instanceof fs.Dir;
      try { fs.opendirSync('od-missing'); } catch (err) { out.code = err.code; }`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ sync: ['a.txt', 'sub/'], iter: ['a.txt', 'sub'], isDir: true, code: 'ENOENT' });
  });

  it('ownership calls check the path exists (ownership itself is not stored)', async () => {
    const out = await probe(`
      fs.writeFileSync('own.txt', 'x'); fs.chownSync('own.txt', 1000, 1000); fs.lchownSync('own.txt', 1000, 1000); out.ok = true;
      try { fs.chownSync('own-missing.txt', 1000, 1000); } catch (e) { out.code = e.code; }
      await fs.promises.chown('own.txt', 1000, 1000);
      out.cb = await new Promise((res) => fs.chown('own-missing.txt', 1, 1, (e) => res(e && e.code)));`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ ok: true, code: 'ENOENT', cb: 'ENOENT' });
  });
});

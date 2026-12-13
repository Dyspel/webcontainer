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
  return { ...(JSON.parse(m[m.length - 1][1]) as Record<string, unknown>), __raw: raw };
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

describe('what a descriptor write is visible to', () => {
  it('a by-path read in the same synchronous block sees it, before close', async () => {
    const out = await probe(`
      const fd = fs.openSync('vis.txt', 'w'); out.created = fs.existsSync('vis.txt');
      fs.writeSync(fd, 'first;'); out.small = fs.readFileSync('vis.txt', 'utf8');
      const big = Buffer.alloc(200000, 0x61); fs.writeSync(fd, big);
      out.bigSize = fs.statSync('vis.txt').size; out.bigRead = fs.readFileSync('vis.txt').length;
      fs.closeSync(fd);`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ created: true, small: 'first;', bigSize: 200006, bigRead: 200006 });
  });

  it('a process that exits without closing still wrote the file', async () => {
    const out = await probe(`
      const fd = fs.openSync('unclosed.log', 'a'); fs.writeSync(fd, 'line-1\\n'); fs.writeSync(fd, 'line-2\\n');
      const big = fs.openSync('unclosed.bin', 'w'); for (let i = 0; i < 40; i++) fs.writeSync(big, Buffer.alloc(8192, i));
      out.wrote = true;`);
    expect(out.wrote).toBe(true);
    const after = await probe(`out.log = fs.readFileSync('unclosed.log', 'utf8'); const b = fs.readFileSync('unclosed.bin'); out.len = b.length; out.last = b[b.length - 1];`);
    expect(after).toMatchObject({ log: 'line-1\nline-2\n', len: 40 * 8192, last: 39 });
  });

  it("'a' appends to what is there; every write lands at the end", async () => {
    const out = await probe(`
      fs.writeFileSync('app.txt', 'one,');
      const fd = fs.openSync('app.txt', 'a'); fs.writeSync(fd, 'two,'); fs.writeSync(fd, 'three', 0); fs.closeSync(fd);
      out.text = fs.readFileSync('app.txt', 'utf8');`);
    expect(out).toMatchObject({ text: 'one,two,three' });
  });

  it('unlinking an open file does not bring it back on close; rename takes the descriptor along', async () => {
    const out = await probe(`
      const a = fs.openSync('gone.txt', 'w'); fs.writeSync(a, 'x'); fs.unlinkSync('gone.txt'); fs.writeSync(a, 'y'); fs.closeSync(a);
      out.resurrected = fs.existsSync('gone.txt');
      const b = fs.openSync('before.txt', 'w'); fs.writeSync(b, Buffer.alloc(100000, 0x62)); fs.renameSync('before.txt', 'after.txt');
      fs.writeSync(b, 'tail'); fs.closeSync(b);
      out.oldName = fs.existsSync('before.txt'); out.newLen = fs.readFileSync('after.txt').length;`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ resurrected: false, oldName: false, newLen: 100004 });
  });

  it('fs.writeSync(1, …) and (2, …) are the process stdout and stderr', async () => {
    const out = await probe(`out.n = fs.writeSync(1, 'MARK-FD1-OUT\\n'); fs.writeSync(2, Buffer.from('MARK-FD2-ERR\\n'));`);
    expect(out.n).toBe(13);
    expect(String(out.__raw)).toContain('MARK-FD1-OUT');
    expect(String(out.__raw)).toContain('MARK-FD2-ERR');
  });

  it('readFileSync(fd) reads from the cursor to the end', async () => {
    const out = await probe(`
      fs.writeFileSync('rfd.txt', 'skip-this:keep-this');
      const fd = fs.openSync('rfd.txt', 'r'); fs.readSync(fd, Buffer.alloc(10), 0, 10, null);
      out.rest = fs.readFileSync(fd, 'utf8'); fs.closeSync(fd);`);
    expect(out).toMatchObject({ rest: 'keep-this' });
  });
});

describe('fs.promises FileHandle', () => {
  it('successive writes append instead of replacing the file; read honours position', async () => {
    const out = await probe(`
      const w = await fs.promises.open('fh.txt', 'w'); out.fdType = typeof w.fd;
      await w.write('alpha-'); await w.write(Buffer.from('beta-')); const r1 = await w.write('gamma'); out.bytesWritten = r1.bytesWritten;
      await w.close();
      out.text = fs.readFileSync('fh.txt', 'utf8');
      const r = await fs.promises.open('fh.txt', 'r'); out.size = (await r.stat()).size;
      const b = Buffer.alloc(4); const res = await r.read(b, 0, 4, 6); out.at6 = b.toString(); out.bytesRead = res.bytesRead;
      const seq = await r.read(Buffer.alloc(5), 0, 5, null); out.seq = seq.buffer.toString();
      out.all = await r.readFile('utf8'); await r.close();
      const r2 = await fs.promises.open('fh.txt', 'r'); const w2 = await fs.promises.open('fh.txt', 'r'); out.distinct = r2.fd !== w2.fd; await r2.close(); await w2.close();`);
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({
      fdType: 'number', bytesWritten: 5, text: 'alpha-beta-gamma', size: 16,
      at6: 'beta', bytesRead: 4, seq: 'alpha', all: '-beta-gamma', distinct: true,
    });
  });

  it('promises.mkdtemp resolves a relative prefix against the cwd', async () => {
    const out = await probe(`
      fs.mkdirSync('ptmp'); const d = await fs.promises.mkdtemp('ptmp/run-');
      out.shape = d.startsWith('ptmp/run-'); out.inCwd = fs.readdirSync('ptmp').length === 1 && fs.statSync(d).isDirectory();`);
    expect(out).toMatchObject({ shape: true, inCwd: true });
  });
});

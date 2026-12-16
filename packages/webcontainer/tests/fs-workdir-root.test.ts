/**
 * Upstream parity: the public `fs` API, `mount({ mountPoint })` and
 * `export(path)` are rooted at the container's workdir. `/package.json`
 * means `<workdir>/package.json`, exactly like `package.json`, and `..`
 * cannot climb out of the workdir. Absolute paths that already name a
 * location inside the workdir (`/home/project/x`) are kept as they are.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';
import { resolveFsPath } from '../src/workdir-path.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

beforeAll(async () => {
  await precompileKernel(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
}, 30_000);

describe('resolveFsPath', () => {
  const wd = '/home/project';
  it.each([
    ['package.json', '/home/project/package.json'],
    ['/package.json', '/home/project/package.json'],
    ['./src/../a.txt', '/home/project/a.txt'],
    ['/', '/home/project'],
    ['.', '/home/project'],
    ['', '/home/project'],
    ['../../etc/passwd', '/home/project/etc/passwd'],
    ['/home/project', '/home/project'],
    ['/home/project/src/x.ts', '/home/project/src/x.ts'],
    ['/home/projects/x', '/home/project/home/projects/x'],
    ['/tmp/x', '/home/project/tmp/x'],
  ])('%s -> %s', (input, expected) => {
    expect(resolveFsPath(wd, input)).toBe(expected);
  });
});

describe('WebContainer fs is rooted at the workdir', () => {
  it('a leading slash reads the workdir file', async () => {
    const c = await WebContainer.boot();
    try {
      await c.mount({ 'package.json': { file: { contents: '{"name":"p"}' } } });
      expect(await c.fs.readFile('/package.json', 'utf-8')).toBe('{"name":"p"}');
      expect(await c.fs.readdir('/')).toEqual(await c.fs.readdir('.'));
      await c.fs.writeFile('/b.txt', 'B');
      expect(await c.fs.readFile('b.txt', 'utf-8')).toBe('B');
      // The guest sees the same file in its cwd.
      const p = await c.spawn('node', ['-e', "process.stdout.write(require('fs').readFileSync('b.txt','utf8'))"]);
      let out = '';
      p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
      expect(await p.exit).toBe(0);
      expect(out).toContain('B');
    } finally {
      c.teardown();
    }
  });

  it('mount({ mountPoint }) is relative to the workdir, with or without a slash', async () => {
    const c = await WebContainer.boot();
    try {
      await c.mount({ 'a.txt': { file: { contents: 'A' } } }, { mountPoint: 'mnt' });
      await c.mount({ 'b.txt': { file: { contents: 'B' } } }, { mountPoint: '/mnt2' });
      expect(await c.fs.readFile('mnt/a.txt', 'utf-8')).toBe('A');
      expect(await c.fs.readFile('mnt2/b.txt', 'utf-8')).toBe('B');
      expect(c.workdir).toBe('/home/project');
      expect(await c.fs.readFile(`${c.workdir}/mnt2/b.txt`, 'utf-8')).toBe('B');
    } finally {
      c.teardown();
    }
  });

  it('export("/sub") exports the workdir subdirectory', async () => {
    const c = await WebContainer.boot();
    try {
      await c.mount({ sub: { directory: { 'x.txt': { file: { contents: 'X' } } } } });
      const tree = (await c.export('/sub')) as Record<string, { file?: { contents: unknown } }>;
      expect(Object.keys(tree)).toEqual(['x.txt']);
    } finally {
      c.teardown();
    }
  });

  it('watch("/") sees a guest write in the workdir', async () => {
    const c = await WebContainer.boot();
    try {
      const seen: string[] = [];
      const w = c.fs.watch('/', { recursive: true }, (_e, f) => seen.push(String(f)));
      const p = await c.spawn('node', ['-e', "require('fs').writeFileSync('guest.txt','g')"]);
      expect(await p.exit).toBe(0);
      const until = Date.now() + 3000;
      while (!seen.includes('guest.txt') && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
      w.close();
      expect(seen).toContain('guest.txt');
    } finally {
      c.teardown();
    }
  });
});

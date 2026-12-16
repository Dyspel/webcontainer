/**
 * Upstream parity: spawn(…, { terminal: { cols, rows } }) and
 * process.resize() reach a running node process — process.stdout.columns
 * and rows, getWindowSize(), the 'resize' event on stdout, and SIGWINCH —
 * including a node started from the interactive shell.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

beforeAll(async () => {
  await precompileKernel(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
}, 30_000);

const SCRIPT = [
  "console.log('START', process.stdout.columns, process.stdout.rows, JSON.stringify(process.stdout.getWindowSize()), process.stderr.columns);",
  "let n = 0; const done = () => { if (++n === 2) process.exit(0); };",
  "process.stdout.on('resize', () => { console.log('RESIZE', process.stdout.columns, process.stdout.rows); done(); });",
  "process.on('SIGWINCH', () => { console.log('SIGWINCH'); done(); });",
  "console.log('READY');",
  "setTimeout(() => { console.log('TIMEOUT'); process.exit(1); }, 5000);",
].join('\n');

async function until(get: () => string, needle: string, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!get().includes(needle) && Date.now() < end) await new Promise((r) => setTimeout(r, 20));
}

describe('terminal size reaches node', () => {
  it('spawn terminal size and resize()', async () => {
    const c = (await WebContainer.boot()) as WebContainer;
    try {
      await c.fs.writeFile('tty.js', SCRIPT);
      const p = await c.spawn('node', ['tty.js'], { terminal: { cols: 33, rows: 11 } });
      let out = '';
      void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
      await until(() => out, 'READY');
      p.resize({ cols: 50, rows: 20 });
      expect(await p.exit).toBe(0);
      expect(out).toContain('START 33 11 [33,11] 33');
      expect(out).toContain('RESIZE 50 20');
      expect(out).toContain('SIGWINCH');
    } finally {
      c.teardown();
    }
  });

  it('node started from the interactive shell gets the size and the resize', async () => {
    const c = (await WebContainer.boot()) as WebContainer;
    try {
      await c.fs.writeFile('tty.js', SCRIPT);
      const sh = await c.spawn('jsh', [], { terminal: { cols: 70, rows: 21 } });
      let out = '';
      void sh.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
      const w = sh.input.getWriter();
      await w.write('node tty.js\r');
      await until(() => out, 'READY');
      sh.resize({ cols: 90, rows: 30 });
      await until(() => out, 'SIGWINCH');
      await until(() => out, 'RESIZE');
      expect(out).toContain('START 70 21');
      expect(out).toContain('RESIZE 90 30');
      expect(out).toContain('SIGWINCH');
      await w.write('exit\r');
    } finally {
      c.teardown();
    }
  });

  it('without a terminal size node keeps its 120 x 40 default', async () => {
    const c = (await WebContainer.boot()) as WebContainer;
    try {
      const p = await c.spawn('node', ['-e', "console.log('SIZE', process.stdout.columns, process.stdout.rows)"]);
      let out = '';
      void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
      expect(await p.exit).toBe(0);
      await new Promise((r) => setTimeout(r, 20));
      expect(out).toContain('SIZE 120 40');
    } finally {
      c.teardown();
    }
  });
});

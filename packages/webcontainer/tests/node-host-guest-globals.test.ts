/**
 * A guest process running in a Node host's realm must not leave its globals
 * on the host. Before the fix one `node -e 1` left ~100 keys behind
 * (`window`, `document`, `location`, `require`, HTMLElement…), so the next
 * `WebContainer.boot()` saw a `document` and took the browser path.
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

async function run(c: WebContainer, code: string): Promise<{ code: number; out: string }> {
  const p = await c.spawn('node', ['-e', code]);
  let out = '';
  void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
  const exit = await p.exit;
  await new Promise((r) => setTimeout(r, 20));
  return { code: exit, out };
}

describe('guest globals stay with the guest in a Node host', () => {
  it('the host sees none of the globals a guest installs or adds', async () => {
    const g = globalThis as Record<string, unknown>;
    const before = new Set(Reflect.ownKeys(globalThis).filter((k) => typeof g[k as string] !== 'undefined'));
    const c = (await WebContainer.boot()) as WebContainer;
    try {
      const r = await run(c, "globalThis.myGuestThing = 42; setTimeout(() => console.log('later', typeof myGuestThing), 5)");
      expect(r.code).toBe(0);
      // The guest itself still sees its own additions, also from a timer.
      expect(r.out).toContain('later number');
      expect(typeof g.document).toBe('undefined');
      expect(typeof g.window).toBe('undefined');
      expect(typeof g.location).toBe('undefined');
      expect(typeof g.myGuestThing).toBe('undefined');
      const leaked = Reflect.ownKeys(globalThis).filter((k) =>
        !before.has(k) && typeof k === 'string' && !k.startsWith('__wc') && !k.startsWith('__webcontainer') &&
        typeof g[k] !== 'undefined');
      expect(leaked).toEqual([]);
    } finally {
      c.teardown();
    }
  });

  it('a second boot after a guest ran stays on the Node path and works', async () => {
    const a = (await WebContainer.boot()) as WebContainer;
    expect((await run(a, 'console.log(1)')).code).toBe(0);
    a.teardown();
    const b = await WebContainer.boot();
    try {
      expect(b).toBeInstanceOf(WebContainer);
      const r = await run(b as WebContainer, "console.log('second', typeof require)");
      expect(r.out).toContain('second function');
    } finally {
      b.teardown();
    }
  });

  it('two guests keep separate values for the same global', async () => {
    const c = (await WebContainer.boot()) as WebContainer;
    try {
      const a = await run(c, "globalThis.shared = 'A'; console.log(globalThis.shared)");
      const b = await run(c, "console.log(String(globalThis.shared))");
      expect(a.out).toContain('A');
      expect(b.out).toContain('undefined');
    } finally {
      c.teardown();
    }
  });
});

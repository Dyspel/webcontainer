/**
 * ESM `import … from 'file:///…'` in a guest. Node accepts file URLs as ESM
 * specifiers, and nitro's dev bundle (.nuxt/dev/index.mjs) imports its
 * externals that way: `import … from 'file:///home/project/node_modules/h3/…'`.
 * The ESM→CJS transform turned that into `require('file:///…')`, which failed
 * with "Cannot find module", so every nuxt dev request answered 500.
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

async function run(files: Record<string, string>, entry: string): Promise<{ code: number; out: string }> {
  const c = (await WebContainer.boot()) as WebContainer;
  try {
    const tree: Record<string, unknown> = {};
    for (const [name, contents] of Object.entries(files)) {
      const parts = name.split('/');
      let node = tree as Record<string, { directory: Record<string, unknown> }>;
      for (const dir of parts.slice(0, -1)) {
        node[dir] ??= { directory: {} };
        node = node[dir].directory as typeof node;
      }
      (node as Record<string, unknown>)[parts[parts.length - 1]] = { file: { contents } };
    }
    await c.mount(tree as never);
    const p = await c.spawn('node', [entry]);
    let out = '';
    void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
    const code = await p.exit;
    await new Promise((r) => setTimeout(r, 20));
    return { code, out };
  } finally {
    c.teardown();
  }
}

describe('ESM imports from file: URLs', () => {
  it('import, export-from and export-star accept a file URL, percent-decoded', async () => {
    const { code, out } = await run({
      'lib/my dep.mjs': 'export const a = 1; export default "def";',
      'lib/b.mjs': 'export const b = 2;',
      'lib/c.mjs': 'export const c = 3;',
      'mid.mjs': [
        "export { b } from 'file:///home/project/lib/b.mjs';",
        "export * from 'file:///home/project/lib/c.mjs';",
      ].join('\n'),
      'main.mjs': [
        "import def, { a } from 'file:///home/project/lib/my%20dep.mjs';",
        "import { b, c } from './mid.mjs';",
        "console.log('RESULT ' + JSON.stringify({ a, def, b, c }));",
      ].join('\n'),
    }, 'main.mjs');
    expect(code, out).toBe(0);
    const line = out.split('\n').find((l) => l.startsWith('RESULT '));
    expect(line, out).toBeTruthy();
    expect(JSON.parse(line!.slice(7))).toEqual({ a: 1, def: 'def', b: 2, c: 3 });
  });

  it('require() of a file URL still fails, as in Node', async () => {
    const { code, out } = await run({
      'x.js': 'module.exports = 1;',
      'main.js': "try { require('file:///home/project/x.js'); console.log('LOADED'); } catch (e) { console.log('THREW ' + e.code); }",
    }, 'main.js');
    expect(code, out).toBe(0);
    expect(out).toContain('THREW MODULE_NOT_FOUND');
  });
});

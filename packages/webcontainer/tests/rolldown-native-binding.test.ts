/**
 * A `node_modules` installed on Linux carries rolldown's native binding next
 * to its wasm one. rolldown's loader takes the wasm one only when requiring
 * the native one fails; ours answered with a stand-in parser, so `vite` 8
 * failed while loading unless NAPI_RS_FORCE_WASI was set.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';

beforeAll(async () => {
  await precompileKernel(readFileSync(new URL('../wasm/webcontainer_kernel_bg.wasm', import.meta.url)));
}, 30_000);

const file = (contents: string) => ({ file: { contents } });
const pkg = (main: string, code: string) => ({ directory: { 'package.json': file(JSON.stringify({ main })), [main]: file(code) } });

async function probe(bindings: object): Promise<string> {
  const c = (await WebContainer.boot()) as WebContainer;
  try {
    await c.mount({
      'main.js': file("try { console.log('GOT', require('@rolldown/binding-linux-x64-gnu').native); } catch (e) { console.log('THREW', e.code); }"),
      node_modules: { directory: { '@rolldown': { directory: bindings as never } } },
    });
    const p = await c.spawn('node', ['main.js']);
    let out = '';
    void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
    await p.exit;
    await new Promise((r) => setTimeout(r, 20));
    return out;
  } finally { c.teardown(); }
}

describe('rolldown native binding', () => {
  const native = pkg('rolldown.node', 'not a module');
  it('is missing when the wasm build is there', async () => {
    const out = await probe({ 'binding-linux-x64-gnu': native, 'binding-wasm32-wasi': pkg('index.js', 'module.exports = {}') });
    expect(out).toContain('THREW MODULE_NOT_FOUND');
  }, 20_000);

  it('still gets the stand-in parser without it', async () => {
    expect(await probe({ 'binding-linux-x64-gnu': native })).toContain('GOT');
  }, 20_000);
});

/**
 * `port.ref()` keeps a process alive, as in Node.
 *
 * emnapi relies on it while a wasm addon works on its pool threads. Without
 * it vite 8's process was ended as idle, with code 0, before its server was
 * listening, whenever rolldown's start-up work outlasted the grace period.
 *
 * `Atomics.waitAsync` stands in for that work: asynchronous, and nothing the
 * runtime tracks.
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

const work = (release: string) => `
const view = new Int32Array(new SharedArrayBuffer(4));
const { port1, port2 } = new MessageChannel();
port1.ref();
port1.ref();
Atomics.waitAsync(view, 0, 0, 900).value.then(() => { console.log('WORK DONE'); ${release} });
`;

async function run(source: string): Promise<{ code: unknown; out: string }> {
  const c = (await WebContainer.boot()) as WebContainer;
  try {
    await c.mount({ 'main.js': { file: { contents: source } } });
    const p = await c.spawn('node', ['main.js']);
    let out = '';
    void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
    const code = await Promise.race([p.exit, new Promise((r) => setTimeout(() => r('no exit'), 8_000))]);
    await new Promise((r) => setTimeout(r, 20));
    return { code, out };
  } finally {
    c.teardown();
  }
}

describe('MessagePort ref()', () => {
  it.each([
    ['the global MessageChannel, until unref()', work('port1.unref();')],
    ['the global MessageChannel, until the other port closes', work('port2.close();')],
    ['worker_threads.MessageChannel', `const { MessageChannel } = require('worker_threads');${work('port1.unref();')}`],
  ])('keeps the process alive: %s', async (_name, source) => {
    const { code, out } = await run(source);
    expect(out).toContain('WORK DONE');
    expect(code).toBe(0);
  }, 20_000);

  it('an unreferenced channel does not', async () => {
    const { code } = await run('const { port1 } = new MessageChannel(); port1.unref(); console.log("x");');
    expect(code).toBe(0);
  }, 20_000);

  it('a module may declare its own MessageChannel', async () => {
    const { code, out } = await run('const a = 1, MessageChannel = class { ok = a; }; console.log("own", new MessageChannel().ok);');
    expect(out).toContain('own 1');
    expect(code).toBe(0);
  }, 20_000);
});

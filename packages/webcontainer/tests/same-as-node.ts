/**
 * Run one program in real Node and in a container. It prints its results as
 * a line `@@<json>`; callers compare the two.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';

function results(out: string): Record<string, unknown> {
  const line = out.replace(/\r/g, '').split('\n').find((l) => l.startsWith('@@'));
  if (!line) throw new Error(`no result in: ${out.slice(-2000)}`);
  return JSON.parse(line.slice(2)) as Record<string, unknown>;
}

export const loadKernel = () =>
  precompileKernel(readFileSync(new URL('../wasm/webcontainer_kernel_bg.wasm', import.meta.url)));

export async function runInBoth(program: string): Promise<{ real: Record<string, unknown>; ours: Record<string, unknown> }> {
  const real = results(execFileSync(process.execPath, ['-e', program], { encoding: 'utf8' }));
  const c = (await WebContainer.boot()) as WebContainer;
  try {
    await c.mount({ 'main.js': { file: { contents: program } } });
    const p = await c.spawn('node', ['main.js']);
    let out = '';
    const drained = p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
    await p.exit;
    await drained;
    return { real, ours: results(out) };
  } finally { c.teardown(); }
}

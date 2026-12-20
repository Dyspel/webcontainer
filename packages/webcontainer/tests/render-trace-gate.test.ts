/**
 * The [wc-render] diagnostics write into the guest's stderr, so only the
 * explicit switches turn them on (WC_DEBUG_RENDER=1, or
 * globalThis.__wc_debug_render = true). The Next.js package patches create
 * globalThis.__wc_trace_log as they run, and its existence used to count as
 * a switch: a fresh `next dev` printed `[wc-render] evalModule …` for every
 * module and `[wc-fs-stat-throw]` for every missing file into the user's
 * terminal. Found by a fresh app that installed 0.1.0-rc.8.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { WebContainer } from '../src/webcontainer.js';
import { loadKernel } from './same-as-node.js';

const PROGRAM = String.raw`
globalThis.__wc_trace_log = [];
const fs = require('fs');
try { fs.statSync('/home/project/nope/deeper'); } catch {}
try { fs.statSync('/home/project/nope.txt'); } catch {}
require('./dep.js');
console.log('done');
`;

async function run(env: Record<string, string>): Promise<string> {
  const c = (await WebContainer.boot()) as WebContainer;
  try {
    await c.mount({ 'main.js': { file: { contents: PROGRAM } }, 'dep.js': { file: { contents: 'module.exports = 1;' } } });
    const p = await c.spawn('node', ['main.js'], { env });
    let out = '';
    const drained = p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
    await p.exit;
    await drained;
    return out;
  } finally { c.teardown(); }
}

describe('[wc-render] diagnostics stay off unless asked for', () => {
  beforeAll(loadKernel, 60_000);

  it('a trace array alone prints nothing', async () => {
    const out = await run({});
    expect(out).toContain('done');
    expect(out).not.toMatch(/\[wc-/);
  }, 60_000);

  it('WC_DEBUG_RENDER=1 still turns them on', async () => {
    const out = await run({ WC_DEBUG_RENDER: '1' });
    expect(out).toContain('done');
    expect(out).toMatch(/\[wc-render\] evalModule .*dep\.js/);
  }, 60_000);
});

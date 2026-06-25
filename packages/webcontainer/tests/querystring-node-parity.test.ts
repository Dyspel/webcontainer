/**
 * querystring builtin — Node parity for array values.
 *
 * Node's querystring.stringify emits repeated keys for arrays
 * (a=1&a=2), and parse aggregates repeated keys back into arrays. Our
 * URLSearchParams shortcuts broke both directions: stringify coerced
 * ['tsx','ts'] into ONE comma-joined param and parse kept only the
 * last repeated key.
 *
 * Real-world victim: Next.js builds every app-router webpack entry as
 * `next-app-loader?${stringify(loaderOptions)}!` with
 * pageExtensions: ['tsx','ts','jsx','js']. The comma-joined value came
 * back a STRING, so next-app-loader's `pageExtensions.map` threw —
 * every app-route compile and every post-edit rebuild answered 500.
 *
 * Same boot/probe harness as require-cache-live.test.ts.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernel: KernelWasm;
let manager: WorkerManager;
let cwd: string;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('querystring-parity');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 30_000);

async function readAllOutput(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch { /* closed */ }
  reader.releaseLock();
  return chunks.join('');
}

async function probe(body: string): Promise<Record<string, unknown>> {
  const code = `
    const out = {};
    (async () => {
      try { ${body} } catch (e) { out.__err = String((e && e.stack) || e); }
      process.stdout.write('@@WCRES@@' + JSON.stringify(out) + '@@WCEND@@');
    })();
  `;
  const proc = manager.spawn('node', ['-e', code], cwd);
  const raw = await readAllOutput(proc);
  const matches = [...raw.matchAll(/@@WCRES@@([\s\S]*?)@@WCEND@@/g)];
  if (matches.length === 0) {
    throw new Error('probe produced no framed result; tail: ' + raw.slice(-400));
  }
  return JSON.parse(matches[matches.length - 1][1]) as Record<string, unknown>;
}

describe('querystring Node parity', () => {
  it('stringify emits repeated keys for arrays; parse aggregates them back', async () => {
    const r = await probe(`
      const qs = require('querystring');
      // The exact Next.js app-loader options shape.
      out.s = qs.stringify({ name: 'app/about/page', pageExtensions: ['tsx','ts','jsx','js'] });
      const back = qs.parse(out.s);
      out.isArray = Array.isArray(back.pageExtensions);
      out.roundTrip = JSON.stringify(back.pageExtensions);
      out.single = JSON.stringify(qs.parse('a=1&b=2'));
    `);
    expect(r.__err).toBeUndefined();
    expect(r.s).toBe('name=app%2Fabout%2Fpage&pageExtensions=tsx&pageExtensions=ts&pageExtensions=jsx&pageExtensions=js');
    expect(r.isArray).toBe(true);
    expect(r.roundTrip).toBe('["tsx","ts","jsx","js"]');
    expect(r.single).toBe('{"a":"1","b":"2"}');
  });

  it('edge cases: empty input, encode/decode aliases, escape/unescape', async () => {
    const r = await probe(`
      const qs = require('querystring');
      out.empty = JSON.stringify(qs.parse(''));
      out.nul = qs.stringify();
      out.enc = qs.encode({ x: [1, 2] });
      out.dec = JSON.stringify(qs.decode('x=1&x=2'));
      out.esc = qs.escape('a b/c');
      out.unesc = qs.unescape('a%20b%2Fc');
    `);
    expect(r.__err).toBeUndefined();
    expect(r.empty).toBe('{}');
    expect(r.nul).toBe('');
    expect(r.enc).toBe('x=1&x=2');
    expect(r.dec).toBe('{"x":["1","2"]}');
    expect(r.esc).toBe('a%20b%2Fc');
    expect(r.unesc).toBe('a b/c');
  });
});

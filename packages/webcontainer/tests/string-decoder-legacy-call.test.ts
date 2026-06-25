/**
 * StringDecoder supports legacy function-style inheritance.
 *
 * iconv-lite (bundled inside next/dist/compiled/raw-body and shipped
 * standalone by countless streams-era packages) subclasses via:
 *
 *   function InternalDecoder(options, codec) {
 *     StringDecoder.call(this, codec.enc);
 *   }
 *   InternalDecoder.prototype = StringDecoder.prototype;
 *
 * Our previous ES-class implementation threw "Class constructor
 * StringDecoder cannot be invoked without 'new'" on that .call — which
 * surfaced as EVERY Next.js API route responding 400 "Invalid body"
 * (raw-body's decoder construction died before reading the stream).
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
  kernel = new wasmModule.Kernel('string-decoder-legacy');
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

describe('string_decoder legacy-call contract (iconv-lite inheritance)', () => {
  it('StringDecoder.call(this, enc) initializes a foreign receiver', async () => {
    const r = await probe(`
      const { StringDecoder } = require('string_decoder');
      function InternalDecoder(enc) { StringDecoder.call(this, enc); }
      InternalDecoder.prototype = StringDecoder.prototype;
      const d = new InternalDecoder('utf8');
      const bytes = Buffer.from('héllo wörld');
      out.whole = d.write(bytes) + d.end();
      // Split a 2-byte UTF-8 char across chunks — state must carry.
      const d2 = new InternalDecoder('utf8');
      out.split = d2.write(bytes.subarray(0, 2)) + d2.write(bytes.subarray(2)) + d2.end();
    `);
    expect(r.__err).toBeUndefined();
    expect(r.whole).toBe('héllo wörld');
    expect(r.split).toBe('héllo wörld');
  });

  it('new StringDecoder() still works; binary/ucs2 aliases normalize', async () => {
    const r = await probe(`
      const { StringDecoder } = require('string_decoder');
      const d = new StringDecoder('utf8');
      out.basic = d.write(Buffer.from('abc')) + d.end();
      out.binaryOk = true;
      try { new StringDecoder('binary').write(Buffer.from([0xe9])); }
      catch (e) { out.binaryOk = false; }
      out.ucs2 = new StringDecoder('ucs2').write(Buffer.from('hi', 'utf16le'));
    `);
    expect(r.__err).toBeUndefined();
    expect(r.basic).toBe('abc');
    expect(r.binaryOk).toBe(true);
    expect(r.ucs2).toBe('hi');
  });
});

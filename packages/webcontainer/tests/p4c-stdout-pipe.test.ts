/**
 * P4c — `stream.pipe(process.stdout)` must not crash.
 *
 * Node's `Readable.pipe(dest)` calls `dest.end()` when the source ends. Our
 * process.stdout/stderr shims exposed write/on/once/off/emit but no `end`,
 * so any pipe into them threw `dest.end is not a function`. Found while
 * driving `next build`, which pipes build output to stdout and produced that
 * error repeatedly in the browser console (P4c run, 2026-07-27).
 *
 * Regression-locks the writable surface a pipe destination needs.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let kernelModule: {
  default: (m: WebAssembly.Module) => Promise<void>;
  Kernel: new (workdir: string) => KernelWasm;
};

beforeAll(async () => {
  const bytes = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(bytes);
  kernelModule = (await import(/* @vite-ignore */ join(__dirname, '../wasm/webcontainer_kernel.js'))) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function newContainer(workdir: string): WebContainer {
  try { (WebContainer as unknown as { instance: null }).instance = null; } catch { /* private */ }
  const kernel = new kernelModule.Kernel(workdir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (WebContainer as any)(kernel);
}

async function drain(proc: { output: ReadableStream<string> }): Promise<string> {
  let out = '';
  const reader = proc.output.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  return out;
}

describe('P4c: piping into process.stdout / stderr', () => {
  it('Readable.pipe(process.stdout) delivers data and ends without throwing', async () => {
    const container = newContainer('p4c-pipe-stdout');
    await container.mount({});

    const proc = await container.spawn('node', ['-e', `
      const { Readable } = require('stream');
      process.on('uncaughtException', (e) => {
        console.log('PIPE_ERROR ' + String(e && e.message));
        process.exit(1);
      });
      const r = Readable.from(['PIPED_A', 'PIPED_B']);
      r.on('end', () => setTimeout(() => console.log('PIPE_DONE'), 10));
      r.pipe(process.stdout);
    `]);
    const out = await drain(proc);
    await proc.exit;

    expect(out, `pipe threw: ${out.slice(0, 400)}`).not.toContain('PIPE_ERROR');
    expect(out, 'piped chunks missing').toContain('PIPED_A');
    expect(out).toContain('PIPED_B');
    expect(out, 'source never reached end (dest.end likely threw)').toContain('PIPE_DONE');
  }, 60_000);

  it('process.stdout exposes the writable methods a pipe destination needs', async () => {
    const container = newContainer('p4c-stdout-surface');
    await container.mount({});
    const proc = await container.spawn('node', ['-e', `
      const s = process.stdout, e = process.stderr;
      const shape = (o) => ['write','end','cork','uncork','destroy','on','once','removeListener']
        .filter((m) => typeof o[m] !== 'function');
      console.log('RESULT ' + JSON.stringify({ stdoutMissing: shape(s), stderrMissing: shape(e) }));
    `]);
    const out = await drain(proc);
    await proc.exit;

    const line = out.split('\n').find((l) => l.includes('RESULT ')) ?? '';
    const r = line ? JSON.parse(line.slice(line.indexOf('{'))) : null;
    expect(r, `no RESULT; output:\n${out.slice(0, 400)}`).toBeTruthy();
    expect(r.stdoutMissing, `process.stdout missing: ${r.stdoutMissing}`).toEqual([]);
    expect(r.stderrMissing, `process.stderr missing: ${r.stderrMissing}`).toEqual([]);
  }, 60_000);

  it('end(chunk) writes the final chunk and invokes its callback', async () => {
    const container = newContainer('p4c-stdout-endchunk');
    await container.mount({});
    const proc = await container.spawn('node', ['-e', `
      process.stdout.end('FINAL_CHUNK', () => console.log('END_CB_FIRED'));
    `]);
    const out = await drain(proc);
    await proc.exit;
    expect(out).toContain('FINAL_CHUNK');
    expect(out).toContain('END_CB_FIRED');
  }, 60_000);
});

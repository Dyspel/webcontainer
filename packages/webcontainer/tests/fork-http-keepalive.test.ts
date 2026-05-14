/**
 * Forked child running an HTTP server must stay alive past its
 * synchronous setup — the listen() handle should pin the child's
 * cooperative-drain so the parent can receive 'message' events from
 * the child after the server is ready (Next.js dev-server pattern).
 *
 * Closes the "HTTP-server keepalive pin" follow-up from R1: this
 * verifies that fork+listen+IPC together don't trip over each other.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

async function readAll(proc: { exit: Promise<number>; output: ReadableStream<string> }): Promise<string> {
  let out = '';
  const reader = proc.output.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  await proc.exit;
  return out;
}

function setup(workdir: string) {
  const kernel = new kernelModule.Kernel(workdir);
  const manager = new WorkerManager(kernel);
  return { kernel, manager };
}

describe('fork + HTTP keepalive', () => {
  it('Next.js dev-server pattern: child sends nextServerReady, parent waits for it, then kills', async () => {
    // Mirror of Next.js's cli/next-dev.js → spawns start-server child,
    // waits for child.on('message', {nextServerReady:true}), then
    // returns. We replicate the structure: child listens AND sends
    // nextServerReady; parent waits on the message; once received, it
    // SIGTERMs the child (real Next.js leaves it running, but our test
    // needs the child to exit so the parent can exit cleanly).
    const { kernel, manager } = setup('fork-nextjs');
    kernel.fs_write_file_str('/home/fork-nextjs/child.js', `
      const http = require('http');
      const server = http.createServer((req, res) => res.end('hello'));
      server.listen(0, () => {
        const port = server.address().port;
        process.send({ nextServerReady: true, port });
      });
      process.on('SIGTERM', () => {
        server.close(() => process.exit(0));
      });
    `);
    kernel.fs_write_file_str('/home/fork-nextjs/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/fork-nextjs/child.js');
      let serverPort = null;
      child.on('message', (m) => {
        if (m && m.nextServerReady) {
          serverPort = m.port;
          process.stdout.write('READY port=' + m.port + '\\n');
          child.kill('SIGTERM');
        }
      });
      child.on('exit', (code) => {
        process.stdout.write('child exit ' + code + '\\n');
        process.exit(0);
      });
      setTimeout(() => {
        process.stdout.write('PARENT_TIMEOUT\\n');
        process.exit(1);
      }, 4000);
    `);
    const proc = manager.spawn('node', ['/home/fork-nextjs/parent.js'], '/home/fork-nextjs');
    const out = await readAll(proc);
    expect(out).toMatch(/READY port=\d+/);
    expect(out).toContain('child exit 0');
    expect(out).not.toContain('PARENT_TIMEOUT');
  }, 15_000);

  it('child running http.createServer().listen() stays alive, signals via process.send', async () => {
    const { kernel, manager } = setup('fork-http');
    kernel.fs_write_file_str('/home/fork-http/child.js', `
      const http = require('http');
      const server = http.createServer((req, res) => res.end('ok'));
      server.listen(0, () => {
        // Signal the parent we're ready. The synchronous code path is
        // done at this point; if the runtime doesn't honor the listen()
        // handle, the message never lands because the child exits first.
        process.send({ ready: true });
      });
      // Exit only when explicitly disconnected.
      process.on('disconnect', () => process.exit(0));
    `);
    kernel.fs_write_file_str('/home/fork-http/parent.js', `
      const cp = require('child_process');
      const child = cp.fork('/home/fork-http/child.js');
      child.on('message', (m) => {
        if (m && m.ready) {
          process.stdout.write('parent saw ready\\n');
          child.disconnect();
        }
      });
      child.on('exit', (code) => {
        process.stdout.write('child exited ' + code + '\\n');
        process.exit(0);
      });
      // Safety net: if the child never sends 'ready' within 4 s, the
      // keepalive isn't working and the test should fail with a clear
      // signature rather than hanging.
      setTimeout(() => {
        process.stdout.write('PARENT_TIMEOUT\\n');
        process.exit(1);
      }, 4000);
    `);
    const proc = manager.spawn('node', ['/home/fork-http/parent.js'], '/home/fork-http');
    const out = await readAll(proc);
    expect(out).toContain('parent saw ready');
    expect(out).toContain('child exited 0');
    expect(out).not.toContain('PARENT_TIMEOUT');
  }, 15_000);
});

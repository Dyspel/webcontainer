/**
 * container.exec() through the isolation bridge, in Node: the REAL guest
 * (startRuntimeHost around a real-WASM WebContainer) against the REAL host
 * proxy (IsolatedWebContainer) over a MessageChannel — everything the
 * sandboxed iframe adds except the iframe itself.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { startRuntimeHost } from '../src/isolation/runtime-host.js';
import { IsolatedWebContainer } from '../src/isolation/isolated-container.js';
import { Rpc, negotiate } from '../src/isolation/rpc.js';
import type { PortLike } from '../src/isolation/rpc.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let iso: IsolatedWebContainer;
let guest: WebContainer;
let channel: MessageChannel;

beforeAll(async () => {
  const compiled = await WebAssembly.compile(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
  const km = (await import(join(__dirname, '../wasm/webcontainer_kernel.js'))) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (w: string) => KernelWasm;
  };
  await km.default(compiled);
  channel = new MessageChannel();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  guest = new (WebContainer as any)(new km.Kernel('iso-exec'));
  (globalThis as Record<string, unknown>).__webcontainerPort = channel.port1;
  const guestUp = startRuntimeHost(guest);
  await negotiate(channel.port2 as unknown as PortLike, { initiate: true });
  await guestUp;
  const rpc = new Rpc(channel.port2 as unknown as PortLike);
  iso = new IsolatedWebContainer({ rpc, dispose: () => rpc.close() });
}, 30_000);

afterAll(() => {
  delete (globalThis as Record<string, unknown>).__webcontainerPort;
  try { channel.port1.close(); } catch { /* closed */ }
  try { channel.port2.close(); } catch { /* closed */ }
});

describe('exec() under isolation', () => {
  it('answers with the same result the guest container makes', async () => {
    await iso.mount({ 'old.txt': { file: { contents: 'x' } } });
    const script = 'require("fs").writeFileSync("made.txt", "1"); require("fs").unlinkSync("old.txt"); console.log("out"); console.error("err"); process.exitCode = 4';
    const r = await iso.exec('node', ['-e', script]);
    expect(r).toMatchObject({ exitCode: 4, signal: null, running: false, stdout: 'out\n', stderr: 'err\n' });
    expect(r.files).toEqual({ created: ['made.txt'], modified: [], deleted: ['old.txt'] });
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
  }, 30_000);

  it('runs a shell line and parses errors guest-side', async () => {
    const r = await iso.exec(`node -e "console.log('src/a.ts(1,2): error TS1005: expected')"`);
    expect(r.errors).toEqual([{ file: 'src/a.ts', line: 1, column: 2, message: 'expected', kind: 'typescript', code: 'TS1005' }]);
  }, 30_000);

  it('applies a host AbortSignal and the timeout', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const aborted = await iso.exec('node', ['-e', 'setInterval(() => {}, 1000)'], { signal: ac.signal });
    expect(aborted).toMatchObject({ exitCode: null, signal: 'SIGTERM', timedOut: false });
    const timed = await iso.exec('node', ['-e', 'setInterval(() => {}, 1000)'], { timeout: 300 });
    expect(timed).toMatchObject({ exitCode: null, signal: 'SIGTERM', timedOut: true });
  }, 30_000);

  it('waitForPort hands back a working handle across the channel', async () => {
    const server = 'require("http").createServer((q, s) => s.end("ok")).listen(4318, () => console.log("up"))';
    const r = await iso.exec('node', ['-e', server], { waitForPort: true, timeout: 20_000 });
    expect(r).toMatchObject({ running: true, exitCode: null });
    expect(r.ports.map((p) => [p.port, p.open])).toEqual([[4318, true]]);
    expect(Object.keys(r)).not.toContain('process');
    r.process!.kill();
    const final = await r.process!.result;
    expect(final).toMatchObject({ running: false, signal: 'SIGTERM' });
    expect(final.stdout).toContain('up');
  }, 30_000);
});

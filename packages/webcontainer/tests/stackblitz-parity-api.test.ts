/**
 * StackBlitz-parity coverage for WebContainer's public API surface.
 *
 * Audits methods + events that StackBlitz exposes but our earlier
 * tests didn't exercise on the standard (non-isolated) container:
 *   - container.export(path?, { format?, includes?, excludes? })
 *   - container.setPreviewScript(scriptSrc, options)
 *   - container.on('server-ready' | 'port' | 'error')
 *   - container.previewUrl(port, format)
 *   - mount via Uint8Array (binary snapshot)
 *
 * Bypasses WebContainer.boot() (which assumes a browser/worker host
 * with wasm fetch support) by loading the WASM kernel manually, then
 * constructing a WebContainer instance via the prototype.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const compiled = await WebAssembly.compile(bytes);
  kernelModule = await import(/* @vite-ignore */ wasmJsPath) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function newContainer(workdir: string): WebContainer {
  // Clear the singleton from any previous test, then construct directly.
  try { (WebContainer as unknown as { instance: null }).instance = null; } catch { /* private */ }
  const kernel = new kernelModule.Kernel(workdir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (WebContainer as any)(kernel);
}

const sample = {
  'package.json': { file: { contents: JSON.stringify({ name: 'x', version: '0.0.1' }) } },
  src: {
    directory: {
      'main.js': { file: { contents: "console.log('hello')\n" } },
    },
  },
  '.env': { file: { contents: 'SECRET=keep-out\n' } },
  README: { file: { contents: '# demo\n' } },
};

describe('WebContainer.export()', () => {
  it('default format returns a FileSystemTree', async () => {
    const container = newContainer('parity-export-1');
    await container.mount(sample);
    const tree = await container.export() as Record<string, unknown>;
    expect(tree).toBeTypeOf('object');
    expect(tree['package.json']).toBeDefined();
    expect(tree['src']).toBeDefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((tree['src'] as any).directory['main.js'].file.contents).toContain('hello');
  });

  // Upstream's own doc example is `webcontainer.export('dist', { format: 'json' })`
  // — a path RELATIVE to the workdir. The kernel resolves from '/', so the
  // relative form used to die with ENOENT '/src'.
  it('a RELATIVE path resolves against the workdir, like the upstream example', async () => {
    const container = newContainer('parity-export-rel');
    await container.mount(sample);
    const tree = await container.export('src', { format: 'json' }) as Record<string, unknown>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((tree['main.js'] as any).file.contents).toContain('hello');
    const dotted = await container.export('./src/') as Record<string, unknown>;
    expect(Object.keys(dotted)).toEqual(['main.js']);
    const self = await container.export('.') as Record<string, unknown>;
    expect(self['package.json']).toBeDefined();
  });

  it('an ABSOLUTE path is still taken as-is', async () => {
    const container = newContainer('parity-export-abs');
    await container.mount(sample);
    const tree = await container.export(`${container.workdir}/src`) as Record<string, unknown>;
    expect(Object.keys(tree)).toEqual(['main.js']);
  });

  it("format: 'binary' emits a real @webcontainer/snapshot that round-trips through mount()", async () => {
    const container = newContainer('parity-export-2');
    await container.mount(sample);
    const snap = await container.export(undefined, { format: 'binary' }) as Uint8Array;
    expect(snap).toBeInstanceOf(Uint8Array);
    // msgpack map header (fixmap 1 entry) — NOT the '{' (0x7b) of JSON-in-disguise.
    expect(snap[0]).toBe(0x81);
    // Mount the binary back into a fresh container and confirm the tree survived.
    const restored = newContainer('parity-export-2b');
    await restored.mount(snap);
    const tree = await restored.export() as Record<string, unknown>;
    expect(tree['package.json']).toBeDefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect((tree['src'] as any).directory['main.js'].file.contents).toContain('hello');
  });

  it("format: 'zip' returns a Uint8Array with the PK zip magic", async () => {
    const container = newContainer('parity-export-3');
    await container.mount(sample);
    const bytes = await container.export(undefined, { format: 'zip' }) as Uint8Array;
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect(bytes[0]).toBe(0x50);
    expect(bytes[1]).toBe(0x4b);
    expect(bytes[2]).toBe(0x03);
    expect(bytes[3]).toBe(0x04);
  });

  it('honors `includes` filter (only matched paths)', async () => {
    const container = newContainer('parity-export-4');
    await container.mount(sample);
    const tree = await container.export(undefined, { includes: ['*.json'] }) as Record<string, unknown>;
    expect(tree['package.json']).toBeDefined();
    expect(tree['.env']).toBeUndefined();
    expect(tree['README']).toBeUndefined();
  });

  it('honors `excludes` filter (skips matched paths)', async () => {
    const container = newContainer('parity-export-5');
    await container.mount(sample);
    const tree = await container.export(undefined, { excludes: ['.env'] }) as Record<string, unknown>;
    expect(tree['.env']).toBeUndefined();
    expect(tree['package.json']).toBeDefined();
  });
});

describe('WebContainer.setPreviewScript()', () => {
  it('injects the script into HTML responses', async () => {
    const container = newContainer('parity-prev-1');
    await container.setPreviewScript('console.log("injected")');
    const html = '<html><body><h1>hi</h1></body></html>';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = (container as any)._applyPreviewScripts('http://x/', html) as string;
    expect(out).toContain('console.log("injected")');
    expect(out).toContain('</body>');
    expect(out.indexOf('injected')).toBeLessThan(out.indexOf('</body>'));
  });

  it('honors options.type / defer / async as script-tag attributes', async () => {
    const container = newContainer('parity-prev-2');
    await container.setPreviewScript('window.__m = 1', { type: 'module', defer: true });
    const html = '<html><body></body></html>';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = (container as any)._applyPreviewScripts('http://x/', html) as string;
    expect(out).toMatch(/<script\s+type="module"\s+defer>window\.__m = 1<\/script>/);
  });

  it('honors options.async as a script-tag attribute', async () => {
    const container = newContainer('parity-prev-3');
    await container.setPreviewScript('window.__a = 1', { async: true });
    const html = '<html><body></body></html>';
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const out = (container as any)._applyPreviewScripts('http://x/', html) as string;
    expect(out).toMatch(/<script\s+async>window\.__a = 1<\/script>/);
  });
});

describe("WebContainer.on('server-ready') + on('port')", () => {
  it('fires server-ready when a listening process registers a port', () => {
    const container = newContainer('parity-events-1');
    const seen: Array<[number, string]> = [];
    container.on('server-ready', (port, url) => seen.push([port, url]));
    container.notifyServerReady(5173, 0);
    expect(seen.length).toBe(1);
    expect(seen[0][0]).toBe(5173);
    expect(seen[0][1]).toContain('5173');
  });

  it("fires port 'open' once and 'close' on notifyServerStopped", () => {
    const container = newContainer('parity-events-2');
    const log: string[] = [];
    container.on('port', (port, state) => log.push(`${port}:${state}`));
    container.notifyServerReady(4000, 0);
    container.notifyServerStopped(4000);
    expect(log).toEqual(['4000:open', '4000:close']);
  });

  it('listener-removal function works (no double fire after unsubscribe)', () => {
    const container = newContainer('parity-events-3');
    let fired = 0;
    const off = container.on('server-ready', () => { fired++; });
    container.notifyServerReady(7000, 0);
    expect(fired).toBe(1);
    off();
    container.notifyServerReady(7001, 0);
    expect(fired).toBe(1);
  });

  it('emits no double events on repeated notifyServerReady for the same port', () => {
    const container = newContainer('parity-events-4');
    let count = 0;
    container.on('server-ready', () => { count++; });
    container.notifyServerReady(8000, 0);
    container.notifyServerReady(8000, 0);
    container.notifyServerReady(8000, 0);
    expect(count).toBe(1);
  });
});

describe('WebContainer.mount() with binary snapshot input', () => {
  // Binary snapshot interchange consumes StackBlitz's real
  // @webcontainer/snapshot wire format (msgpack {d,f,c}). Deep interop
  // against the upstream encoder/decoder lives in snapshot-interchange.test.ts;
  // here we prove the mount() entry points (Uint8Array + ArrayBuffer) accept
  // a snapshot our own export() produced, and that garbage is rejected.
  it('accepts a Uint8Array snapshot (export → mount round-trip)', async () => {
    const src = newContainer('parity-binary-src');
    await src.mount(sample);
    const snap = await src.export(undefined, { format: 'binary' }) as Uint8Array;
    const b = newContainer('parity-binary-b');
    await b.mount(snap);
    const tree = await b.export() as Record<string, unknown>;
    expect(tree['package.json']).toBeDefined();
    expect(tree['README']).toBeDefined();
  });

  it('accepts an ArrayBuffer snapshot', async () => {
    const src = newContainer('parity-ab-src');
    await src.mount(sample);
    const snap = await src.export(undefined, { format: 'binary' }) as Uint8Array;
    const ab = snap.buffer.slice(snap.byteOffset, snap.byteOffset + snap.byteLength);
    const b = newContainer('parity-ab-b');
    await b.mount(ab as ArrayBuffer);
    const tree = await b.export() as Record<string, unknown>;
    expect(tree['package.json']).toBeDefined();
  });

  it('rejects structurally-invalid bytes (not a snapshot)', async () => {
    const b = newContainer('parity-garbage-b');
    // Leading 0x7b is JSON's '{', not a msgpack map — must be rejected.
    const garbage = new TextEncoder().encode(JSON.stringify(sample));
    await expect(b.mount(garbage)).rejects.toThrow(/snapshot|msgpack|directory/i);
  });
});

describe('WebContainer.on(`xdg-open`) + on(`code`)', () => {
  it('xdg-open command fires the xdg-open event with the URL', async () => {
    const c = newContainer('parity-xdg-1');
    await c.mount({ 'package.json': { file: { contents: JSON.stringify({ name: 'p' }) } } });
    const seen: string[] = [];
    c.on('xdg-open', (text) => seen.push(text));
    const proc = await c.spawn('xdg-open', ['https://example.com/path']);
    await proc.exit;
    expect(seen).toEqual(['https://example.com/path']);
  });

  it('code <file> fires the code event with type=open', async () => {
    const c = newContainer('parity-code-1');
    await c.mount({ 'package.json': { file: { contents: JSON.stringify({ name: 'p' }) } } });
    const seen: Array<{ type: string; files: string[] }> = [];
    c.on('code', (type, ev) => seen.push({ type, files: ev.files.map((f) => f.filepath) }));
    const proc = await c.spawn('code', ['/home/parity-code-1/index.js']);
    await proc.exit;
    expect(seen).toEqual([{ type: 'open', files: ['/home/parity-code-1/index.js'] }]);
  });

  it('code --diff <a> <b> fires the code event with type=diff', async () => {
    const c = newContainer('parity-code-2');
    await c.mount({ 'package.json': { file: { contents: JSON.stringify({ name: 'p' }) } } });
    const seen: Array<{ type: string; files: string[] }> = [];
    c.on('code', (type, ev) => seen.push({ type, files: ev.files.map((f) => f.filepath) }));
    const proc = await c.spawn('code', ['--diff', '/a.js', '/b.js']);
    await proc.exit;
    expect(seen).toEqual([{ type: 'diff', files: ['/a.js', '/b.js'] }]);
  });
});

describe('WebContainer.teardown() invariants', () => {
  it('blocks subsequent calls', async () => {
    const c = newContainer('parity-td-1');
    c.teardown();
    await expect(c.mount(sample)).rejects.toThrow(/torn down|tornDown/i);
    await expect(c.spawn('node', ['-e', '1'])).rejects.toThrow(/torn down|tornDown/i);
  });

  it('clears NetworkBridge state so next boot does not see ghost ports', async () => {
    // Without bridge.reset() in teardown, port-handler registrations
    // and onPortReady listeners from container A leak into container B
    // and fire spurious server-ready events.
    const a = newContainer('parity-td-bridge-a');
    let aPortReady = 0;
    a.on('port', () => { aPortReady++; });
    a.teardown();
    expect(aPortReady).toBe(0);
    // The new container's port handler set MUST be empty.
    const { getNetworkBridge } = await import('../worker/builtins/http.js');
    expect(getNetworkBridge().ports()).toEqual([]);
  });
});

describe('WebContainer input validation', () => {
  it('previewUrl rejects non-integer ports', () => {
    const c = newContainer('parity-validate-pu');
    expect(() => c.previewUrl(NaN)).toThrow(RangeError);
    expect(() => c.previewUrl(0)).toThrow(RangeError);
    expect(() => c.previewUrl(99999)).toThrow(RangeError);
    expect(() => c.previewUrl(3.14)).toThrow(RangeError);
    expect(c.previewUrl(5173)).toMatch(/5173/);
  });

  it('spawn rejects empty command and nullish args', async () => {
    const c = newContainer('parity-validate-sp');
    await expect(c.spawn('', [])).rejects.toThrow(TypeError);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(c.spawn('node', [null] as any)).rejects.toThrow(TypeError);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await expect(c.spawn('node', [undefined] as any)).rejects.toThrow(TypeError);
  });
});

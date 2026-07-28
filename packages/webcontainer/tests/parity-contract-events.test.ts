/**
 * Parity contract — event emit + setPreviewScript options (P0 debt).
 * Verifies the on('error')/on('preview-message') contract via the emit path and
 * setPreviewScript attribute handling. Flips ◐ rows in PARITY-CONTRACT.md.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
let km: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (w: string) => KernelWasm };
beforeAll(async () => {
  const compiled = await WebAssembly.compile(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
  km = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof km;
  await km.default(compiled);
}, 30_000);
function newContainer(w: string): WebContainer {
  try { (WebContainer as unknown as { instance: null }).instance = null; } catch { /* private */ }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return new (WebContainer as any)(new km.Kernel(w));
}

describe('parity contract: on("error") event', () => {
  it('fires with { message } and the unsubscribe stops delivery', () => {
    const c = newContainer('pc-error');
    const seen: Array<{ message: string }> = [];
    const off = c.on('error', (e) => seen.push(e));
    (c as unknown as { notifyError(e: { message: string }): void }).notifyError({ message: 'boom' });
    expect(seen).toEqual([{ message: 'boom' }]);
    off();
    (c as unknown as { notifyError(e: { message: string }): void }).notifyError({ message: 'again' });
    expect(seen).toHaveLength(1);
  });
});

describe('parity contract: on("preview-message") event', () => {
  it('delivers the PreviewMessage payload to listeners', () => {
    const c = newContainer('pc-pm');
    const seen: unknown[] = [];
    c.on('preview-message', (m) => seen.push(m));
    const msg = { type: 'PREVIEW_CONSOLE_ERROR', previewId: 'p', port: 3000, pathname: '/', search: '', hash: '', args: ['x'], stack: '' };
    (c as unknown as { notifyPreviewMessage(m: unknown): void }).notifyPreviewMessage(msg);
    expect(seen).toEqual([msg]);
  });
});

describe('parity contract: setPreviewScript options', () => {
  it('injects a <script> with type/defer/async attributes before </body>', async () => {
    const c = newContainer('pc-preview-script');
    await c.setPreviewScript('console.log(1)', { type: 'module', defer: true, async: true });
    const html = (c as unknown as { _applyPreviewScripts(u: string, h: string): string })
      ._applyPreviewScripts('/', '<html><body><h1>hi</h1></body></html>');
    expect(html).toContain('<script type="module" defer async>console.log(1)</script>');
    // injected before the closing body tag
    expect(html.indexOf('console.log(1)')).toBeLessThan(html.indexOf('</body>'));
  });

  it('bare setPreviewScript (no options) injects a plain <script>', async () => {
    const c = newContainer('pc-preview-script2');
    await c.setPreviewScript('X');
    const html = (c as unknown as { _applyPreviewScripts(u: string, h: string): string })
      ._applyPreviewScripts('/', '<html><body></body></html>');
    expect(html).toContain('<script>X</script>');
  });
});

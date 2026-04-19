import { describe, it, expect } from 'vitest';
import { buildSrcDoc, bootIsolatedIframe } from '../src/isolation/iframe-host.js';

describe('iframe-host srcdoc', () => {
  const src = buildSrcDoc();

  it('is a complete HTML document', () => {
    expect(src).toMatch(/^<!doctype html>/i);
    expect(src).toContain('</html>');
  });

  it('includes a locked-down CSP that blocks unsolicited fetches', () => {
    // default-src 'none' means no script/image/stylesheet loads unless
    // explicitly allowed. script-src 'unsafe-inline' is required because
    // our bootstrap runs via new Function on content handed in postMessage.
    expect(src).toContain('Content-Security-Policy');
    expect(src).toMatch(/default-src\s+'none'/);
    expect(src).toMatch(/script-src\s+'unsafe-inline'/);
  });

  it('listens for exactly one "module" message and removes the listener after', () => {
    expect(src).toMatch(/kind\s*!==\s*'module'/);
    expect(src).toContain("removeEventListener('message', onBoot)");
  });

  it('signals parent readiness after the message listener is attached', () => {
    // The order matters: if we signaled before wiring the listener,
    // the host could win the race and the bootstrap would drop it.
    const listenerIdx = src.indexOf("addEventListener('message'");
    const notifyIdx = src.indexOf('notifyReady');
    expect(listenerIdx).toBeGreaterThan(-1);
    expect(notifyIdx).toBeGreaterThan(-1);
    // The notifyReady function is *defined* near the top, but the *call*
    // (via load event or readyState check) happens AFTER the listener.
    // Check that the last occurrence of notifyReady is after the listener.
    const lastNotify = src.lastIndexOf('notifyReady');
    expect(lastNotify).toBeGreaterThan(listenerIdx);
  });

  it('forwards bootstrap errors to the parent', () => {
    expect(src).toContain("'iframe-error'");
  });
});

describe('bootIsolatedIframe', () => {
  it('throws when called outside a browser', async () => {
    // Vitest's default node env has no `document`.
    if (typeof document !== 'undefined') return; // skip in jsdom
    await expect(
      bootIsolatedIframe({ runtimeSource: '' })
    ).rejects.toThrow(/browser environment/);
  });
});

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { WebContainer } from '../src/webcontainer.js';

// The WebContainer class needs a booted instance for `previewUrl` to do
// anything interesting, but the format logic is pure and can be exercised
// via a minimal fixture that bypasses boot() by reaching in.
function makeContainer(format?: 'path' | 'subdomain' | 'localhost'): WebContainer {
  const inst = Object.create(WebContainer.prototype) as WebContainer & {
    previewUrlFormat: 'path' | 'subdomain' | 'localhost';
  };
  inst.previewUrlFormat = format ?? 'path';
  return inst as WebContainer;
}

const realLocation = globalThis.location;

function setLocation(loc: Partial<Location> | undefined): void {
  if (!loc) {
    (globalThis as { location?: unknown }).location = undefined;
    return;
  }
  (globalThis as { location: unknown }).location = loc as Location;
}

describe('container.previewUrl', () => {
  afterEach(() => {
    (globalThis as { location?: unknown }).location = realLocation;
  });

  it('path format: {origin}/_container/{port}/', () => {
    setLocation({
      protocol: 'https:',
      hostname: 'my.app',
      port: '',
      origin: 'https://my.app',
    });
    const c = makeContainer('path');
    expect(c.previewUrl(3000)).toBe('https://my.app/_container/3000/');
  });

  it('subdomain format: {proto}//{port}.{host}', () => {
    setLocation({
      protocol: 'https:',
      hostname: 'my.app',
      port: '',
      origin: 'https://my.app',
    });
    const c = makeContainer('subdomain');
    expect(c.previewUrl(8080)).toBe('https://8080.my.app');
  });

  it('subdomain format preserves a non-standard port', () => {
    setLocation({
      protocol: 'http:',
      hostname: 'localhost',
      port: '5173',
      origin: 'http://localhost:5173',
    });
    const c = makeContainer('subdomain');
    expect(c.previewUrl(4000)).toBe('http://4000.localhost:5173');
  });

  it('localhost format ignores origin', () => {
    setLocation({
      protocol: 'https:',
      hostname: 'my.app',
      port: '',
      origin: 'https://my.app',
    });
    const c = makeContainer('path');
    expect(c.previewUrl(3000, 'localhost')).toBe('http://localhost:3000');
  });

  it('falls back to localhost when the location has an opaque origin', () => {
    // The runtime's location stub for guest code on Node, or a sandboxed
    // srcdoc frame: server-ready used to carry `null/_container/3000/`.
    setLocation({ origin: 'null', protocol: 'about:', hostname: '', port: '', href: 'about:blank' });
    expect(makeContainer('path').previewUrl(3000)).toBe('http://localhost:3000');
    expect(makeContainer('subdomain').previewUrl(3000)).toBe('http://localhost:3000');
  });

  it('falls back to localhost when location is unavailable', () => {
    setLocation(undefined);
    const c = makeContainer('path');
    expect(c.previewUrl(3000)).toBe('http://localhost:3000');
  });

  it('per-call format overrides the container default', () => {
    setLocation({
      protocol: 'https:',
      hostname: 'my.app',
      port: '',
      origin: 'https://my.app',
    });
    const c = makeContainer('path');
    expect(c.previewUrl(9000, 'subdomain')).toBe('https://9000.my.app');
  });
});

/**
 * `https` was the `http` module itself, so `https.request({ hostname })` went
 * to http://hostname:80.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { createHttpModule, createHttpsModule } from '../worker/builtins/http.js';

const http = createHttpModule({ addHandle() {}, removeHandle() {} } as never);
const https = createHttpsModule(http);

afterEach(() => { vi.unstubAllGlobals(); });

/** The URL `start` makes fetch open. */
async function requested(start: () => { on(ev: string, fn: () => void): unknown; end(): unknown }): Promise<string> {
  const fetched = vi.fn(async (_url: string) => new Response('ok'));
  vi.stubGlobal('fetch', fetched);
  const req = start();
  await new Promise<void>((done) => { req.on('close', done); req.end(); });
  return new URL(fetched.mock.calls[0][0]).href;
}

describe('https', () => {
  it.each([
    ['options', { hostname: 'example.org', path: '/a?b=1' }, 'https://example.org/a?b=1'],
    ['options with a port', { host: 'example.org', port: 8443 }, 'https://example.org:8443/'],
    ['a string', 'https://example.org/s', 'https://example.org/s'],
    ['a URL', new URL('https://example.org/u?x'), 'https://example.org/u?x'],
    ['an explicit protocol', { protocol: 'http:', hostname: 'example.org' }, 'http://example.org/'],
  ])('request() with %s', async (_name, input, url) => {
    expect(await requested(() => https.request(input as never))).toBe(url);
  });

  it('http.request() still defaults to http', async () => {
    expect(await requested(() => http.request({ hostname: 'example.org' }))).toBe('http://example.org/');
  });

  it('has its own agent defaults', () => {
    expect([https.globalAgent.protocol, https.globalAgent.defaultPort]).toEqual(['https:', 443]);
    expect(https.globalAgent).toBeInstanceOf(http.Agent);
  });
});

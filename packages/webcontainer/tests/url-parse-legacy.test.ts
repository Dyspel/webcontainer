/**
 * Legacy url.parse contract: real Node parses path-only URLs, http://
 * URLs WITHOUT a slash separator, and protocol-relative URLs by
 * massaging the input rather than throwing. Our impl wraps `new URL`
 * directly so anything that's not a valid absolute URL collapses to
 * `{ href: input }` — which breaks every router using legacy parsing.
 *
 * Where this hurts:
 *   - Express routing constructs an internal req.url via url.parse on
 *     just the pathname: `url.parse('/api/users?id=1')`. With our impl
 *     that returns `{ href: '/api/users?id=1' }` — pathname undefined,
 *     query undefined — so route matchers silently fail.
 *   - http-proxy and node-http-proxy rewrite via url.parse + url.format
 *     and assume pathname/query/search are populated for path-only input.
 *   - vite's internal createServer parses the listen URL via legacy parse
 *     when the user supplies just a port number.
 */
import { describe, it, expect } from 'vitest';
import { createBuiltins } from '../worker/builtins/index.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const dummyRpc = {} as any;
const map = createBuiltins(dummyRpc, { addHandle() {}, removeHandle() {} } as unknown as Parameters<typeof createBuiltins>[1]);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const url = (map as any).url;

describe('url.parse legacy path-only input', () => {
  it("parse('/api/users?id=1') exposes pathname and query", () => {
    const parsed = url.parse('/api/users?id=1', /* parseQueryString */ true);
    expect(parsed.pathname).toBe('/api/users');
    expect(parsed.search).toBe('?id=1');
    expect(parsed.query).toEqual({ id: '1' });
  });

  it("parse('/foo') for a bare pathname", () => {
    const parsed = url.parse('/foo');
    expect(parsed.pathname).toBe('/foo');
    expect(parsed.protocol).toBeNull();
    expect(parsed.host).toBeNull();
  });

  it("parse('http://x/y?z=1') keeps the absolute-URL fields", () => {
    const parsed = url.parse('http://x/y?z=1', true);
    expect(parsed.protocol).toBe('http:');
    expect(parsed.host).toBe('x');
    expect(parsed.pathname).toBe('/y');
    expect(parsed.query).toEqual({ z: '1' });
  });
});

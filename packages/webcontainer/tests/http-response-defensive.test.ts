/**
 * Same shape as the net.Socket defensive-stub bug: real Node's
 * http.ServerResponse extends Writable and inherits
 * cork/uncork/destroy plus the flushHeaders/getHeaders/hasHeader
 * API. Our ServerResponse extends EventEmitter and was missing
 * all of them.
 *
 * Who relies on these in practice:
 *   - express + `compression` middleware: cork/uncork to batch gzip writes
 *   - astro + next streaming SSR: flushHeaders to send 200-OK early
 *   - vite hmr-middleware / security-headers libs: getHeaders/hasHeader
 *   - polka / koa error paths: destroy when a client disconnects
 *
 * Without them every such call is a TypeError that kills the dev
 * server. Pin the contract.
 */
import { describe, it, expect } from 'vitest';
import { createHttpModule } from '../worker/builtins/http.js';

const dummyTracker = { addHandle: () => {}, removeHandle: () => {} } as unknown as Parameters<typeof createHttpModule>[0];
const http = createHttpModule(dummyTracker);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ServerResponse = (http as any).ServerResponse as new (id: number, resolver: (r: unknown) => void) => unknown;

function makeRes(): {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  res: any;
  resolved: Promise<unknown>;
} {
  let resolve!: (r: unknown) => void;
  const resolved = new Promise<unknown>((r) => { resolve = r; });
  const res = new ServerResponse(1, resolve);
  return { res, resolved };
}

describe('http.ServerResponse defensive surface', () => {
  it('has cork/uncork (compression middleware uses them)', () => {
    const { res } = makeRes();
    expect(typeof res.cork).toBe('function');
    expect(typeof res.uncork).toBe('function');
    expect(() => res.cork()).not.toThrow();
    expect(() => res.uncork()).not.toThrow();
  });

  it('has flushHeaders (SSE / streaming SSR uses it)', () => {
    const { res } = makeRes();
    expect(typeof res.flushHeaders).toBe('function');
    expect(() => res.flushHeaders()).not.toThrow();
    expect(res.headersSent).toBe(true);
  });

  it('has getHeaders/getHeaderNames/hasHeader (header-audit middleware)', () => {
    const { res } = makeRes();
    res.setHeader('x-foo', 'bar');
    res.setHeader('Content-Type', 'text/html');
    expect(typeof res.getHeaders).toBe('function');
    expect(typeof res.getHeaderNames).toBe('function');
    expect(typeof res.hasHeader).toBe('function');
    const headers = res.getHeaders() as Record<string, string>;
    expect(headers['x-foo']).toBe('bar');
    expect(headers['content-type']).toBe('text/html');
    expect(res.hasHeader('Content-Type')).toBe(true);
    expect(res.hasHeader('X-Foo')).toBe(true);
    expect(res.hasHeader('not-present')).toBe(false);
    const names = res.getHeaderNames() as string[];
    expect(names).toContain('x-foo');
    expect(names).toContain('content-type');
  });

  it('exposes writable + writableEnded so libraries can probe state', async () => {
    const { res, resolved } = makeRes();
    expect(res.writable).toBe(true);
    expect(res.writableEnded).toBe(false);
    res.end();
    await resolved;
    expect(res.writable).toBe(false);
    expect(res.writableEnded).toBe(true);
  });
});

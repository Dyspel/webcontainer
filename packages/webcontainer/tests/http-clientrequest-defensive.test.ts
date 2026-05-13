/**
 * Symmetric to http-response-defensive.test.ts (commit e77c8be):
 * http.ClientRequest is the outbound version of ServerResponse and
 * was missing the same writable-shape defensive surface. axios, got,
 * superagent, and node-fetch all probe these methods polymorphically
 * (they assume "outgoing HTTP message" === Writable).
 */
import { describe, it, expect } from 'vitest';
import { createHttpModule } from '../worker/builtins/http.js';

const tracker = { addHandle: () => {}, removeHandle: () => {} } as unknown as Parameters<typeof createHttpModule>[0];
const http = createHttpModule(tracker);

describe('http.ClientRequest defensive surface', () => {
  it('has cork/uncork/flushHeaders', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const req = http.request('http://127.0.0.1:1/test') as any;
    req.on('error', () => {}); // swallow ECONNREFUSED so it doesn't bubble
    expect(typeof req.cork).toBe('function');
    expect(typeof req.uncork).toBe('function');
    expect(typeof req.flushHeaders).toBe('function');
    expect(() => req.cork()).not.toThrow();
    expect(() => req.uncork()).not.toThrow();
    expect(() => req.flushHeaders()).not.toThrow();
  });

  it('has getHeaders/getHeaderNames/hasHeader/removeHeader (case-insensitive)', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const req = http.request('http://127.0.0.1:1/test') as any;
    req.on('error', () => {});
    req.setHeader('X-Custom', 'value');
    req.setHeader('Content-Type', 'application/json');
    expect(req.hasHeader('x-custom')).toBe(true);
    expect(req.hasHeader('Content-TYPE')).toBe(true);
    expect(req.hasHeader('missing')).toBe(false);
    const headers = req.getHeaders();
    expect(headers['x-custom']).toBe('value');
    expect(headers['content-type']).toBe('application/json');
    const names = req.getHeaderNames() as string[];
    expect(names).toContain('x-custom');
    req.removeHeader('X-Custom');
    expect(req.hasHeader('x-custom')).toBe(false);
  });

  it('exposes writable + writableEnded after end()', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const req = http.request('http://127.0.0.1:1/test') as any;
    req.on('error', () => {});
    expect(req.writable).toBe(true);
    expect(req.writableEnded).toBe(false);
    req.end();
    expect(req.writable).toBe(false);
    expect(req.writableEnded).toBe(true);
  });

  it('destroyed flag flips on destroy()', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const req = http.request('http://127.0.0.1:1/test') as any;
    req.on('error', () => {});
    expect(req.destroyed).toBe(false);
    req.destroy();
    expect(req.destroyed).toBe(true);
  });
});

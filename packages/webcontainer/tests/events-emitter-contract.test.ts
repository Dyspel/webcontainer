/**
 * EventEmitter contract holes the polyfill silently passes over.
 *
 *  1. `emit('error', err)` with no 'error' listener MUST throw.
 *     Real Node uses this to surface unhandled stream errors. When we
 *     swallow it, every "stream errored and no one was listening"
 *     scenario evaporates — including the ones that should crash the
 *     test suite and tell us something is wrong.
 *
 *  2. `once(event, fn)` wrapper MUST be removable via the original fn.
 *     Real Node tags `wrapper.listener = fn`; `removeListener` looks
 *     up both. Without that, code that does
 *         emitter.once('done', handler);
 *         emitter.removeListener('done', handler);
 *     leaks the wrapper. express, koa, ws-server's keepalive timer,
 *     and isomorphic-git's progress emitter all do this on shutdown.
 */
import { describe, it, expect } from 'vitest';
import { EventEmitter } from '../worker/builtins/events.js';

describe("EventEmitter emit('error')", () => {
  it("throws when no 'error' listener is registered", () => {
    const e = new EventEmitter();
    const boom = new Error('boom');
    expect(() => e.emit('error', boom)).toThrow(boom);
  });

  it("does NOT throw when an 'error' listener is registered", () => {
    const e = new EventEmitter();
    let caught: unknown = null;
    e.on('error', (err) => { caught = err; });
    const boom = new Error('boom');
    expect(() => e.emit('error', boom)).not.toThrow();
    expect(caught).toBe(boom);
  });
});

describe('EventEmitter once() removal by original fn', () => {
  it('removeListener(event, originalFn) removes the once-wrapper', () => {
    const e = new EventEmitter();
    let fired = 0;
    const fn = () => { fired++; };
    e.once('tick', fn);
    expect(e.listenerCount('tick')).toBe(1);
    e.removeListener('tick', fn);
    expect(e.listenerCount('tick')).toBe(0);
    e.emit('tick');
    expect(fired).toBe(0);
  });
});

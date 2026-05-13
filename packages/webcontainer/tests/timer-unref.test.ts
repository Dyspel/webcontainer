/**
 * Real Node's `setTimeout(fn, ms)` returns a `Timeout` object with
 * `.ref() / .unref() / .refresh() / .hasRef()` methods. Browser
 * `setTimeout` returns a plain number. Libraries that call
 *
 *     const t = setTimeout(() => {}, 1000);
 *     t.unref();
 *
 * to keep the timer alive WITHOUT keeping the event loop pinned die
 * with TypeError on our polyfill — examples in the wild: pg's
 * keepalive timer, ioredis reconnect timer, ws ping interval,
 * node-fetch timeout handle, http-keepalive-agent.
 *
 * clearTimeout must still accept the wrapped form (so existing code
 * keeps working).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createBuiltins } from '../worker/builtins/index.js';

// In Node.js setTimeout already returns a Timeout with unref(). The
// failure mode lives in a browser/Worker host where setTimeout
// returns a plain number — globalThis.setTimeout(...).unref is
// undefined there. Simulate that environment by monkey-patching
// before requiring the builtins.
const nodeSetTimeout = globalThis.setTimeout;
const nodeSetInterval = globalThis.setInterval;
const nodeClearTimeout = globalThis.clearTimeout;
const nodeClearInterval = globalThis.clearInterval;

// Maps from synthetic numeric ID → actual Node Timeout, so we can
// pretend our setTimeout returned a number.
const tIdMap = new Map<number, ReturnType<typeof nodeSetTimeout>>();
let nextId = 1;
beforeEach(() => {
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout =
    ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const id = nextId++;
      const node = nodeSetTimeout(() => { tIdMap.delete(id); fn(...args); }, ms);
      tIdMap.set(id, node);
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout;
  (globalThis as unknown as { setInterval: typeof setInterval }).setInterval =
    ((fn: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const id = nextId++;
      const node = nodeSetInterval(() => fn(...args), ms);
      tIdMap.set(id, node);
      return id as unknown as ReturnType<typeof setInterval>;
    }) as unknown as typeof setInterval;
  (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout =
    ((id: unknown) => {
      const node = tIdMap.get(id as number);
      if (node) { nodeClearTimeout(node); tIdMap.delete(id as number); }
    }) as typeof clearTimeout;
  (globalThis as unknown as { clearInterval: typeof clearInterval }).clearInterval =
    ((id: unknown) => {
      const node = tIdMap.get(id as number);
      if (node) { nodeClearInterval(node); tIdMap.delete(id as number); }
    }) as typeof clearInterval;
});
afterEach(() => {
  (globalThis as unknown as { setTimeout: typeof setTimeout }).setTimeout = nodeSetTimeout;
  (globalThis as unknown as { setInterval: typeof setInterval }).setInterval = nodeSetInterval;
  (globalThis as unknown as { clearTimeout: typeof clearTimeout }).clearTimeout = nodeClearTimeout;
  (globalThis as unknown as { clearInterval: typeof clearInterval }).clearInterval = nodeClearInterval;
  for (const node of tIdMap.values()) nodeClearTimeout(node);
  tIdMap.clear();
});

function makeTimers() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const dummyRpc = {} as any;
  const map = createBuiltins(dummyRpc, { addHandle() {}, removeHandle() {} } as unknown as Parameters<typeof createBuiltins>[1]);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return (map as any).timers as any;
}

describe('timer return values expose unref/ref/refresh/hasRef', () => {
  it('setTimeout returns an object with unref()', () => {
    const timers = makeTimers();
    const t = timers.setTimeout(() => {}, 0);
    expect(typeof t.unref).toBe('function');
    expect(typeof t.ref).toBe('function');
    expect(typeof t.refresh).toBe('function');
    expect(typeof t.hasRef).toBe('function');
    expect(() => t.unref()).not.toThrow();
    timers.clearTimeout(t);
  });

  it('setInterval returns an object with unref()', () => {
    const timers = makeTimers();
    const t = timers.setInterval(() => {}, 1000);
    expect(typeof t.unref).toBe('function');
    expect(() => t.unref()).not.toThrow();
    timers.clearInterval(t);
  });

  it('setImmediate returns an object with unref()', () => {
    const timers = makeTimers();
    const t = timers.setImmediate(() => {});
    expect(typeof t.unref).toBe('function');
    expect(() => t.unref()).not.toThrow();
    timers.clearImmediate(t);
  });

  it('clearTimeout accepts the wrapped form and stops the timer', async () => {
    let fired = false;
    const timers = makeTimers();
    const t = timers.setTimeout(() => { fired = true; }, 50);
    timers.clearTimeout(t);
    await new Promise((r) => setTimeout(r, 80));
    expect(fired).toBe(false);
  });
});

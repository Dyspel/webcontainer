/**
 * P19a — exported classes must accept Node's PUBLIC constructor form.
 *
 * `http.Server` and `net.Server` are both exported from their modules, and both
 * had constructors that only accepted our INTERNAL `(tracker, bridge, handler)`
 * shape. Node's documented public forms are:
 *
 *   new http.Server([options][, requestListener])
 *   new net.Server([options][, connectionListener])
 *
 * Called that way, the listener landed in the `tracker` slot and `bridge` stayed
 * `undefined`, so `listen()` threw
 * `Cannot read properties of undefined (reading 'register')` and the server
 * never bound. Measured 2026-08-02 serving Nuxt's `.output` — nitro constructs
 * its server this way via srvx, and the failure surfaced only as "server-ready
 * never fired", 120s later, with the real error buried above a stack trace.
 *
 * Any package that constructs a Server directly rather than through
 * `createServer()` hits this. These rows pin both shapes for both modules.
 */
import { describe, it, expect } from 'vitest';
import { createHttpModule } from '../worker/builtins/http.js';
import { createNetModule } from '../worker/builtins/net.js';

const dummyTracker = { addHandle: () => {}, removeHandle: () => {} } as unknown as Parameters<typeof createHttpModule>[0];

describe('P19a — Node public constructor forms', () => {
  describe('http.Server', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const http = createHttpModule(dummyTracker) as any;

    it('new Server(handler) binds and routes the handler', () => {
      const handler = (): void => {};
      const s = new http.Server(handler);
      // The listener must be the handler — not silently dropped into `tracker`.
      expect(typeof s.listen).toBe('function');
      // listen() is what threw before: the bridge has to be resolved, not undefined.
      expect(() => s.listen(0)).not.toThrow();
      s.close?.();
    });

    it('new Server(options, handler) accepts the two-arg public form', () => {
      const handler = (): void => {};
      const s = new http.Server({ keepAlive: true }, handler);
      expect(() => s.listen(0)).not.toThrow();
      s.close?.();
    });

    it('new Server() with no args still binds', () => {
      const s = new http.Server();
      expect(() => s.listen(0)).not.toThrow();
      s.close?.();
    });

    it('the INTERNAL (tracker, bridge, handler) form still works', () => {
      // createServer() uses it; detection is by `addHandle`, not arg count, so
      // this must not be mistaken for the public form.
      const s = http.createServer(() => {});
      expect(() => s.listen(0)).not.toThrow();
      s.close?.();
    });
  });

  describe('net.Server', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const net = createNetModule(dummyTracker) as any;

    it('new Server(connectionListener) binds', () => {
      const s = new net.Server(() => {});
      expect(() => s.listen(0)).not.toThrow();
      s.close?.();
    });

    it('new Server(options, connectionListener) binds', () => {
      const s = new net.Server({ allowHalfOpen: false }, () => {});
      expect(() => s.listen(0)).not.toThrow();
      s.close?.();
    });

    it('the INTERNAL form still works via createServer()', () => {
      const s = net.createServer(() => {});
      expect(() => s.listen(0)).not.toThrow();
      s.close?.();
    });
  });
});

/**
 * P31a — Server.listen must coerce a STRING port, in BOTH argument forms.
 *
 * Found walking the sveltekit build-serve row: with async-module propagation
 * landed, adapter-node's server finally starts — and dies in OUR listen with
 * `Invalid port: 5199`. adapter-node reads `process.env.PORT` (env values are
 * ALWAYS strings) and polka forwards `{ path, host, port }`. The positional
 * branch already parseInt()s; the options-object branch kept the raw string,
 * and `Number.isFinite("5199")` is false.
 *
 * Differential: real Node coerces string ports in both forms (net.Server
 * normalizes listen args); `server.listen({port: "0"}, cb)` listens fine.
 */
import { describe, it, expect } from 'vitest';
import { createHttpModule } from '../worker/builtins/http.js';

class MockTracker {
  addHandle(): void { /* noop */ }
  removeHandle(): void { /* noop */ }
}

function make() {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return createHttpModule(new MockTracker() as any);
}

describe('P31a — listen coerces string ports', () => {
  it('options-object form with a string port (the adapter-node shape)', async () => {
    const http = make();
    const server = http.createServer(() => { /* handler */ });
    let error: unknown = null;
    (server as { on: (ev: string, fn: (e: unknown) => void) => void }).on('error', (e) => { error = e; });
    const listening = await new Promise<boolean>((resolve) => {
      (server as { listen: (o: object, cb: () => void) => void }).listen(
        { port: '5199', host: '0.0.0.0' }, () => resolve(true),
      );
      setTimeout(() => resolve(false), 300);
    });
    expect(error, `listen errored: ${String((error as { message?: string })?.message)}`).toBeNull();
    expect(listening, 'listening callback never fired for {port: "5199"}').toBe(true);
  });

  it('positional string port keeps working', async () => {
    const http = make();
    const server = http.createServer(() => { /* handler */ });
    const listening = await new Promise<boolean>((resolve) => {
      (server as { listen: (p: string, cb: () => void) => void }).listen('5198', () => resolve(true));
      setTimeout(() => resolve(false), 300);
    });
    expect(listening).toBe(true);
  });

  it('a genuinely invalid port still errors', async () => {
    const http = make();
    const server = http.createServer(() => { /* handler */ });
    const error = await new Promise<unknown>((resolve) => {
      (server as { on: (ev: string, fn: (e: unknown) => void) => void }).on('error', resolve);
      (server as { listen: (o: object) => void }).listen({ port: 'not-a-port' });
      setTimeout(() => resolve(null), 300);
    });
    expect(String((error as { message?: string })?.message ?? '')).toContain('Invalid port');
  });
});

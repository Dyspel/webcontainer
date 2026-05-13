/**
 * Process polyfill contract holes.
 *
 *   1. process.stdout.write(data, cb) drops the callback. Real Node
 *      invokes it once the data is flushed. Pattern in the wild:
 *        process.stdout.write('done\n', () => process.exit(0));
 *      With the callback dropped, those scripts hang.
 *
 *   2. process.hrtime() (array form) is missing — only hrtime.bigint
 *      is wired. Older tooling (semver, npm-script-runner, npm itself
 *      pre-7) calls the array form. Throws 'is not a function'.
 *
 *   3. console.log(new Error('x')) prints '{}' because the formatter
 *      uses JSON.stringify. Error props are non-enumerable. Same
 *      shape as the util.inspect bug fixed in 99a4204 — we need to
 *      route through util.inspect.
 */
import { describe, it, expect } from 'vitest';
import { createProcessObject, createConsoleObject } from '../worker/process-object.js';
import { EventEmitter } from '../worker/builtins/events.js';
import { Readable } from '../worker/builtins/stream.js';

function makeProc() {
  let stdoutCaptured = '';
  let stderrCaptured = '';
  const events = new EventEmitter();
  const proc = createProcessObject({
    env: {},
    argv: [],
    getCwd: () => '/',
    setCwd: () => {},
    stdin: new Readable(),
    writeStdout: (d) => { stdoutCaptured += d; },
    writeStderr: (d) => { stderrCaptured += d; },
    onExit: () => {},
    events,
    getSelf: () => proc,
  });
  return { proc, getStdout: () => stdoutCaptured, getStderr: () => stderrCaptured };
}

describe('process.stdout.write callback', () => {
  it('invokes the second-argument callback (string, cb form)', async () => {
    const { proc } = makeProc();
    const stdout = proc.stdout as { write: (data: string, cb?: () => void) => boolean };
    let fired = false;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('cb never fired')), 1000);
      stdout.write('hello\n', () => { fired = true; clearTimeout(t); resolve(); });
    });
    expect(fired).toBe(true);
  });
});

describe('process.hrtime (array form)', () => {
  it('returns [seconds, nanoseconds] when called as a function', () => {
    const { proc } = makeProc();
    const hr = proc.hrtime as ((prev?: [number, number]) => [number, number]) & {
      bigint(): bigint;
    };
    expect(typeof hr).toBe('function');
    const t1 = hr();
    expect(Array.isArray(t1)).toBe(true);
    expect(typeof t1[0]).toBe('number');
    expect(typeof t1[1]).toBe('number');
    // hrtime(prev) returns the delta as a 2-tuple
    const delta = hr(t1);
    expect(Array.isArray(delta)).toBe(true);
    expect(delta[0]).toBeGreaterThanOrEqual(0);
    // bigint variant still works
    expect(typeof hr.bigint()).toBe('bigint');
  });
});

describe('console formatting routes through util.inspect', () => {
  it('console.log(new Error("boom")) includes the message, not "{}"', () => {
    let captured = '';
    const console = createConsoleObject(
      (d) => { captured += d; },
      () => {}
    ) as { log: (...args: unknown[]) => void };
    console.log(new Error('boom'));
    expect(captured).toMatch(/Error/);
    expect(captured).toContain('boom');
    expect(captured).not.toMatch(/^\{\s*\}/);
  });

  it('console.log({key: "value"}) prints a readable object', () => {
    let captured = '';
    const console = createConsoleObject(
      (d) => { captured += d; },
      () => {}
    ) as { log: (...args: unknown[]) => void };
    console.log({ key: 'value' });
    expect(captured).toContain('key');
    expect(captured).toContain('value');
  });
});

/**
 * console.time / timeEnd / timeLog / count / countReset tests.
 *
 * Proves the stub-no-op behavior (which would have triggered
 * `console.time errors with TypeError: L is not a function` —
 * stackblitz/webcontainer-core#178) is replaced by a real timer
 * registry that prints elapsed-ms output and warns on unknown
 * labels (matches Node's stderr surface).
 */
import { describe, it, expect } from 'vitest';
import { createConsoleObject } from '../worker/process-object.js';

function setupConsole() {
  let stdout = '';
  let stderr = '';
  const c = createConsoleObject(
    (s: string) => { stdout += s; },
    (s: string) => { stderr += s; },
  );
  return {
    c,
    out: () => stdout,
    err: () => stderr,
  };
}

describe('console.time / timeEnd', () => {
  it('time → timeEnd prints "<label>: <Nms>"', async () => {
    const { c, out } = setupConsole();
    (c as any).time('boot');
    await new Promise((r) => setTimeout(r, 10));
    (c as any).timeEnd('boot');
    expect(out()).toMatch(/^boot: \d+(\.\d+)?ms\n$/);
  });

  it('default label works without arg', async () => {
    const { c, out } = setupConsole();
    (c as any).time();
    (c as any).timeEnd();
    expect(out()).toMatch(/^default: \d+(\.\d+)?ms\n$/);
  });

  it('warns on duplicate label', () => {
    const { c, err } = setupConsole();
    (c as any).time('a');
    (c as any).time('a');
    expect(err()).toContain("'a' already exists");
  });

  it('warns on timeEnd with no matching time', () => {
    const { c, err } = setupConsole();
    (c as any).timeEnd('never-started');
    expect(err()).toContain("No such label 'never-started'");
  });

  it('timeLog prints elapsed-so-far without ending', () => {
    const { c, out } = setupConsole();
    (c as any).time('x');
    (c as any).timeLog('x', 'checkpoint', 1);
    (c as any).timeEnd('x');
    const lines = out().split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^x: \d+(\.\d+)?ms checkpoint 1$/);
    expect(lines[1]).toMatch(/^x: \d+(\.\d+)?ms$/);
  });
});

describe('console.count / countReset', () => {
  it('count starts at 1 and increments', () => {
    const { c, out } = setupConsole();
    (c as any).count('hits');
    (c as any).count('hits');
    (c as any).count('hits');
    expect(out()).toBe('hits: 1\nhits: 2\nhits: 3\n');
  });

  it('default label works', () => {
    const { c, out } = setupConsole();
    (c as any).count();
    expect(out()).toBe('default: 1\n');
  });

  it('countReset clears the count', () => {
    const { c, out } = setupConsole();
    (c as any).count('z');
    (c as any).count('z');
    (c as any).countReset('z');
    (c as any).count('z');
    expect(out()).toBe('z: 1\nz: 2\nz: 1\n');
  });

  it('countReset on missing label warns', () => {
    const { c, err } = setupConsole();
    (c as any).countReset('never-counted');
    expect(err()).toContain("Count for 'never-counted'");
  });
});

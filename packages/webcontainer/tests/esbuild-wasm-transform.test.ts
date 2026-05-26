import { describe, it, expect, afterAll } from 'vitest';
import * as esbuild from 'esbuild-wasm';

// Phase 4 gate: esbuild-wasm is installed and its `transform` produces
// real TS/JSX → JS output, matching the wiring in
// packages/webcontainer/worker/builtins/esbuild-stub.ts. The stub's
// browser-mode initialization (dynamic import of /node_modules/.../
// browser.js) is unreachable from a Node test runner, so we exercise
// the same esbuild-wasm transform API the stub calls into — that is
// the contract the stub depends on. In Node mode, `transform` works
// without `initialize()`; the wasm runs in a spawned helper process.

afterAll(async () => {
  await esbuild.stop();
});

describe('esbuild-wasm transform (Phase 4 wiring)', () => {
  it('strips TS type annotations with loader: "ts"', async () => {
    const result = await esbuild.transform('const x: number = 1', { loader: 'ts' });
    expect(result.code).not.toContain(': number');
    expect(result.code).toContain('const x = 1');
  });

  it('converts JSX to JS with loader: "jsx"', async () => {
    const result = await esbuild.transform('<div className="a" />', { loader: 'jsx' });
    // esbuild's default JSX transform emits React.createElement calls.
    expect(result.code).toMatch(/React\.createElement|jsx\(/);
    expect(result.code).toContain('className');
    expect(result.code).not.toContain('<div');
  });

  it('handles TSX with loader: "tsx"', async () => {
    const result = await esbuild.transform('const x: string = "hello"', { loader: 'tsx' });
    expect(result.code).not.toContain(': string');
    expect(result.code).toContain('const x = "hello"');
  });

  it('exposes transform as a function (matches completion-criteria probe)', () => {
    expect(typeof esbuild.transform).toBe('function');
  });
});

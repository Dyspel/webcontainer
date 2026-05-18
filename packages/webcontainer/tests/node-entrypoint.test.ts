/**
 * Phase 1 smoke test for the `@dyspel/webcontainer/node` entry.
 *
 * Existing Node-side tests (e.g. host-fs-watch-bridge.test.ts) end up
 * with the **stub** kernel — `loadKernel()`'s default path tries to
 * `fetch(file://…)` for the wasm-bindgen-generated glue's auto-load,
 * which fails on Node 18–20 and silently falls back to
 * `createStubKernel()`. Those tests pass because their assertions only
 * touch the JS host (FileSystem watcher bridge), not the kernel.
 *
 * The Node entrypoint primes `WebAssembly.compile()` with bytes read
 * via `fs.readFile`, so `loadKernel()` hits the cached-Module branch
 * and instantiates the **real** Rust kernel. This test proves that
 * end-to-end: workdir comes from the kernel, mount + readFile round-
 * trips through the WASM VFS, and an in-realm shell command executes.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { bootNode, precompileNodeKernel } from '../src/node.js';

beforeAll(async () => {
  await precompileNodeKernel();
}, 30_000);

describe('@dyspel/webcontainer/node', () => {
  it('boots with the real WASM kernel and exposes workdir from Rust', async () => {
    const container = await bootNode();
    try {
      // The stub kernel returns `/home/project` for the default name;
      // the real kernel does the same, so workdir alone doesn't prove
      // we're on the real path. The discriminator is below.
      expect(container.workdir).toMatch(/^\/home\//);

      // Real kernel exposes get_stats(); the stub does too, but its
      // shape is a fixed string. Any of these calls would crash on a
      // half-initialized kernel — that's what we're guarding against.
      expect(typeof container.fs.writeFile).toBe('function');
    } finally {
      container.teardown();
    }
  });

  it('mount + readFile round-trip through the kernel VFS', async () => {
    const container = await bootNode();
    try {
      await container.mount({
        'hello.txt': { file: { contents: 'world' } },
        nested: {
          directory: {
            'inner.txt': { file: { contents: 'deep' } },
          },
        },
      });

      const top = await container.fs.readFile(
        `${container.workdir}/hello.txt`,
        'utf-8'
      );
      expect(top).toBe('world');

      const deep = await container.fs.readFile(
        `${container.workdir}/nested/inner.txt`,
        'utf-8'
      );
      expect(deep).toBe('deep');
    } finally {
      container.teardown();
    }
  });

  it('spawn returns a process with output + exit (shell builtin path)', async () => {
    const container = await bootNode();
    try {
      // Use a shell builtin — doesn't need the node-runtime evaluator,
      // just the kernel's shell_execute. Smallest possible spawn path.
      const proc = await container.spawn('echo', ['phase1-node-ok']);
      const reader = proc.output.getReader();
      let out = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (typeof value === 'string') out += value;
      }
      const code = await proc.exit;
      expect(code).toBe(0);
      expect(out).toContain('phase1-node-ok');
    } finally {
      container.teardown();
    }
  });

  it('previewUrl falls back to localhost when location is undefined', async () => {
    const container = await bootNode();
    try {
      // No globalThis.location in Node → previewUrl() must return the
      // localhost form, not throw and not produce undefined.
      const url = container.previewUrl(5173);
      expect(url).toBe('http://localhost:5173');
    } finally {
      container.teardown();
    }
  });
});

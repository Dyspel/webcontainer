/**
 * Discriminator test: verify the Node entrypoint actually instantiates
 * the REAL Rust kernel, not the stub fallback. The stub's
 * `shell_execute` returns `{ stdout: 'stub: <input>\n', exitCode: 0 }`;
 * the real kernel implements the builtins.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { bootNode, precompileNodeKernel } from '../src/node.js';

beforeAll(async () => {
  await precompileNodeKernel();
}, 30_000);

describe('node entrypoint kernel-realness probe', () => {
  it('shell_execute output does NOT start with "stub:"', async () => {
    const container = await bootNode();
    try {
      const proc = await container.spawn('echo', ['hello-real']);
      const reader = proc.output.getReader();
      let out = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (typeof value === 'string') out += value;
      }
      await proc.exit;
      // Stub output: "stub: echo hello-real\n"
      // Real kernel echo builtin output: "hello-real\n" (or similar — content
      // shape may include a trailing newline but won't contain the literal
      // "stub:" prefix that createStubKernel emits.
      expect(out).not.toContain('stub:');
      // Belt-and-suspenders: the real kernel exposes get_stats / get_limits;
      // the stub does too. The cleaner discriminator is the npm_resolve
      // result: stub returns the empty list, real returns a structured
      // resolve result. We use the shell-prefix check above.
    } finally {
      container.teardown();
    }
  });
});

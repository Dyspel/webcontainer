import { describe, it, expect } from 'vitest';
import { createBuiltins } from '../worker/builtins/index.js';

// Build a require() bound to a fixture cwd via module.createRequire,
// mirroring how node-runtime hands it to user code. The Module#paths
// API is the part we're testing.

interface RequireResolve {
  (specifier: string): string;
  paths: (specifier: string) => string[] | null;
}
interface RequireFn {
  (specifier: string): unknown;
  resolve: RequireResolve;
}

function makeRequire(fromDir: string): RequireFn {
  const rpc = {
    nodeResolve(_s: string, _d: string) { return { type: 'notFound' as const }; },
  };
  const runtime = {
    addHandle() {}, removeHandle() {},
    require() { throw new Error('require called'); },
    getCwd: () => fromDir,
    rpc,
  } as unknown as Parameters<typeof createBuiltins>[1];
  const map = createBuiltins(rpc as unknown as Parameters<typeof createBuiltins>[0], runtime);
  const m = (map as unknown as { module: { createRequire: (path: string) => RequireFn } }).module;
  return m.createRequire(`${fromDir}/_entry.js`);
}

describe('require.resolve.paths — node-compatible directory walk', () => {
  it('is a function attached to require.resolve', () => {
    const req = makeRequire('/home/user/app');
    expect(typeof req.resolve.paths).toBe('function');
  });

  it('returns the node_modules walk from the caller dir up to root', () => {
    const req = makeRequire('/home/user/app/packages/web');
    const paths = req.resolve.paths('some-pkg');
    expect(paths).toEqual([
      '/home/user/app/packages/web/node_modules',
      '/home/user/app/packages/node_modules',
      '/home/user/app/node_modules',
      '/home/user/node_modules',
      '/home/node_modules',
      '/node_modules',
    ]);
  });

  it('returns null for core modules (matches Node)', () => {
    const req = makeRequire('/home/user/app');
    // `fs` is a builtin in our map; .paths should short-circuit to null.
    expect(req.resolve.paths('fs')).toBeNull();
  });

  it('returns an empty array for absolute / relative specifiers', () => {
    const req = makeRequire('/home/user/app');
    expect(req.resolve.paths('/abs/path')).toEqual([]);
    expect(req.resolve.paths('./local')).toEqual([]);
    expect(req.resolve.paths('../parent')).toEqual([]);
  });

  it('handles a single-segment fromDir without crashing', () => {
    const req = makeRequire('/foo');
    expect(req.resolve.paths('pkg')).toEqual(['/foo/node_modules', '/node_modules']);
  });

  it('handles root-level fromDir', () => {
    const req = makeRequire('/');
    expect(req.resolve.paths('pkg')).toEqual(['/node_modules']);
  });

  it('paths().join("\\n") works (the exact turbo failure)', () => {
    const req = makeRequire('/home/turbo/node_modules/turbo/bin');
    const joined = req.resolve.paths('turbo').join('\n');
    expect(joined).toContain('/home/turbo/node_modules/turbo/bin/node_modules');
    expect(joined).toContain('/node_modules');
  });
});

/**
 * P29a — package.json `imports` (`#`-subpath) resolution.
 *
 * Found by P28d's corpus sample: `@wisemen/nestjs-nats` publishes
 * `{"#src/*": "./dist/*"}` and failed with
 * `Cannot find module '#src/cloud-event/cloud-event.js'`. The resolver matched
 * `imports` keys EXACTLY, so a pattern key never matched. Real Node loads the
 * package (differentialed in P28d), so this is ours.
 */
import { describe, it, expect } from 'vitest';
import { resolveSubpathImports } from '../worker/builtins/resolve-exports.js';

describe('P29a — #-subpath imports', () => {
  it('resolves the exact shape that failed in the corpus', () => {
    expect(
      resolveSubpathImports('#src/cloud-event/cloud-event.js', { '#src/*': './dist/*' }),
    ).toBe('./dist/cloud-event/cloud-event.js');
  });

  it('resolves an exact (non-pattern) key', () => {
    expect(resolveSubpathImports('#internal', { '#internal': './lib/i.js' })).toBe('./lib/i.js');
  });

  it('prefers an exact key over a pattern that also matches', () => {
    expect(
      resolveSubpathImports('#a/b', { '#a/*': './pat/*', '#a/b': './exact.js' }),
    ).toBe('./exact.js');
  });

  it('picks the conditional branch (node before default)', () => {
    expect(
      resolveSubpathImports('#dep', { '#dep': { node: './n.js', default: './d.js' } }),
    ).toBe('./n.js');
  });

  it('resolves a conditional PATTERN entry', () => {
    expect(
      resolveSubpathImports('#src/x.js', { '#src/*': { node: './n/*', default: './d/*' } }),
    ).toBe('./n/x.js');
  });

  it('picks the most specific pattern (longest base)', () => {
    expect(
      resolveSubpathImports('#src/deep/x.js', { '#*': './any/*', '#src/*': './src/*' }),
    ).toBe('./src/deep/x.js');
  });

  it('returns null for a non-# specifier and for an unmatched key', () => {
    expect(resolveSubpathImports('lodash', { '#a': './a.js' })).toBeNull();
    expect(resolveSubpathImports('#nope', { '#a': './a.js' })).toBeNull();
  });
});

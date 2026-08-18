/**
 * P29c — `util.inspect.colors` must exist.
 *
 * Found by P28d's corpus sample: `listr2` fails with
 * `Cannot convert undefined or null to object` from `Object.keys` at
 * `listr2/dist/index.mjs:225`:
 *
 *     Object.keys(inspect.colors).map((color) => …)
 *
 * Our `util.inspect` had no `.colors` table, so `Object.keys(undefined)` threw.
 * Real Node exposes it (differentialed in P28d: real Node loads listr2), so
 * this is ours.
 */
import { describe, it, expect } from 'vitest';
import { inspect } from '../worker/builtins/util.js';

const colors = (inspect as unknown as { colors?: Record<string, [number, number]> }).colors;
const styles = (inspect as unknown as { styles?: Record<string, string> }).styles;

describe('P29c — util.inspect.colors', () => {
  it('exists and survives Object.keys — the exact listr2 call', () => {
    expect(colors, 'inspect.colors must be an object').toBeTypeOf('object');
    expect(() => Object.keys(colors as object)).not.toThrow();
    expect(Object.keys(colors as object).length).toBeGreaterThan(20);
  });

  it('maps each colour to an [open, close] SGR pair', () => {
    for (const [name, pair] of Object.entries(colors as Record<string, [number, number]>)) {
      expect(Array.isArray(pair), `${name} must be a pair`).toBe(true);
      expect(pair).toHaveLength(2);
      expect(typeof pair[0], `${name}[0]`).toBe('number');
      expect(typeof pair[1], `${name}[1]`).toBe('number');
    }
  });

  it('carries the colours Node documents, including the grey aliases', () => {
    for (const n of ['reset', 'bold', 'red', 'green', 'blue', 'gray', 'grey', 'bgRed', 'redBright', 'bgGrey']) {
      expect(colors, `missing ${n}`).toHaveProperty(n);
    }
    expect((colors as Record<string, [number, number]>).red).toEqual([31, 39]);
  });

  it('exposes inspect.styles mapping semantic names onto colours', () => {
    expect(styles, 'inspect.styles must be an object').toBeTypeOf('object');
    for (const n of ['string', 'number', 'boolean', 'null', 'undefined']) {
      expect(styles, `styles.${n} missing`).toHaveProperty(n);
    }
    // Every style must name a real colour, or consumers index into undefined.
    for (const [name, colour] of Object.entries(styles as Record<string, string>)) {
      expect(colors, `styles.${name} -> unknown colour ${colour}`).toHaveProperty(colour);
    }
  });
});

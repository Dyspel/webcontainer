/**
 * The tool argument validator (src/tools/schema.ts): the JSON Schema subset
 * the tool definitions use, with messages a model can act on.
 */
import { describe, it, expect } from 'vitest';
import { validateSchema, type JsonSchema } from '../src/tools/schema.js';

const schema: JsonSchema = {
  type: 'object',
  properties: {
    command: { type: 'string', minLength: 1 },
    args: { type: 'array', items: { type: 'string' }, maxItems: 3 },
    port: { type: 'integer', minimum: 1, maximum: 65535 },
    ratio: { type: 'number' },
    wait: { type: ['boolean', 'integer'] },
    mode: { type: 'string', enum: ['a', 'b'] },
    env: { type: 'object', additionalProperties: { type: 'string' } },
    id: { type: 'string', pattern: '^snap-\\d+$' },
    either: { anyOf: [{ type: 'string' }, { type: 'array', items: { type: 'string' } }] },
  },
  required: ['command'],
  additionalProperties: false,
};

describe('validateSchema', () => {
  it('accepts valid arguments', () => {
    expect(validateSchema(schema, { command: 'ls' })).toEqual([]);
    expect(validateSchema(schema, {
      command: 'x', args: ['a'], port: 80, ratio: 0.5, wait: true, mode: 'b',
      env: { A: '1' }, id: 'snap-3', either: ['x'],
    })).toEqual([]);
    expect(validateSchema(schema, { command: 'x', wait: 5173, either: 'y' })).toEqual([]);
  });

  it('reports missing and unknown properties, naming the known ones', () => {
    const issues = validateSchema(schema, { cmd: 'ls' });
    expect(issues).toContainEqual({ path: 'args.command', message: 'is required' });
    expect(issues.find((i) => i.path === 'args.cmd')?.message).toMatch(/not a known argument; expected one of command, args/);
  });

  it('reports wrong types with the value', () => {
    expect(validateSchema(schema, { command: 'x', port: '5173' })).toEqual([
      { path: 'args.port', message: 'expected integer, got string ("5173")' },
    ]);
    expect(validateSchema(schema, { command: 'x', port: 1.5 })[0].message).toMatch(/expected integer, got number/);
    expect(validateSchema(schema, { command: 'x', wait: 'yes' })[0].message).toMatch(/expected boolean or integer/);
    expect(validateSchema(schema, 'ls')[0]).toEqual({ path: 'args', message: 'expected object, got string ("ls")' });
    expect(validateSchema(schema, null)[0].message).toMatch(/got null/);
    expect(validateSchema(schema, [])[0].message).toMatch(/got array/);
  });

  it('checks ranges, lengths, enums, patterns and items', () => {
    expect(validateSchema(schema, { command: '' })[0]).toEqual({ path: 'args.command', message: 'must not be empty' });
    expect(validateSchema(schema, { command: 'x', port: 0 })[0].message).toBe('must be >= 1; got 0');
    expect(validateSchema(schema, { command: 'x', port: 70000 })[0].message).toBe('must be <= 65535; got 70000');
    expect(validateSchema(schema, { command: 'x', mode: 'c' })[0].message).toBe('must be one of "a", "b"; got "c"');
    expect(validateSchema(schema, { command: 'x', id: 'three' })[0].message).toMatch(/must match/);
    expect(validateSchema(schema, { command: 'x', args: ['a', 2] })).toEqual([{ path: 'args.args[1]', message: 'expected string, got integer (2)' }]);
    expect(validateSchema(schema, { command: 'x', args: ['a', 'b', 'c', 'd'] })[0].message).toMatch(/at most 3 items/);
    expect(validateSchema(schema, { command: 'x', env: { A: 1 } })).toEqual([{ path: 'args.env.A', message: 'expected string, got integer (1)' }]);
    expect(validateSchema(schema, { command: 'x', either: 3 })[0].path).toBe('args.either');
  });

  it('treats an undefined property as absent', () => {
    expect(validateSchema(schema, { command: 'x', port: undefined })).toEqual([]);
  });
});

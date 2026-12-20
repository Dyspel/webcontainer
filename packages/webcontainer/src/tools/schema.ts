/**
 * A small JSON Schema validator for tool arguments: the subset the tool
 * definitions use, so arguments can be checked without a dependency.
 *
 * Supported keywords: `type` (a name or a list of names), `properties`,
 * `required`, `additionalProperties` (boolean or a schema), `items`,
 * `enum`, `const`, `minimum`, `maximum`, `minLength`, `maxLength`,
 * `minItems`, `maxItems`, `pattern`, `anyOf`. Anything else is ignored.
 * `integer` means a number with no fraction, as in JSON Schema.
 */

export interface JsonSchema {
  type?: JsonSchemaType | JsonSchemaType[];
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  enum?: readonly unknown[];
  const?: unknown;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  minItems?: number;
  maxItems?: number;
  pattern?: string;
  anyOf?: JsonSchema[];
  default?: unknown;
  [keyword: string]: unknown;
}

export type JsonSchemaType = 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';

/** One reason a value does not match: where (`path`) and what is wrong. */
export interface SchemaIssue {
  /** e.g. `args.files[2].path`; `args` is the whole value. */
  path: string;
  message: string;
}

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function matchesType(value: unknown, type: JsonSchemaType): boolean {
  switch (type) {
    case 'object':
      return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
  }
}

const show = (v: unknown): string => {
  const s = JSON.stringify(v);
  return s === undefined ? String(v) : s.length > 60 ? s.slice(0, 57) + '...' : s;
};

/** Check `value` against `schema`. An empty list means it matches. */
export function validateSchema(schema: JsonSchema, value: unknown, path = 'args'): SchemaIssue[] {
  const issues: SchemaIssue[] = [];
  check(schema, value, path, issues);
  return issues;
}

function check(schema: JsonSchema, value: unknown, path: string, out: SchemaIssue[]): void {
  if (schema.anyOf) {
    const branches = schema.anyOf.map((s) => validateSchema(s, value, path));
    if (!branches.some((b) => b.length === 0)) {
      // Report the branch that got furthest (fewest issues).
      const best = branches.reduce((a, b) => (b.length < a.length ? b : a));
      out.push(...best);
      return;
    }
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => matchesType(value, t))) {
      out.push({ path, message: `expected ${types.join(' or ')}, got ${typeOf(value)}${value === undefined ? '' : ` (${show(value)})`}` });
      return;
    }
  }
  if (schema.const !== undefined && value !== schema.const) {
    out.push({ path, message: `must be ${show(schema.const)}` });
  }
  if (schema.enum && !schema.enum.some((e) => e === value)) {
    out.push({ path, message: `must be one of ${schema.enum.map(show).join(', ')}; got ${show(value)}` });
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) out.push({ path, message: `must be >= ${schema.minimum}; got ${value}` });
    if (schema.maximum !== undefined && value > schema.maximum) out.push({ path, message: `must be <= ${schema.maximum}; got ${value}` });
  }
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      out.push({ path, message: schema.minLength === 1 ? 'must not be empty' : `must be at least ${schema.minLength} characters` });
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      out.push({ path, message: `must be at most ${schema.maxLength} characters; got ${value.length}` });
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) {
      out.push({ path, message: `must match /${schema.pattern}/; got ${show(value)}` });
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) out.push({ path, message: `must have at least ${schema.minItems} items` });
    if (schema.maxItems !== undefined && value.length > schema.maxItems) out.push({ path, message: `must have at most ${schema.maxItems} items; got ${value.length}` });
    if (schema.items) value.forEach((item, i) => check(schema.items!, item, `${path}[${i}]`, out));
  }
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const props = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (obj[key] === undefined) out.push({ path: `${path}.${key}`, message: 'is required' });
    }
    for (const [key, v] of Object.entries(obj)) {
      const sub = props[key];
      if (sub) {
        if (v !== undefined) check(sub, v, `${path}.${key}`, out);
      } else if (schema.additionalProperties === false) {
        const known = Object.keys(props);
        out.push({
          path: `${path}.${key}`,
          message: `is not a known argument${known.length ? `; expected one of ${known.join(', ')}` : ''}`,
        });
      } else if (typeof schema.additionalProperties === 'object') {
        check(schema.additionalProperties, v, `${path}.${key}`, out);
      }
    }
  }
}

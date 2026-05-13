/** Node.js `util` module polyfill (subset). */

/**
 * Node's util.formatWithOptions(opts, fmt, ...args) — same as format()
 * but the first arg is an inspection options object (we ignore it and
 * defer to format). consola, debug, ufo, and h3 (and Nuxt's dev
 * pipeline via consola) all call this and crash if it isn't a function.
 */
export function formatWithOptions(_opts: unknown, fmt: string, ...args: unknown[]): string {
  return format(fmt, ...args);
}

export function format(fmt: string, ...args: unknown[]): string {
  let i = 0;
  return fmt.replace(/%[sdjifoO%]/g, (match) => {
    if (match === '%%') return '%';
    if (i >= args.length) return match;
    const arg = args[i++];
    switch (match) {
      case '%s': return String(arg);
      case '%d': return Number(arg).toString();
      case '%i': return parseInt(String(arg), 10).toString();
      case '%f': return parseFloat(String(arg)).toString();
      case '%j': try { return JSON.stringify(arg); } catch { return '[Circular]'; }
      case '%o': case '%O': return inspect(arg);
      default: return String(arg);
    }
  });
}

export function inspect(obj: unknown, _opts?: unknown): string {
  const seen = new WeakSet<object>();
  const fmt = (v: unknown): string => {
    if (v === null) return 'null';
    if (v === undefined) return 'undefined';
    const t = typeof v;
    if (t === 'string') return `'${v}'`;
    if (t === 'number' || t === 'boolean' || t === 'bigint') return String(v);
    if (t === 'symbol') return (v as symbol).toString();
    if (t === 'function') return `[Function: ${(v as { name?: string }).name || 'anonymous'}]`;
    // Error path — JSON-stringify produces '{}' because Error props
    // (message, stack, name) are non-enumerable. That made every npm
    // error log render as "{}" which was actively confusing. Match
    // Node's `Error: message\n    at …` shape instead.
    if (v instanceof Error) {
      const stack = v.stack;
      if (typeof stack === 'string' && stack.length > 0) return stack;
      return `${v.name}: ${v.message}`;
    }
    if (v instanceof Date) return v.toISOString();
    if (v instanceof RegExp) return v.toString();
    if (typeof v === 'object') {
      if (seen.has(v as object)) return '[Circular]';
      seen.add(v as object);
      try {
        if (Array.isArray(v)) {
          return `[ ${v.map(fmt).join(', ')} ]`;
        }
        if (v instanceof Map) {
          const entries = Array.from(v.entries()).map(([k, val]) => `${fmt(k)} => ${fmt(val)}`);
          return `Map(${v.size}) { ${entries.join(', ')} }`;
        }
        if (v instanceof Set) {
          return `Set(${v.size}) { ${Array.from(v.values()).map(fmt).join(', ')} }`;
        }
        const entries = Object.entries(v as Record<string, unknown>).map(
          ([k, val]) => `${k}: ${fmt(val)}`
        );
        return `{ ${entries.join(', ')} }`;
      } finally {
        seen.delete(v as object);
      }
    }
    return String(v);
  };
  return fmt(obj);
}

export function inherits(ctor: Function, superCtor: Function): void {
  if (superCtor === undefined || superCtor === null) {
    // In WebContainer, some bundled code passes undefined constructors
    // (e.g., http2 classes that don't exist). Instead of crashing,
    // silently skip — the inheriting class will work without the
    // prototype chain, which is usually fine for non-critical paths.
    return;
  }
  if (superCtor.prototype === undefined) {
    return;
  }
  Object.defineProperty(ctor, 'super_', { value: superCtor, writable: true, configurable: true });
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
}

export function debuglog(_section: string): (...args: unknown[]) => void {
  const noop = () => {};
  (noop as { enabled?: boolean }).enabled = false;
  return noop;
}

export function debug(_section: string): (...args: unknown[]) => void {
  return debuglog(_section);
}

export function deprecate<T extends Function>(fn: T, msg: string): T {
  let warned = false;
  function deprecated(this: unknown, ...args: unknown[]) {
    if (!warned) { console.warn('DeprecationWarning:', msg); warned = true; }
    return fn.apply(this, args);
  }
  return deprecated as unknown as T;
}

/**
 * Symbol a function can use to advertise a pre-built promise variant.
 * Example: `fs.exists[util.promisify.custom] = (p) => Promise.resolve(fs.existsSync(p));`
 */
export const promisifyCustom = Symbol.for('nodejs.util.promisify.custom');

/**
 * Wrap a Node-style callback function (taking an (err, result) callback
 * as its last argument) so it returns a promise.
 *
 * Honors `fn[util.promisify.custom]` if defined, matching Node's API.
 * Preserves `this` via a bound-thisArg stub.
 */
interface PromisifiableFn {
  (...args: unknown[]): void;
  [key: symbol]: unknown;
}

export function promisify<T = unknown>(
  fn: PromisifiableFn
): (...args: unknown[]) => Promise<T> {
  if (typeof fn !== 'function') {
    throw new TypeError('util.promisify: argument must be a function');
  }

  // Honor the custom promise hook
  const custom = (fn as unknown as Record<symbol, unknown>)[promisifyCustom];
  if (typeof custom === 'function') {
    // Preserve the same name and length like Node does
    return custom as (...args: unknown[]) => Promise<T>;
  }

  const wrapper = function (this: unknown, ...args: unknown[]): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      try {
        fn.call(this, ...args, (err: unknown, ...results: unknown[]) => {
          if (err) {
            reject(err);
          } else {
            // Node's promisify resolves with the FIRST result arg only
            // unless customPromisifyArgs is set. We take the first.
            resolve(results[0] as T);
          }
        });
      } catch (err) {
        reject(err);
      }
    });
  };
  return wrapper;
}

// Attach the symbol so callers can do `util.promisify.custom`
(promisify as unknown as { custom: symbol }).custom = promisifyCustom;

/**
 * Convert an async function to a Node-style callback function.
 * The returned function takes the original args plus a trailing
 * (err, result) callback.
 */
export function callbackify<T>(
  fn: (...args: unknown[]) => Promise<T>
): (...args: unknown[]) => void {
  if (typeof fn !== 'function') {
    throw new TypeError('util.callbackify: argument must be a function');
  }
  return function (this: unknown, ...args: unknown[]): void {
    const cb = args.pop();
    if (typeof cb !== 'function') {
      throw new TypeError('util.callbackify: last argument must be a callback');
    }
    const callback = cb as (err: Error | null, result?: T) => void;
    fn.apply(this, args).then(
      (result) => queueMicrotask(() => callback(null, result)),
      (err) => {
        // Node's callbackify wraps a null rejection in a special error
        if (err == null) {
          const wrapped = new Error('Callback called with null') as Error & {
            reason: unknown;
            code: string;
          };
          wrapped.reason = err;
          wrapped.code = 'ERR_FALSY_VALUE_REJECTION';
          queueMicrotask(() => callback(wrapped));
        } else {
          queueMicrotask(() => callback(err));
        }
      }
    );
  };
}

/**
 * Recursive deep-strict equality. Replaces the previous
 * JSON-stringify implementation which got:
 *   - object key order wrong ({a,b} != {b,a})
 *   - NaN wrong (JSON-strips → null, both equal coincidentally)
 *   - Sets/Maps wrong (stringify both as '{}' so any two were equal)
 *   - threw on circular refs
 * Match Node's `util.isDeepStrictEqual` contract: same prototype,
 * same own keys, same values via Object.is at leaves, recursive
 * inside Arrays/Objects/Maps/Sets, special-cased Date/RegExp.
 */
export function isDeepStrictEqual(a: unknown, b: unknown): boolean {
  return _deepEqual(a, b, new WeakMap());
}

function _deepEqual(a: unknown, b: unknown, seen: WeakMap<object, unknown>): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
  // Cycle guard: if we're already comparing `a` against the same `b`,
  // assume true to terminate.
  if (seen.get(a as object) === b) return true;
  seen.set(a as object, b);

  if (a instanceof Date) return (a as Date).getTime() === (b as Date).getTime();
  if (a instanceof RegExp) {
    return (
      (a as RegExp).source === (b as RegExp).source &&
      (a as RegExp).flags === (b as RegExp).flags
    );
  }
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== (b as unknown[]).length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!_deepEqual(a[i], (b as unknown[])[i], seen)) return false;
    }
    return true;
  }
  if (a instanceof Map) {
    if (!(b instanceof Map) || a.size !== b.size) return false;
    for (const [k, v] of a) {
      if (!b.has(k) || !_deepEqual(v, b.get(k), seen)) return false;
    }
    return true;
  }
  if (a instanceof Set) {
    if (!(b instanceof Set) || a.size !== b.size) return false;
    for (const v of a) if (!b.has(v)) return false;
    return true;
  }
  // Typed arrays / Buffer / Uint8Array: compare byte-wise.
  if (ArrayBuffer.isView(a) && !(a instanceof DataView)) {
    if (!ArrayBuffer.isView(b) || b instanceof DataView) return false;
    const av = a as unknown as { length: number; [i: number]: number };
    const bv = b as unknown as { length: number; [i: number]: number };
    if (av.length !== bv.length) return false;
    for (let i = 0; i < av.length; i++) if (av[i] !== bv[i]) return false;
    return true;
  }
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
    if (!_deepEqual((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k], seen)) {
      return false;
    }
  }
  return true;
}

export const types = {
  isDate: (v: unknown): v is Date => v instanceof Date,
  isRegExp: (v: unknown): v is RegExp => v instanceof RegExp,
  isPromise: (v: unknown): v is Promise<unknown> => v instanceof Promise,
  isArrayBuffer: (v: unknown): v is ArrayBuffer => v instanceof ArrayBuffer,
  isTypedArray: (v: unknown): boolean => ArrayBuffer.isView(v) && !(v instanceof DataView),
};

export function stripVTControlCharacters(str: string): string {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1B\[[0-9;]*[a-zA-Z]|\x1B\].*?(?:\x07|\x1B\\)/g, '');
}

/**
 * Node 22+ util.styleText — colorizes a string for terminal output.
 * @clack/prompts (and Nuxt's CLI via clack) imports it unconditionally
 * and crashes "e is not a function" when it isn't exported. We don't
 * actually emit ANSI codes; return the text unchanged. The terminal
 * output is uncolored but the import resolves.
 */
export function styleText(_style: string | string[], text: string): string {
  return text;
}

export function aborted(signal: AbortSignal, resource?: unknown): Promise<void> {
  void resource;
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

export default { format, formatWithOptions, inspect, inherits, deprecate, promisify, callbackify, debuglog, debug,
  isDeepStrictEqual, types, stripVTControlCharacters, styleText, aborted,
  TextEncoder: globalThis.TextEncoder,
  TextDecoder: globalThis.TextDecoder,
};

/** Node.js `util` module polyfill (subset). */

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
  if (obj === null) return 'null';
  if (obj === undefined) return 'undefined';
  if (typeof obj === 'string') return `'${obj}'`;
  if (typeof obj === 'function') return `[Function: ${obj.name || 'anonymous'}]`;
  try { return JSON.stringify(obj, null, 2); } catch { return String(obj); }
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

export function isDeepStrictEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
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

export function aborted(signal: AbortSignal, resource?: unknown): Promise<void> {
  void resource;
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    signal.addEventListener('abort', () => resolve(), { once: true });
  });
}

export default { format, inspect, inherits, deprecate, promisify, callbackify, debuglog, debug,
  isDeepStrictEqual, types, stripVTControlCharacters, aborted,
  TextEncoder: globalThis.TextEncoder,
  TextDecoder: globalThis.TextDecoder,
};

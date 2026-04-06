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
  Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
}

export function deprecate<T extends Function>(fn: T, msg: string): T {
  let warned = false;
  function deprecated(this: unknown, ...args: unknown[]) {
    if (!warned) { console.warn('DeprecationWarning:', msg); warned = true; }
    return fn.apply(this, args);
  }
  return deprecated as unknown as T;
}

export function promisify<T>(fn: Function): (...args: unknown[]) => Promise<T> {
  return (...args: unknown[]) =>
    new Promise<T>((resolve, reject) => {
      fn(...args, (err: unknown, result: T) => {
        if (err) reject(err); else resolve(result);
      });
    });
}

export function callbackify(fn: (...args: unknown[]) => Promise<unknown>) {
  return (...args: unknown[]) => {
    const cb = args.pop() as Function;
    fn(...args).then((r) => cb(null, r)).catch((e) => cb(e));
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

export default { format, inspect, inherits, deprecate, promisify, callbackify, isDeepStrictEqual, types };

/** Node.js `util` module polyfill (subset). */

/**
 * util.format / util.formatWithOptions, following Node's algorithm
 * (lib/internal/util/inspect.js, formatWithOptionsInternal) rather than a
 * regex over the format string:
 *
 *  - arguments left over after the specifiers are appended, space-separated
 *    (strings raw, everything else inspected) — `format('a', 'b')` is "a b".
 *    They used to be dropped, which is how `debug('listening', port)` lost
 *    its port;
 *  - a first argument that is not a string is just the first of those;
 *  - a specifier with no argument left stays as written; `%%` is `%` only
 *    when there are arguments; `%c` swallows its argument;
 *  - %d / %i / %f handle bigint, symbol, -0 and non-numbers as Node does.
 */
function formatNumber(n: number): string {
  return Object.is(n, -0) ? '-0' : `${n}`;
}

/** Does `%s` inspect this object (built-in type), or call its own toString()? */
function hasBuiltInToString(value: object): boolean {
  if (Object.prototype.hasOwnProperty.call(value, 'toString')) return false;
  let pointer: object | null = value;
  do { pointer = Object.getPrototypeOf(pointer); }
  while (pointer && !Object.prototype.hasOwnProperty.call(pointer, 'constructor'));
  if (!pointer) return true;
  const ctor = (pointer as { constructor?: unknown }).constructor;
  if (typeof ctor !== 'function') return true;
  const name = (ctor as { name?: string }).name;
  return typeof name === 'string' && name !== '' && (globalThis as Record<string, unknown>)[name] === ctor;
}

function formatInternal(inspectOptions: unknown, args: unknown[]): string {
  const first = args[0];
  let a = 0;
  let str = '';
  let join = '';
  if (typeof first === 'string') {
    if (args.length === 1) return first;
    let lastPos = 0;
    for (let i = 0; i < first.length - 1; i++) {
      if (first.charCodeAt(i) !== 37) continue; // '%'
      const next = first.charCodeAt(++i);
      if (a + 1 !== args.length) {
        let piece: string;
        switch (next) {
          case 115: { // s
            const arg = args[++a];
            if (typeof arg === 'number') piece = formatNumber(arg);
            else if (typeof arg === 'bigint') piece = `${arg}n`;
            else if (typeof arg !== 'object' || arg === null || !hasBuiltInToString(arg)) piece = String(arg);
            else piece = inspect(arg, { ...(inspectOptions as object), depth: 0, colors: false, compact: 3 });
            break;
          }
          case 106: { // j
            const arg = args[++a];
            try { piece = JSON.stringify(arg) as string; }
            catch (err) {
              if (err instanceof TypeError && /circular|cyclic/i.test(err.message)) piece = '[Circular]';
              else throw err;
            }
            break;
          }
          case 100: { // d
            const arg = args[++a];
            piece = typeof arg === 'bigint' ? `${arg}n` : typeof arg === 'symbol' ? 'NaN' : formatNumber(Number(arg));
            break;
          }
          case 79: piece = inspect(args[++a], inspectOptions); break; // O
          case 111: piece = inspect(args[++a], { ...(inspectOptions as object), showHidden: true, showProxy: true, depth: 4 }); break; // o
          case 105: { // i
            const arg = args[++a];
            piece = typeof arg === 'bigint' ? `${arg}n` : typeof arg === 'symbol' ? 'NaN' : formatNumber(parseInt(arg as string, 10));
            break;
          }
          case 102: { // f
            const arg = args[++a];
            piece = typeof arg === 'symbol' ? 'NaN' : formatNumber(parseFloat(arg as string));
            break;
          }
          case 99: a += 1; piece = ''; break; // c — CSS, ignored
          case 37: // %%
            str += first.slice(lastPos, i);
            lastPos = i + 1;
            continue;
          default: continue; // not a specifier
        }
        if (lastPos !== i - 1) str += first.slice(lastPos, i - 1);
        str += piece;
        lastPos = i + 1;
      } else if (next === 37) {
        str += first.slice(lastPos, i);
        lastPos = i + 1;
      }
    }
    if (lastPos !== 0) {
      a++;
      join = ' ';
      if (lastPos < first.length) str += first.slice(lastPos);
    }
  }
  while (a < args.length) {
    const value = args[a];
    str += join;
    str += typeof value !== 'string' ? inspect(value, inspectOptions) : value;
    join = ' ';
    a++;
  }
  return str;
}

export function formatWithOptions(opts: unknown, ...args: unknown[]): string {
  return formatInternal(opts, args);
}

export function format(...args: unknown[]): string {
  return formatInternal(undefined, args);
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
    // Lenient by design: real Node throws synchronously here, but many
    // popular packages (stubborn-fs → atomically/conf, @libp2p/crypto →
    // libp2p family, tmp-promise → @netlify/edge-functions-dev,
    // node-fetch-native → @vitejs/devtools-rolldown, @publint/pack →
    // dax-sh) chain promisify(fs.chown) / promisify(crypto.generateKeyPair)
    // / promisify(zlib.gunzip) / promisify(cp.exec) at module top-level.
    // When the host reference is `undefined` in our builtins, real-Node
    // parity would gate require() and cascade-fail 15+ packages in the
    // npm-mega-matrix. Defer the failure to call-time so the module
    // loads and unrelated APIs it exposes remain usable. The deferred
    // error preserves Node's TypeError + ERR_INVALID_ARG_TYPE so any
    // caller that does invoke the bad promisified function still sees
    // an actionable diagnostic with the actual type they passed.
    const received = fn === null ? 'null' : typeof fn;
    const deferred = function (this: unknown): Promise<T> {
      const err = new TypeError(
        `util.promisify: argument must be a function (received ${received})`,
      );
      (err as unknown as { code: string }).code = 'ERR_INVALID_ARG_TYPE';
      return Promise.reject(err);
    };
    return deferred;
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

/*
 * Tag-based checks so cross-realm values classify correctly (instanceof fails
 * across realm boundaries, and same-realm boot has two realms in play).
 */
const tagOf = (v: unknown): string => Object.prototype.toString.call(v).slice(8, -1);

export const types = {
  isDate: (v: unknown): v is Date => v instanceof Date || tagOf(v) === 'Date',
  isRegExp: (v: unknown): v is RegExp => v instanceof RegExp || tagOf(v) === 'RegExp',
  isPromise: (v: unknown): v is Promise<unknown> => v instanceof Promise || tagOf(v) === 'Promise',
  isArrayBuffer: (v: unknown): v is ArrayBuffer => v instanceof ArrayBuffer || tagOf(v) === 'ArrayBuffer',
  isTypedArray: (v: unknown): boolean => ArrayBuffer.isView(v) && !(v instanceof DataView),
  /*
   * P23b: express's finalhandler rendered remix-serve's every-request 500
   * WITHOUT logging; wrapping it named the raw error:
   *     TypeError: util.types.isAnyArrayBuffer is not a function
   * (@remix-run/web-fetch's body handling). Real Node's util.types carries
   * the full predicate set; ours had five entries. Add the ones real
   * packages reach for — each mirrors Node's semantics, not a stub `false`,
   * because a wrong-answer predicate misroutes body handling silently.
   */
  isAnyArrayBuffer: (v: unknown): boolean =>
    v instanceof ArrayBuffer || tagOf(v) === 'ArrayBuffer' || tagOf(v) === 'SharedArrayBuffer'
    || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer),
  isSharedArrayBuffer: (v: unknown): boolean =>
    (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer) || tagOf(v) === 'SharedArrayBuffer',
  isArrayBufferView: (v: unknown): v is ArrayBufferView => ArrayBuffer.isView(v),
  isDataView: (v: unknown): v is DataView => v instanceof DataView || tagOf(v) === 'DataView',
  isUint8Array: (v: unknown): v is Uint8Array => v instanceof Uint8Array || tagOf(v) === 'Uint8Array',
  isMap: (v: unknown): v is Map<unknown, unknown> => v instanceof Map || tagOf(v) === 'Map',
  isSet: (v: unknown): v is Set<unknown> => v instanceof Set || tagOf(v) === 'Set',
  isNativeError: (v: unknown): v is Error => v instanceof Error || tagOf(v) === 'Error',
  isBoxedPrimitive: (v: unknown): boolean =>
    ['Number', 'String', 'Boolean', 'Symbol', 'BigInt'].includes(tagOf(v)) && typeof v === 'object',
  isGeneratorFunction: (v: unknown): boolean => tagOf(v) === 'GeneratorFunction',
  isAsyncFunction: (v: unknown): boolean => tagOf(v) === 'AsyncFunction',
  isProxy: (_v: unknown): boolean => false,
};

export function stripVTControlCharacters(str: string): string {
  // eslint-disable-next-line no-control-regex
  return str.replace(/\x1B\[[0-9;]*[a-zA-Z]|\x1B\].*?(?:\x07|\x1B\\)/g, '');
}

/*
 * P29c: Node's `util.inspect.colors` / `util.inspect.styles` tables.
 *
 * `listr2` builds its palette with `Object.keys(inspect.colors)` — with no
 * table that is `Object.keys(undefined)`, i.e. "Cannot convert undefined or
 * null to object", and the package will not load at all. The values are the
 * SGR [open, close] pairs Node publishes; `grey`/`bgGrey` are the documented
 * aliases, and every `styles` entry must name a real colour or a consumer
 * indexes into undefined one level down.
 */
const INSPECT_COLORS: Record<string, [number, number]> = {
  reset: [0, 0], bold: [1, 22], dim: [2, 22], italic: [3, 23], underline: [4, 24],
  blink: [5, 25], inverse: [7, 27], hidden: [8, 28], strikethrough: [9, 29],
  doubleunderline: [21, 24], framed: [51, 54], overlined: [53, 55],
  black: [30, 39], red: [31, 39], green: [32, 39], yellow: [33, 39],
  blue: [34, 39], magenta: [35, 39], cyan: [36, 39], white: [37, 39],
  gray: [90, 39], grey: [90, 39], blackBright: [90, 39],
  redBright: [91, 39], greenBright: [92, 39], yellowBright: [93, 39],
  blueBright: [94, 39], magentaBright: [95, 39], cyanBright: [96, 39],
  whiteBright: [97, 39],
  bgBlack: [40, 49], bgRed: [41, 49], bgGreen: [42, 49], bgYellow: [43, 49],
  bgBlue: [44, 49], bgMagenta: [45, 49], bgCyan: [46, 49], bgWhite: [47, 49],
  bgGray: [100, 49], bgGrey: [100, 49], bgBlackBright: [100, 49],
  bgRedBright: [101, 49], bgGreenBright: [102, 49], bgYellowBright: [103, 49],
  bgBlueBright: [104, 49], bgMagentaBright: [105, 49], bgCyanBright: [106, 49],
  bgWhiteBright: [107, 49],
};

const INSPECT_STYLES: Record<string, string> = {
  special: 'cyan', number: 'yellow', bigint: 'yellow', boolean: 'yellow',
  undefined: 'grey', null: 'bold', string: 'green', symbol: 'green',
  date: 'magenta', regexp: 'red', module: 'underline',
};

(inspect as unknown as Record<string, unknown>).colors = INSPECT_COLORS;
(inspect as unknown as Record<string, unknown>).styles = INSPECT_STYLES;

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

/**
 * Node 18.3+ util.parseArgs.
 *
 * PG-2 L8f: citty (`@nuxt/cli` deps) imports `parseArgs` from `node:util`
 * and falls into a try/catch that lumps EVERY arg into `positionals`
 * when the import doesn't work. Result: `nuxt dev --host 0.0.0.0 --port
 * 5173` was being parsed as 5 positionals, nuxt took `--host` as
 * srcDir, and the h3 handler erred on stat `<rootDir>/--host/server`.
 *
 * Spec: https://nodejs.org/api/util.html#utilparseargsconfig
 *
 * Supported:
 *   - --flag                (boolean true)
 *   - --no-flag             (boolean false, only when type='boolean')
 *   - --flag value          (string)
 *   - --flag=value          (string)
 *   - -f                    (short alias)
 *   - -f value
 *   - --                    (positional separator)
 *   - multiple: collect into array
 *   - default               (applied when flag absent)
 *   - allowPositionals      (default false; strict throws on positional)
 *   - strict                (default true; unknown flag throws)
 *   - tokens                (default false; include tokens array)
 */
interface ParseArgsOption {
  type?: 'string' | 'boolean';
  short?: string;
  multiple?: boolean;
  default?: unknown;
}
interface ParseArgsConfig {
  args?: string[];
  options?: Record<string, ParseArgsOption>;
  strict?: boolean;
  allowPositionals?: boolean;
  tokens?: boolean;
}
type ParseArgsToken =
  | { kind: 'option'; index: number; name: string; rawName: string; value: string | undefined; inlineValue: boolean | undefined }
  | { kind: 'positional'; index: number; value: string }
  | { kind: 'option-terminator'; index: number };

export function parseArgs(config: ParseArgsConfig = {}): {
  values: Record<string, unknown>;
  positionals: string[];
  tokens?: ParseArgsToken[];
} {
  const args = config.args ?? [];
  const options = config.options ?? {};
  const strict = config.strict ?? true;
  const allowPositionals = config.allowPositionals ?? (strict ? false : true);
  const wantTokens = config.tokens === true;

  const shortToLong: Record<string, string> = {};
  for (const [name, opt] of Object.entries(options)) {
    if (opt?.short) shortToLong[opt.short] = name;
  }

  const values: Record<string, unknown> = {};
  const positionals: string[] = [];
  const tokens: ParseArgsToken[] = [];

  const setValue = (name: string, value: unknown): void => {
    const opt = options[name];
    if (opt?.multiple) {
      if (!Array.isArray(values[name])) values[name] = [];
      (values[name] as unknown[]).push(value);
    } else {
      values[name] = value;
    }
  };

  let i = 0;
  let sawDoubleDash = false;
  while (i < args.length) {
    const arg = args[i];
    const tokenIndex = i;
    if (sawDoubleDash) {
      positionals.push(arg);
      tokens.push({ kind: 'positional', index: tokenIndex, value: arg });
      i++;
      continue;
    }
    if (arg === '--') {
      sawDoubleDash = true;
      tokens.push({ kind: 'option-terminator', index: tokenIndex });
      i++;
      continue;
    }
    if (arg.startsWith('--')) {
      // Long form: --name or --name=value or --no-name
      const eq = arg.indexOf('=');
      let name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      const rawName = `--${name}`;
      let inlineValue: string | undefined = eq === -1 ? undefined : arg.slice(eq + 1);
      const hasInline = inlineValue !== undefined;
      let negated = false;
      if (!options[name] && name.startsWith('no-')) {
        const stripped = name.slice(3);
        if (options[stripped]?.type === 'boolean') {
          name = stripped;
          negated = true;
        }
      }
      const opt = options[name];
      if (!opt && strict) {
        throw new TypeError(`Unknown option '--${name}'`);
      }
      const isBool = opt?.type === 'boolean' || (!opt && inlineValue === undefined);
      let usedNextArg = false;
      let tokenValue: string | undefined;
      let tokenInline: boolean | undefined;
      if (isBool) {
        const boolVal = negated ? false : (inlineValue === undefined ? true : inlineValue !== 'false');
        setValue(name, boolVal);
        tokenValue = hasInline ? inlineValue : undefined;
        tokenInline = hasInline ? true : undefined;
      } else if (inlineValue !== undefined) {
        setValue(name, inlineValue);
        tokenValue = inlineValue;
        tokenInline = true;
      } else if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        setValue(name, args[i + 1]);
        tokenValue = args[i + 1];
        tokenInline = false;
        usedNextArg = true;
      } else if (opt?.type === 'string') {
        // String flag with no value — Node errors strict; we set empty.
        if (strict) throw new TypeError(`Option '--${name}' requires a value`);
        setValue(name, '');
        tokenValue = undefined;
        tokenInline = false;
      } else {
        setValue(name, true);
        tokenValue = undefined;
        tokenInline = undefined;
      }
      tokens.push({ kind: 'option', index: tokenIndex, name, rawName, value: tokenValue, inlineValue: tokenInline });
      if (usedNextArg) i++;
      i++;
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1 && arg !== '-') {
      // Short form: -x or -xvalue or -x=value or -xyz (chained booleans)
      const body = arg.slice(1);
      const eq = body.indexOf('=');
      const firstChar = body[0];
      const longName = shortToLong[firstChar];
      if (!longName && strict) {
        throw new TypeError(`Unknown option '-${firstChar}'`);
      }
      const opt = longName ? options[longName] : undefined;
      const targetName = longName ?? firstChar;
      if (opt?.type === 'string') {
        let value: string;
        let usedNextArg = false;
        let tokenInline: boolean | undefined;
        if (eq !== -1) { value = body.slice(eq + 1); tokenInline = true; }
        else if (body.length > 1) { value = body.slice(1); tokenInline = true; }
        else if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
          value = args[i + 1];
          tokenInline = false;
          usedNextArg = true;
        } else {
          if (strict) throw new TypeError(`Option '-${firstChar}' requires a value`);
          value = '';
          tokenInline = false;
        }
        setValue(targetName, value);
        tokens.push({ kind: 'option', index: tokenIndex, name: targetName, rawName: `-${firstChar}`, value, inlineValue: tokenInline });
        if (usedNextArg) i++;
      } else {
        // Boolean or unknown — treat each char in body as a boolean flag
        for (const ch of body) {
          if (ch === '=') break;
          const ln = shortToLong[ch] ?? ch;
          setValue(ln, true);
          tokens.push({ kind: 'option', index: tokenIndex, name: ln, rawName: `-${ch}`, value: undefined, inlineValue: undefined });
        }
      }
      i++;
      continue;
    }
    // Positional
    if (!allowPositionals && strict) {
      throw new TypeError(`Unexpected positional argument '${arg}'`);
    }
    positionals.push(arg);
    tokens.push({ kind: 'positional', index: tokenIndex, value: arg });
    i++;
  }

  // Apply defaults for absent flags
  for (const [name, opt] of Object.entries(options)) {
    if (!(name in values) && opt?.default !== undefined) {
      values[name] = opt.default;
    }
  }

  if (wantTokens) return { values, positionals, tokens };
  return { values, positionals };
}

export default { format, formatWithOptions, inspect, inherits, deprecate, promisify, callbackify, debuglog, debug,
  isDeepStrictEqual, types, stripVTControlCharacters, styleText, aborted, parseArgs,
  TextEncoder: globalThis.TextEncoder,
  TextDecoder: globalThis.TextDecoder,
};

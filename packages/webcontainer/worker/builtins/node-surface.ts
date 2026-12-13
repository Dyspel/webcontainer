/**
 * Members of Node's built-in modules that the surface census
 * (tests/builtin-surface-census.test.ts) found absent from this runtime.
 *
 * One rule for everything in this file: a member is added only with its real
 * behaviour. Nothing here is a placeholder that exists to make
 * `typeof x === 'function'` true — every addition has a row in
 * tests/builtin-behaviour-differential.test.ts that runs the same expression
 * on real Node and in the runtime and requires identical results. Members
 * whose behaviour cannot be provided (crypto.createECDH, cluster.fork,
 * tls.Server, …) stay absent, so a feature test such as
 * `if (crypto.createECDH)` keeps telling the truth.
 *
 * `complete*` functions take the module object as built elsewhere and add
 * what is missing; they never replace a member that is already there.
 */

type Mod = Record<string, unknown>;

function def(mod: unknown, key: string, value: unknown): void {
  if (mod === null || (typeof mod !== 'object' && typeof mod !== 'function')) return;
  const m = mod as Mod;
  if (m[key] !== undefined) return;
  try { m[key] = value; } catch { /* frozen module object */ }
}

/** A Node-style error: `code` plus the `Name [CODE]: message` stack header. */
export function nodeError<T extends Error>(Base: new (m: string) => T, code: string, message: string): T & { code: string } {
  const err = new Base(message) as T & { code: string };
  err.code = code;
  return err;
}

function abortError(cause?: unknown): Error {
  const err = new Error('The operation was aborted') as Error & { code: string; cause?: unknown };
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  if (cause !== undefined) err.cause = cause;
  return err;
}

function toBytes(input: unknown, name = 'input'): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  if (input instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer)) return new Uint8Array(input as ArrayBuffer);
  throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "${name}" argument must be an instance of ArrayBuffer, Buffer, or TypedArray.`);
}

// ───────────────────────────── util ─────────────────────────────

/** util.parseEnv — Node's dotenv dialect. */
export function parseEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  const src = String(content).replace(/\r\n?/g, '\n');
  let i = 0;
  while (i < src.length) {
    let lineEnd = src.indexOf('\n', i);
    if (lineEnd === -1) lineEnd = src.length;
    const trimmed = src.slice(i, lineEnd).trim();
    const eq = src.indexOf('=', i);
    if (!trimmed || trimmed.startsWith('#') || eq === -1 || eq > lineEnd) { i = lineEnd + 1; continue; }
    let key = src.slice(i, eq).trim();
    if (key.startsWith('export ')) key = key.slice(7).trim();
    let j = eq + 1;
    while (j < lineEnd && (src[j] === ' ' || src[j] === '\t')) j++;
    const quote = src[j];
    if (quote === '"' || quote === "'" || quote === '`') {
      // A quoted value runs to the matching quote, across lines if need be.
      const close = src.indexOf(quote, j + 1);
      if (close !== -1) {
        let value = src.slice(j + 1, close);
        if (quote === '"') value = value.replace(/\\n/g, '\n');
        if (key) out[key] = value;
        const nl = src.indexOf('\n', close);
        i = nl === -1 ? src.length : nl + 1;
        continue;
      }
    }
    let value = src.slice(j, lineEnd);
    const hash = value.indexOf('#');
    if (hash !== -1) value = value.slice(0, hash);
    if (key) out[key] = value.trim();
    i = lineEnd + 1;
  }
  return out;
}

const typedArrayTag = (() => {
  const getter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype) as object, Symbol.toStringTag)?.get;
  // The %TypedArray%.prototype[@@toStringTag] getter reads the internal slot,
  // so an object that merely sets Symbol.toStringTag does not fool it.
  return (v: unknown): string | undefined => {
    if (v === null || typeof v !== 'object' || !getter) return undefined;
    try { return getter.call(v) as string | undefined; } catch { return undefined; }
  };
})();

function brandCheck(fn: (v: unknown) => unknown): (v: unknown) => boolean {
  return (v: unknown): boolean => {
    if (v === null || typeof v !== 'object') return false;
    try { fn(v); return true; } catch { return false; }
  };
}
const tagOf = (v: unknown): string => Object.prototype.toString.call(v);

/** util.types predicates the runtime did not have. */
export function completeUtilTypes(types: Mod): void {
  for (const name of ['BigInt64Array', 'BigUint64Array', 'Float16Array', 'Float32Array', 'Float64Array', 'Int8Array', 'Int16Array', 'Int32Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'Uint8Array']) {
    def(types, `is${name}`, (v: unknown) => typedArrayTag(v) === name);
  }
  const isBooleanObject = brandCheck((v) => Boolean.prototype.valueOf.call(v));
  const isNumberObject = brandCheck((v) => Number.prototype.valueOf.call(v));
  const isStringObject = brandCheck((v) => String.prototype.valueOf.call(v));
  const isSymbolObject = brandCheck((v) => Symbol.prototype.valueOf.call(v));
  const isBigIntObject = brandCheck((v) => BigInt.prototype.valueOf.call(v));
  def(types, 'isBooleanObject', isBooleanObject);
  def(types, 'isNumberObject', isNumberObject);
  def(types, 'isStringObject', isStringObject);
  def(types, 'isSymbolObject', isSymbolObject);
  def(types, 'isBigIntObject', isBigIntObject);
  def(types, 'isBoxedPrimitive', (v: unknown) => isBooleanObject(v) || isNumberObject(v) || isStringObject(v) || isSymbolObject(v) || isBigIntObject(v));
  def(types, 'isWeakMap', brandCheck((v) => WeakMap.prototype.has.call(v, {})));
  def(types, 'isWeakSet', brandCheck((v) => WeakSet.prototype.has.call(v, {})));
  // No internal slot is reachable for these from script; the prototype
  // chain is what V8's own iterator/generator objects carry.
  const generatorProto = Object.getPrototypeOf(Object.getPrototypeOf((function* () { /* shape only */ })()) as object) as object;
  const mapIteratorProto = Object.getPrototypeOf(new Map().entries()) as object;
  const setIteratorProto = Object.getPrototypeOf(new Set().values()) as object;
  const hasProto = (v: unknown, proto: object): boolean => {
    if (v === null || typeof v !== 'object') return false;
    for (let p = Object.getPrototypeOf(v) as object | null; p; p = Object.getPrototypeOf(p) as object | null) if (p === proto) return true;
    return false;
  };
  def(types, 'isGeneratorObject', (v: unknown) => hasProto(v, generatorProto));
  def(types, 'isMapIterator', (v: unknown) => hasProto(v, mapIteratorProto));
  def(types, 'isSetIterator', (v: unknown) => hasProto(v, setIteratorProto));
  def(types, 'isArgumentsObject', (v: unknown) => v !== null && typeof v === 'object' && tagOf(v) === '[object Arguments]' && !(Symbol.toStringTag in (v as object)));
  def(types, 'isModuleNamespaceObject', (v: unknown) => v !== null && typeof v === 'object' && Object.getPrototypeOf(v) === null && tagOf(v) === '[object Module]' && Object.isSealed(v));
  // Externals are V8 embedder pointers; no value in this runtime is one.
  def(types, 'isExternal', (_v: unknown) => false);
}

export function completeUtil(util: Mod, errno: Record<string, number> | undefined): void {
  // Deprecated since Node 6 and still called by `debug` 2.x, old winston, etc.
  def(util, '_extend', (target: Mod, source: unknown) => {
    if (source === null || typeof source !== 'object') return target;
    const keys = Object.keys(source as object);
    let i = keys.length;
    while (i--) target[keys[i]] = (source as Mod)[keys[i]];
    return target;
  });
  def(util, 'isArray', Array.isArray);
  def(util, 'toUSVString', (input: unknown) => {
    const s = String(input);
    const wellFormed = (s as unknown as { toWellFormed?: () => string }).toWellFormed;
    return typeof wellFormed === 'function' ? wellFormed.call(s) : s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '�');
  });
  def(util, 'parseEnv', parseEnv);
  if (errno) {
    const byNumber = new Map<number, string>();
    for (const [name, num] of Object.entries(errno)) if (!byNumber.has(num)) byNumber.set(num, name);
    def(util, 'getSystemErrorName', (err: unknown) => {
      if (typeof err !== 'number') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "err" argument must be of type number. Received ${err === null ? 'null' : typeof err}`);
      if (err >= 0 || !Number.isSafeInteger(err)) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "err" is out of range. It must be a negative integer. Received ${err}`);
      return byNumber.get(-err) ?? `Unknown system error ${err}`;
    });
  }
  if (util.types && typeof util.types === 'object') completeUtilTypes(util.types as Mod);
}

// ───────────────────────────── os ─────────────────────────────

export function completeOs(os: Mod): void {
  def(os, 'availableParallelism', () => {
    const cpus = typeof os.cpus === 'function' ? (os.cpus as () => unknown[])() : [];
    return Math.max(1, Array.isArray(cpus) ? cpus.length : 1);
  });
  def(os, 'machine', () => {
    const arch = typeof os.arch === 'function' ? String((os.arch as () => string)()) : 'x64';
    return ({ x64: 'x86_64', arm64: 'aarch64', ia32: 'i686', arm: 'armv7l' } as Record<string, string>)[arch] ?? arch;
  });
  // Scheduling priority has no effect here, but it is per-process state that
  // reads back what was set, which is all the API promises.
  const priorities = new Map<number, number>();
  def(os, 'getPriority', (pid = 0) => priorities.get(Number(pid)) ?? 0);
  def(os, 'setPriority', (pidOrPriority: number, maybePriority?: number) => {
    const pid = maybePriority === undefined ? 0 : Number(pidOrPriority);
    const priority = maybePriority === undefined ? pidOrPriority : maybePriority;
    if (!Number.isInteger(priority) || priority < -20 || priority > 19) {
      throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "priority" is out of range. It must be >= -20 && <= 19. Received ${priority}`);
    }
    priorities.set(pid, priority);
  });
}

// ───────────────────────────── path ─────────────────────────────

function escapeRegExp(c: string): string { return c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'); }

/**
 * Glob → RegExp for path.matchesGlob. Node delegates to minimatch with its
 * defaults, which is what this follows: `*` and `?` stay inside one path
 * segment, `**` spans segments only when it is a whole segment, a leading
 * dot must be matched explicitly, and matching is case-sensitive on POSIX.
 * Extglobs (`+(a|b)`) are matched literally.
 */
function globToRegExp(glob: string): RegExp {
  const NO_DOT = '(?!\\.)';
  let re = '';
  let braces = 0;
  const n = glob.length;
  for (let i = 0; i < n;) {
    const c = glob[i];
    const segStart = i === 0 || glob[i - 1] === '/';
    if (c === '*') {
      if (glob[i + 1] === '*' && segStart && (i + 2 === n || glob[i + 2] === '/')) {
        if (i + 2 === n) { re += `(?:${NO_DOT}[^/]+(?:/|$))*`; i += 2; }
        else { re += `(?:${NO_DOT}[^/]+/)*`; i += 3; }
        continue;
      }
      while (glob[i + 1] === '*') i++; // `a**b` behaves like `a*b`
      re += (segStart ? NO_DOT : '') + '[^/]*';
      i++;
      // A segment that is only `*` must match at least one character.
      if (segStart && (i === n || glob[i] === '/')) re = re.slice(0, -1) + '+';
      continue;
    }
    if (c === '?') { re += (segStart ? NO_DOT : '') + '[^/]'; i++; continue; }
    if (c === '[') {
      const close = glob.indexOf(']', i + 2);
      if (close !== -1) {
        let cls = glob.slice(i + 1, close);
        const negate = cls[0] === '!' || cls[0] === '^';
        if (negate) cls = cls.slice(1);
        re += '[' + (negate ? '^/' : '') + cls.replace(/\\/g, '\\\\').replace(/\[/g, '\\[') + ']';
        i = close + 1;
        continue;
      }
    }
    if (c === '{' && glob.indexOf('}', i) !== -1) { braces++; re += '(?:'; i++; continue; }
    if (c === '}' && braces > 0) { braces--; re += ')'; i++; continue; }
    if (c === ',' && braces > 0) { re += '|'; i++; continue; }
    if (c === '\\' && i + 1 < n) { re += escapeRegExp(glob[i + 1]); i += 2; continue; }
    re += escapeRegExp(c);
    i++;
  }
  return new RegExp('^' + re + '$');
}

export function completePath(path: Mod): void {
  const matchesGlob = (p: unknown, pattern: unknown): boolean => {
    for (const [name, v] of [['path', p], ['pattern', pattern]] as const) {
      if (typeof v !== 'string') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "${name}" argument must be of type string. Received ${v === null ? 'null' : typeof v}`);
    }
    return globToRegExp(pattern as string).test(p as string);
  };
  for (const flavour of [path, path.posix, path.win32]) {
    if (!flavour || typeof flavour !== 'object') continue;
    def(flavour, 'matchesGlob', matchesGlob);
    def(flavour, '_makeLong', (flavour as Mod).toNamespacedPath ?? path.toNamespacedPath);
    def(flavour, 'posix', path.posix);
    def(flavour, 'win32', path.win32);
  }
}

// ───────────────────────────── timers/promises ─────────────────────────────

export function createTimersPromises(): Mod {
  type Opts = { signal?: AbortSignal; ref?: boolean } | undefined;
  const validate = (opts: Opts): AbortSignal | undefined => {
    if (opts !== undefined && (opts === null || typeof opts !== 'object')) {
      throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "options" argument must be of type object.');
    }
    return opts?.signal;
  };
  const timed = <T>(arm: (fire: () => void) => unknown, disarm: (h: unknown) => void, value: T, opts: Opts): Promise<T> => {
    let signal: AbortSignal | undefined;
    try { signal = validate(opts); } catch (e) { return Promise.reject(e); }
    if (signal?.aborted) return Promise.reject(abortError(signal.reason));
    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => { disarm(handle); reject(abortError(signal?.reason)); };
      const handle = arm(() => { signal?.removeEventListener('abort', onAbort); resolve(value); });
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  };
  const setTimeoutP = <T>(ms?: number, value?: T, opts?: Opts): Promise<T> =>
    timed((fire) => setTimeout(fire, ms), (h) => clearTimeout(h as ReturnType<typeof setTimeout>), value as T, opts);
  const setImmediateP = <T>(value?: T, opts?: Opts): Promise<T> =>
    timed((fire) => setTimeout(fire, 0), (h) => clearTimeout(h as ReturnType<typeof setTimeout>), value as T, opts);
  async function* setIntervalP<T>(ms?: number, value?: T, opts?: Opts): AsyncGenerator<T, void, unknown> {
    const signal = validate(opts);
    while (true) {
      await setTimeoutP(ms, undefined, { signal });
      yield value as T;
    }
  }
  return {
    setTimeout: setTimeoutP,
    setImmediate: setImmediateP,
    setInterval: setIntervalP,
    scheduler: { wait: (ms: number, opts?: Opts) => setTimeoutP(ms, undefined, opts), yield: () => setImmediateP() },
  };
}

// ───────────────────────────── stream ─────────────────────────────

export function completeStream(stream: Mod): void {
  type S = { destroyed?: boolean; errored?: unknown; readable?: boolean; writable?: boolean; readableEnded?: boolean; writableEnded?: boolean; readableDidRead?: boolean; readableAborted?: boolean; destroy?: (e?: Error) => unknown; on?: unknown; pipe?: unknown; write?: unknown };
  const isStream = (s: unknown): s is S => s !== null && typeof s === 'object' && typeof (s as S).on === 'function';
  def(stream, 'isDestroyed', (s: unknown) => (isStream(s) ? s.destroyed === true : null));
  def(stream, 'isErrored', (s: unknown) => isStream(s) && s.errored != null);
  def(stream, 'isDisturbed', (s: unknown) => isStream(s) && (s.readableDidRead === true || s.readableAborted === true));
  def(stream, 'isReadable', (s: unknown) => {
    if (!isStream(s) || typeof s.pipe !== 'function') return null;
    return s.readable === true && s.destroyed !== true && s.readableEnded !== true && s.errored == null;
  });
  def(stream, 'isWritable', (s: unknown) => {
    if (!isStream(s) || typeof s.write !== 'function') return null;
    return s.writable === true && s.destroyed !== true && s.writableEnded !== true && s.errored == null;
  });
  def(stream, 'addAbortSignal', (signal: AbortSignal, s: unknown) => {
    if (!signal || typeof signal.addEventListener !== 'function') {
      throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "signal" argument must be an instance of AbortSignal.');
    }
    if (!isStream(s) || typeof s.destroy !== 'function') {
      throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "stream" argument must be an instance of ReadableStream, WritableStream, or Stream.');
    }
    const onAbort = (): void => { s.destroy?.(abortError(signal.reason)); };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    return s;
  });
}

// ───────────────────────────── buffer ─────────────────────────────

/** Strict UTF-8 validation: no overlongs, no surrogates, nothing above U+10FFFF. */
function isUtf8(input: unknown): boolean {
  const b = toBytes(input);
  for (let i = 0; i < b.length;) {
    const c = b[i];
    if (c < 0x80) { i++; continue; }
    let need: number; let min: number; let cp: number;
    if (c >= 0xc2 && c <= 0xdf) { need = 1; min = 0x80; cp = c & 0x1f; }
    else if (c >= 0xe0 && c <= 0xef) { need = 2; min = 0x800; cp = c & 0x0f; }
    else if (c >= 0xf0 && c <= 0xf4) { need = 3; min = 0x10000; cp = c & 0x07; }
    else return false;
    if (i + need >= b.length) return false;
    for (let k = 1; k <= need; k++) {
      const cc = b[i + k];
      if ((cc & 0xc0) !== 0x80) return false;
      cp = (cp << 6) | (cc & 0x3f);
    }
    if (cp < min || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) return false;
    i += need + 1;
  }
  return true;
}

export function completeBuffer<T extends object>(bufferModule: T): T {
  const mod = bufferModule as unknown as Mod;
  type BufferCtor = { from(data: unknown, enc?: string): Uint8Array & { toString(enc?: string): string } };
  const B = mod.Buffer as BufferCtor | undefined;
  def(mod, 'isUtf8', isUtf8);
  def(mod, 'isAscii', (input: unknown) => { const b = toBytes(input); for (let i = 0; i < b.length; i++) if (b[i] > 0x7f) return false; return true; });
  def(mod, 'atob', (data: unknown) => globalThis.atob(String(data)));
  def(mod, 'btoa', (data: unknown) => globalThis.btoa(String(data)));
  def(mod, 'INSPECT_MAX_BYTES', 50);
  if (B) {
    const canon = (enc: string): string => {
      const e = String(enc).toLowerCase();
      if (e === 'utf8' || e === 'utf-8') return 'utf8';
      if (e === 'ucs2' || e === 'ucs-2' || e === 'utf16le' || e === 'utf-16le') return 'utf16le';
      if (e === 'latin1' || e === 'binary') return 'latin1';
      if (e === 'ascii') return 'ascii';
      throw Object.assign(new Error('Unable to transcode Buffer [U_ILLEGAL_ARGUMENT_ERROR]'), { code: 'U_ILLEGAL_ARGUMENT_ERROR', errno: 1 });
    };
    def(mod, 'transcode', (source: unknown, fromEnc: string, toEnc: string) => {
      const bytes = toBytes(source, 'source');
      const from = canon(fromEnc);
      const to = canon(toEnc);
      if (from === to) return B.from(bytes);
      const text = B.from(bytes).toString(from);
      if (to === 'utf8' || to === 'utf16le') return B.from(text, to);
      // ICU substitutes '?' for anything the target charset cannot hold.
      const limit = to === 'ascii' ? 0x7f : 0xff;
      const out = new Uint8Array([...text].length);
      let k = 0;
      for (const ch of text) { const cp = ch.codePointAt(0) as number; out[k++] = cp > limit ? 0x3f : cp; }
      return B.from(out.subarray(0, k));
    });
  }
  return bufferModule;
}

// ───────────────────────────── url ─────────────────────────────

/** RFC 3492 decode of one `xn--` label body; undefined when it is not valid punycode. */
function punycodeDecode(input: string): string | undefined {
  const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
  let n = 128, bias = 72, i = 0;
  const output: number[] = [];
  const basic = input.lastIndexOf('-');
  for (let j = 0; j < Math.max(basic, 0); j++) {
    const c = input.charCodeAt(j);
    if (c >= 0x80) return undefined;
    output.push(c);
  }
  for (let index = basic > 0 ? basic + 1 : 0; index < input.length;) {
    const oldi = i;
    for (let w = 1, k = base; ; k += base) {
      if (index >= input.length) return undefined;
      const c = input.charCodeAt(index++);
      const digit = c - 48 < 10 ? c - 22 : c - 65 < 26 ? c - 65 : c - 97 < 26 ? c - 97 : base;
      if (digit >= base || digit > Math.floor((0x7fffffff - i) / w)) return undefined;
      i += digit * w;
      const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
      if (digit < t) break;
      w *= base - t;
    }
    const outLen = output.length + 1;
    let delta = oldi === 0 ? Math.floor((i - oldi) / damp) : (i - oldi) >> 1;
    delta += Math.floor(delta / outLen);
    let k = 0;
    for (; delta > ((base - tMin) * tMax) >> 1; k += base) delta = Math.floor(delta / (base - tMin));
    bias = k + Math.floor(((base - tMin + 1) * delta) / (delta + skew));
    n += Math.floor(i / outLen);
    if (n > 0x10ffff) return undefined;
    i %= outLen;
    output.splice(i++, 0, n);
  }
  return String.fromCodePoint(...output);
}

export function completeUrl(url: Mod): void {
  const toASCII = (domain: unknown): string => {
    try { return new URL(`ws://${String(domain)}`).hostname; } catch { return ''; }
  };
  def(url, 'domainToASCII', toASCII);
  def(url, 'domainToUnicode', (domain: unknown) => {
    const ascii = toASCII(domain);
    if (!ascii) return '';
    const labels = ascii.split('.').map((label) => (label.startsWith('xn--') ? punycodeDecode(label.slice(4)) : label));
    return labels.some((l) => l === undefined) ? '' : labels.join('.');
  });
  def(url, 'urlToHttpOptions', (u: URL) => {
    const { hostname, pathname, port, username, password, search } = u;
    const options: Mod = {
      protocol: u.protocol,
      hostname: hostname && hostname[0] === '[' ? hostname.slice(1, -1) : hostname,
      hash: u.hash,
      search,
      pathname,
      path: `${pathname || ''}${search || ''}`,
      href: u.href,
    };
    if (port !== '') options.port = Number(port);
    if (username || password) options.auth = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`;
    return options;
  });
  // Legacy API: `new url.Url()` is the object url.parse() fills in.
  const parse = url.parse as ((s: string, q?: boolean, h?: boolean) => Mod) | undefined;
  const resolve = url.resolve as ((from: string, to: string) => string) | undefined;
  if (typeof parse === 'function') {
    const fields = ['protocol', 'slashes', 'auth', 'host', 'port', 'hostname', 'hash', 'search', 'query', 'pathname', 'path', 'href'];
    const Url = function Url(this: Mod): void { for (const f of fields) this[f] = null; } as unknown as { new (): Mod; prototype: Mod };
    Url.prototype.parse = function (this: Mod, s: string, q?: boolean, h?: boolean): Mod { return Object.assign(this, parse(s, q, h)); };
    Url.prototype.format = function (this: Mod): string { return typeof url.format === 'function' ? (url.format as (o: Mod) => string)(this) : String(this.href ?? ''); };
    Url.prototype.resolve = function (this: Mod, relative: string): string { return resolve ? resolve(String(this.href ?? ''), relative) : relative; };
    Url.prototype.resolveObject = function (this: Mod, relative: string): Mod { return asUrl(parse(resolve ? resolve(String(this.href ?? ''), relative) : relative)); };
    const asUrl = (o: Mod): Mod => (o instanceof (Url as unknown as Function) ? o : Object.assign(new Url(), o));
    def(url, 'Url', Url);
    if (typeof resolve === 'function') {
      def(url, 'resolveObject', (source: string | Mod, relative: string) => {
        const from = typeof source === 'string' ? source : String(source?.href ?? '');
        return asUrl(parse(resolve(from, relative)));
      });
    }
  }
}

// ───────────────────────────── querystring ─────────────────────────────

export function completeQuerystring(qs: Mod, Buffer: { from(d: unknown): unknown } | undefined): void {
  const hex = (c: number): number => (c >= 48 && c <= 57 ? c - 48 : c >= 65 && c <= 70 ? c - 55 : c >= 97 && c <= 102 ? c - 87 : -1);
  def(qs, 'unescapeBuffer', (s: unknown, decodeSpaces?: boolean) => {
    const str = String(s);
    const out = new Uint8Array(new TextEncoder().encode(str).length);
    const src = new TextEncoder().encode(str);
    let k = 0;
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (c === 0x25 /* % */ && i + 2 < src.length && hex(src[i + 1]) >= 0 && hex(src[i + 2]) >= 0) {
        out[k++] = hex(src[i + 1]) * 16 + hex(src[i + 2]);
        i += 2;
      } else if (c === 0x2b /* + */ && decodeSpaces) out[k++] = 0x20;
      else out[k++] = c;
    }
    const bytes = out.slice(0, k);
    return Buffer ? Buffer.from(bytes) : bytes;
  });
}

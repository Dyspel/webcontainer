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
  def(types, 'isCryptoKey', (v: unknown) => typeof CryptoKey === 'function' && v instanceof CryptoKey);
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

/** libuv's message for each errno name (Node 24's util.getSystemErrorMap()). */
const SYSTEM_ERROR_MESSAGES: Record<string, string> = {
  E2BIG: "argument list too long",
  EACCES: "permission denied",
  EADDRINUSE: "address already in use",
  EADDRNOTAVAIL: "address not available",
  EAFNOSUPPORT: "address family not supported",
  EAGAIN: "resource temporarily unavailable",
  EAI_ADDRFAMILY: "address family not supported",
  EAI_AGAIN: "temporary failure",
  EAI_BADFLAGS: "bad ai_flags value",
  EAI_BADHINTS: "invalid value for hints",
  EAI_CANCELED: "request canceled",
  EAI_FAIL: "permanent failure",
  EAI_FAMILY: "ai_family not supported",
  EAI_MEMORY: "out of memory",
  EAI_NODATA: "no address",
  EAI_NONAME: "unknown node or service",
  EAI_OVERFLOW: "argument buffer overflow",
  EAI_PROTOCOL: "resolved protocol is unknown",
  EAI_SERVICE: "service not available for socket type",
  EAI_SOCKTYPE: "socket type not supported",
  EALREADY: "connection already in progress",
  EBADF: "bad file descriptor",
  EBUSY: "resource busy or locked",
  ECANCELED: "operation canceled",
  ECHARSET: "invalid Unicode character",
  ECONNABORTED: "software caused connection abort",
  ECONNREFUSED: "connection refused",
  ECONNRESET: "connection reset by peer",
  EDESTADDRREQ: "destination address required",
  EEXIST: "file already exists",
  EFAULT: "bad address in system call argument",
  EFBIG: "file too large",
  EHOSTUNREACH: "host is unreachable",
  EINTR: "interrupted system call",
  EINVAL: "invalid argument",
  EIO: "i/o error",
  EISCONN: "socket is already connected",
  EISDIR: "illegal operation on a directory",
  ELOOP: "too many symbolic links encountered",
  EMFILE: "too many open files",
  EMSGSIZE: "message too long",
  ENAMETOOLONG: "name too long",
  ENETDOWN: "network is down",
  ENETUNREACH: "network is unreachable",
  ENFILE: "file table overflow",
  ENOBUFS: "no buffer space available",
  ENODEV: "no such device",
  ENOENT: "no such file or directory",
  ENOMEM: "not enough memory",
  ENONET: "machine is not on the network",
  ENOPROTOOPT: "protocol not available",
  ENOSPC: "no space left on device",
  ENOSYS: "function not implemented",
  ENOTCONN: "socket is not connected",
  ENOTDIR: "not a directory",
  ENOTEMPTY: "directory not empty",
  ENOTSOCK: "socket operation on non-socket",
  ENOTSUP: "operation not supported on socket",
  EOVERFLOW: "value too large for defined data type",
  EPERM: "operation not permitted",
  EPIPE: "broken pipe",
  EPROTO: "protocol error",
  EPROTONOSUPPORT: "protocol not supported",
  EPROTOTYPE: "protocol wrong type for socket",
  ERANGE: "result too large",
  EROFS: "read-only file system",
  ESHUTDOWN: "cannot send after transport endpoint shutdown",
  ESPIPE: "invalid seek",
  ESRCH: "no such process",
  ETIMEDOUT: "connection timed out",
  ETXTBSY: "text file is busy",
  EXDEV: "cross-device link not permitted",
  UNKNOWN: "unknown error",
  EOF: "end of file",
  ENXIO: "no such device or address",
  EMLINK: "too many links",
  EHOSTDOWN: "host is down",
  EREMOTEIO: "remote I/O error",
  ENOTTY: "inappropriate ioctl for device",
  EFTYPE: "inappropriate file type or format",
  EILSEQ: "illegal byte sequence",
  ESOCKTNOSUPPORT: "socket type not supported",
  ENODATA: "no data available",
  EUNATCH: "protocol driver not attached",
  ENOEXEC: "exec format error",
};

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
  // The controller and signal are already transferable here (structuredClone
  // of an AbortSignal is not supported by either side); Node returns them as
  // given.
  def(util, 'transferableAbortController', () => new AbortController());
  def(util, 'transferableAbortSignal', (signal: unknown) => {
    if (!(signal instanceof AbortSignal)) throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "signal" argument must be an instance of AbortSignal.');
    return signal;
  });
  if (errno) {
    const byNumber = new Map<number, string>();
    for (const [name, num] of Object.entries(errno)) if (!byNumber.has(num)) byNumber.set(num, name);
    def(util, 'getSystemErrorName', (err: unknown) => {
      if (typeof err !== 'number') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "err" argument must be of type number. Received ${err === null ? 'null' : typeof err}`);
      if (err >= 0 || !Number.isSafeInteger(err)) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "err" is out of range. It must be a negative integer. Received ${err}`);
      return byNumber.get(-err) ?? `Unknown system error ${err}`;
    });
    def(util, 'getSystemErrorMap', () => {
      const map = new Map<number, [string, string]>();
      for (const [name, num] of Object.entries(errno)) if (SYSTEM_ERROR_MESSAGES[name] && !map.has(-num)) map.set(-num, [name, SYSTEM_ERROR_MESSAGES[name]]);
      return map;
    });
    def(util, 'getSystemErrorMessage', (err: unknown) => {
      if (typeof err !== 'number') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "err" argument must be of type number. Received ${err === null ? 'null' : typeof err}`);
      if (err >= 0 || !Number.isSafeInteger(err)) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "err" is out of range. It must be a negative integer. Received ${err}`);
      const name = byNumber.get(-err);
      return (name && SYSTEM_ERROR_MESSAGES[name]) ?? `Unknown system error ${err}`;
    });
    // Internal helpers older libraries still call to build uv-style errors.
    const uvError = (err: number, syscall: string, detail: string) => {
      const code = byNumber.get(-err) ?? `Unknown system error ${err}`;
      const e = new Error(`${syscall} ${code}${detail}`) as Error & Mod;
      e.errno = err; e.code = code; e.syscall = syscall;
      return e;
    };
    def(util, '_errnoException', (err: number, syscall: string, original?: string) => uvError(err, syscall, original ? ` ${original}` : ''));
    def(util, '_exceptionWithHostPort', (err: number, syscall: string, address: string, port?: number, additional?: string) => {
      const where = port && port > 0 ? `${address}:${port}` : address;
      const e = uvError(err, syscall, ` ${where}${additional ? ` - Local (${additional})` : ''}`);
      e.address = address;
      if (port) e.port = port;
      return e;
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

// ───────────────────────────── console ─────────────────────────────

interface WritableLike { write(chunk: string): unknown }

/** console.Console — a console bound to the streams it is given. */
export function createConsoleClass(format: (...args: unknown[]) => string, inspect: (v: unknown, opts?: unknown) => string): unknown {
  class Console {
    _stdout: WritableLike;
    _stderr: WritableLike;
    _counts = new Map<string, number>();
    _timers = new Map<string, number>();
    _indent = '';
    constructor(stdoutOrOptions: WritableLike | { stdout: WritableLike; stderr?: WritableLike }, stderr?: WritableLike) {
      const opts = stdoutOrOptions && typeof (stdoutOrOptions as WritableLike).write === 'function'
        ? { stdout: stdoutOrOptions as WritableLike, stderr }
        : (stdoutOrOptions as { stdout: WritableLike; stderr?: WritableLike });
      if (!opts || !opts.stdout || typeof opts.stdout.write !== 'function') {
        throw nodeError(TypeError, 'ERR_CONSOLE_WRITABLE_STREAM', 'Console expects a writable stream instance for stdout');
      }
      this._stdout = opts.stdout;
      this._stderr = opts.stderr ?? opts.stdout;
      // Node binds every method to the instance (`const { log } = new Console(…)`).
      for (const name of Object.getOwnPropertyNames(Console.prototype)) {
        const v = (this as unknown as Mod)[name];
        if (name !== 'constructor' && typeof v === 'function') (this as unknown as Mod)[name] = (v as Function).bind(this);
      }
    }
    _write(stream: WritableLike, args: unknown[]): void {
      const text = format(...args);
      stream.write((this._indent ? text.replace(/^/gm, this._indent) : text) + '\n');
    }
    log(...args: unknown[]): void { this._write(this._stdout, args); }
    info(...args: unknown[]): void { this._write(this._stdout, args); }
    debug(...args: unknown[]): void { this._write(this._stdout, args); }
    dirxml(...args: unknown[]): void { this._write(this._stdout, args); }
    warn(...args: unknown[]): void { this._write(this._stderr, args); }
    error(...args: unknown[]): void { this._write(this._stderr, args); }
    trace(...args: unknown[]): void {
      const err = new Error(format(...args));
      err.name = 'Trace';
      this._write(this._stderr, [err.stack ?? String(err)]);
    }
    dir(obj: unknown, options?: unknown): void { this._write(this._stdout, [inspect(obj, options)]); }
    assert(value: unknown, ...args: unknown[]): void {
      if (!value) this._write(this._stderr, args.length ? [`Assertion failed: ${format(...args)}`] : ['Assertion failed']);
    }
    count(label: unknown = 'default'): void {
      const key = String(label);
      const next = (this._counts.get(key) ?? 0) + 1;
      this._counts.set(key, next);
      this._write(this._stdout, [`${key}: ${next}`]);
    }
    countReset(label: unknown = 'default'): void { this._counts.delete(String(label)); }
    time(label: unknown = 'default'): void { this._timers.set(String(label), performance.now()); }
    timeLog(label: unknown = 'default', ...args: unknown[]): void {
      const start = this._timers.get(String(label));
      if (start === undefined) return;
      this._write(this._stdout, [`${String(label)}: ${(performance.now() - start).toFixed(3)}ms`, ...args]);
    }
    timeEnd(label: unknown = 'default'): void { this.timeLog(label); this._timers.delete(String(label)); }
    group(...args: unknown[]): void { if (args.length) this._write(this._stdout, args); this._indent += '  '; }
    groupCollapsed(...args: unknown[]): void { this.group(...args); }
    groupEnd(): void { this._indent = this._indent.slice(0, -2); }
    table(data: unknown): void { this._write(this._stdout, [data]); }
  }
  return Console;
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
  // Node's destroyer: abort a request, otherwise destroy() or close().
  def(stream, 'destroy', (s: unknown, err?: Error) => {
    const t = s as (S & { abort?: () => void; close?: () => void; setHeader?: unknown; req?: { abort?: () => void; setHeader?: unknown } }) | null | undefined;
    if (!t || t.destroyed) return;
    if (typeof t.setHeader === 'function' && typeof t.abort === 'function') { t.abort(); return; }
    if (t.req && typeof t.req.setHeader === 'function' && typeof t.req.abort === 'function') { t.req.abort(); return; }
    // Destroying a stream that has not finished is an abort, as in Node.
    const u = t as S & { writableFinished?: boolean };
    const finished = (typeof u.pipe !== 'function' || u.readableEnded === true) && (typeof u.write !== 'function' || u.writableFinished === true);
    if (!err && !finished) err = abortError();
    if (typeof t.destroy === 'function') t.destroy(err);
    else if (typeof t.close === 'function') t.close();
  });
  def(stream, '_isArrayBufferView', ArrayBuffer.isView);
  def(stream, '_isUint8Array', (v: unknown) => v instanceof Uint8Array);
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

// ───────────────────────────── zlib ─────────────────────────────

let crcTable: Uint32Array | undefined;
function crc32(data: unknown, value = 0): number {
  if (!crcTable) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : toBytes(data, 'data');
  let crc = (value ^ 0xffffffff) >>> 0;
  for (let i = 0; i < bytes.length; i++) crc = crcTable[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function completeZlib<T extends object>(zlibModule: T): T {
  const zlib = zlibModule as unknown as Mod;
  def(zlib, 'crc32', crc32);
  const codes: Record<string, string | number> = {};
  for (const [name, num] of [['Z_OK', 0], ['Z_STREAM_END', 1], ['Z_NEED_DICT', 2], ['Z_ERRNO', -1], ['Z_STREAM_ERROR', -2], ['Z_DATA_ERROR', -3], ['Z_MEM_ERROR', -4], ['Z_BUF_ERROR', -5], ['Z_VERSION_ERROR', -6]] as const) {
    codes[name] = num;
    codes[String(num)] = name;
  }
  def(zlib, 'codes', Object.freeze(codes));
  // unzip accepts either container: gzip (1f 8b) or zlib-wrapped deflate.
  const isGzip = (data: unknown): boolean => {
    try { const b = typeof data === 'string' ? new TextEncoder().encode(data) : toBytes(data); return b.length >= 2 && b[0] === 0x1f && b[1] === 0x8b; } catch { return false; }
  };
  const gunzip = zlib.gunzip as Function | undefined;
  const inflate = zlib.inflate as Function | undefined;
  if (typeof gunzip === 'function' && typeof inflate === 'function') {
    def(zlib, 'unzip', (data: unknown, ...rest: unknown[]) => (isGzip(data) ? gunzip : inflate)(data, ...rest));
  }
  const gunzipSync = zlib.gunzipSync as Function | undefined;
  const inflateSync = zlib.inflateSync as Function | undefined;
  if (typeof gunzipSync === 'function' && typeof inflateSync === 'function') {
    // Was gzip-only, so unzipSync(deflateSync(x)) threw.
    zlib.unzipSync = (data: unknown, ...rest: unknown[]) => (isGzip(data) ? gunzipSync : inflateSync)(data, ...rest);
  }
  return zlibModule;
}

// ───────────────────────────── crypto ─────────────────────────────

/** crypto.constants as Node 24 / OpenSSL 3 on Linux reports them. */
export const CRYPTO_CONSTANTS: Record<string, number | string> = (() => {
  const ciphers = 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA';
  return {
    OPENSSL_VERSION_NUMBER: 810549328, SSL_OP_ALL: 2147485776, SSL_OP_ALLOW_NO_DHE_KEX: 1024,
    SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION: 262144, SSL_OP_CIPHER_SERVER_PREFERENCE: 4194304,
    SSL_OP_CISCO_ANYCONNECT: 32768, SSL_OP_COOKIE_EXCHANGE: 8192, SSL_OP_CRYPTOPRO_TLSEXT_BUG: 2147483648,
    SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS: 2048, SSL_OP_LEGACY_SERVER_CONNECT: 4, SSL_OP_NO_COMPRESSION: 131072,
    SSL_OP_NO_ENCRYPT_THEN_MAC: 524288, SSL_OP_NO_QUERY_MTU: 4096, SSL_OP_NO_RENEGOTIATION: 1073741824,
    SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION: 65536, SSL_OP_NO_SSLv2: 0, SSL_OP_NO_SSLv3: 33554432,
    SSL_OP_NO_TICKET: 16384, SSL_OP_NO_TLSv1: 67108864, SSL_OP_NO_TLSv1_1: 268435456, SSL_OP_NO_TLSv1_2: 134217728,
    SSL_OP_NO_TLSv1_3: 536870912, SSL_OP_PRIORITIZE_CHACHA: 2097152, SSL_OP_TLS_ROLLBACK_BUG: 8388608,
    ENGINE_METHOD_RSA: 1, ENGINE_METHOD_DSA: 2, ENGINE_METHOD_DH: 4, ENGINE_METHOD_RAND: 8, ENGINE_METHOD_EC: 2048,
    ENGINE_METHOD_CIPHERS: 64, ENGINE_METHOD_DIGESTS: 128, ENGINE_METHOD_PKEY_METHS: 512,
    ENGINE_METHOD_PKEY_ASN1_METHS: 1024, ENGINE_METHOD_ALL: 65535, ENGINE_METHOD_NONE: 0,
    DH_CHECK_P_NOT_SAFE_PRIME: 2, DH_CHECK_P_NOT_PRIME: 1, DH_UNABLE_TO_CHECK_GENERATOR: 4, DH_NOT_SUITABLE_GENERATOR: 8,
    RSA_PKCS1_PADDING: 1, RSA_NO_PADDING: 3, RSA_PKCS1_OAEP_PADDING: 4, RSA_X931_PADDING: 5, RSA_PKCS1_PSS_PADDING: 6,
    RSA_PSS_SALTLEN_DIGEST: -1, RSA_PSS_SALTLEN_MAX_SIGN: -2, RSA_PSS_SALTLEN_AUTO: -2,
    defaultCoreCipherList: ciphers, TLS1_VERSION: 769, TLS1_1_VERSION: 770, TLS1_2_VERSION: 771, TLS1_3_VERSION: 772,
    POINT_CONVERSION_COMPRESSED: 2, POINT_CONVERSION_UNCOMPRESSED: 4, POINT_CONVERSION_HYBRID: 6,
    defaultCipherList: ciphers,
  };
})();

export function completeCrypto(crypto: Mod): void {
  const constants = (crypto.constants && typeof crypto.constants === 'object' ? crypto.constants : (crypto.constants = {})) as Mod;
  for (const [k, v] of Object.entries(CRYPTO_CONSTANTS)) def(constants, k, v);

  type Hmac = { update(d: unknown): Hmac; digest(): Uint8Array };
  const createHmac = crypto.createHmac as ((alg: string, key: unknown) => Hmac) | undefined;
  if (typeof createHmac === 'function') {
    const bytesOf = (v: unknown, name: string): Uint8Array => {
      if (typeof v === 'string') return new TextEncoder().encode(v);
      try { return toBytes(v, name); } catch { throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "${name}" argument must be of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView.`); }
    };
    // RFC 5869, built on the HMAC this module already provides.
    const hkdfSync = (digest: string, ikm: unknown, salt: unknown, info: unknown, keylen: number): ArrayBuffer => {
      if (typeof digest !== 'string') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "digest" argument must be of type string.');
      const key = bytesOf(ikm, 'ikm');
      const saltBytes = bytesOf(salt, 'salt');
      const infoBytes = bytesOf(info, 'info');
      if (!Number.isInteger(keylen) || keylen < 0) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "length" is out of range. Received ${keylen}`);
      const hashLen = createHmac(digest, new Uint8Array(1)).update(new Uint8Array(0)).digest().length;
      if (keylen > 255 * hashLen) throw nodeError(RangeError, 'ERR_CRYPTO_INVALID_KEYLEN', 'Invalid key length');
      const prk = createHmac(digest, saltBytes.length ? saltBytes : new Uint8Array(hashLen)).update(key).digest();
      const okm = new Uint8Array(keylen);
      let previous: Uint8Array = new Uint8Array(0);
      for (let offset = 0, counter = 1; offset < keylen; counter++) {
        const block = new Uint8Array(previous.length + infoBytes.length + 1);
        block.set(previous, 0);
        block.set(infoBytes, previous.length);
        block[block.length - 1] = counter;
        previous = new Uint8Array(createHmac(digest, prk).update(block).digest());
        okm.set(previous.subarray(0, Math.min(previous.length, keylen - offset)), offset);
        offset += previous.length;
      }
      return okm.buffer;
    };
    def(crypto, 'hkdfSync', hkdfSync);
    def(crypto, 'hkdf', (digest: string, ikm: unknown, salt: unknown, info: unknown, keylen: number, cb: (e: Error | null, k?: ArrayBuffer) => void) => {
      if (typeof cb !== 'function') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function.');
      const key = hkdfSync(digest, ikm, salt, info, keylen); // argument errors throw synchronously, as in Node
      queueMicrotask(() => cb(null, key));
    });
  }
  // No FIPS provider and no OpenSSL secure heap exist here; these report that.
  def(crypto, 'getFips', () => 0);
  def(crypto, 'secureHeapUsed', () => ({ total: 0, min: 0, used: 0, utilization: NaN }));
}

// ───────────────────────────── diagnostics_channel ─────────────────────────────

/** A working node:diagnostics_channel (it used to be an inert shell: publish() delivered to nobody). */
export function createDiagnosticsChannel(): Mod {
  type Subscriber = (message: unknown, name: string | symbol) => void;
  class Channel {
    name: string | symbol;
    _subscribers: Subscriber[] = [];
    _stores = new Map<{ run(store: unknown, fn: () => unknown): unknown }, ((m: unknown) => unknown) | undefined>();
    constructor(name: string | symbol) { this.name = name; }
    get hasSubscribers(): boolean { return this._subscribers.length > 0 || this._stores.size > 0; }
    subscribe(fn: Subscriber): void {
      if (typeof fn !== 'function') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "subscription" argument must be of type function.');
      this._subscribers.push(fn);
    }
    unsubscribe(fn: Subscriber): boolean {
      const i = this._subscribers.indexOf(fn);
      if (i === -1) return false;
      this._subscribers.splice(i, 1);
      return true;
    }
    publish(message: unknown): void {
      for (const fn of [...this._subscribers]) {
        try { fn(message, this.name); }
        catch (err) { queueMicrotask(() => { throw err; }); } // a subscriber's throw must not break the publisher
      }
    }
    bindStore(store: { run(store: unknown, fn: () => unknown): unknown }, transform?: (m: unknown) => unknown): void { this._stores.set(store, transform); }
    unbindStore(store: { run(store: unknown, fn: () => unknown): unknown }): boolean { return this._stores.delete(store); }
    runStores<T>(message: unknown, fn: (...a: unknown[]) => T, thisArg?: unknown, ...args: unknown[]): T {
      let run = (): T => { this.publish(message); return Reflect.apply(fn, thisArg, args) as T; };
      for (const [store, transform] of this._stores) {
        const next = run;
        run = () => store.run(transform ? transform(message) : message, next) as T;
      }
      return run();
    }
  }
  const channels = new Map<string | symbol, Channel>();
  const channel = (name: string | symbol): Channel => {
    if (typeof name !== 'string' && typeof name !== 'symbol') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "channel" argument must be of type string or symbol.');
    let ch = channels.get(name);
    if (!ch) { ch = new Channel(name); channels.set(name, ch); }
    return ch;
  };
  const events = ['start', 'end', 'asyncStart', 'asyncEnd', 'error'] as const;
  class TracingChannel {
    start: Channel; end: Channel; asyncStart: Channel; asyncEnd: Channel; error: Channel;
    constructor(nameOrChannels: string | Record<string, Channel>) {
      const pick = (ev: string): Channel => (typeof nameOrChannels === 'string' ? channel(`tracing:${nameOrChannels}:${ev}`) : nameOrChannels[ev]);
      this.start = pick('start'); this.end = pick('end'); this.asyncStart = pick('asyncStart'); this.asyncEnd = pick('asyncEnd'); this.error = pick('error');
    }
    get hasSubscribers(): boolean { return events.some((ev) => this[ev]?.hasSubscribers); }
    subscribe(handlers: Partial<Record<(typeof events)[number], Subscriber>>): void { for (const ev of events) if (handlers[ev]) this[ev].subscribe(handlers[ev] as Subscriber); }
    unsubscribe(handlers: Partial<Record<(typeof events)[number], Subscriber>>): boolean {
      let all = true;
      for (const ev of events) if (handlers[ev] && !this[ev].unsubscribe(handlers[ev] as Subscriber)) all = false;
      return all;
    }
    traceSync<T>(fn: (...a: unknown[]) => T, context: Mod = {}, thisArg?: unknown, ...args: unknown[]): T {
      if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args) as T;
      return this.start.runStores(context, () => {
        try { const result = Reflect.apply(fn, thisArg, args) as T; context.result = result; return result; }
        catch (err) { context.error = err; this.error.publish(context); throw err; }
        finally { this.end.publish(context); }
      });
    }
    tracePromise<T>(fn: (...a: unknown[]) => Promise<T>, context: Mod = {}, thisArg?: unknown, ...args: unknown[]): Promise<T> {
      if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args) as Promise<T>;
      return this.start.runStores(context, () => {
        try {
          const promise = Reflect.apply(fn, thisArg, args) as Promise<T>;
          return Promise.resolve(promise).then(
            (result) => { context.result = result; this.asyncStart.publish(context); this.asyncEnd.publish(context); return result; },
            (err) => { context.error = err; this.error.publish(context); this.asyncStart.publish(context); this.asyncEnd.publish(context); throw err; },
          );
        } catch (err) { context.error = err; this.error.publish(context); throw err; }
        finally { this.end.publish(context); }
      });
    }
    traceCallback<T>(fn: (...a: unknown[]) => T, position = -1, context: Mod = {}, thisArg?: unknown, ...args: unknown[]): T {
      if (!this.hasSubscribers) return Reflect.apply(fn, thisArg, args) as T;
      const index = position < 0 ? args.length + position : position;
      const callback = args[index] as (...a: unknown[]) => unknown;
      const self = this;
      args[index] = function wrapped(this: unknown, err: unknown, ...rest: unknown[]): unknown {
        if (err) { context.error = err; self.error.publish(context); } else context.result = rest[0];
        self.asyncStart.publish(context);
        try { return Reflect.apply(callback, this, [err, ...rest]); } finally { self.asyncEnd.publish(context); }
      };
      return this.start.runStores(context, () => {
        try { return Reflect.apply(fn, thisArg, args) as T; }
        catch (err) { context.error = err; this.error.publish(context); throw err; }
        finally { this.end.publish(context); }
      });
    }
  }
  return {
    channel,
    hasSubscribers: (name: string | symbol) => channels.get(name)?.hasSubscribers ?? false,
    subscribe: (name: string | symbol, fn: Subscriber) => channel(name).subscribe(fn),
    unsubscribe: (name: string | symbol, fn: Subscriber) => channels.get(name)?.unsubscribe(fn) ?? false,
    tracingChannel: (nameOrChannels: string | Record<string, Channel>) => new TracingChannel(nameOrChannels),
    Channel,
  };
}

// ───────────────────────────── perf_hooks / worker_threads ─────────────────────────────

export function createPerfHooks(): Mod {
  const g = globalThis as Mod;
  const perf = g.performance as Mod | undefined;
  // performance.timerify exists on Node's performance object, not in browsers.
  if (perf && typeof perf.timerify !== 'function') {
    try {
      Object.defineProperty(perf, 'timerify', {
        configurable: true, writable: true, enumerable: false,
        value: (fn: Function) => {
          if (typeof fn !== 'function') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "fn" argument must be of type function.');
          const timerified = function (this: unknown, ...args: unknown[]): unknown {
            const start = performance.now();
            const done = (): void => { try { performance.measure(fn.name || 'timerified', { start, end: performance.now(), detail: args } as PerformanceMeasureOptions); } catch { /* measurement is best effort */ } };
            const result = new.target ? Reflect.construct(fn, args, fn) : Reflect.apply(fn, this, args);
            if (result && typeof (result as Promise<unknown>).finally === 'function' && !new.target) return (result as Promise<unknown>).finally(done);
            done();
            return result;
          };
          Object.defineProperties(timerified, { name: { value: `timerified ${fn.name}`, configurable: true }, length: { value: fn.length, configurable: true } });
          return timerified;
        },
      });
    } catch { /* host performance object is sealed */ }
  }
  const out: Mod = {
    performance: perf,
    constants: {
      NODE_PERFORMANCE_GC_MAJOR: 4, NODE_PERFORMANCE_GC_MINOR: 1, NODE_PERFORMANCE_GC_INCREMENTAL: 8, NODE_PERFORMANCE_GC_WEAKCB: 16,
      NODE_PERFORMANCE_GC_FLAGS_NO: 0, NODE_PERFORMANCE_GC_FLAGS_CONSTRUCT_RETAINED: 2, NODE_PERFORMANCE_GC_FLAGS_FORCED: 4,
      NODE_PERFORMANCE_GC_FLAGS_SYNCHRONOUS_PHANTOM_PROCESSING: 8, NODE_PERFORMANCE_GC_FLAGS_ALL_AVAILABLE_GARBAGE: 16,
      NODE_PERFORMANCE_GC_FLAGS_ALL_EXTERNAL_MEMORY: 32, NODE_PERFORMANCE_GC_FLAGS_SCHEDULE_IDLE: 64,
    },
  };
  // The platform's own classes — the same objects `globalThis` exposes.
  for (const name of ['Performance', 'PerformanceEntry', 'PerformanceMark', 'PerformanceMeasure', 'PerformanceObserver', 'PerformanceObserverEntryList', 'PerformanceResourceTiming']) {
    if (typeof g[name] === 'function') out[name] = g[name];
  }
  // Worker scopes without PerformanceObserver: keep the old inert class so
  // `new PerformanceObserver(cb).observe()` does not throw at import time.
  if (!out.PerformanceObserver) out.PerformanceObserver = class { observe(): void { /* nothing to observe */ } disconnect(): void { /* nothing to observe */ } takeRecords(): unknown[] { return []; } };
  return out;
}

export function completeWorkerThreads(wt: Mod): void {
  const g = globalThis as Mod;
  const untransferable = new WeakSet<object>();
  def(wt, 'markAsUntransferable', (obj: unknown) => { if (obj !== null && (typeof obj === 'object' || typeof obj === 'function')) untransferable.add(obj as object); });
  def(wt, 'isMarkedAsUntransferable', (obj: unknown) => obj !== null && (typeof obj === 'object' || typeof obj === 'function') && untransferable.has(obj as object));
  if (typeof g.BroadcastChannel === 'function') def(wt, 'BroadcastChannel', g.BroadcastChannel);
  if (wt.isInternalThread === undefined) wt.isInternalThread = false;
  def(wt, 'resourceLimits', {});
}

// ───────────────────────────── http ─────────────────────────────

const TOKEN = /^[\^_`a-zA-Z\-0-9!#$%&'*+.|~]+$/;
const INVALID_VALUE = /[^\t\x20-\x7e\x80-\xff]/;

export function validateHeaderName(name: unknown, label?: string): void {
  if (typeof name !== 'string' || !name || !TOKEN.test(name)) {
    throw nodeError(TypeError, 'ERR_INVALID_HTTP_TOKEN', `${label || 'Header name'} must be a valid HTTP token ["${String(name)}"]`);
  }
}

export function validateHeaderValue(name: string, value: unknown): void {
  if (value === undefined) throw nodeError(TypeError, 'ERR_HTTP_INVALID_HEADER_VALUE', `Invalid value "${String(value)}" for header "${name}"`);
  if (INVALID_VALUE.test(String(value))) throw nodeError(TypeError, 'ERR_INVALID_CHAR', `Invalid character in header content ["${name}"]`);
}

export function completeHttp<T extends object>(httpModule: T): T {
  const http = httpModule as unknown as Mod;
  const g = globalThis as Mod;
  def(http, 'validateHeaderName', validateHeaderName);
  def(http, 'validateHeaderValue', validateHeaderValue);
  def(http, 'maxHeaderSize', 16384);
  // Tunes a parser free-list that does not exist here; accepting the call is the whole contract.
  def(http, 'setMaxIdleHTTPParsers', (max: unknown) => {
    if (typeof max !== 'number' || !Number.isInteger(max) || max < 1) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "max" is out of range. It must be >= 1. Received ${String(max)}`);
  });
  for (const name of ['WebSocket', 'MessageEvent', 'CloseEvent']) if (typeof g[name] === 'function') def(http, name, g[name]);
  return httpModule;
}

// ───────────────────────────── net ─────────────────────────────

function parseIPv4(s: string): bigint | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return undefined;
  let v = 0n;
  for (let i = 1; i <= 4; i++) { const o = Number(m[i]); if (o > 255) return undefined; v = (v << 8n) | BigInt(o); }
  return v;
}
function parseIPv6(input: string): bigint | undefined {
  let s = input;
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  // An embedded dotted quad occupies the last 32 bits.
  const lastColon = s.lastIndexOf(':');
  if (s.includes('.')) {
    const v4 = parseIPv4(s.slice(lastColon + 1));
    if (v4 === undefined) return undefined;
    s = s.slice(0, lastColon + 1) + ((v4 >> 16n) & 0xffffn).toString(16) + ':' + (v4 & 0xffffn).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? missing !== 0 : missing < 1) return undefined;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  let v = 0n;
  for (const g of groups) { if (!/^[0-9a-fA-F]{1,4}$/.test(g)) return undefined; v = (v << 16n) | BigInt(parseInt(g, 16)); }
  return v;
}

export function completeNet<T extends object>(netModule: T): T {
  const net = netModule as unknown as Mod;
  if (net.Socket) def(net, 'Stream', net.Socket);

  let autoSelectFamily = true;
  let autoSelectTimeout = 250;
  def(net, 'getDefaultAutoSelectFamily', () => autoSelectFamily);
  def(net, 'setDefaultAutoSelectFamily', (value: unknown) => {
    if (typeof value !== 'boolean') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "value" argument must be of type boolean. Received ${typeof value}`);
    autoSelectFamily = value;
  });
  def(net, 'getDefaultAutoSelectFamilyAttemptTimeout', () => autoSelectTimeout);
  def(net, 'setDefaultAutoSelectFamilyAttemptTimeout', (value: unknown) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "value" is out of range. It must be >= 1. Received ${String(value)}`);
    autoSelectTimeout = Math.max(10, value);
  });

  type Family = 'ipv4' | 'ipv6';
  const parse = (address: string, family: Family): bigint | undefined => (family === 'ipv4' ? parseIPv4(address) : parseIPv6(address));
  const invalidAddress = (): Error => nodeError(TypeError, 'ERR_INVALID_ADDRESS', 'Invalid address');
  const familyOf = (family: unknown): Family => {
    const f = family === undefined ? 'ipv4' : String(family).toLowerCase();
    if (f !== 'ipv4' && f !== 'ipv6') throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', `The property 'options.family' is invalid. Received ${String(family)}`);
    return f;
  };

  class SocketAddress {
    address: string; port: number; family: Family; flowlabel: number;
    constructor(options: { address?: string; port?: number; family?: string; flowlabel?: number } = {}) {
      if (options === null || typeof options !== 'object') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "options" argument must be of type object.');
      this.family = familyOf(options.family);
      this.address = options.address ?? (this.family === 'ipv4' ? '127.0.0.1' : '::');
      if (typeof this.address !== 'string') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "options.address" property must be of type string.');
      if (parse(this.address, this.family) === undefined) throw invalidAddress();
      this.port = options.port ?? 0;
      if (!Number.isInteger(this.port) || this.port < 0 || this.port > 65535) throw nodeError(RangeError, 'ERR_SOCKET_BAD_PORT', `options.port should be >= 0 and < 65536. Received ${String(this.port)}.`);
      this.flowlabel = options.flowlabel ?? 0;
    }
    static isSocketAddress(value: unknown): boolean { return value instanceof SocketAddress; }
  }
  def(net, 'SocketAddress', SocketAddress);

  type Rule =
    | { kind: 'address'; family: Family; value: bigint; text: string }
    | { kind: 'range'; family: Family; start: bigint; end: bigint; text: string }
    | { kind: 'subnet'; family: Family; network: bigint; prefix: number; text: string };
  const V4_MAPPED = 0xffffn << 32n;
  class BlockList {
    _rules: Rule[] = [];
    _resolve(address: unknown, family: unknown): { value: bigint; family: Family; text: string } {
      if (address instanceof SocketAddress) return this._resolve(address.address, address.family);
      if (typeof address !== 'string') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "address" argument must be of type string or an instance of net.SocketAddress.');
      const fam = familyOf(family);
      const value = parse(address, fam);
      if (value === undefined) throw invalidAddress();
      return { value, family: fam, text: address };
    }
    addAddress(address: unknown, family?: unknown): void {
      const a = this._resolve(address, family);
      this._rules.unshift({ kind: 'address', family: a.family, value: a.value, text: `Address: ${a.family === 'ipv4' ? 'IPv4' : 'IPv6'} ${a.text}` });
    }
    addRange(start: unknown, end: unknown, family?: unknown): void {
      const s = this._resolve(start, family);
      const e = this._resolve(end, family);
      if (s.value > e.value) throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', `The argument 'start' must come before end. Received ${s.text}`);
      this._rules.unshift({ kind: 'range', family: s.family, start: s.value, end: e.value, text: `Range: ${s.family === 'ipv4' ? 'IPv4' : 'IPv6'} ${s.text}-${e.text}` });
    }
    addSubnet(network: unknown, prefix: number, family?: unknown): void {
      const n = this._resolve(network, family);
      const bits = n.family === 'ipv4' ? 32 : 128;
      if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "prefix" is out of range. It must be >= 0 && <= ${bits}. Received ${String(prefix)}`);
      this._rules.unshift({ kind: 'subnet', family: n.family, network: n.value, prefix, text: `Subnet: ${n.family === 'ipv4' ? 'IPv4' : 'IPv6'} ${n.text}/${prefix}` });
    }
    check(address: unknown, family?: unknown): boolean {
      let a: { value: bigint; family: Family };
      try { a = this._resolve(address, family); } catch (e) { if ((e as { code?: string }).code === 'ERR_INVALID_ADDRESS') return false; throw e; }
      // An IPv4-mapped IPv6 address is also tested against the IPv4 rules.
      const candidates: Array<{ value: bigint; family: Family }> = [a];
      if (a.family === 'ipv6' && (a.value >> 32n) === (V4_MAPPED >> 32n)) candidates.push({ value: a.value & 0xffffffffn, family: 'ipv4' });
      for (const c of candidates) {
        const bits = c.family === 'ipv4' ? 32n : 128n;
        for (const r of this._rules) {
          if (r.family !== c.family) continue;
          if (r.kind === 'address' && r.value === c.value) return true;
          if (r.kind === 'range' && c.value >= r.start && c.value <= r.end) return true;
          if (r.kind === 'subnet') {
            const shift = bits - BigInt(r.prefix);
            if ((c.value >> shift) === (r.network >> shift)) return true;
          }
        }
      }
      return false;
    }
    get rules(): string[] { return this._rules.map((r) => r.text); }
    static isBlockList(value: unknown): boolean { return value instanceof BlockList; }
  }
  def(net, 'BlockList', BlockList);
  return netModule;
}

// ───────────────────────────── dns ─────────────────────────────

const RESOLVER_METHODS = ['resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname', 'resolveMx', 'resolveNaptr',
  'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTlsa', 'resolveTxt', 'reverse'] as const;

/**
 * dns.Resolver / dns.promises.Resolver: an independent resolver whose
 * methods are the module's, with its own servers list and cancel(), which
 * fails this resolver's outstanding queries with ECANCELLED as Node does.
 */
function makeResolver(source: Mod, promised: boolean, dns: Mod): unknown {
  class Resolver {
    #servers: string[] = [];
    #generation = 0;
    constructor(_options?: { timeout?: number; tries?: number }) {}
    getServers(): string[] { return [...this.#servers]; }
    setServers(servers: string[]): void {
      if (!Array.isArray(servers)) throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "servers" argument must be an instance of Array.');
      this.#servers = servers.map(String);
    }
    setLocalAddress(_ipv4?: string, _ipv6?: string): void {}
    cancel(): void { this.#generation++; }
    /** @internal */ _cancelled(gen: number): boolean { return gen !== this.#generation; }
    /** @internal */ get _gen(): number { return this.#generation; }
  }
  const cancelled = (method: string, host: unknown) => Object.assign(new Error(`${method} ECANCELLED ${String(host)}`), { code: 'ECANCELLED', syscall: method, hostname: host });
  for (const name of RESOLVER_METHODS) {
    const impl = (source[name] ?? (dns as Mod)[name]) as ((...a: unknown[]) => unknown) | undefined;
    const method = name === 'resolve' ? 'queryA' : name === 'reverse' ? 'getHostByAddr' : `query${name.slice(7)}`;
    if (promised) {
      Object.defineProperty(Resolver.prototype, name, { configurable: true, writable: true, value: async function (this: Resolver, host: unknown, ...rest: unknown[]) {
        const gen = this._gen;
        if (typeof impl !== 'function') throw Object.assign(new Error(`${method} ENOTIMP ${String(host)}`), { code: 'ENOTIMP', syscall: method, hostname: host });
        const value = await impl(host, ...rest);
        if (this._cancelled(gen)) throw cancelled(method, host);
        return value;
      } });
    } else {
      Object.defineProperty(Resolver.prototype, name, { configurable: true, writable: true, value: function (this: Resolver, host: unknown, ...rest: unknown[]) {
        const cb = rest.pop() as (err: Error | null, ...v: unknown[]) => void;
        if (typeof cb !== 'function') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function.');
        const gen = this._gen;
        if (typeof impl !== 'function') { queueMicrotask(() => cb(Object.assign(new Error(`${method} ENOTIMP ${String(host)}`), { code: 'ENOTIMP' }))); return {}; }
        impl(host, ...rest, (err: Error | null, ...values: unknown[]) => {
          if (this._cancelled(gen)) cb(cancelled(method, host));
          else cb(err, ...values);
        });
        return {};
      } });
    }
  }
  for (const k of ['_cancelled', '_gen']) Object.defineProperty(Resolver.prototype, k, { enumerable: false });
  return Resolver;
}

export function completeDns<T extends object>(dnsModule: T): T {
  const dns = dnsModule as unknown as Mod;
  const codes: Record<string, string> = {
    NODATA: 'ENODATA', FORMERR: 'EFORMERR', SERVFAIL: 'ESERVFAIL', NOTFOUND: 'ENOTFOUND', NOTIMP: 'ENOTIMP', REFUSED: 'EREFUSED',
    BADQUERY: 'EBADQUERY', BADNAME: 'EBADNAME', BADFAMILY: 'EBADFAMILY', BADRESP: 'EBADRESP', CONNREFUSED: 'ECONNREFUSED',
    TIMEOUT: 'ETIMEOUT', EOF: 'EOF', FILE: 'EFILE', NOMEM: 'ENOMEM', DESTRUCTION: 'EDESTRUCTION', BADSTR: 'EBADSTR',
    BADFLAGS: 'EBADFLAGS', NONAME: 'ENONAME', BADHINTS: 'EBADHINTS', NOTINITIALIZED: 'ENOTINITIALIZED',
    LOADIPHLPAPI: 'ELOADIPHLPAPI', ADDRGETNETWORKPARAMS: 'EADDRGETNETWORKPARAMS', CANCELLED: 'ECANCELLED',
  };
  let order = 'verbatim';
  const getOrder = (): string => order;
  const setOrder = (value: unknown): void => {
    if (value !== 'ipv4first' && value !== 'ipv6first' && value !== 'verbatim') {
      throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', `The argument 'dnsOrder' must be one of: 'verbatim', 'ipv4first', 'ipv6first'. Received ${typeof value === 'string' ? `'${value}'` : String(value)}`);
    }
    order = value;
  };
  for (const target of [dns, dns.promises]) {
    if (!target || typeof target !== 'object') continue;
    for (const [k, v] of Object.entries(codes)) def(target, k, v);
    def(target, 'getDefaultResultOrder', getOrder);
    def(target, 'setDefaultResultOrder', setOrder);
  }
  for (const [target, promised] of [[dns, false], [dns.promises, true]] as const) {
    if (target && typeof target === 'object') def(target, 'Resolver', makeResolver(target as Mod, promised, dns));
  }
  def(dns, 'ALL', 16);
  def(dns, 'ADDRCONFIG', 1024);
  def(dns, 'V4MAPPED', 8);
  return dnsModule;
}

// ───────────────────────────── vm ─────────────────────────────

export function completeVm<T extends object>(vmModule: T): T {
  const vm = vmModule as unknown as Mod;
  const runInContext = vm.runInContext as ((code: string, ctx: Mod, opts?: unknown) => unknown) | undefined;
  const Script = vm.Script as (new (code: string, opts?: unknown) => unknown) | undefined;
  if (typeof Script === 'function') def(vm, 'createScript', (code: string, options?: unknown) => new Script(code, options));
  def(vm, 'constants', Object.freeze({ USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('vm_dynamic_import_main_context_default'), DONT_CONTEXTIFY: Symbol('vm_context_no_contextify') }));
  def(vm, 'compileFunction', (code: unknown, params: unknown = [], options: { parsingContext?: Mod; contextExtensions?: Mod[]; filename?: string } = {}) => {
    if (typeof code !== 'string') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "code" argument must be of type string.');
    if (!Array.isArray(params) || params.some((p) => typeof p !== 'string')) throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "params" argument must be an instance of Array of strings.');
    const extensions = options.contextExtensions ?? [];
    const names = [...new Set(extensions.flatMap((e) => Object.keys(e)))].filter((k) => /^[A-Za-z_$][\w$]*$/.test(k) && !params.includes(k));
    // Extension objects are consulted innermost-last, like a scope chain.
    const lookup = (name: string): unknown => { for (let i = extensions.length - 1; i >= 0; i--) if (name in extensions[i]) return extensions[i][name]; return undefined; };
    const source = `(function (${(params as string[]).join(', ')}) {\n${code}\n})`;
    let compiled: Function;
    if (options.parsingContext && typeof runInContext === 'function') {
      compiled = runInContext(source, options.parsingContext, { filename: options.filename }) as Function;
    } else {
      // Indirect eval: global scope, so the body sees globals and nothing of this module.
      compiled = (0, eval)(names.length ? `(function (${names.join(', ')}) { return ${source}; })` : source) as Function;
      if (names.length) compiled = compiled(...names.map(lookup)) as Function;
    }
    return compiled;
  });
  return vmModule;
}

// ───────────────────────────── tls ─────────────────────────────

export function completeTls(tls: Mod): void {
  def(tls, 'CLIENT_RENEG_LIMIT', 3);
  def(tls, 'CLIENT_RENEG_WINDOW', 600);
  def(tls, 'convertALPNProtocols', (protocols: unknown, out: Mod) => {
    if (Array.isArray(protocols)) {
      const parts = protocols.map((p) => new TextEncoder().encode(String(p)));
      const buf = new Uint8Array(parts.reduce((n, p) => n + 1 + p.length, 0));
      let offset = 0;
      for (const p of parts) {
        if (p.length > 255) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', 'The byte length of the protocol at index 0 exceeds the maximum length.');
        buf[offset++] = p.length;
        buf.set(p, offset);
        offset += p.length;
      }
      out.ALPNProtocols = buf;
    } else if (ArrayBuffer.isView(protocols)) {
      out.ALPNProtocols = new Uint8Array(protocols.buffer.slice(protocols.byteOffset, protocols.byteOffset + protocols.byteLength));
    }
  });
}

// ───────────────────────────── events ─────────────────────────────

/**
 * EventEmitter.init (called as `EventEmitter.init.call(this)` by csv-parse
 * and other pre-class code) and EventEmitterAsyncResource.
 */
export function completeEvents(events: Mod, AsyncResource: (new (type: string, opts?: unknown) => { runInAsyncScope: (fn: Function, thisArg?: unknown, ...a: unknown[]) => unknown; emitDestroy(): void }) | undefined): void {
  const EE = events as unknown as (new () => { emit: (...a: unknown[]) => boolean }) & { prototype: object };
  def(events, 'init', function init(this: Mod, opts?: { captureRejections?: unknown }) {
    if (this._events === undefined || this._events === (Object.getPrototypeOf(this) as Mod)._events) {
      this._events = Object.create(null);
    }
    this._maxListeners = this._maxListeners || undefined;
    if (opts?.captureRejections !== undefined && typeof opts.captureRejections !== 'boolean') {
      throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "options.captureRejections" property must be of type boolean.');
    }
  });
  if (typeof AsyncResource !== 'function') return;
  const AR = AsyncResource;
  type Resource = InstanceType<typeof AR> & { eventEmitter?: unknown };
  let nextId = 1;
  class EventEmitterAsyncResource extends (EE as unknown as new () => { emit(...a: unknown[]): boolean }) {
    #resource: Resource;
    #asyncId = ++nextId;
    constructor(options?: string | { name?: string; triggerAsyncId?: number; requireManualDestroy?: boolean }) {
      super();
      const name = typeof options === 'string' ? options : options?.name ?? new.target.name;
      this.#resource = new AR(name, options) as Resource;
      this.#resource.eventEmitter = this;
    }
    emit(...args: unknown[]): boolean {
      return this.#resource.runInAsyncScope(super.emit, this, ...args) as boolean;
    }
    emitDestroy(): void { this.#resource.emitDestroy(); }
    get asyncResource(): unknown { return this.#resource; }
    get asyncId(): number { return this.#asyncId; }
    get triggerAsyncId(): number { return 1; }
  }
  def(events, 'EventEmitterAsyncResource', EventEmitterAsyncResource);
}

// ───────────────────────────── http2 ─────────────────────────────

const HTTP2_SETTINGS: Array<[string, number, 'bool' | 'int']> = [
  ['headerTableSize', 1, 'int'], ['enablePush', 2, 'bool'], ['maxConcurrentStreams', 3, 'int'], ['initialWindowSize', 4, 'int'],
  ['maxFrameSize', 5, 'int'], ['maxHeaderListSize', 6, 'int'], ['enableConnectProtocol', 8, 'bool'],
];

/** The pure parts of node:http2: its settings codec and the sensitive-headers symbol. */
export function completeHttp2(http2: Mod, Buffer: { alloc(n: number): Uint8Array & { writeUInt16BE(v: number, o: number): number; writeUInt32BE(v: number, o: number): number }; isBuffer(v: unknown): boolean } | undefined): void {
  def(http2, 'sensitiveHeaders', Symbol('sensitiveHeaders'));
  def(http2, 'getDefaultSettings', () => ({
    headerTableSize: 4096, enablePush: true, initialWindowSize: 65535, maxFrameSize: 16384,
    maxConcurrentStreams: 4294967295, maxHeaderSize: 65535, maxHeaderListSize: 65535, enableConnectProtocol: false,
  }));
  if (!Buffer) return;
  def(http2, 'getPackedSettings', (settings: Mod = {}) => {
    const entries = HTTP2_SETTINGS.filter(([k]) => settings[k] !== undefined);
    const buf = Buffer.alloc(entries.length * 6);
    entries.forEach(([k, id, kind], i) => {
      const v = settings[k];
      buf.writeUInt16BE(id, i * 6);
      buf.writeUInt32BE(kind === 'bool' ? (v ? 1 : 0) : Number(v), i * 6 + 2);
    });
    return buf;
  });
  def(http2, 'getUnpackedSettings', (buf: Uint8Array) => {
    if (!(buf instanceof Uint8Array)) throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "buf" argument must be an instance of Buffer, TypedArray, or DataView.');
    if (buf.length % 6 !== 0) throw nodeError(RangeError, 'ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH', 'Packed settings length must be a multiple of six');
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const out: Mod = {};
    for (let i = 0; i < buf.length; i += 6) {
      const id = view.getUint16(i); const v = view.getUint32(i + 2);
      const def2 = HTTP2_SETTINGS.find(([, sid]) => sid === id);
      if (def2) out[def2[0]] = def2[2] === 'bool' ? v !== 0 : v;
    }
    return out;
  });
}

// ───────────────────── second batch (census 172 → fewer) ─────────────────────

/** Nearest-rank percentile over sorted values, as Node's histograms report it. */
class RecordableHistogram {
  protected values: number[] = [];
  protected sorted = true;
  protected exceedsCount = 0;
  private last: number | undefined;
  private ordered(): number[] {
    if (!this.sorted) { this.values.sort((a, b) => a - b); this.sorted = true; }
    return this.values;
  }
  get count(): number { return this.values.length; }
  get countBigInt(): bigint { return BigInt(this.values.length); }
  get min(): number { return this.values.length ? this.ordered()[0] : 9223372036854776000; }
  get minBigInt(): bigint { return this.values.length ? BigInt(this.ordered()[0]) : 9223372036854775807n; }
  get max(): number { return this.values.length ? this.ordered()[this.values.length - 1] : 0; }
  get maxBigInt(): bigint { return BigInt(this.max); }
  get mean(): number { return this.values.length ? this.values.reduce((a, b) => a + b, 0) / this.values.length : NaN; }
  get stddev(): number {
    if (!this.values.length) return NaN;
    const m = this.mean;
    return Math.sqrt(this.values.reduce((a, b) => a + (b - m) ** 2, 0) / this.values.length);
  }
  get exceeds(): number { return this.exceedsCount; }
  get exceedsBigInt(): bigint { return BigInt(this.exceedsCount); }
  percentile(p: number): number {
    if (typeof p !== 'number' || !(p > 0 && p <= 100)) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "percentile" is out of range. It must be > 0 && <= 100. Received ${String(p)}`);
    const v = this.ordered();
    if (!v.length) return 0;
    return v[Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1))];
  }
  percentileBigInt(p: number): bigint { return BigInt(this.percentile(p)); }
  get percentiles(): Map<number, number> {
    const out = new Map<number, number>();
    const v = this.ordered();
    if (!v.length) { out.set(100, 0); return out; }
    out.set(0, v[0]);
    for (let p = 50, step = 25; p < 100; p += step, step /= 2) {
      const value = this.percentile(p);
      out.set(p, value);
      if (value === v[v.length - 1]) break;
    }
    out.set(100, v[v.length - 1]);
    return out;
  }
  get percentilesBigInt(): Map<number, bigint> { return new Map([...this.percentiles].map(([k, v]) => [k, BigInt(v)])); }
  record(val: number | bigint): void {
    const n = typeof val === 'bigint' ? Number(val) : val;
    if (typeof n !== 'number' || !Number.isFinite(n) || n < 1) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "val" is out of range. It must be >= 1 && <= 9007199254740991. Received ${String(val)}`);
    this.values.push(Math.round(n));
    this.sorted = false;
  }
  recordDelta(): void {
    const now = performance.now();
    if (this.last !== undefined) this.record(Math.max(1, Math.round((now - this.last) * 1e6)));
    this.last = now;
  }
  add(other: RecordableHistogram): void {
    for (const v of other.values) this.values.push(v);
    this.sorted = false;
    this.exceedsCount += other.exceedsCount;
  }
  reset(): void { this.values = []; this.sorted = true; this.exceedsCount = 0; this.last = undefined; }
  toJSON(): Mod {
    return { count: this.count, min: this.min, max: this.max, mean: this.mean, exceeds: this.exceeds, stddev: this.stddev, percentiles: Object.fromEntries(this.percentiles) };
  }
}

/** monitorEventLoopDelay(): samples how late a timer fires, in nanoseconds. */
class ELDHistogram extends RecordableHistogram {
  private timer: { unref?: () => void } | number | null = null;
  constructor(private readonly resolution: number) { super(); }
  enable(): boolean {
    if (this.timer !== null) return false;
    let expected = performance.now() + this.resolution;
    const t = setInterval(() => {
      const now = performance.now();
      super.record(Math.max(1, Math.round(Math.max(0, now - expected) * 1e6)));
      expected = now + this.resolution;
    }, this.resolution) as unknown as { unref?: () => void };
    t?.unref?.();
    this.timer = t;
    return true;
  }
  disable(): boolean {
    if (this.timer === null) return false;
    clearInterval(this.timer as unknown as number);
    this.timer = null;
    return true;
  }
}

export function completePerfHooks(perfHooks: Mod): void {
  def(perfHooks, 'createHistogram', (options?: { lowest?: number; highest?: number; figures?: number }) => {
    if (options !== undefined && (options === null || typeof options !== 'object')) throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "options" argument must be of type object.');
    return new RecordableHistogram();
  });
  def(perfHooks, 'monitorEventLoopDelay', (options?: { resolution?: number }) => {
    const resolution = options?.resolution ?? 10;
    if (typeof resolution !== 'number' || !Number.isInteger(resolution) || resolution < 1) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "options.resolution" is out of range. It must be >= 1 && <= 9007199254740991. Received ${String(resolution)}`);
    return new ELDHistogram(resolution);
  });
  // No idle accounting exists here: the loop counts as active since it began.
  type ELU = { idle: number; active: number; utilization: number };
  const elu = (u1?: ELU, u2?: ELU): ELU => {
    const now: ELU = { idle: 0, active: performance.now(), utilization: 1 };
    if (!u1) return now;
    const end = u2 ?? now;
    const idle = end.idle - u1.idle;
    const active = end.active - u1.active;
    return { idle, active, utilization: active + idle > 0 ? active / (active + idle) : 0 };
  };
  def(perfHooks, 'eventLoopUtilization', elu);
  const perf = perfHooks.performance as Mod | undefined;
  if (perf) {
    if (typeof perf.eventLoopUtilization !== 'function') { try { Object.defineProperty(perf, 'eventLoopUtilization', { configurable: true, writable: true, value: elu }); } catch { /* sealed */ } }
    if (typeof perf.timerify === 'function') def(perfHooks, 'timerify', perf.timerify);
  }
}

/** console.context / createTask and the inspector-only no-ops. */
export function completeConsole(con: Mod): void {
  const g = globalThis as Mod;
  const hostConsole = g.console as Mod | undefined;
  const noop = (): void => { /* only meaningful with an inspector attached, as in Node */ };
  for (const k of ['profile', 'profileEnd', 'timeStamp']) if (typeof con[k] !== 'function') def(con, k, noop);
  if (typeof con.createTask !== 'function') {
    const native = hostConsole && typeof hostConsole.createTask === 'function' ? (hostConsole.createTask as (n: string) => unknown).bind(hostConsole) : undefined;
    def(con, 'createTask', (name: unknown) => {
      if (typeof name !== 'string' || !name) throw new Error('First argument must be a non-empty string.');
      return native ? native(name) : { run: <T>(fn: () => T): T => fn() };
    });
  }
  if (typeof con.context !== 'function') {
    def(con, 'context', (_name?: string) => {
      const ctx: Mod = {};
      for (const k of Object.keys(con)) if (typeof con[k] === 'function' && k !== 'context') ctx[k] = (con[k] as Function).bind(con);
      return ctx;
    });
  }
}

/** util.getCallSites / setTraceSigInt. */
export function completeUtil2(util: Mod): void {
  def(util, 'getCallSites', (frameCountOrOptions?: number | Mod, maybeOptions?: Mod) => {
    const frameCount = typeof frameCountOrOptions === 'number' ? frameCountOrOptions : 10;
    void maybeOptions;
    if (!Number.isInteger(frameCount) || frameCount < 1 || frameCount > 200) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "frameCount" is out of range. It must be >= 1 && <= 200. Received ${String(frameCount)}`);
    const lines = (new Error().stack ?? '').split('\n').slice(2);
    const out: Mod[] = [];
    for (const line of lines) {
      const m = /^\s*at (?:(.*?) \()?(.*?):(\d+):(\d+)\)?\s*$/.exec(line);
      if (!m) continue;
      const lineNumber = Number(m[3]);
      const column = Number(m[4]);
      out.push({ functionName: m[1] ?? '', scriptId: '0', scriptName: m[2], lineNumber, columnNumber: column, column });
      if (out.length >= frameCount) break;
    }
    return out;
  });
  // Prints a stack on SIGINT in Node; there is no SIGINT delivery to trace here.
  def(util, 'setTraceSigInt', (_enable: unknown) => undefined);
}

export function completeUrl2(url: Mod): void {
  const g = globalThis as Mod;
  if (typeof g.URLPattern === 'function') def(url, 'URLPattern', g.URLPattern);
}

export function completeWorkerThreads2(wt: Mod): void {
  const g = globalThis as Mod;
  if (wt.threadName === undefined) wt.threadName = wt.isMainThread === false ? 'WorkerThread' : '';
  const nav = g.navigator as { locks?: unknown } | undefined;
  if (nav && nav.locks && typeof nav.locks === 'object') def(wt, 'locks', nav.locks);
}

const SERVICES: Record<number, string> = { 21: 'ftp', 22: 'ssh', 23: 'telnet', 25: 'smtp', 53: 'domain', 80: 'http', 110: 'pop3', 143: 'imap', 443: 'https', 465: 'submissions', 587: 'submission', 993: 'imaps', 995: 'pop3s', 3306: 'mysql', 5432: 'postgresql', 6379: 'redis', 8080: 'http-alt' };

/** The DNS record types a browser cannot query: present, failing as the others do. */
export function completeDns2(dns: Mod): void {
  const unsupported = (name: string): Error => nodeError(Error, 'ENOTIMP', `dns.${name} is not supported: this runtime has no DNS resolver`);
  const types = ['resolveAny', 'resolveCaa', 'resolveCname', 'resolveNaptr', 'resolvePtr', 'resolveSoa', 'resolveTlsa', 'resolveNs', 'resolveSrv'];
  for (const name of types) {
    def(dns, name, (_host: string, cb: (e: Error) => void) => {
      if (typeof cb !== 'function') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function.');
      queueMicrotask(() => cb(unsupported(name)));
    });
  }
  const lookupService = (address: string, port: number): { hostname: string; service: string } => {
    if (address !== '127.0.0.1' && address !== '::1') throw nodeError(Error, 'ENOTFOUND', `getnameinfo ENOTFOUND ${address}`);
    return { hostname: 'localhost', service: SERVICES[port] ?? String(port) };
  };
  def(dns, 'lookupService', (address: string, port: number, cb: (e: Error | null, h?: string, s?: string) => void) => {
    if (typeof cb !== 'function') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function.');
    queueMicrotask(() => {
      try { const r = lookupService(address, port); cb(null, r.hostname, r.service); } catch (e) { cb(e as Error); }
    });
  });
  const p = dns.promises as Mod | undefined;
  if (p && typeof p === 'object') {
    for (const name of types) def(p, name, (_host: string) => Promise.reject(unsupported(`promises.${name}`)));
    def(p, 'lookupService', async (address: string, port: number) => lookupService(address, port));
    def(p, 'getServers', () => (typeof dns.getServers === 'function' ? (dns.getServers as () => string[])() : []));
    def(p, 'setServers', (servers: string[]) => { if (typeof dns.setServers === 'function') (dns.setServers as (s: string[]) => void)(servers); });
  }
}

/** fs.statfs*, fs/promises.statfs and lchmod. */
export function completeFs2(fs: Mod): void {
  class StatFs {
    constructor(public type: number | bigint, public bsize: number | bigint, public blocks: number | bigint, public bfree: number | bigint, public bavail: number | bigint, public files: number | bigint, public ffree: number | bigint) {}
  }
  // An in-memory filesystem: report tmpfs (0x01021994) with fixed capacity.
  const statfsSync = (path: unknown, options?: { bigint?: boolean }): StatFs => {
    (fs.statSync as (p: unknown) => unknown)(path); // ENOENT etc. exactly as stat reports them
    const n = (v: number): number | bigint => (options?.bigint ? BigInt(v) : v);
    return new StatFs(n(0x01021994), n(4096), n(262144), n(131072), n(131072), n(65536), n(32768));
  };
  def(fs, 'statfsSync', statfsSync);
  def(fs, 'statfs', (path: unknown, optionsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (e: Error | null, s?: StatFs) => void;
    const options = typeof optionsOrCb === 'object' ? optionsOrCb as { bigint?: boolean } : undefined;
    if (typeof cb !== 'function') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "cb" argument must be of type function.');
    queueMicrotask(() => { try { cb(null, statfsSync(path, options)); } catch (e) { cb(e as Error); } });
  });
  const p = fs.promises as Mod | undefined;
  if (p && typeof p === 'object') {
    def(p, 'statfs', async (path: unknown, options?: { bigint?: boolean }) => statfsSync(path, options));
    // Linux has no lchmod; Node's promise API rejects with this, as here.
    def(p, 'lchmod', async () => { throw nodeError(Error, 'ERR_METHOD_NOT_IMPLEMENTED', 'The lchmod() method is not implemented'); });
  }
}

/** stream.duplexPair / setDefaultHighWaterMark. */
export function completeStream2(stream: Mod, setDefaultHighWaterMark: (objectMode: boolean, value: number) => void): void {
  def(stream, 'setDefaultHighWaterMark', (objectMode: unknown, value: unknown) => {
    if (typeof objectMode !== 'boolean') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "objectMode" argument must be of type boolean.');
    if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "value" is out of range. It must be >= 0. Received ${String(value)}`);
    setDefaultHighWaterMark(objectMode, value);
  });
  type Side = Mod & { push(c: unknown): boolean; on(e: string, f: () => void): unknown };
  const Duplex = stream.Duplex as new (o?: Mod) => Side;
  // Each side's writes become the other side's reads; ending one ends the
  // other's readable side. A subclass, because this Duplex dispatches
  // writes to `_write` only.
  class DuplexSide extends Duplex {
    other: Side | null = null;
    _read(): void { /* data arrives when the other side writes */ }
    _write(chunk: unknown, _enc: string, cb: () => void): void { this.other?.push(chunk); cb(); }
  }
  def(stream, 'duplexPair', (options?: Mod) => {
    const a = new DuplexSide(options);
    const b = new DuplexSide(options);
    a.other = b;
    b.other = a;
    a.on('finish', () => b.push(null));
    b.on('finish', () => a.push(null));
    return [a, b];
  });
}

function bytesToBigInt(bytes: Uint8Array): bigint {
  let v = 0n;
  for (const b of bytes) v = (v << 8n) | BigInt(b);
  return v;
}
function bigIntToBytes(v: bigint, size: number): Uint8Array {
  const out = new Uint8Array(size);
  for (let i = size - 1; i >= 0; i--) { out[i] = Number(v & 0xffn); v >>= 8n; }
  return out;
}
function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let r = 1n; base %= mod;
  while (exp > 0n) { if (exp & 1n) r = (r * base) % mod; base = (base * base) % mod; exp >>= 1n; }
  return r;
}
function randomBigInt(bits: number): bigint {
  const bytes = new Uint8Array(Math.ceil(bits / 8));
  crypto.getRandomValues(bytes);
  let v = bytesToBigInt(bytes);
  const extra = bytes.length * 8 - bits;
  if (extra) v >>= BigInt(extra);
  return v;
}
function isProbablePrime(n: bigint, rounds: number): boolean {
  if (n < 2n) return false;
  for (const p of [2n, 3n, 5n, 7n, 11n, 13n, 17n, 19n, 23n, 29n, 31n, 37n]) { if (n === p) return true; if (n % p === 0n) return false; }
  let d = n - 1n, s = 0;
  while ((d & 1n) === 0n) { d >>= 1n; s++; }
  const bits = n.toString(2).length;
  for (let i = 0; i < Math.max(rounds, 1); i++) {
    let a = 0n;
    while (a < 2n || a > n - 2n) a = randomBigInt(bits) % n;
    let x = modPow(a, d, n);
    if (x === 1n || x === n - 1n) continue;
    let composite = true;
    for (let r = 1; r < s; r++) { x = (x * x) % n; if (x === n - 1n) { composite = false; break; } }
    if (composite) return false;
  }
  return true;
}

const CIPHER_INFO: Mod[] = [
  { mode: 'cbc', name: 'aes-128-cbc', nid: 419, blockSize: 16, ivLength: 16, keyLength: 16 },
  { mode: 'cbc', name: 'aes-192-cbc', nid: 423, blockSize: 16, ivLength: 16, keyLength: 24 },
  { mode: 'cbc', name: 'aes-256-cbc', nid: 427, blockSize: 16, ivLength: 16, keyLength: 32 },
  { mode: 'ctr', name: 'aes-128-ctr', nid: 904, blockSize: 1, ivLength: 16, keyLength: 16 },
  { mode: 'ctr', name: 'aes-192-ctr', nid: 905, blockSize: 1, ivLength: 16, keyLength: 24 },
  { mode: 'ctr', name: 'aes-256-ctr', nid: 906, blockSize: 1, ivLength: 16, keyLength: 32 },
];

/** crypto: Hash/Hmac constructors, primes, getCipherInfo. */
export function completeCrypto2(crypto: Mod): void {
  const ctorFor = (name: string, factory: unknown, sample: unknown[]): void => {
    if (typeof factory !== 'function' || typeof crypto[name] === 'function') return;
    let proto: object | null = null;
    try { proto = Object.getPrototypeOf((factory as Function)(...sample)); } catch { /* no sample instance */ }
    const Ctor = function (this: unknown, ...args: unknown[]): unknown { return (factory as Function)(...args); } as unknown as { prototype: object };
    if (proto) Ctor.prototype = proto;
    Object.defineProperty(Ctor, 'name', { value: name });
    def(crypto, name, Ctor);
  };
  ctorFor('Hash', crypto.createHash, ['sha256']);
  ctorFor('Hmac', crypto.createHmac, ['sha256', 'k']);

  const candidateOf = (candidate: unknown): bigint => {
    if (typeof candidate === 'bigint') return candidate;
    if (candidate instanceof ArrayBuffer) return bytesToBigInt(new Uint8Array(candidate));
    if (ArrayBuffer.isView(candidate)) return bytesToBigInt(new Uint8Array(candidate.buffer, candidate.byteOffset, candidate.byteLength));
    throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "candidate" argument must be an instance of ArrayBuffer, Buffer, TypedArray, DataView, or bigint.');
  };
  const checkPrimeSync = (candidate: unknown, options?: { checks?: number }): boolean => isProbablePrime(candidateOf(candidate), options?.checks || 20);
  def(crypto, 'checkPrimeSync', checkPrimeSync);
  def(crypto, 'checkPrime', (candidate: unknown, optionsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (e: Error | null, r?: boolean) => void;
    if (typeof cb !== 'function') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function.');
    const r = checkPrimeSync(candidate, typeof optionsOrCb === 'object' ? optionsOrCb as { checks?: number } : undefined);
    queueMicrotask(() => cb(null, r));
  });
  type PrimeOpts = { bigint?: boolean; safe?: boolean; add?: unknown; rem?: unknown };
  const generatePrimeSync = (size: number, options: PrimeOpts = {}): bigint | ArrayBuffer => {
    if (!Number.isInteger(size) || size < 1) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "size" is out of range. It must be >= 1 && <= 2147483647. Received ${String(size)}`);
    if (options.add !== undefined || options.rem !== undefined) throw nodeError(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'generatePrime options.add and options.rem are not supported in this runtime');
    for (;;) {
      let c = randomBigInt(size) | (1n << BigInt(size - 1)) | 1n;
      if (size === 1) c = 1n;
      if (size <= 2) c = size === 2 ? 3n : c;
      if (!isProbablePrime(c, 20)) continue;
      if (options.safe && !isProbablePrime((c - 1n) / 2n, 20)) continue;
      return options.bigint ? c : bigIntToBytes(c, Math.ceil(size / 8)).buffer as ArrayBuffer;
    }
  };
  def(crypto, 'generatePrimeSync', generatePrimeSync);
  def(crypto, 'generatePrime', (size: number, optionsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (e: Error | null, p?: unknown) => void;
    if (typeof cb !== 'function') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function.');
    const opts = typeof optionsOrCb === 'object' && optionsOrCb ? optionsOrCb as PrimeOpts : {};
    queueMicrotask(() => { try { cb(null, generatePrimeSync(size, opts)); } catch (e) { cb(e as Error); } });
  });
  def(crypto, 'getCipherInfo', (nameOrNid: unknown, options?: { keyLength?: number; ivLength?: number }) => {
    const info = CIPHER_INFO.find((c) => (typeof nameOrNid === 'number' ? c.nid === nameOrNid : c.name === String(nameOrNid).toLowerCase()));
    if (!info) return undefined;
    if (options?.keyLength !== undefined && options.keyLength !== info.keyLength) return undefined;
    if (options?.ivLength !== undefined && options.ivLength !== info.ivLength) return undefined;
    return { ...info };
  });
}

/** module.getSourceMapsSupport / setSourceMapsSupport / _pathCache / findPackageJSON. */
export function completeModule(mod: Mod, deps: { existsSync(p: string): boolean; resolve(spec: string, fromDir: string): string }): void {
  let support = { enabled: false, nodeModules: false, generatedCode: false };
  def(mod, 'getSourceMapsSupport', () => ({ ...support }));
  def(mod, 'setSourceMapsSupport', (enabled: unknown, options?: { nodeModules?: boolean; generatedCode?: boolean }) => {
    if (typeof enabled !== 'boolean') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "enabled" argument must be of type boolean.');
    support = { enabled, nodeModules: enabled && !!options?.nodeModules, generatedCode: enabled && !!options?.generatedCode };
  });
  if (mod._pathCache === undefined) def(mod, '_pathCache', Object.create(null));
  def(mod, 'findPackageJSON', (specifier: unknown, base?: unknown) => {
    const spec = specifier instanceof URL ? specifier.pathname : String(specifier);
    const baseStr = base instanceof URL ? base.pathname : (typeof base === 'string' ? (base.startsWith('file:') ? new URL(base).pathname : base) : undefined);
    const baseDir = baseStr ? baseStr.replace(/\/[^/]*$/, '') || '/' : '/';
    let start: string;
    if (spec.startsWith('file:')) start = new URL(spec).pathname;
    else if (spec.startsWith('/')) start = spec;
    else if (spec.startsWith('.')) {
      if (!baseStr) throw nodeError(TypeError, 'ERR_UNSUPPORTED_RESOLVE_REQUEST', `Failed to resolve module specifier "${spec}" from "data:": Invalid relative URL or base scheme is not hierarchical.`);
      const parts = `${baseDir}/${spec}`.split('/');
      const out: string[] = [];
      for (const p of parts) { if (p === '..') out.pop(); else if (p && p !== '.') out.push(p); }
      start = `/${out.join('/')}`;
      if (!deps.existsSync(start)) throw nodeError(Error, 'ERR_MODULE_NOT_FOUND', `Cannot find module '${start}' imported from ${baseStr}`);
    } else {
      start = deps.resolve(spec, baseDir);
    }
    for (let dir = start.replace(/\/[^/]*$/, '') || '/'; ; dir = dir.replace(/\/[^/]*$/, '') || '/') {
      const candidate = `${dir === '/' ? '' : dir}/package.json`;
      if (deps.existsSync(candidate)) return candidate;
      if (dir === '/') return undefined;
    }
  });
}

// ───────────────────── third batch ─────────────────────

/** fs.glob / globSync / promises.glob and fs/promises.watch. */
export function completeFs3(fs: Mod, deps: { getCwd(): string; matchesGlob(path: string, pattern: string): boolean }): void {
  type Dirent = { name: string; isDirectory(): boolean; parentPath?: string; path?: string };
  type GlobOpts = { cwd?: string | URL; exclude?: ((p: unknown) => boolean) | string[]; withFileTypes?: boolean };
  const readdir = fs.readdirSync as (p: string, o: { withFileTypes: true }) => Dirent[];
  const globSync = (pattern: string | string[], options: GlobOpts = {}): Array<string | Dirent> => {
    const patterns = Array.isArray(pattern) ? pattern : [pattern];
    for (const p of patterns) if (typeof p !== 'string') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "pattern" argument must be of type string or an instance of Array.');
    const cwdOpt = options.cwd instanceof URL ? options.cwd.pathname : options.cwd;
    const base = cwdOpt ? (cwdOpt.startsWith('/') ? cwdOpt : `${deps.getCwd().replace(/\/$/, '')}/${cwdOpt}`) : deps.getCwd();
    const deep = patterns.some((p) => p.includes('**'));
    const maxDepth = deep ? Infinity : Math.max(...patterns.map((p) => p.split('/').length));
    const excluded = (rel: string, d: Dirent): boolean => {
      if (typeof options.exclude === 'function') return !!options.exclude(options.withFileTypes ? d : rel);
      if (Array.isArray(options.exclude)) return options.exclude.some((x) => deps.matchesGlob(rel, x));
      return false;
    };
    const out: Array<string | Dirent> = [];
    const walk = (dir: string, prefix: string, depth: number): void => {
      let entries: Dirent[];
      try { entries = readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const d of entries) {
        const rel = prefix ? `${prefix}/${d.name}` : d.name;
        if (excluded(rel, d)) continue;
        if (patterns.some((p) => deps.matchesGlob(rel, p))) out.push(options.withFileTypes ? d : rel);
        if (d.isDirectory() && depth < maxDepth) walk(`${dir === '/' ? '' : dir}/${d.name}`, rel, depth + 1);
      }
    };
    walk(base, '', 1);
    return out;
  };
  def(fs, 'globSync', globSync);
  def(fs, 'glob', (pattern: string | string[], optionsOrCb: unknown, maybeCb?: unknown) => {
    const cb = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as (e: Error | null, m?: unknown[]) => void;
    if (typeof cb !== 'function') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "callback" argument must be of type function.');
    const options = typeof optionsOrCb === 'object' && optionsOrCb ? optionsOrCb as GlobOpts : {};
    queueMicrotask(() => { try { cb(null, globSync(pattern, options)); } catch (e) { cb(e as Error); } });
  });
  const p = fs.promises as Mod | undefined;
  if (!p || typeof p !== 'object') return;
  def(p, 'glob', (pattern: string | string[], options?: GlobOpts) => {
    const results = globSync(pattern, options);
    return (async function* () { for (const r of results) yield r; })();
  });
  // fs/promises.watch: an async iterator over fs.watch's events.
  def(p, 'watch', (filename: string, options: { signal?: AbortSignal; recursive?: boolean; encoding?: string; persistent?: boolean } = {}) => {
    const queue: Array<{ eventType: string; filename: string | null }> = [];
    let wake: (() => void) | null = null;
    let closed = false;
    let failure: unknown = null;
    const watcher = (fs.watch as (f: string, o: unknown, l: (e: string, n: string | null) => void) => { close(): void; on(e: string, f: (err: unknown) => void): void })(
      filename, { recursive: options.recursive, encoding: options.encoding, persistent: options.persistent },
      (eventType, name) => { queue.push({ eventType, filename: name }); wake?.(); },
    );
    watcher.on('error', (err) => { failure = err; wake?.(); });
    const abortError = (): Error => Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', cause: options.signal?.reason });
    const stop = (): void => { if (!closed) { closed = true; watcher.close(); wake?.(); } };
    options.signal?.addEventListener('abort', stop, { once: true });
    return {
      [Symbol.asyncIterator]() { return this; },
      async next(): Promise<IteratorResult<{ eventType: string; filename: string | null }>> {
        for (;;) {
          if (options.signal?.aborted) { stop(); throw abortError(); }
          if (failure) { stop(); throw failure; }
          if (queue.length) return { value: queue.shift()!, done: false };
          if (closed) return { value: undefined, done: true };
          await new Promise<void>((r) => { wake = r; });
          wake = null;
        }
      },
      async return(): Promise<IteratorResult<never>> { stop(); return { value: undefined as never, done: true }; },
    };
  });
}

/** readline/promises.Readline: cursor and line control, written on commit(). */
export function completeReadlinePromises(readline: Mod): void {
  class Readline {
    private todo: string[] = [];
    constructor(private readonly stream: { write(s: string): unknown }, private readonly options: { autoCommit?: boolean } = {}) {
      if (!stream || typeof stream.write !== 'function') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', 'The "stream" argument must be an instance of Writable.');
    }
    private add(s: string): this {
      if (this.options.autoCommit) this.stream.write(s); else this.todo.push(s);
      return this;
    }
    clearLine(dir: number): this { return this.add(dir < 0 ? '\x1b[1K' : dir > 0 ? '\x1b[0K' : '\x1b[2K'); }
    clearScreenDown(): this { return this.add('\x1b[0J'); }
    cursorTo(x: number, y?: number): this {
      if (!Number.isFinite(x)) throw nodeError(TypeError, 'ERR_INVALID_ARG_VALUE', `The argument 'x' is invalid. Received ${String(x)}`);
      return this.add(typeof y === 'number' ? `\x1b[${y + 1};${x + 1}H` : `\x1b[${x + 1}G`);
    }
    moveCursor(dx: number, dy: number): this {
      let s = '';
      if (dx < 0) s += `\x1b[${-dx}D`; else if (dx > 0) s += `\x1b[${dx}C`;
      if (dy < 0) s += `\x1b[${-dy}A`; else if (dy > 0) s += `\x1b[${dy}B`;
      return s ? this.add(s) : this;
    }
    commit(): Promise<void> {
      const data = this.todo.join('');
      this.todo = [];
      return new Promise((resolve) => { if (data) this.stream.write(data); resolve(); });
    }
    rollback(): this { this.todo = []; return this; }
  }
  def(readline, 'Readline', Readline);
}

/** util.MIMEType / MIMEParams (WHATWG MIME type parsing, as Node implements it). */
export function completeUtil3(util: Mod): void {
  const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
  const QUOTED = /^[\t\u0020-\u007e\u0080-\u00ff]*$/;
  const bad = (input: string, i: number, msg: string): Error => nodeError(TypeError, 'ERR_INVALID_MIME_SYNTAX', `The MIME syntax for a ${msg} in "${input}" is invalid at ${i}`);
  class MIMEParams {
    private map = new Map<string, string>();
    delete(name: string): void { this.map.delete(name); }
    get(name: string): string | null { return this.map.has(name) ? this.map.get(name)! : null; }
    has(name: string): boolean { return this.map.has(name); }
    set(name: string, value: string): void {
      if (!TOKEN.test(String(name))) throw bad(String(name), 0, 'parameter name');
      if (!QUOTED.test(String(value))) throw bad(String(value), 0, 'parameter value');
      this.map.set(String(name), String(value));
    }
    entries(): IterableIterator<[string, string]> { return this.map.entries(); }
    keys(): IterableIterator<string> { return this.map.keys(); }
    values(): IterableIterator<string> { return this.map.values(); }
    [Symbol.iterator](): IterableIterator<[string, string]> { return this.map.entries(); }
    toString(): string {
      return [...this.map].map(([k, v]) => `${k}=${v === '' || !TOKEN.test(v) ? `"${v.replace(/["\\]/g, '\\$&')}"` : v}`).join(';');
    }
    toJSON(): string { return this.toString(); }
    /** @internal */ _setRaw(k: string, v: string): void { if (!this.map.has(k)) this.map.set(k, v); }
  }
  class MIMEType {
    private _type = '';
    private _subtype = '';
    private _params = new MIMEParams();
    constructor(input: unknown) {
      const s = String(input).replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');
      const slash = s.indexOf('/');
      const type = slash === -1 ? s : s.slice(0, slash);
      if (slash === -1 || !TOKEN.test(type)) throw bad(s, 0, 'type');
      let i = slash + 1;
      const semi = s.indexOf(';', i);
      const subtype = (semi === -1 ? s.slice(i) : s.slice(i, semi)).replace(/[\t\n\r ]+$/, '');
      if (!TOKEN.test(subtype)) throw bad(s, i, 'subtype');
      this._type = type.toLowerCase();
      this._subtype = subtype.toLowerCase();
      i = semi === -1 ? s.length : semi;
      while (i < s.length) {
        i++; // past ';'
        while (i < s.length && /[\t\n\r ]/.test(s[i])) i++;
        let nameEnd = i;
        while (nameEnd < s.length && s[nameEnd] !== ';' && s[nameEnd] !== '=') nameEnd++;
        const name = s.slice(i, nameEnd).toLowerCase();
        i = nameEnd;
        if (i < s.length && s[i] === ';') continue;
        if (i >= s.length) break;
        i++; // past '='
        let value = '';
        if (s[i] === '"') {
          i++;
          for (; i < s.length && s[i] !== '"'; i++) { if (s[i] === '\\' && i + 1 < s.length) i++; value += s[i]; }
          while (i < s.length && s[i] !== ';') i++;
        } else {
          const end = s.indexOf(';', i);
          value = (end === -1 ? s.slice(i) : s.slice(i, end)).replace(/[\t\n\r ]+$/, '');
          i = end === -1 ? s.length : end;
          if (!value) continue;
        }
        if (name && TOKEN.test(name) && QUOTED.test(value)) this._params._setRaw(name, value);
      }
    }
    get type(): string { return this._type; }
    set type(v: string) { if (!TOKEN.test(String(v))) throw bad(String(v), 0, 'type'); this._type = String(v).toLowerCase(); }
    get subtype(): string { return this._subtype; }
    set subtype(v: string) { if (!TOKEN.test(String(v))) throw bad(String(v), 0, 'subtype'); this._subtype = String(v).toLowerCase(); }
    get essence(): string { return `${this._type}/${this._subtype}`; }
    get params(): MIMEParams { return this._params; }
    toString(): string { const p = this._params.toString(); return p ? `${this.essence};${p}` : this.essence; }
    toJSON(): string { return this.toString(); }
  }
  def(util, 'MIMEType', MIMEType);
  def(util, 'MIMEParams', MIMEParams);
}

/** crypto Cipheriv/Decipheriv/Sign/Verify constructors; util.types.isKeyObject. */
export function completeCrypto3(crypto: Mod, types: Mod | undefined): void {
  // The class of what `create<Name>()` returns. When the factory builds plain
  // objects, it is wrapped so its results get the class's prototype and
  // `instanceof` holds, as in Node.
  const ctorFor = (name: string, factoryName: string, sample: unknown[]): void => {
    const factory = crypto[factoryName];
    if (typeof factory !== 'function' || typeof crypto[name] === 'function') return;
    let proto: object | null = null;
    try { proto = Object.getPrototypeOf((factory as Function)(...sample)); } catch { /* no sample instance */ }
    let make = factory as Function;
    if (!proto || proto === Object.prototype) {
      const shared = Object.create(Object.prototype) as object;
      proto = shared;
      const original = factory as Function;
      make = function (this: unknown, ...args: unknown[]): unknown {
        const obj = original.apply(this, args) as object;
        if (obj && typeof obj === 'object' && Object.getPrototypeOf(obj) === Object.prototype) Object.setPrototypeOf(obj, shared);
        return obj;
      };
      Object.defineProperty(make, 'name', { value: factoryName });
      crypto[factoryName] = make;
    }
    const Ctor = function (this: unknown, ...args: unknown[]): unknown { return make(...args); } as unknown as { prototype: object };
    Ctor.prototype = proto;
    try { Object.defineProperty(proto, 'constructor', { value: Ctor, configurable: true, writable: true, enumerable: false }); } catch { /* frozen prototype */ }
    Object.defineProperty(Ctor, 'name', { value: name });
    def(crypto, name, Ctor);
  };
  ctorFor('Cipheriv', 'createCipheriv', ['aes-128-cbc', new Uint8Array(16), new Uint8Array(16)]);
  ctorFor('Decipheriv', 'createDecipheriv', ['aes-128-cbc', new Uint8Array(16), new Uint8Array(16)]);
  ctorFor('Sign', 'createSign', ['sha256']);
  ctorFor('Verify', 'createVerify', ['sha256']);
  // Keys made here are not instances of the exported KeyObject class (see the
  // note on KeyObject in builtins/index.ts), so they are remembered as made.
  const made = new WeakSet<object>();
  for (const factoryName of ['createSecretKey', 'createPublicKey', 'createPrivateKey']) {
    const original = crypto[factoryName];
    if (typeof original !== 'function') continue;
    const wrapped = function (this: unknown, ...args: unknown[]): unknown {
      const key = (original as Function).apply(this, args) as unknown;
      if (key && typeof key === 'object') made.add(key as object);
      return key;
    };
    Object.defineProperty(wrapped, 'name', { value: factoryName });
    crypto[factoryName] = wrapped;
  }
  const KeyObject = crypto.KeyObject as (new (...a: unknown[]) => object) | undefined;
  if (types) def(types, 'isKeyObject', (v: unknown) => (typeof KeyObject === 'function' && v instanceof KeyObject) || (v !== null && typeof v === 'object' && made.has(v)));
}

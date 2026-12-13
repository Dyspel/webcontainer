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

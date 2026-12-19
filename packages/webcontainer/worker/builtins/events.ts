/** Node.js `events` module polyfill. */
import { currentGuest, runAsGuest, type GuestGlobals } from '../host-realm.js';

type Listener = (...args: unknown[]) => void;
type Wrapped = Listener & { listener?: Listener };
type EventName = string | symbol;

/** Set on an emitter that sends its listeners' rejections to 'error'. */
const CAPTURE = Symbol('captureRejections');

function nodeError<E extends Error>(Type: new (message: string) => E, code: string, message: string): E {
  return Object.assign(new Type(message), { code });
}

function checkListener(fn: unknown): void {
  if (typeof fn !== 'function') {
    const got = fn === null || fn === undefined ? String(fn) : typeof fn === 'object' ? 'an instance of Object' : `type ${typeof fn}`;
    throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "listener" argument must be of type function. Received ${got}`);
  }
}

function abortError(signal: AbortSignal): Error {
  return Object.assign(new Error('The operation was aborted'), { name: 'AbortError', code: 'ABORT_ERR', cause: signal.reason });
}

/**
 * Function-style constructor (NOT an ES6 class) so the pre-ES6 multi-
 * inheritance idiom `EventEmitter.call(this)` / `EventEmitter.apply(this)`
 * works alongside `new EventEmitter()`. ES6 classes throw
 *   "Class constructor EventEmitter cannot be invoked without 'new'"
 * when called as a plain function, which breaks config-chain (line 87:
 * `EE.apply(this)`), yauzl, fd-slicer, are-we-there-yet, gaze,
 * spdy-transport, handle-thing, select-hose, tar-to-zip, protobufjs,
 * socks5-client and many other packages that predate ES6. Real Node's
 * `events` module is itself a function constructor for this reason.
 *
 * `class X extends EventEmitter` still works (V8 permits a function-
 * constructor base), `instanceof EventEmitter` still works (prototype-
 * chain walk is identical), and `_events` stays lazily initialised via
 * `_ensureEvents()` so mixed-in callers (express's app function,
 * `mixin(app, EventEmitter.prototype)`) keep functioning.
 */
export interface EventEmitter {
  /** @internal */ _events?: Record<EventName, Listener[]>;
  /** @internal */ _maxListeners?: number;
  /** @internal */ _readableBuffer?: unknown[];
  /** @internal */ _ensureEvents(): Record<EventName, Listener[]>;
  addListener(event: EventName, fn: Listener): this;
  on(event: EventName, fn: Listener): this;
  once(event: EventName, fn: Listener): this;
  removeListener(event: EventName, fn: Listener): this;
  off(event: EventName, fn: Listener): this;
  removeAllListeners(event?: EventName): this;
  emit(event: EventName, ...args: unknown[]): boolean;
  read(_size?: number): unknown;
  listenerCount(event: EventName, fn?: Listener): number;
  listeners(event: EventName): Listener[];
  rawListeners(event: EventName): Listener[];
  eventNames(): EventName[];
  setMaxListeners(n: number): this;
  getMaxListeners(): number;
  prependListener(event: EventName, fn: Listener): this;
  prependOnceListener(event: EventName, fn: Listener): this;
}

/**
 * The guest that registered each listener. In a realm shared with a Node
 * host (host-realm.ts) a listener runs as that guest even when the host or
 * another guest emits: stdin pushed by the host, a signal, a child's output
 * reaching its parent. Otherwise its `process` and `console` would be the
 * emitter's, and a guest's process.exit() in a stdin handler would exit the
 * host application. Empty in browsers, where currentGuest() is undefined.
 */
const listenerGuest = new WeakMap<Listener, GuestGlobals>();

function remember(fn: Listener): void {
  const guest = currentGuest();
  if (guest) listenerGuest.set(fn, guest);
}

function call(emitter: unknown, fn: Listener, args: unknown[]): unknown {
  const guest = listenerGuest.get(fn);
  if (guest && guest !== currentGuest()) return runAsGuest(guest, () => fn.apply(emitter, args));
  return fn.apply(emitter, args);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const EventEmitter = function EventEmitter(this: EventEmitter, options?: { captureRejections?: boolean }) {
  // _events is created lazily by _ensureEvents(), so this works whether
  // invoked via `new EventEmitter()`, `EventEmitter.call(this)`, or
  // `EventEmitter.apply(this)` (pre-ES6 inheritance idiom).
  if (options && options.captureRejections !== undefined) (this as unknown as Record<symbol, unknown>)[CAPTURE] = !!options.captureRejections;
} as unknown as { new (options?: { captureRejections?: boolean }): EventEmitter; (this: EventEmitter, options?: { captureRejections?: boolean }): void; prototype: any };

EventEmitter.prototype[CAPTURE] = false;

EventEmitter.prototype._ensureEvents = function (this: EventEmitter): Record<EventName, Listener[]> {
  if (!this._events) this._events = Object.create(null) as Record<EventName, Listener[]>;
  return this._events;
};

function add(emitter: EventEmitter, event: EventName, fn: Listener, prepend: boolean): void {
  checkListener(fn);
  const events = emitter._ensureEvents();
  // Emit 'newListener' BEFORE adding, so a listener for 'newListener'
  // is not invoked for its own registration (matches Node semantics).
  if (events['newListener']?.length) emitter.emit('newListener', event, (fn as Wrapped).listener ?? fn);
  if (!events[event]) events[event] = [];
  remember(fn);
  if (prepend) events[event].unshift(fn); else events[event].push(fn);
}

/** The wrapper `once` registers; `listener` is the function it was given. */
function onceWrapper(emitter: EventEmitter, event: EventName, fn: Listener): Wrapped {
  checkListener(fn);
  // A plain function, not an arrow: the listener must run with `this` set to
  // the emitter, like every other listener (see emit).
  const wrapper: Wrapped = function (this: EventEmitter, ...args: unknown[]) {
    emitter.removeListener(event, wrapper);
    return fn.apply(this, args);
  };
  wrapper.listener = fn;
  return wrapper;
}

EventEmitter.prototype.addListener = function (this: EventEmitter, event: EventName, fn: Listener): EventEmitter {
  return this.on(event, fn);
};

EventEmitter.prototype.on = function (this: EventEmitter, event: EventName, fn: Listener): EventEmitter {
  add(this, event, fn, false);
  // Bridge: when a 'readable' listener is added, install a 'data'
  // interceptor that buffers data and re-emits 'readable'. This lets
  // Ink's paused-mode stdin work with an xterm-backed read stream.
  // Real streams emit 'readable' themselves; this is for sockets and HTTP
  // messages, which are not built on them.
  if (event === 'readable' && !('_readableState' in this) && !(this as unknown as Record<string, unknown>)._readableBridge) {
    (this as unknown as Record<string, unknown>)._readableBridge = true;
    const self = this;
    this.on('data', (chunk: unknown) => {
      if (!self._readableBuffer) self._readableBuffer = [];
      self._readableBuffer.push(chunk);
      queueMicrotask(() => {
        const rlist = self._events?.['readable'];
        if (rlist) for (const rfn of [...rlist]) rfn();
      });
    });
  }
  return this;
};

EventEmitter.prototype.once = function (this: EventEmitter, event: EventName, fn: Listener): EventEmitter {
  return this.on(event, onceWrapper(this, event, fn));
};

EventEmitter.prototype.removeListener = function (this: EventEmitter, event: EventName, fn: Listener): EventEmitter {
  checkListener(fn);
  const list = this._events?.[event];
  if (!list || !this._events) return this;
  // The most recently added instance, as Node removes it.
  let index = list.length - 1;
  while (index >= 0 && list[index] !== fn && (list[index] as Wrapped).listener !== fn) index--;
  if (index < 0) return this;
  if (list.length === 1) delete this._events[event];
  // A new array: an emit in progress keeps walking its own copy.
  else this._events[event] = list.filter((_, i) => i !== index);
  if (this._events['removeListener']?.length) this.emit('removeListener', event, (list[index] as Wrapped).listener ?? fn);
  return this;
};

EventEmitter.prototype.off = function (this: EventEmitter, event: EventName, fn: Listener): EventEmitter {
  return this.removeListener(event, fn);
};

EventEmitter.prototype.removeAllListeners = function (this: EventEmitter, event?: EventName): EventEmitter {
  const events = this._events;
  if (!events) return this;
  const all = arguments.length === 0 || event === undefined;
  if (!events['removeListener']?.length) {
    if (all) this._events = Object.create(null) as Record<EventName, Listener[]>;
    else delete events[event as EventName];
    return this;
  }
  if (all) {
    for (const name of Reflect.ownKeys(events)) if (name !== 'removeListener') this.removeAllListeners(name);
    this.removeAllListeners('removeListener');
    this._events = Object.create(null) as Record<EventName, Listener[]>;
    return this;
  }
  const list = events[event as EventName] ?? [];
  for (let i = list.length - 1; i >= 0; i--) this.removeListener(event as EventName, list[i]);
  return this;
};

/** Send a listener's rejection to the emitter, as `captureRejections` asks. */
function captureRejection(emitter: EventEmitter, result: unknown, event: EventName, args: unknown[]): void {
  if (result === null || result === undefined || typeof (result as Promise<unknown>).then !== 'function') return;
  (result as Promise<unknown>).then(undefined, (error: unknown) => queueMicrotask(() => {
    const own = emitter as unknown as Record<symbol, unknown>;
    const handler = own[captureRejectionSymbol];
    if (typeof handler === 'function') { handler.call(emitter, error, event, ...args); return; }
    // Off while 'error' is emitted: its own listener may reject too.
    const before = own[CAPTURE];
    try { own[CAPTURE] = false; emitter.emit('error', error); } finally { own[CAPTURE] = before; }
  }));
}

EventEmitter.prototype.emit = function (this: EventEmitter, event: EventName, ...args: unknown[]): boolean {
  if (event === 'error') {
    // errorMonitor listeners observe an error without counting as handling it.
    const monitors = this._events?.[errorMonitor];
    if (monitors && monitors.length) for (const fn of [...monitors]) call(this, fn, args);
  }
  const list = this._events?.[event];
  if (!list || list.length === 0) {
    if (event === 'error') {
      const err = args[0];
      if (err instanceof Error || Object.prototype.toString.call(err) === '[object Error]') throw err;
      const shown = typeof err === 'string' ? `'${err}'` : String(err);
      throw Object.assign(nodeError(Error, 'ERR_UNHANDLED_ERROR', `Unhandled error. (${shown})`), { context: err });
    }
    return false;
  }
  const capture = (this as unknown as Record<symbol, unknown>)[CAPTURE];
  // Node calls every listener with `this` set to the emitter. This was a bare
  // `fn(...args)`, so `this` inside a listener was undefined (or the global
  // object for sloppy-mode code) — `stream.on('end', function () { this.x })`
  // and every library written in that style misbehaved.
  for (const fn of [...list]) {
    const result = call(this, fn, args);
    if (capture) captureRejection(this, result, event, args);
  }
  return true;
};

EventEmitter.prototype.read = function (this: EventEmitter, _size?: number): unknown {
  if (this._readableBuffer && this._readableBuffer.length > 0) return this._readableBuffer.shift();
  return null;
};

EventEmitter.prototype.listenerCount = function (this: EventEmitter, event: EventName, fn?: Listener): number {
  const list = this._events?.[event] ?? [];
  return fn ? list.filter((l) => l === fn || (l as Wrapped).listener === fn).length : list.length;
};

EventEmitter.prototype.listeners = function (this: EventEmitter, event: EventName): Listener[] {
  return (this._events?.[event] ?? []).map((fn) => (fn as Wrapped).listener ?? fn);
};

EventEmitter.prototype.rawListeners = function (this: EventEmitter, event: EventName): Listener[] {
  return [...(this._events?.[event] ?? [])];
};

EventEmitter.prototype.eventNames = function (this: EventEmitter): EventName[] {
  return this._events ? Reflect.ownKeys(this._events) : [];
};

EventEmitter.prototype.setMaxListeners = function (this: EventEmitter, n: number): EventEmitter {
  if (typeof n !== 'number') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "n" argument must be of type number. Received ${n === null || n === undefined ? n : `type ${typeof n}`}`);
  if (n < 0 || Number.isNaN(n)) throw nodeError(RangeError, 'ERR_OUT_OF_RANGE', `The value of "n" is out of range. It must be >= 0. Received ${n}`);
  this._maxListeners = n;
  return this;
};

EventEmitter.prototype.getMaxListeners = function (this: EventEmitter): number {
  return this._maxListeners ?? (EventEmitter as unknown as { defaultMaxListeners: number }).defaultMaxListeners;
};

EventEmitter.prototype.prependListener = function (this: EventEmitter, event: EventName, fn: Listener): EventEmitter {
  add(this, event, fn, true);
  return this;
};

EventEmitter.prototype.prependOnceListener = function (this: EventEmitter, event: EventName, fn: Listener): EventEmitter {
  return this.prependListener(event, onceWrapper(this, event, fn));
};

/** Static `once` — returns a promise that resolves when the emitter emits `event`.
 *  Throws synchronously on bad inputs so callers that catch via try/catch
 *  (notably the host-module class-detection probe in vfs-require's
 *  `isLikelyClass`, which calls functions zero-arg to test them) get a
 *  prompt error instead of an unhandled rejection that fires later. */
export function once(emitter: EventEmitter | EventTarget | null | undefined, event: EventName, options?: { signal?: AbortSignal }): Promise<unknown[]> {
  if (emitter === null || emitter === undefined) {
    throw new TypeError(`events.once: emitter is ${emitter}`);
  }
  if (!(emitter instanceof EventEmitter) && typeof (emitter as EventTarget).addEventListener !== 'function') {
    throw new TypeError('events.once: emitter has neither EventEmitter nor EventTarget shape');
  }
  const signal = options?.signal;
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(abortError(signal)); return; }
    const onAbort = (): void => { cleanup(); reject(abortError(signal as AbortSignal)); };
    let cleanup = (): void => {};
    if (emitter instanceof EventEmitter) {
      const onEvent = (...args: unknown[]): void => { cleanup(); resolve(args); };
      const onError = (err: unknown): void => { cleanup(); reject(err); };
      cleanup = () => {
        emitter.removeListener(event, onEvent);
        emitter.removeListener('error', onError);
        signal?.removeEventListener('abort', onAbort);
      };
      emitter.once(event, onEvent);
      if (event !== 'error') emitter.once('error', onError);
    } else {
      const onEvent = (e: Event): void => { cleanup(); resolve([e]); };
      cleanup = () => {
        (emitter as EventTarget).removeEventListener(event as string, onEvent);
        signal?.removeEventListener('abort', onAbort);
      };
      (emitter as EventTarget).addEventListener(event as string, onEvent, { once: true });
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Static `on` — an async iterator over an event's arguments. It ends on the
 * events named in `close`, and rejects on 'error' and when `signal` aborts.
 */
export function on(
  emitter: EventEmitter | EventTarget,
  event: EventName,
  options?: { signal?: AbortSignal; close?: EventName[] }
): AsyncIterableIterator<unknown[]> {
  const signal = options?.signal;
  if (signal?.aborted) throw abortError(signal);
  type Result = IteratorResult<unknown[]>;
  const queue: unknown[][] = [];
  const waiting: Array<{ resolve: (v: Result) => void; reject: (e: unknown) => void }> = [];
  let done = false;
  let failure: { error: unknown } | null = null;
  const end: Result = { value: undefined, done: true };

  const onEvent = (...args: unknown[]): void => {
    const next = waiting.shift();
    if (next) next.resolve({ value: args, done: false }); else queue.push(args);
  };
  const finish = (): void => {
    if (done) return;
    done = true;
    cleanup();
    for (const next of waiting.splice(0)) next.resolve(end);
  };
  const onError = (error: unknown): void => {
    const next = waiting.shift();
    if (next) next.reject(error); else failure = { error };
    finish();
  };
  const onAbort = (): void => onError(abortError(signal as AbortSignal));
  const closeOn = options?.close ?? [];
  let cleanup = (): void => {};
  if (emitter instanceof EventEmitter) {
    emitter.on(event, onEvent);
    if (event !== 'error') emitter.on('error', onError);
    for (const name of closeOn) emitter.on(name, finish);
    cleanup = () => {
      emitter.removeListener(event, onEvent);
      emitter.removeListener('error', onError);
      for (const name of closeOn) emitter.removeListener(name, finish);
      signal?.removeEventListener('abort', onAbort);
    };
  } else {
    const target = emitter as EventTarget;
    target.addEventListener(event as string, onEvent);
    cleanup = () => {
      target.removeEventListener(event as string, onEvent);
      signal?.removeEventListener('abort', onAbort);
    };
  }
  signal?.addEventListener('abort', onAbort, { once: true });

  const iterator: AsyncIterableIterator<unknown[]> = {
    next() {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false as const });
      if (failure) { const { error } = failure; failure = null; return Promise.reject(error); }
      if (done) return Promise.resolve(end);
      return new Promise<Result>((resolve, reject) => { waiting.push({ resolve, reject }); });
    },
    return() { finish(); return Promise.resolve(end); },
    throw(error: unknown) { onError(error); return Promise.resolve(end); },
    [Symbol.asyncIterator]() { return iterator; },
  };
  return iterator;
}

/** Add a listener for abort signals. */
export function addAbortListener(signal: AbortSignal, listener: () => void): { dispose: () => void } {
  if (signal.aborted) queueMicrotask(() => listener());
  else signal.addEventListener('abort', listener, { once: true });
  const dispose = (): void => signal.removeEventListener('abort', listener);
  const disposable = { dispose };
  const key = (Symbol as unknown as { dispose?: symbol }).dispose;
  if (key) Object.defineProperty(disposable, key, { value: dispose });
  return disposable;
}

/** Set max listeners on one or more emitters/event targets. */
export function setMaxListeners(n: number, ...emitters: unknown[]): void {
  for (const e of emitters) {
    if (e && typeof (e as EventEmitter).setMaxListeners === 'function') {
      (e as EventEmitter).setMaxListeners(n);
    }
    // Silently ignore non-EventEmitter objects (e.g. WritableStream, AbortSignal)
  }
}

/** events.errorMonitor — listeners on it see 'error' events without handling them. */
export const errorMonitor: unique symbol = Symbol('events.errorMonitor');
export const captureRejectionSymbol = Symbol.for('nodejs.rejection');

/** Static events.listenerCount(emitter, eventName) (deprecated alias of the method). */
export function listenerCount(emitter: EventEmitter, event: EventName): number {
  return emitter.listenerCount(event);
}

/** events.getEventListeners — for an EventEmitter or an EventTarget. */
export function getEventListeners(target: unknown, event: EventName): unknown[] {
  if (target !== null && typeof target === 'object' && typeof (target as EventEmitter).listeners === 'function') {
    return (target as EventEmitter).listeners(event);
  }
  // Node reads an EventTarget's listeners from internals the platform does
  // not expose. Recording them would mean patching EventTarget.prototype for
  // the whole realm; answering [] would be a wrong answer. So: refuse.
  if (typeof EventTarget === 'function' && target instanceof EventTarget) {
    throw Object.assign(new Error('events.getEventListeners: listeners of an EventTarget cannot be enumerated in this runtime'), { code: 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' });
  }
  throw Object.assign(new TypeError('The "emitter" argument must be an instance of EventEmitter or EventTarget.'), { code: 'ERR_INVALID_ARG_TYPE' });
}

/** events.getMaxListeners — EventTargets have no per-instance limit, so they report the default. */
export function getMaxListeners(target: unknown): number {
  if (target !== null && typeof target === 'object' && typeof (target as EventEmitter).getMaxListeners === 'function') {
    return (target as EventEmitter).getMaxListeners();
  }
  return (EventEmitter as unknown as { defaultMaxListeners: number }).defaultMaxListeners;
}

Object.assign(EventEmitter, {
  defaultMaxListeners: 10,
  listenerCount,
  errorMonitor,
  captureRejectionSymbol,
  usingDomains: false,
  getEventListeners,
  getMaxListeners,
});

/** `EventEmitter.captureRejections = true` turns it on for every emitter. */
Object.defineProperty(EventEmitter, 'captureRejections', {
  get: () => EventEmitter.prototype[CAPTURE] as boolean,
  set: (value: unknown) => {
    if (typeof value !== 'boolean') throw nodeError(TypeError, 'ERR_INVALID_ARG_TYPE', `The "EventEmitter.captureRejections" property must be of type boolean. Received type ${typeof value}`);
    EventEmitter.prototype[CAPTURE] = value;
  },
  enumerable: true,
  configurable: true,
});

export default EventEmitter;

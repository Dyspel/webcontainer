/** Node.js `events` module polyfill. */
import { currentGuest, runAsGuest, type GuestGlobals } from '../host-realm.js';

type Listener = (...args: unknown[]) => void;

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
  /** @internal */ _events?: Record<string, Listener[]>;
  /** @internal */ _maxListeners?: number;
  /** @internal */ _readableBuffer?: unknown[];
  /** @internal */ _ensureEvents(): Record<string, Listener[]>;
  addListener(event: string, fn: Listener): this;
  on(event: string, fn: Listener): this;
  once(event: string, fn: Listener): this;
  removeListener(event: string, fn: Listener): this;
  off(event: string, fn: Listener): this;
  removeAllListeners(event?: string): this;
  emit(event: string, ...args: unknown[]): boolean;
  read(_size?: number): unknown;
  listenerCount(event: string): number;
  listeners(event: string): Listener[];
  rawListeners(event: string): Listener[];
  eventNames(): string[];
  setMaxListeners(n: number): this;
  getMaxListeners(): number;
  prependListener(event: string, fn: Listener): this;
  prependOnceListener(event: string, fn: Listener): this;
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
export const EventEmitter = function EventEmitter(this: EventEmitter) {
  // No-op: _events is created lazily by _ensureEvents() so this works
  // whether invoked via `new EventEmitter()`, `EventEmitter.call(this)`,
  // or `EventEmitter.apply(this)` (pre-ES6 inheritance idiom).
} as unknown as { new (): EventEmitter; (this: EventEmitter): void; prototype: any };

EventEmitter.prototype._ensureEvents = function (this: EventEmitter): Record<string, Listener[]> {
  if (!this._events) this._events = Object.create(null) as Record<string, Listener[]>;
  return this._events;
};

EventEmitter.prototype.addListener = function (this: EventEmitter, event: string, fn: Listener): EventEmitter {
  return this.on(event, fn);
};

EventEmitter.prototype.on = function (this: EventEmitter, event: string, fn: Listener): EventEmitter {
  const events = this._ensureEvents();
  // Emit 'newListener' BEFORE adding, so a listener for 'newListener'
  // is not invoked for its own registration (matches Node semantics).
  if (event !== 'newListener' && events['newListener']?.length) {
    for (const h of [...events['newListener']]) h.call(this, event, (fn as Listener & { listener?: Listener }).listener ?? fn);
  }
  if (!events[event]) events[event] = [];
  remember(fn);
  events[event].push(fn);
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

EventEmitter.prototype.once = function (this: EventEmitter, event: string, fn: Listener): EventEmitter {
  // A plain function, not an arrow: the listener must run with `this` set to
  // the emitter, like every other listener (see emit).
  const wrapper: Listener & { listener?: Listener } = function (this: EventEmitter, ...args: unknown[]) {
    this.removeListener(event, wrapper);
    return fn.apply(this, args);
  };
  // Tag the wrapper with the original fn so removeListener(event, fn)
  // can find and remove it. Real Node does this and many libraries
  // rely on it for cleanup (express body-parser, ws keepalive, etc).
  wrapper.listener = fn;
  return this.on(event, wrapper);
};

EventEmitter.prototype.removeListener = function (this: EventEmitter, event: string, fn: Listener): EventEmitter {
  const list = this._events?.[event];
  if (list && this._events) {
    let idx = list.indexOf(fn);
    if (idx === -1) {
      for (let i = 0; i < list.length; i++) {
        if ((list[i] as Listener & { listener?: Listener }).listener === fn) {
          idx = i;
          break;
        }
      }
    }
    if (idx !== -1) {
      const removed = list[idx];
      this._events[event] = list.filter((_, i) => i !== idx);
      const rmList = this._events['removeListener'];
      if (rmList?.length && event !== 'removeListener') {
        for (const h of [...rmList]) h(event, removed);
      }
    }
  }
  return this;
};

EventEmitter.prototype.off = function (this: EventEmitter, event: string, fn: Listener): EventEmitter {
  return this.removeListener(event, fn);
};

EventEmitter.prototype.removeAllListeners = function (this: EventEmitter, event?: string): EventEmitter {
  if (!this._events) return this;
  const rmList = this._events['removeListener'];
  const emitRemoved = (ev: string, listeners: Listener[]) => {
    if (!rmList?.length || ev === 'removeListener') return;
    for (let i = listeners.length - 1; i >= 0; i--) {
      for (const h of [...rmList]) h(ev, listeners[i]);
    }
  };
  if (event) {
    const list = this._events[event];
    delete this._events[event];
    if (list) emitRemoved(event, list);
  } else {
    const saved = this._events;
    this._events = Object.create(null) as Record<string, Listener[]>;
    for (const ev of Object.keys(saved)) {
      if (ev !== 'removeListener') emitRemoved(ev, saved[ev]);
    }
    const savedRm = saved['removeListener'];
    if (savedRm) emitRemoved('removeListener', savedRm);
  }
  return this;
};

EventEmitter.prototype.emit = function (this: EventEmitter, event: string, ...args: unknown[]): boolean {
  if (event === 'error') {
    // errorMonitor listeners observe an error without counting as handling it.
    const monitors = this._events?.[errorMonitor as unknown as string];
    if (monitors && monitors.length) for (const fn of [...monitors]) call(this, fn, args);
  }
  const list = this._events?.[event];
  if (!list || list.length === 0) {
    if (event === 'error') {
      const err = args[0];
      if (err instanceof Error) throw err;
      const wrapped = new Error(
        `Unhandled 'error' event${err !== undefined ? `: ${String(err)}` : ''}`
      );
      (wrapped as Error & { context?: unknown }).context = err;
      throw wrapped;
    }
    return false;
  }
  // Node calls every listener with `this` set to the emitter. This was a bare
  // `fn(...args)`, so `this` inside a listener was undefined (or the global
  // object for sloppy-mode code) — `stream.on('end', function () { this.x })`
  // and every library written in that style misbehaved.
  for (const fn of [...list]) {
    call(this, fn, args);
  }
  return true;
};

EventEmitter.prototype.read = function (this: EventEmitter, _size?: number): unknown {
  if (this._readableBuffer && this._readableBuffer.length > 0) return this._readableBuffer.shift();
  return null;
};

EventEmitter.prototype.listenerCount = function (this: EventEmitter, event: string): number {
  return (this._events?.[event] ?? []).length;
};

EventEmitter.prototype.listeners = function (this: EventEmitter, event: string): Listener[] {
  return [...(this._events?.[event] ?? [])];
};

EventEmitter.prototype.rawListeners = function (this: EventEmitter, event: string): Listener[] {
  return this.listeners(event);
};

EventEmitter.prototype.eventNames = function (this: EventEmitter): string[] {
  return this._events ? Object.keys(this._events) : [];
};

EventEmitter.prototype.setMaxListeners = function (this: EventEmitter, n: number): EventEmitter {
  this._maxListeners = n;
  return this;
};

EventEmitter.prototype.getMaxListeners = function (this: EventEmitter): number {
  return this._maxListeners ?? (EventEmitter as unknown as { defaultMaxListeners: number }).defaultMaxListeners;
};

EventEmitter.prototype.prependListener = function (this: EventEmitter, event: string, fn: Listener): EventEmitter {
  const events = this._ensureEvents();
  if (event !== 'newListener' && events['newListener']?.length) {
    for (const h of [...events['newListener']]) h.call(this, event, (fn as Listener & { listener?: Listener }).listener ?? fn);
  }
  if (!events[event]) events[event] = [];
  remember(fn);
  events[event].unshift(fn);
  return this;
};

EventEmitter.prototype.prependOnceListener = function (this: EventEmitter, event: string, fn: Listener): EventEmitter {
  const wrapper: Listener & { listener?: Listener } = function (this: EventEmitter, ...args: unknown[]) {
    this.removeListener(event, wrapper);
    return fn.apply(this, args);
  };
  wrapper.listener = fn;
  return this.prependListener(event, wrapper);
};

/** Static `once` — returns a promise that resolves when the emitter emits `event`.
 *  Throws synchronously on bad inputs so callers that catch via try/catch
 *  (notably the host-module class-detection probe in vfs-require's
 *  `isLikelyClass`, which calls functions zero-arg to test them) get a
 *  prompt error instead of an unhandled rejection that fires later. */
export function once(emitter: EventEmitter | EventTarget | null | undefined, event: string, _opts?: { signal?: AbortSignal }): Promise<unknown[]> {
  if (emitter === null || emitter === undefined) {
    throw new TypeError(`events.once: emitter is ${emitter}`);
  }
  if (!(emitter instanceof EventEmitter) && typeof (emitter as EventTarget).addEventListener !== 'function') {
    throw new TypeError('events.once: emitter has neither EventEmitter nor EventTarget shape');
  }
  return new Promise((resolve, reject) => {
    if (emitter instanceof EventEmitter) {
      emitter.once(event, (...args: unknown[]) => resolve(args));
      emitter.once('error', (err: unknown) => reject(err));
      return;
    }
    (emitter as EventTarget).addEventListener(event, (e: Event) => resolve([e]), { once: true });
  });
}

/**
 * Static `on` — returns an async iterator for events.
 * Supports `{ signal }` option for AbortController (used by execa).
 * Auto-terminates on 'error', 'end', or 'close' events (like Node.js).
 */
export function on(
  emitter: EventEmitter,
  event: string,
  options?: { signal?: AbortSignal }
): AsyncIterableIterator<unknown[]> {
  const queue: unknown[][] = [];
  let resolve: ((v: IteratorResult<unknown[]>) => void) | null = null;
  let done = false;
  let error: unknown = null;

  function finish(err?: unknown) {
    if (done) return;
    done = true;
    error = err;
    if (resolve) {
      const r = resolve;
      resolve = null;
      if (err) r({ value: undefined as unknown as unknown[], done: true });
      else r({ value: undefined as unknown as unknown[], done: true });
    }
  }

  emitter.on(event, (...args: unknown[]) => {
    if (done) return;
    if (resolve) { const r = resolve; resolve = null; r({ value: args, done: false }); }
    else queue.push(args);
  });

  // Auto-stop on end/close/error (matches Node.js events.on behavior)
  emitter.on('error', (err: unknown) => finish(err));
  emitter.on('end', () => finish());
  emitter.on('close', () => finish());

  // Abort signal support
  if (options?.signal) {
    if (options.signal.aborted) { done = true; }
    else { options.signal.addEventListener('abort', () => finish(), { once: true }); }
  }

  const iterator: AsyncIterableIterator<unknown[]> = {
    next() {
      if (error) return Promise.reject(error);
      if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false as const });
      if (done) return Promise.resolve({ value: undefined as unknown as unknown[], done: true as const });
      return new Promise<IteratorResult<unknown[]>>((r) => { resolve = r; });
    },
    return() { finish(); return Promise.resolve({ value: undefined as unknown as unknown[], done: true as const }); },
    throw(e: unknown) { finish(e); return Promise.reject(e); },
    [Symbol.asyncIterator]() { return iterator; },
  };
  return iterator;
}

/** Add a listener for abort signals. */
export function addAbortListener(signal: AbortSignal, listener: () => void): { dispose: () => void } {
  signal.addEventListener('abort', listener, { once: true });
  return { dispose: () => signal.removeEventListener('abort', listener) };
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
export function listenerCount(emitter: EventEmitter, event: string): number {
  return emitter.listenerCount(event);
}

/** events.getEventListeners — for an EventEmitter or an EventTarget. */
export function getEventListeners(target: unknown, event: string): unknown[] {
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
  // Promise-returning listeners are not auto-routed to 'error' here; the flag
  // reports that truthfully.
  captureRejections: false,
  usingDomains: false,
  getEventListeners,
  getMaxListeners,
});

export default EventEmitter;

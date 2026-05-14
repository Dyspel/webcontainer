/** Node.js `events` module polyfill. */

type Listener = (...args: unknown[]) => void;

export class EventEmitter {
  /**
   * _events is optional so that objects that mix in `EventEmitter.prototype`
   * without going through the constructor (e.g. express's app function,
   * which does `mixin(app, EventEmitter.prototype)`) still work — every
   * mutator lazily creates the map. Class field initializers only fire
   * for `new EventEmitter()`, not for mixed-in methods, so we must
   * tolerate `this._events === undefined` on the hot path.
   */
  /** @internal */ _events?: Record<string, Listener[]>;
  /** @internal */ _maxListeners?: number;

  /**
   * Internal buffer for bridging 'data' → 'readable'. When a 'readable'
   * listener exists and 'data' is emitted, the chunk is buffered here
   * so that `read()` can return it. This lets Ink's paused-mode stdin
   * reading work with the cc-wasm XTermReadStream.
   */
  /** @internal */ _readableBuffer?: unknown[];

  // Exposed (not private) because tsc with declaration output can't
  // emit a private member on anonymous classes returned from a
  // factory function (http.createServer → Server extends
  // EventEmitter, which is then referenced by the createHttpModule
  // return type — TS4094).
  /** @internal */ _ensureEvents(): Record<string, Listener[]> {
    if (!this._events) this._events = Object.create(null) as Record<string, Listener[]>;
    return this._events;
  }

  addListener(event: string, fn: Listener): this { return this.on(event, fn); }

  on(event: string, fn: Listener): this {
    const events = this._ensureEvents();
    // Emit 'newListener' BEFORE adding, so a listener for 'newListener'
    // is not invoked for its own registration (matches Node semantics).
    if (event !== 'newListener' && events['newListener']?.length) {
      for (const h of [...events['newListener']]) h(event, fn);
    }
    if (!events[event]) events[event] = [];
    events[event].push(fn);
    // Bridge: when a 'readable' listener is added, install a 'data'
    // interceptor that buffers data and re-emits 'readable'. This lets
    // Ink's paused-mode stdin work with cc-wasm's XTermReadStream.
    if (event === 'readable' && !(this as Record<string, unknown>)._readableBridge) {
      (this as Record<string, unknown>)._readableBridge = true;
      const self = this;
      this.on('data', (chunk: unknown) => {
        if (!self._readableBuffer) self._readableBuffer = [];
        self._readableBuffer.push(chunk);
        // Emit 'readable' on next microtask to avoid re-entrant emit
        queueMicrotask(() => {
          const rlist = self._events?.['readable'];
          if (rlist) for (const rfn of [...rlist]) rfn();
        });
      });
    }
    return this;
  }

  once(event: string, fn: Listener): this {
    const wrapper: Listener & { listener?: Listener } = (...args: unknown[]) => {
      this.removeListener(event, wrapper);
      fn(...args);
    };
    // Tag the wrapper with the original fn so removeListener(event, fn)
    // can find and remove it. Real Node does this and many libraries
    // rely on it for cleanup (express body-parser, ws keepalive, etc).
    wrapper.listener = fn;
    return this.on(event, wrapper);
  }

  removeListener(event: string, fn: Listener): this {
    const list = this._events?.[event];
    if (list && this._events) {
      // Match either the direct listener or a once-wrapper whose
      // `.listener` tag points at fn — Node's standard removal lookup.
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
  }

  off(event: string, fn: Listener): this { return this.removeListener(event, fn); }

  removeAllListeners(event?: string): this {
    if (!this._events) return this;
    const rmList = this._events['removeListener'];
    const emitRemoved = (ev: string, listeners: Listener[]) => {
      if (!rmList?.length || ev === 'removeListener') return;
      // Iterate in reverse to match Node's removal-order semantics.
      for (let i = listeners.length - 1; i >= 0; i--) {
        for (const h of [...rmList]) h(ev, listeners[i]);
      }
    };
    if (event) {
      const list = this._events[event];
      delete this._events[event];
      if (list) emitRemoved(event, list);
    } else {
      // Per Node: 'removeListener' is handled last so handlers can still observe prior removals.
      const saved = this._events;
      this._events = Object.create(null) as Record<string, Listener[]>;
      for (const ev of Object.keys(saved)) {
        if (ev !== 'removeListener') emitRemoved(ev, saved[ev]);
      }
      const savedRm = saved['removeListener'];
      if (savedRm) emitRemoved('removeListener', savedRm);
    }
    return this;
  }

  emit(event: string, ...args: unknown[]): boolean {
    const list = this._events?.[event];
    if (!list || list.length === 0) {
      // Match Node's "unhandled 'error'" contract: if nobody is
      // listening for 'error', throw the argument (or a generic
      // wrapper) so the failure isn't swallowed. Without this every
      // stream error that escapes its consumer dies silently, which
      // was masking bugs deep in the HMR pipeline.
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
    for (const fn of [...list]) {
      fn(...args);
    }
    return true;
  }

  /**
   * Read buffered data (for 'readable' consumers like Ink).
   * Returns null when the buffer is empty.
   */
  read(_size?: number): unknown {
    if (this._readableBuffer && this._readableBuffer.length > 0) return this._readableBuffer.shift();
    return null;
  }

  listenerCount(event: string): number {
    return (this._events?.[event] ?? []).length;
  }

  listeners(event: string): Listener[] {
    return [...(this._events?.[event] ?? [])];
  }

  rawListeners(event: string): Listener[] {
    return this.listeners(event);
  }

  eventNames(): string[] {
    return this._events ? Object.keys(this._events) : [];
  }

  setMaxListeners(n: number): this {
    this._maxListeners = n;
    return this;
  }

  getMaxListeners(): number {
    return this._maxListeners ?? 10;
  }

  prependListener(event: string, fn: Listener): this {
    const events = this._ensureEvents();
    if (event !== 'newListener' && events['newListener']?.length) {
      for (const h of [...events['newListener']]) h(event, fn);
    }
    if (!events[event]) events[event] = [];
    events[event].unshift(fn);
    return this;
  }

  prependOnceListener(event: string, fn: Listener): this {
    const wrapper = (...args: unknown[]) => {
      this.removeListener(event, wrapper);
      fn(...args);
    };
    return this.prependListener(event, wrapper);
  }
}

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

export default EventEmitter;

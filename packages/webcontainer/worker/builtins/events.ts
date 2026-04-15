/** Node.js `events` module polyfill. */

type Listener = (...args: unknown[]) => void;

export class EventEmitter {
  /** @internal */ _events: Record<string, Listener[]> = {};
  /** @internal */ _maxListeners = 10;

  /**
   * Internal buffer for bridging 'data' → 'readable'. When a 'readable'
   * listener exists and 'data' is emitted, the chunk is buffered here
   * so that `read()` can return it. This lets Ink's paused-mode stdin
   * reading work with the cc-wasm XTermReadStream.
   */
  /** @internal */ _readableBuffer: unknown[] = [];

  addListener(event: string, fn: Listener): this { return this.on(event, fn); }

  on(event: string, fn: Listener): this {
    if (!this._events[event]) this._events[event] = [];
    this._events[event].push(fn);
    // Bridge: when a 'readable' listener is added, install a 'data'
    // interceptor that buffers data and re-emits 'readable'. This lets
    // Ink's paused-mode stdin work with cc-wasm's XTermReadStream.
    if (event === 'readable' && !(this as Record<string, unknown>)._readableBridge) {
      (this as Record<string, unknown>)._readableBridge = true;
      const self = this;
      this.on('data', (chunk: unknown) => {
        self._readableBuffer.push(chunk);
        // Emit 'readable' on next microtask to avoid re-entrant emit
        queueMicrotask(() => {
          const rlist = self._events['readable'];
          if (rlist) for (const rfn of [...rlist]) rfn();
        });
      });
    }
    return this;
  }

  once(event: string, fn: Listener): this {
    const wrapper = (...args: unknown[]) => {
      this.removeListener(event, wrapper);
      fn(...args);
    };
    return this.on(event, wrapper);
  }

  removeListener(event: string, fn: Listener): this {
    const list = this._events[event];
    if (list) {
      this._events[event] = list.filter((f) => f !== fn);
    }
    return this;
  }

  off(event: string, fn: Listener): this { return this.removeListener(event, fn); }

  removeAllListeners(event?: string): this {
    if (event) {
      delete this._events[event];
    } else {
      this._events = {};
    }
    return this;
  }

  emit(event: string, ...args: unknown[]): boolean {
    const list = this._events[event];
    if (!list || list.length === 0) return false;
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
    if (this._readableBuffer.length > 0) return this._readableBuffer.shift();
    return null;
  }

  listenerCount(event: string): number {
    return (this._events[event] || []).length;
  }

  listeners(event: string): Listener[] {
    return [...(this._events[event] || [])];
  }

  rawListeners(event: string): Listener[] {
    return this.listeners(event);
  }

  eventNames(): string[] {
    return Object.keys(this._events);
  }

  setMaxListeners(n: number): this {
    this._maxListeners = n;
    return this;
  }

  getMaxListeners(): number {
    return this._maxListeners;
  }

  prependListener(event: string, fn: Listener): this {
    if (!this._events[event]) this._events[event] = [];
    this._events[event].unshift(fn);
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

/** Static `once` — returns a promise that resolves when the emitter emits `event`. */
export function once(emitter: EventEmitter | EventTarget, event: string, _opts?: { signal?: AbortSignal }): Promise<unknown[]> {
  return new Promise((resolve, reject) => {
    if (emitter instanceof EventEmitter) {
      emitter.once(event, (...args: unknown[]) => resolve(args));
      emitter.once('error', (err: unknown) => reject(err));
    } else {
      // EventTarget
      (emitter as EventTarget).addEventListener(event, (e: Event) => resolve([e]), { once: true });
    }
  });
}

/** Static `on` — returns an async iterator for events. */
export function on(emitter: EventEmitter, event: string): AsyncIterableIterator<unknown[]> {
  const queue: unknown[][] = [];
  let resolve: ((v: IteratorResult<unknown[]>) => void) | null = null;
  emitter.on(event, (...args: unknown[]) => {
    if (resolve) { const r = resolve; resolve = null; r({ value: args, done: false }); }
    else queue.push(args);
  });
  return {
    next() {
      if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false as const });
      return new Promise<IteratorResult<unknown[]>>(r => { resolve = r; });
    },
    return() { return Promise.resolve({ value: undefined, done: true as const }); },
    throw(e: unknown) { return Promise.reject(e); },
    [Symbol.asyncIterator]() { return this; },
  };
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

/** Node.js `events` module polyfill. */

type Listener = (...args: unknown[]) => void;

export class EventEmitter {
  /** @internal */ _events: Record<string, Listener[]> = {};
  /** @internal */ _maxListeners = 10;

  addListener(event: string, fn: Listener): this { return this.on(event, fn); }

  on(event: string, fn: Listener): this {
    if (!this._events[event]) this._events[event] = [];
    this._events[event].push(fn);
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

/** Set max listeners on one or more emitters. */
export function setMaxListeners(n: number, ...emitters: EventEmitter[]): void {
  for (const e of emitters) e.setMaxListeners(n);
}

export default EventEmitter;

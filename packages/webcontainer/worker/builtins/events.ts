/** Node.js `events` module polyfill. */

type Listener = (...args: unknown[]) => void;

export class EventEmitter {
  private _events: Record<string, Listener[]> = {};
  private _maxListeners = 10;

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

export default EventEmitter;

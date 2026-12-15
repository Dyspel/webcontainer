/**
 * Guest globals in a realm shared with a Node.js host.
 *
 * In a browser every guest process runs in a realm of its own (a worker or
 * the sandbox frame), so the runtime simply installs its `process`, `console`
 * and `Buffer` on `globalThis`. Under `@dyspel/webcontainer/node` the guest
 * runs in the host application's own realm, and doing the same replaced the
 * host's globals for good: after one guest script, the host's
 * `console.log` wrote into the guest's stdout and `globalThis.process` was
 * the guest's.
 *
 * Here, in a Node host, those three globals become dispatchers instead. Code
 * running inside a guest process (tracked with AsyncLocalStorage from the
 * moment the process starts) sees the guest's objects; everything else,
 * including the host, sees the host's originals.
 */

export interface GuestGlobals {
  process: object;
  console: object;
  Buffer: unknown;
}

interface AlsLike<T> {
  run<R>(store: T, fn: () => R): R;
  getStore(): T | undefined;
}

type HostProcess = {
  versions?: { node?: string };
  release?: { name?: string };
  getBuiltinModule?: (id: string) => unknown;
};

// Captured at module load, before any guest exists.
const hostProcess = (globalThis as { process?: HostProcess }).process;
const hostConsole = (globalThis as { console?: object }).console;
const hostBuffer = (globalThis as { Buffer?: unknown }).Buffer;

function createStorage(): AlsLike<GuestGlobals> | null {
  if (typeof hostProcess?.versions?.node !== 'string' || hostProcess.release?.name !== 'node') return null;
  if (typeof hostProcess.getBuiltinModule !== 'function') return null;
  try {
    const hooks = hostProcess.getBuiltinModule('node:async_hooks') as {
      AsyncLocalStorage?: new () => AlsLike<GuestGlobals>;
    };
    return hooks?.AsyncLocalStorage ? new hooks.AsyncLocalStorage() : null;
  } catch {
    return null;
  }
}

const storage = createStorage();
let dispatchersInstalled = false;

/** True when guests share their realm with a Node.js host application. */
export function sharesRealmWithNodeHost(): boolean {
  return storage !== null;
}

/** The guest whose code is running now, if any. */
export function currentGuest(): GuestGlobals | undefined {
  return storage?.getStore();
}

/**
 * Make `guest`'s globals visible to guest code. Without a Node host this
 * assigns them to `globalThis` as before; with one it installs the
 * dispatchers once and leaves the host's globals in place.
 */
export function installGuestGlobals(guest: GuestGlobals): void {
  if (!storage) {
    const g = globalThis as Record<string, unknown>;
    g.process = guest.process;
    g.Buffer = guest.Buffer;
    g.console = guest.console;
    return;
  }
  if (dispatchersInstalled) return;
  dispatchersInstalled = true;
  const g = globalThis as Record<string, unknown>;
  if (hostProcess) g.process = dispatcher(Object.create(null), () => storage.getStore()?.process ?? hostProcess);
  if (hostConsole) g.console = dispatcher(Object.create(null), () => storage.getStore()?.console ?? hostConsole);
  if (typeof hostBuffer === 'function') {
    // A bound function is constructible and has no own `prototype`, so the
    // proxy invariants never pin a property to the host's Buffer.
    const target = function () { /* never called */ }.bind(null);
    g.Buffer = dispatcher(target, () => (storage.getStore()?.Buffer as object | undefined) ?? (hostBuffer as object));
  }
}

/** Run `fn` as code of `guest`: async work it starts stays attributed to it. */
export function runAsGuest<R>(guest: GuestGlobals, fn: () => R): R {
  return storage ? storage.run(guest, fn) : fn();
}

/**
 * Bind `fn` to the guest running now, for callbacks the host invokes later
 * (an HTTP request reaching a guest server). Without a guest, `fn` as is.
 */
export function bindToCurrentGuest<F extends (...args: never[]) => unknown>(fn: F): F {
  const guest = storage?.getStore();
  if (!guest || !storage) return fn;
  const s = storage;
  return function (this: unknown, ...args: never[]) {
    return s.run(guest, () => fn.apply(this, args));
  } as F;
}

function dispatcher<T extends object>(target: T, current: () => object): T {
  const proxy: T = new Proxy(target, {
    get: (_t, key) => {
      const obj = current();
      const value = Reflect.get(obj, key, obj);
      // console methods are called detached (`const { log } = console`).
      return typeof value === 'function' && obj === hostConsole ? value.bind(obj) : value;
    },
    set: (_t, key, value) => { const obj = current(); return Reflect.set(obj, key, value, obj); },
    has: (_t, key) => Reflect.has(current(), key),
    deleteProperty: (_t, key) => Reflect.deleteProperty(current(), key),
    ownKeys: () => Reflect.ownKeys(current()),
    getOwnPropertyDescriptor: (_t, key) => {
      const d = Reflect.getOwnPropertyDescriptor(current(), key);
      // Reported configurable: the target never holds the property.
      return d ? { ...d, configurable: true } : undefined;
    },
    defineProperty: (_t, key, d) => Reflect.defineProperty(current(), key, d),
    getPrototypeOf: () => Reflect.getPrototypeOf(current()),
    apply: (_t, thisArg, args) => Reflect.apply(current() as (...a: unknown[]) => unknown, thisArg, args),
    construct: (_t, args, newTarget) => {
      const ctor = current() as new (...a: unknown[]) => object;
      return Reflect.construct(ctor, args, newTarget === proxy ? ctor : newTarget);
    },
  });
  return proxy;
}

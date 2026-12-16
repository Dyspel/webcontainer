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
  /** Other globals this guest added or replaced (Node host only). */
  extras?: Map<PropertyKey, unknown>;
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

// ---------------------------------------------------------------------------
// Every other global a guest adds or replaces.
//
// The runtime installs browser-ish shims (`window`, `document`, `location`,
// `HTMLElement`, `XMLHttpRequest`…), a global `require` and framework
// build-time defines, and guest code adds its own. In a realm shared with a
// Node host those used to stay on the host's `globalThis` for good: after one
// guest script `typeof document` was 'object' in the host, so the next
// `WebContainer.boot()` took the browser path. Each such key becomes an
// accessor: guest code sees its own guest's value, the host sees what it had
// before (or nothing).
// ---------------------------------------------------------------------------

/** Keys never adopted: the dispatchers above, aliases of globalThis, and the
 *  runtime's own plumbing, which host-side code also reads. */
const NEVER_ADOPT = new Set<PropertyKey>(['process', 'console', 'Buffer', 'global', 'globalThis']);
function isPlumbing(key: PropertyKey): boolean {
  return typeof key === 'string' && (key.startsWith('__wc') || key.startsWith('__webcontainer'));
}

interface Shadow { hostDefined: boolean; hostValue: unknown; get: () => unknown; set: (v: unknown) => void }
const shadows = new Map<PropertyKey, Shadow>();

export interface GlobalCapture {
  before: Map<PropertyKey, PropertyDescriptor>;
  pending: Map<PropertyKey, unknown>;
}
let activeCapture: GlobalCapture | null = null;

function valueOf(d: PropertyDescriptor): unknown {
  if ('value' in d) return d.value;
  try { return d.get ? d.get.call(globalThis) : undefined; } catch { return undefined; }
}

/**
 * Start recording the globals a guest is about to install (NodeRuntime's
 * constructor runs outside the guest's async context). Null in browsers.
 */
export function beginGlobalCapture(activate = true): GlobalCapture | null {
  if (!storage) return null;
  const before = new Map<PropertyKey, PropertyDescriptor>();
  for (const key of Reflect.ownKeys(globalThis)) {
    const d = Reflect.getOwnPropertyDescriptor(globalThis, key);
    if (d) before.set(key, d);
  }
  const capture = { before, pending: new Map<PropertyKey, unknown>() };
  if (activate) activeCapture = capture;
  return capture;
}

/**
 * Move every global added or replaced since `capture` (or, with no capture,
 * since the guest's globals were last adopted) behind a per-guest accessor.
 */
export function adoptGuestGlobals(guest: GuestGlobals, capture: GlobalCapture | null): void {
  if (!storage) return;
  if (capture && activeCapture === capture) activeCapture = null;
  const extras = (guest.extras ??= new Map());
  if (capture) for (const [k, v] of capture.pending) extras.set(k, v);
  for (const key of Reflect.ownKeys(globalThis)) {
    if (NEVER_ADOPT.has(key) || isPlumbing(key)) continue;
    const now = Reflect.getOwnPropertyDescriptor(globalThis, key);
    if (!now) continue;
    const shadow = shadows.get(key);
    if (shadow) {
      // Still our accessor: nothing new. Replaced by a data property (a guest
      // used defineProperty): that value is this guest's.
      if (now.get === shadow.get) continue;
      if (!now.configurable) continue;
      extras.set(key, valueOf(now));
      Object.defineProperty(globalThis, key, { get: shadow.get, set: shadow.set, configurable: true, enumerable: false });
      continue;
    }
    const was = capture?.before.get(key);
    if (capture && was && ('value' in was ? 'value' in now && Object.is(was.value, now.value) : was.get === now.get)) continue;
    if (!capture) continue; // without a baseline we cannot tell host keys from guest keys
    if (!now.configurable) continue;
    extras.set(key, valueOf(now));
    installShadow(key, was);
  }
}

function installShadow(key: PropertyKey, hostDesc: PropertyDescriptor | undefined): void {
  const s = storage!;
  const shadow: Shadow = {
    hostDefined: hostDesc !== undefined,
    hostValue: hostDesc ? valueOf(hostDesc) : undefined,
    get: () => {
      const g = s.getStore();
      if (g?.extras?.has(key)) return g.extras.get(key);
      if (!g && activeCapture?.pending.has(key)) return activeCapture.pending.get(key);
      return shadow.hostValue;
    },
    set: (v: unknown) => {
      const g = s.getStore();
      if (g) (g.extras ??= new Map()).set(key, v);
      else if (activeCapture) activeCapture.pending.set(key, v);
      else { shadow.hostValue = v; shadow.hostDefined = true; }
    },
  };
  shadows.set(key, shadow);
  Object.defineProperty(globalThis, key, { get: shadow.get, set: shadow.set, configurable: true, enumerable: false });
}

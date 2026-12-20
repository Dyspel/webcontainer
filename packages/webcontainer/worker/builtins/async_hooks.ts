/**
 * `node:async_hooks` polyfill — focused on AsyncLocalStorage.
 *
 * AsyncLocalStorage in Node tracks a "current" store across async
 * boundaries via libuv's async_hooks bindings. We don't have those.
 * Closes stackblitz/webcontainer-core#196 (`cls-hooked and
 * AsyncLocalStorage not working`) by implementing the contract two
 * ways:
 *
 *   1. **Synchronous run()** — the call's return value sees the store
 *      via getStore(); after fn() returns synchronously the store is
 *      restored (always worked).
 *   2. **Promise continuations** — when fn returns a thenable, every
 *      `.then` continuation chained off it sees the store. Achieved
 *      by patching `Promise.prototype.then` ONCE per realm to
 *      capture the active store-stack at registration time and
 *      restore it during callback execution.
 *
 *   3. **Native awaits** — once an AsyncLocalStorage exists, modules are
 *      loaded with every `await` instrumented to snapshot the stores before
 *      it and restore them after (esm-ast-transform.ts
 *      instrumentAwaitsForAls), and so is the code a direct `eval` runs from
 *      a string literal (webpack's eval devtools). Modules loaded before the
 *      first instance are not instrumented.
 *   4. **Timers, process.nextTick, queueMicrotask and stream ticks** —
 *      callbacks are bound to the stores current when they were scheduled
 *      (bindToAsyncContext). A MessagePort's listeners run in the stores
 *      current when its channel was created, as in Node.
 *
 * Limitations vs real Node:
 *   - `for await` iterations and generator resumptions are not tracked.
 *   - The patch is realm-wide: every Promise.then in the host realm
 *     pays a tiny capture-and-restore cost. Idempotent so multiple
 *     NodeRuntime constructions don't stack patches.
 */

interface ALS {
  getStore(): unknown;
  run<T>(store: unknown, fn: (...args: unknown[]) => T, ...args: unknown[]): T;
  enterWith(store: unknown): void;
  disable(): void;
  exit<T>(fn: (...args: unknown[]) => T, ...args: unknown[]): T;
}

/**
 * Per-instance store stack. Push on run() entry, pop on exit. Async
 * continuations capture the current top via the patched then.
 */
const STACKS = new WeakMap<object, unknown[]>();

function topStore(stack: unknown[] | undefined): unknown {
  if (!stack || stack.length === 0) return undefined;
  return stack[stack.length - 1];
}

class AsyncLocalStorage implements ALS {
  constructor() {
    STACKS.set(this, []);
  }

  getStore(): unknown {
    return topStore(STACKS.get(this));
  }

  /**
   * Node's own shape (lib/internal/async_local_storage/async_context_frame.js):
   * read the prior store with `this.getStore()`, switch with
   * `this.enterWith()`, switch back the same way. Going through the instance's
   * methods is the point — a subclass that overrides them (dd-trace wraps each
   * store in a handle inside enterWith and unwraps it in getStore) must see
   * run() use its versions. Pushing the raw store here bypassed the override,
   * and getStore() inside the callback then looked up a handle that was never
   * made.
   */
  run<T>(store: unknown, fn: (...args: unknown[]) => T, ...args: unknown[]): T {
    const prior = this.getStore();
    if (Object.is(prior, store)) return fn(...args);
    this.enterWith(store);
    try {
      return fn(...args);
    } finally {
      this.enterWith(prior);
    }
  }

  /** Replace the current store. (One slot per instance; run() restores by entering the prior value.) */
  enterWith(store: unknown): void {
    STACKS.set(this, [store]);
  }

  exit<T>(fn: (...args: unknown[]) => T, ...args: unknown[]): T {
    return this.run(undefined, fn, ...args);
  }

  disable(): void {
    STACKS.set(this, []);
  }

  /** `fn`, bound to the stores current now (Node 19.8 / 18.16). */
  static bind<F extends (...a: unknown[]) => unknown>(fn: F): F {
    return captureAndBind(fn);
  }

  /**
   * A function that runs any `fn(...args)` with the stores current now.
   * Next 15 calls it for every request (maybeGlobalAsyncLocalStorage.snapshot),
   * and a page failed with "snapshot is not a function" without it.
   */
  static snapshot(): <R>(fn: (...a: unknown[]) => R, ...args: unknown[]) => R {
    return captureAndBind((...a: unknown[]) => (a[0] as (...b: unknown[]) => unknown)(...a.slice(1))) as never;
  }
}

class AsyncResource {
  constructor(_type?: string, _opts?: unknown) {}
  runInAsyncScope<T>(fn: (...a: unknown[]) => T, thisArg?: unknown, ...args: unknown[]): T {
    return fn.apply(thisArg, args);
  }
  emitDestroy(): void {}
  bind<F extends (...a: unknown[]) => unknown>(fn: F): F {
    // Capture per-instance stacks at bind time so each instance's
    // current store is restored when the callback runs.
    return captureAndBind(fn);
  }
  static bind<F extends (...a: unknown[]) => unknown>(fn: F): F {
    return captureAndBind(fn);
  }
}

/**
 * Snapshot every active AsyncLocalStorage's top-of-stack and rebind
 * fn so it runs with those snapshots restored. Used by the patched
 * Promise.then below — and is also what `AsyncResource.bind` /
 * `als.bind` return.
 */
function captureAndBind<F extends (...a: unknown[]) => unknown>(fn: F): F {
  // We capture ALL stacks reachable through STACKS — the WeakMap
  // doesn't enumerate, so callers should also use bind explicitly
  // for non-promise async APIs (timers).
  // Every instance, empty ones included: a callback registered outside any
  // run() must not inherit whatever store happens to be current when it
  // fires. (enterWith/disable replace the stack array, never mutate it, so
  // holding the reference is a snapshot.)
  const captured: Array<[object, unknown[]]> = [];
  for (const als of activeAlsList) captured.push([als, STACKS.get(als) ?? []]);
  return (function (this: unknown, ...args: unknown[]) {
    const saved: Array<[object, unknown[]]> = [];
    for (const [als, snap] of captured) {
      saved.push([als, [...(STACKS.get(als) ?? [])]]);
      STACKS.set(als, [...snap]);
    }
    try {
      return fn.apply(this, args);
    } catch (err) {
      // process.exit() unwinds guest code by throwing ProcessExitError. When
      // it fires inside an async continuation (a bound promise/timer
      // callback) there is no guest frame left to catch it, so it escapes
      // into the HOST — surfacing as an unhandled rejection on the page and
      // derailing whatever the embedder was doing. The runtime has already
      // been told to exit (process.exit calls onExit -> forceExit BEFORE
      // throwing), so the throw has done its job and must stop here.
      //
      // Real case: `next build` completes with exit 0, then next's CLI calls
      // process.exit(0) from an async_hooks-bound callback; the escaping
      // error broke the host page even though the build had succeeded.
      //
      // Matched by name, not instanceof, to avoid a builtin<->runtime import
      // cycle; ProcessExitDuringRequireError is deliberately NOT swallowed —
      // evalModule handles that one.
      if ((err as { name?: string } | null)?.name === 'ProcessExitError') return undefined as never;
      throw err;
    } finally {
      for (const [als, prev] of saved) STACKS.set(als, prev);
    }
  }) as F;
}

/**
 * Active-instance registry. Populated by AsyncLocalStorage's
 * constructor so `captureAndBind` knows which stacks to snapshot.
 * WeakRefs would be ideal but most runtimes we target have them; the
 * Set is OK because instances are typically long-lived.
 */
const activeAlsList = new Set<AsyncLocalStorage>();
/**
 * The exported class: AsyncLocalStorage that registers each instance. It is a
 * real subclass, so `class X extends AsyncLocalStorage` gets an X.
 *
 * It used to be a plain function that did `return new AsyncLocalStorage()`.
 * A constructor that returns some other object discards the instance under
 * construction: `new X()` came back as a bare AsyncLocalStorage, without X's
 * methods and not `instanceof X`, and `super.getStore()` inside X resolved
 * against that function's empty prototype. dd-trace's storage class died on
 * its first own method ("legacyStorage.getHandle is not a function").
 */
class TrackedAsyncLocalStorage extends AsyncLocalStorage {
  constructor() {
    super();
    activeAlsList.add(this);
    // From now on modules are loaded with their awaits instrumented
    // (module-source-prep.ts → instrumentAwaitsForAls).
    (globalThis as { __wcAlsInUse?: boolean }).__wcAlsInUse = true;
  }
}

/**
 * `fn` bound to the stores current now, for callbacks a host API fires later
 * (timers, process.nextTick). Identity while no AsyncLocalStorage exists.
 */
export function bindToAsyncContext<F extends (...a: never[]) => unknown>(fn: F): F {
  if (activeAlsList.size === 0 || typeof fn !== 'function') return fn;
  return captureAndBind(fn as unknown as (...a: unknown[]) => unknown) as unknown as F;
}

/**
 * A runner for callbacks that belong to the context current now, chosen
 * later (a MessagePort's listeners run in the context its channel was
 * created in, as in Node). Null while no AsyncLocalStorage exists.
 */
export function asyncContextRunner(): ((fn: Function, self: unknown, args: unknown[]) => unknown) | null {
  if (activeAlsList.size === 0) return null;
  return captureAndBind(((fn: Function, self: unknown, args: unknown[]) => fn.apply(self, args)) as (...a: unknown[]) => unknown) as never;
}

type AlsSnapshot = Array<[object, unknown[]]> | null;

/** Before an await: the stores to put back when it resumes. */
function alsSnapshot(): AlsSnapshot {
  if (activeAlsList.size === 0) return null;
  const snap: Array<[object, unknown[]]> = [];
  for (const als of activeAlsList) snap.push([als, STACKS.get(als) ?? []]);
  return snap;
}

/** After an await resumes: restore `snap`, pass the awaited value through. */
function alsRestore<T>(snap: AlsSnapshot, value: T): T {
  if (snap) for (const [als, stack] of snap) STACKS.set(als, stack);
  return value;
}
// The name guests see (`AsyncLocalStorage.name`, error messages, inspect).
Object.defineProperty(TrackedAsyncLocalStorage, 'name', { value: 'AsyncLocalStorage', configurable: true });

/**
 * Patch Promise.prototype.then ONCE so callbacks see the active
 * AsyncLocalStorage stores at registration time.
 */
function installPromiseHook(): void {
  const proto = Promise.prototype as unknown as {
    then: typeof Promise.prototype.then & { __wcAlsPatched?: boolean };
  };
  if (proto.then.__wcAlsPatched) return;
  const orig = proto.then;
  function patched<TResult1 = unknown, TResult2 = never>(
    this: Promise<unknown>,
    onFulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | undefined | null,
    onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | undefined | null,
  ): Promise<TResult1 | TResult2> {
    const wrappedF = onFulfilled ? captureAndBind(onFulfilled as (...a: unknown[]) => unknown) : onFulfilled;
    const wrappedR = onRejected ? captureAndBind(onRejected as (...a: unknown[]) => unknown) : onRejected;
    return orig.call(this, wrappedF as never, wrappedR as never) as Promise<TResult1 | TResult2>;
  }
  (patched as unknown as { __wcAlsPatched: boolean }).__wcAlsPatched = true;
  proto.then = patched as typeof Promise.prototype.then;
}

export function createAsyncHooksModule() {
  // Install once per realm. Idempotent.
  installPromiseHook();
  // Called by instrumented awaits (esm-ast-transform.ts instrumentAwaitsForAls).
  const g = globalThis as { __wcAlsS?: typeof alsSnapshot; __wcAlsR?: typeof alsRestore };
  g.__wcAlsS ??= alsSnapshot;
  g.__wcAlsR ??= alsRestore;
  return {
    AsyncLocalStorage: TrackedAsyncLocalStorage as typeof AsyncLocalStorage,
    AsyncResource,
    createHook: () => ({ enable() {}, disable() {} }),
    executionAsyncId: () => 1,
    triggerAsyncId: () => 0,
    executionAsyncResource: () => ({}),
  };
}

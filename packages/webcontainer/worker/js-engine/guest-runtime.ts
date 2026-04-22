/**
 * QuickJS-backed guest runtime.
 *
 * Architectural pivot: instead of transforming guest npm code from
 * ESM to CJS then evaluating it in the host's V8 via `new
 * Function()`, we run guest code inside a real JS engine (QuickJS)
 * embedded in the browser. The engine runs guest modules as-native
 * ESM, with Node stdlib surface exposed via explicit host-imports —
 * functions the engine calls back into the host to perform fs reads,
 * http.listen, etc.
 *
 * Why: the prior path accumulated a long tail of semantic
 * incompatibilities because textual CJS rewriting can't faithfully
 * reproduce native ESM (private class fields, live bindings, TLA in
 * arbitrary positions, import.meta edge cases, redeclaration
 * collisions). A real engine runs the code the way the spec says.
 *
 * This is the skeleton. First landing: load QuickJS, evaluate
 * trivial guest code, prove host-imports wire through. Node stdlib
 * polyfills (fs, http, net, etc.) get moved onto the host-import
 * table in follow-up commits.
 */

// Use the singlefile variant — the WASM is embedded as base64 in
// the JS bundle, eliminating the runtime fetch that breaks in
// browser deployments where the WASM URL resolves to the host
// app's SPA fallback (index.html → WASM.instantiate fails with
// "expected magic word 00 61 73 6d"). Also bypasses Vite's
// `file:` dep optimizer, which loves to swallow wasm assets.
import { newQuickJSWASMModuleFromVariant, QuickJSContext, QuickJSRuntime, QuickJSHandle } from 'quickjs-emscripten-core';
import singleFileVariant from '@jitl/quickjs-singlefile-browser-release-sync';

/**
 * Module loader: resolve a specifier (e.g. `./util.js`, `'lodash'`,
 * `'node:fs'`) against the importing module's URL and return the
 * source. Return null to signal "not found" (guest gets a module-
 * resolution error it can catch).
 */
export interface ModuleLoader {
  resolve: (baseName: string | null, name: string) => string;
  load: (fullName: string) => string | null;
}

export interface HostImport {
  /** Called from inside the guest to request a host-side operation. */
  invoke: (args: unknown[]) => unknown;
}

/**
 * A single guest runtime instance. Owns its own QuickJS runtime +
 * context so module-level globals don't leak between guest processes.
 */
export class GuestRuntime {
  private rt: QuickJSRuntime;
  private ctx: QuickJSContext;
  private disposed = false;
  /** Long-lived `globalThis.__host` object. Owned here; disposed
   *  when the runtime disposes. Host-imports set props on it
   *  directly, avoiding the per-call create/dispose churn that
   *  was leaking QuickJS GC objects past teardown. */
  private hostObj: ReturnType<QuickJSContext['newObject']>;
  /** Registered host-function handles, disposed on runtime teardown
   *  so QuickJS's gc_obj_list ends empty. */
  private hostFns: Array<{ dispose(): void }> = [];
  /** Guest-function handles retained across host calls (callbacks
   *  the host received + stored, then invokes later). Disposed
   *  on runtime teardown. */
  private retainedHandles: Array<{ dispose(): void; alive: boolean }> = [];

  private constructor(rt: QuickJSRuntime, ctx: QuickJSContext) {
    this.rt = rt;
    this.ctx = ctx;
    this.hostObj = ctx.newObject();
    // Install globalThis.__host once. global is a borrowed handle;
    // setProp takes its own reference so we don't dispose global.
    ctx.setProp(ctx.global, '__host', this.hostObj);
  }

  static async create(): Promise<GuestRuntime> {
    const QuickJS = await newQuickJSWASMModuleFromVariant(singleFileVariant);
    const rt = QuickJS.newRuntime();
    // Generous memory limit — dev-server bundles can exceed 16 MB
    // resident. Callers can override before first eval if needed.
    rt.setMemoryLimit(64 * 1024 * 1024);
    const ctx = rt.newContext();
    return new GuestRuntime(rt, ctx);
  }

  /**
   * Evaluate guest JS in the global scope. Returns the stringified
   * result. Throws if the guest threw or the engine raised.
   *
   * Results round-trip via JSON, so guest can return numbers,
   * strings, plain objects, arrays. Functions / symbols collapse to
   * their string coercion.
   */
  eval(source: string, filename = '<guest>'): unknown {
    this.ensureAlive();
    // Default (global) mode — source is a sequence of statements,
    // last expression is the return value. Module mode
    // (type:'module') unlocks top-level await + ESM import/export
    // but returns a Promise with no expression value; that mode is
    // exposed via evalModule() below so this method stays
    // expression-shaped.
    const result = this.ctx.evalCode(source, filename);
    if (result.error) {
      const err = this.ctx.dump(result.error);
      result.error.dispose();
      throw new Error(
        typeof err === 'object' && err && 'message' in err
          ? `${(err as { name?: string }).name ?? 'Error'}: ${(err as { message: string }).message}`
          : String(err),
      );
    }
    const value = this.ctx.dump(result.value);
    result.value.dispose();
    return value;
  }

  /**
   * Evaluate guest source in ESM module mode. Supports `import`,
   * `export`, and top-level await in arbitrary positions. Returns a
   * promise resolving to the module's namespace object (whatever the
   * module `export`s).
   *
   * The returned namespace comes through `__wc_capture` — the
   * module is rewritten to call that host function with its
   * export shape. QuickJS's module mode returns a promise
   * from the evaluation itself, which signals completion but
   * doesn't give us the exports object directly.
   */
  async evalModule(source: string, filename = '<guest>'): Promise<Record<string, unknown>> {
    this.ensureAlive();
    // Install a one-shot capture slot before running the module.
    let captured: Record<string, unknown> = {};
    this.setHostImport('__wc_capture', {
      invoke: (args) => {
        captured = (args[0] as Record<string, unknown>) ?? {};
        return undefined;
      },
    });
    // Wrap: collect every top-level name the module exports, then
    // call __wc_capture with a plain object of those values. Because
    // we can't statically see the guest's exports without parsing,
    // trust the caller to use the convention: guest's last
    // statement is `__host.__wc_capture({ ... })`. For the first
    // landing we just run the source as-is in module mode and
    // resolve when the module-eval promise settles — host-side
    // tests explicitly call __host.__wc_capture.
    const result = this.ctx.evalCode(source, filename, { type: 'module' });
    if (result.error) {
      const err = this.ctx.dump(result.error);
      result.error.dispose();
      throw this.errorFromDump(err);
    }
    // Module-mode eval returns a Promise handle. Drain pending
    // jobs (async continuations, microtasks) until the queue is
    // idle — this is what allows TLA to progress past its first
    // await. Then check the Promise state: fulfilled means the
    // module completed cleanly; rejected means guest threw.
    // Drain + wait cycle: microtasks run inside drainPendingJobs;
    // host-scheduled work (setTimeout callbacks) runs when we
    // yield to the host event loop. Loop until the module Promise
    // settles or we've waited `maxMs` total. Matches Node's
    // event loop "run till empty" semantics so guest timers fire
    // before we declare the module hung.
    const maxMs = 30_000;
    const start = Date.now();
    let state = this.ctx.getPromiseState(result.value);
    while (state.type === 'pending' && Date.now() - start < maxMs) {
      await this.drainPendingJobs();
      // Yield to host event loop so setTimeout/setInterval
      // callbacks + I/O can run.
      await new Promise<void>((r) => setTimeout(r, 0));
      state = this.ctx.getPromiseState(result.value);
      if (state.type !== 'pending') break;
      // If there are no pending microtasks AND the Promise is
      // still pending, we're waiting on host work — check again
      // next tick. If nothing ever settles, break out via maxMs.
    }
    // quickjs-emscripten's lifetime model for promise state handles
    // is inconsistent: for small modules state.value is a fresh
    // allocation (disposing it AND the Promise is safe), but for
    // large modules state.value shares lifetime with the Promise
    // handle (disposing both throws QuickJSUseAfterFree). The
    // safest pattern is to dispose handles with `.alive` guards
    // around each dispose call so double-disposal silently no-ops.
    const safeDispose = (h: { dispose(): void; alive: boolean }) => {
      if (h.alive) {
        try { h.dispose(); } catch { /* already dead */ }
      }
    };
    if (state.type === 'rejected') {
      const err = this.ctx.dump(state.error);
      safeDispose(state.error as { dispose(): void; alive: boolean });
      (state as { notifyFailure?: () => void }).notifyFailure?.();
      safeDispose(result.value as { dispose(): void; alive: boolean });
      throw this.errorFromDump(err);
    }
    if (state.type === 'fulfilled') {
      safeDispose(state.value as { dispose(): void; alive: boolean });
      safeDispose(result.value as { dispose(): void; alive: boolean });
      return captured;
    }
    safeDispose(result.value as { dispose(): void; alive: boolean });
    throw new Error('evalModule: module Promise is still pending after drain');
  }

  /**
   * Pump QuickJS's pending job queue. Async functions, Promise
   * continuations, and microtasks all land here; without an
   * explicit drain they never run. We loop because new jobs can
   * be enqueued from job callbacks.
   */
  private async drainPendingJobs(): Promise<void> {
    while (this.rt.hasPendingJob()) {
      const res = this.rt.executePendingJobs(200);
      if (res.error) {
        const err = this.ctx.dump(res.error);
        res.error.dispose();
        throw this.errorFromDump(err);
      }
      // Yield to the host event loop so concurrent host-imports
      // (network fetch, fs read) can resolve before the next tick.
      await Promise.resolve();
    }
  }

  private errorFromDump(err: unknown): Error {
    if (err === null || err === undefined) return new Error('Error: (null)');
    if (typeof err === 'object' && 'message' in err) {
      const name = (err as { name?: string }).name ?? 'Error';
      return new Error(`${name}: ${(err as { message: string }).message}`);
    }
    return new Error(String(err));
  }

  /**
   * Register a host function the guest can invoke by name. Invoked as
   *   globalThis.__host.<name>(...args)
   * The invocation is synchronous — the host function returns a
   * value immediately or throws.
   */
  setHostImport(name: string, imp: HostImport): void {
    this.ensureAlive();
    const fn = this.ctx.newFunction(name, (...argHandles) => {
      // Bridge each arg: primitives get dumped; function handles
      // get wrapped as host-callable trampolines so guest
      // callbacks (e.g. ee.on('tick', (v) => …)) survive the
      // crossing. The trampoline keeps the handle alive and
      // invokes it via ctx.callFunction when the host calls it.
      const args = argHandles.map((h) => this.bridgeArgToHost(h));
      try {
        const result = imp.invoke(args);
        return this.hostValueToGuest(result);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { error: this.ctx.newError(msg) };
      }
    });
    this.ctx.setProp(this.hostObj, name, fn);
    this.hostFns.push(fn);
  }

  /**
   * Convert a guest-value handle to a host JS value. For functions,
   * returns a host-callable that invokes the guest function via
   * ctx.callFunction; the underlying handle is retained until the
   * runtime disposes so callback chains don't use-after-free.
   *
   * Recursive for arrays/objects: guest code regularly passes
   * function callbacks nested inside argument arrays
   * (`ee.on('evt', cb)` compiles to __wcInstanceCall(id, 'on',
   * ['evt', cb]) on the guest proxy). A shallow dump would
   * JSON-strip the function; the deep walker rebuilds the
   * structure with function slots replaced by live trampolines.
   */
  private bridgeArgToHost(handle: QuickJSHandle): unknown {
    const kind = this.ctx.typeof(handle);
    if (kind === 'function') {
      return this.wrapGuestFunctionAsHostCallable(handle);
    }
    if (kind === 'object') {
      // Array or plain object — walk each own key and recurse on
      // the handle returned by getProp (so nested functions
      // survive).
      const dumped = this.ctx.dump(handle);
      if (Array.isArray(dumped)) {
        const len = dumped.length;
        const out: unknown[] = new Array(len);
        for (let i = 0; i < len; i++) {
          const childHandle = this.ctx.getProp(handle, i);
          try {
            out[i] = this.bridgeArgToHost(childHandle);
          } finally {
            childHandle.dispose();
          }
        }
        return out;
      }
      if (dumped && typeof dumped === 'object') {
        // Plain object; walk keys.
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(dumped)) {
          const childHandle = this.ctx.getProp(handle, key);
          try {
            out[key] = this.bridgeArgToHost(childHandle);
          } finally {
            childHandle.dispose();
          }
        }
        return out;
      }
      return dumped;
    }
    return this.ctx.dump(handle);
  }

  private wrapGuestFunctionAsHostCallable(handle: QuickJSHandle): (...args: unknown[]) => unknown {
    const retained = handle.dup();
    this.retainedHandles.push(retained);
    const ctx = this.ctx;
    const rt = this.rt;
    return (...callbackArgs: unknown[]) => {
      if (!retained.alive) return undefined;
      const argHandles = callbackArgs.map((a) => this.hostValueToGuest(a));
      const result = ctx.callFunction(retained, ctx.undefined, ...argHandles);
      for (const h of argHandles) {
        try {
          if (h && typeof h === 'object' && 'dispose' in h && typeof (h as { dispose?: unknown }).dispose === 'function' && (h as { alive?: boolean }).alive) {
            (h as { dispose: () => void }).dispose();
          }
        } catch {}
      }
      if (result.error) {
        const err = ctx.dump(result.error);
        result.error.dispose();
        throw new Error(`guest callback threw: ${typeof err === 'object' && err && 'message' in err ? (err as { message: string }).message : String(err)}`);
      }
      while (rt.hasPendingJob()) {
        const pendingRes = rt.executePendingJobs(100);
        if (pendingRes.error) pendingRes.error.dispose();
      }
      const v = ctx.dump(result.value);
      result.value.dispose();
      return v;
    };
  }

  /**
   * Install a module loader. QuickJS calls into `resolve(base, name)`
   * when the guest does `import 'foo'` or `await import('bar')`, then
   * `load(fullName)` to get the source. The guest sees normal ESM
   * semantics — live bindings, TLA in dependencies, circular import
   * detection — because the engine owns the module graph.
   */
  /** True if the QuickJS runtime has queued jobs (async
   *  continuations, Promise microtasks, etc.) waiting to run. */
  hasPendingJobs(): boolean {
    this.ensureAlive();
    return this.rt.hasPendingJob();
  }

  /** Pump the QuickJS job queue for one cycle. Separate from the
   *  internal drainPendingJobs so callers can interleave with
   *  host-event-loop yields. */
  async drainJobsOnce(): Promise<void> {
    this.ensureAlive();
    if (!this.rt.hasPendingJob()) return;
    const res = this.rt.executePendingJobs(200);
    if (res.error) {
      // Don't throw — floating rejections shouldn't kill the
      // post-module drain. Just log and move on.
      try { res.error.dispose(); } catch {}
    }
    await Promise.resolve();
  }

  setModuleLoader(loader: ModuleLoader): void {
    this.ensureAlive();
    this.rt.setModuleLoader(
      (name: string) => {
        const src = loader.load(name);
        // QuickJS's loader contract: return a string or throw.
        // Our ModuleLoader uses null for "not found"; translate.
        if (src === null) {
          throw new Error(`Module not found: ${name}`);
        }
        return src;
      },
      loader.resolve,
    );
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    // Order matters: host-owned handles first, then the __host
    // object, then context, then runtime. Disposing in this order
    // lets QuickJS's GC tear down cleanly with an empty object
    // list — otherwise the RuntimeError at JS_FreeRuntime fires.
    for (const fn of this.hostFns) {
      try { fn.dispose(); } catch { /* already gone */ }
    }
    this.hostFns = [];
    for (const h of this.retainedHandles) {
      if (h.alive) { try { h.dispose(); } catch { /* already gone */ } }
    }
    this.retainedHandles = [];
    try { this.hostObj.dispose(); } catch { /* already gone */ }
    this.ctx.dispose();
    this.rt.dispose();
  }

  private ensureAlive(): void {
    if (this.disposed) throw new Error('GuestRuntime has been disposed');
  }

  private hostValueToGuest(value: unknown): QuickJSHandle {
    if (value === undefined) return this.ctx.undefined;
    if (value === null) return this.ctx.null;
    if (typeof value === 'number') return this.ctx.newNumber(value);
    if (typeof value === 'string') return this.ctx.newString(value);
    if (typeof value === 'boolean') return value ? this.ctx.true : this.ctx.false;
    // Uint8Array / Buffer: project into the guest as a real
    // Uint8Array (engine side). fs.readFileSync / readFile return
    // these by default; JSON.stringify on a Buffer yields a useless
    // object so round-tripping that way loses content.
    if (value instanceof Uint8Array) {
      return this.hostBytesToGuest(value);
    }
    // Promise: return a guest-side Promise backed by ctx.newPromise
    // that settles when the host Promise does.
    if (value && typeof (value as { then?: unknown }).then === 'function') {
      return this.hostPromiseToGuest(value as Promise<unknown>);
    }
    // Complex types — round-trip via JSON. Loses undefined entries,
    // functions, symbols, class identity. Good enough for Node
    // stdlib returns (paths, plain objects, numbers in arrays).
    const json = this.ctx.newString(JSON.stringify(value));
    const parseFn = this.ctx.getProp(this.ctx.global, 'JSON');
    try {
      const result = this.ctx.callMethod(parseFn, 'parse', [json]);
      if (result.error) {
        result.error.dispose();
        return this.ctx.undefined;
      }
      return result.value;
    } finally {
      json.dispose();
      parseFn.dispose();
    }
  }

  /** Copy a host Uint8Array/Buffer into a fresh guest Uint8Array. */
  private hostBytesToGuest(bytes: Uint8Array): QuickJSHandle {
    // Build the guest Uint8Array via JS: `new Uint8Array([…])`.
    // Faster would be to map the ArrayBuffer, but that requires
    // ctx.newArrayBuffer which isn't universally available across
    // quickjs-emscripten variants. This inline path is correct
    // and sufficient for file I/O sizes we actually hit.
    const arrLiteral = `[${Array.from(bytes).join(',')}]`;
    const result = this.ctx.evalCode(`new Uint8Array(${arrLiteral})`);
    if (result.error) {
      result.error.dispose();
      return this.ctx.undefined;
    }
    return result.value;
  }

  /** Bridge a host Promise to a guest Promise. Settles via the
   *  ctx.newPromise deferred — its resolve/reject are called when
   *  the host Promise settles. We chain the drain here so the
   *  guest's await can resume as soon as settlement crosses. */
  private hostPromiseToGuest(promise: Promise<unknown>): QuickJSHandle {
    const deferred = this.ctx.newPromise();
    promise.then(
      (value) => {
        const handle = this.hostValueToGuest(value);
        deferred.resolve(handle);
        if ('dispose' in handle && typeof (handle as { dispose?: unknown }).dispose === 'function') {
          try { (handle as { dispose: () => void }).dispose(); } catch { /* already gone */ }
        }
        // Drain microtasks so the guest await resumes.
        while (this.rt.hasPendingJob()) {
          const res = this.rt.executePendingJobs(100);
          if (res.error) res.error.dispose();
        }
      },
      (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        const errHandle = this.ctx.newError(msg);
        deferred.reject(errHandle);
        errHandle.dispose();
        while (this.rt.hasPendingJob()) {
          const res = this.rt.executePendingJobs(100);
          if (res.error) res.error.dispose();
        }
      },
    );
    return deferred.handle;
  }
}

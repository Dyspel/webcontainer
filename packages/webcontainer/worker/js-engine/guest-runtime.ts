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

import { getQuickJS, QuickJSContext, QuickJSRuntime } from 'quickjs-emscripten';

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

  private constructor(rt: QuickJSRuntime, ctx: QuickJSContext) {
    this.rt = rt;
    this.ctx = ctx;
  }

  static async create(): Promise<GuestRuntime> {
    const QuickJS = await getQuickJS();
    const rt = QuickJS.newRuntime();
    // 16 MB default — dev-server bundles can exceed this; callers
    // can raise via setMemoryLimit before first eval if needed.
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
    await this.drainPendingJobs();
    const state = this.ctx.getPromiseState(result.value);
    if (state.type === 'rejected') {
      const err = this.ctx.dump(state.error);
      state.error.dispose();
      state.notifyFailure?.();
      result.value.dispose();
      throw this.errorFromDump(err);
    }
    if (state.type === 'fulfilled') {
      state.value.dispose();
    } else {
      // type === 'pending' — only possible if the guest's async
      // chain is waiting on something that never resolves (e.g.
      // a host-import that returns a never-settling Promise).
      // Surface explicitly rather than hanging.
      result.value.dispose();
      throw new Error('evalModule: module Promise is still pending after drain');
    }
    result.value.dispose();
    return captured;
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
    if (typeof err === 'object' && err && 'message' in err) {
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
      const args = argHandles.map((h) => this.ctx.dump(h));
      try {
        const result = imp.invoke(args);
        return this.hostValueToGuest(result);
      } catch (err) {
        // Return shape { error: <handle> } so quickjs-emscripten
        // actually throws on the guest side. Returning a plain
        // error handle is treated as a successful return value.
        const msg = err instanceof Error ? err.message : String(err);
        return { error: this.ctx.newError({ message: msg }) };
      }
    });
    // Expose under globalThis.__host.<name> so guest modules can call
    // `__host.fs.readFile(path)` etc.
    const host = this.getOrCreateHostObject();
    this.ctx.setProp(host, name, fn);
    fn.dispose();
    host.dispose();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.ctx.dispose();
    this.rt.dispose();
  }

  private ensureAlive(): void {
    if (this.disposed) throw new Error('GuestRuntime has been disposed');
  }

  private getOrCreateHostObject() {
    const global = this.ctx.global;
    try {
      const existing = this.ctx.getProp(global, '__host');
      if (this.ctx.typeof(existing) === 'object') {
        global.dispose();
        return existing;
      }
      existing.dispose();
      const created = this.ctx.newObject();
      this.ctx.setProp(global, '__host', created);
      return created;
    } finally {
      // global is a borrowed handle in quickjs-emscripten ≥ 0.26; no
      // explicit dispose needed. The try-finally guard is belt-and-
      // braces in case the API changes.
    }
  }

  private hostValueToGuest(value: unknown) {
    if (value === undefined) return this.ctx.undefined;
    if (value === null) return this.ctx.null;
    if (typeof value === 'number') return this.ctx.newNumber(value);
    if (typeof value === 'string') return this.ctx.newString(value);
    if (typeof value === 'boolean') return value ? this.ctx.true : this.ctx.false;
    // Complex types — round-trip via JSON. Loses undefined entries,
    // functions, symbols, class identity. Good enough for Node
    // stdlib returns (paths, buffers-as-base64, plain objects).
    return this.ctx.evalCode(`(${JSON.stringify(value)})`).value;
  }
}

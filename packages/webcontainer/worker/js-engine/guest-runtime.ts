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
   * Register a host function the guest can invoke by name. Invoked as
   *   globalThis.__host_invoke(name, ...args)
   * from the guest side. The invocation is synchronous — the host
   * function returns a value immediately or throws.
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

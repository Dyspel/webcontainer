/**
 * Node.js `vm` built-in polyfill.
 *
 * Provides the core VM API that some npm packages rely on:
 *   - vm.runInThisContext(code) — eval in the global scope
 *   - vm.createContext(sandbox) — wrap an object as a "context"
 *   - vm.runInContext(code, ctx) — eval with ctx properties in scope
 *   - vm.runInNewContext(code, sandbox) — shorthand
 *   - vm.Script class — pre-compile and run later
 *
 * This is NOT sandboxed — eval runs in the same JS context as the
 * caller. It matches the shapes packages expect but does not provide
 * real isolation. Packages that rely on vm for security (vm2, etc.)
 * will not get true sandboxing.
 */

const CONTEXT_MARKER = Symbol('vm.context');

function isContext(obj: unknown): boolean {
  return (
    obj !== null &&
    typeof obj === 'object' &&
    (obj as Record<symbol, unknown>)[CONTEXT_MARKER] === true
  );
}

function createContext(sandbox?: Record<string, unknown>): Record<string, unknown> {
  const ctx = sandbox ?? {};
  Object.defineProperty(ctx, CONTEXT_MARKER, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return ctx;
}

function runInContext(
  code: string,
  context: Record<string, unknown>,
  _options?: { filename?: string; timeout?: number }
): unknown {
  // Real `with (proxy) { return eval(code) }` where proxy wraps the
  // context such that `has` returns true for every name. This is
  // critical: without the always-true `has` trap, an assignment to
  // a name that doesn't already exist on the sandbox (e.g.
  // `answer = 42`) escapes to the global scope. With it, `with`
  // routes every read/write through the sandbox — matching what
  // V8's vm bindings do for a contextified object.
  //
  // The wrapper is built via the Function constructor so it
  // executes in NON-STRICT mode (`with` is forbidden in strict
  // mode). The destructured-formals approach we used to have here
  // was broken for the canonical use case from
  // stackblitz/webcontainer-core#1484:
  //
  //   const ctx = { x: 1 };
  //   vm.runInNewContext('x = 2', ctx);
  //   ctx.x // expected 2 — got 1, because the wrapper's `x` formal
  //         // shadowed the assignment and ctx.x was never written back.
  // Names that MUST pass through the `with` to the outer scope —
  // we need eval to be the eval intrinsic, not whatever the
  // sandbox might have. Symbol.unscopables on the object is how
  // ECMAScript lets us tell `with` "skip these names".
  const unscopables = { eval: true, __ctx: true, __code: true } as Record<string, true>;
  const proxy: Record<string, unknown> = new Proxy(context, {
    has() { return true; },
    get(target, key) {
      if (key === Symbol.unscopables) return unscopables;
      // Node vm semantics: inside a contextified script, `globalThis`
      // IS the contextified object. Without this, code like Next's
      // client-reference manifests —
      //   globalThis.__RSC_MANIFEST = (globalThis.__RSC_MANIFEST||{});…
      // — registered onto the HOST global; evalManifest() then read an
      // empty context object, loadClientReferenceManifest returned
      // undefined, and every app-router render died with "Cannot read
      // properties of undefined (reading 'clientModules')". Returning
      // the proxy keeps reads falling back to host intrinsics while
      // writes land on the sandbox (default set trap targets it).
      if (key === 'globalThis') return proxy;
      const k = key as string;
      const t = target as Record<string | symbol, unknown>;
      // Sandbox value takes precedence (even when explicitly set to
      // `undefined`, since callers use that pattern to mask host
      // globals from the guest). For names the sandbox doesn't
      // mention, fall back to the host's globalThis so JS intrinsics
      // — Object, Array, Promise, Symbol, JSON, Math, etc. — are
      // available inside the contextified code. Real Node's vm
      // bindings ship a fresh global with all intrinsics; this is
      // the closest we get without a real V8 isolate.
      if (Object.prototype.hasOwnProperty.call(t, key)) return t[k];
      return (globalThis as Record<string, unknown>)[k];
    },
  });
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  const fn = new Function('__ctx', '__code', 'with (__ctx) { return eval(__code); }');
  return fn(proxy, code);
}

function runInThisContext(
  code: string,
  _options?: { filename?: string; timeout?: number }
): unknown {
  // eslint-disable-next-line no-eval
  return (0, eval)(code);
}

function runInNewContext(
  code: string,
  sandbox?: Record<string, unknown>,
  _options?: { filename?: string; timeout?: number }
): unknown {
  const ctx = createContext(sandbox);
  return runInContext(code, ctx);
}

class Script {
  private code: string;
  private filename: string;

  constructor(code: string, options?: { filename?: string }) {
    this.code = code;
    this.filename = options?.filename ?? '<vm>';
  }

  runInThisContext(): unknown {
    return runInThisContext(this.code, { filename: this.filename });
  }

  runInContext(context: Record<string, unknown>): unknown {
    return runInContext(this.code, context, { filename: this.filename });
  }

  runInNewContext(sandbox?: Record<string, unknown>): unknown {
    return runInNewContext(this.code, sandbox, { filename: this.filename });
  }
}

export function createVmModule() {
  return {
    createContext,
    isContext,
    runInThisContext,
    runInContext,
    runInNewContext,
    Script,
  };
}

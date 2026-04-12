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
  // Build a with-like scope by wrapping in a function that destructures
  // the context keys. This approximates `with (context) { eval(code) }`
  // without actually using `with`, which is banned in strict mode.
  const keys = Object.keys(context);
  const values = keys.map((k) => context[k]);
  // eslint-disable-next-line no-eval
  const fn = (0, eval)(
    `(function(${keys.join(',')}) { return eval(${JSON.stringify(code)}); })`
  );
  return fn(...values);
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

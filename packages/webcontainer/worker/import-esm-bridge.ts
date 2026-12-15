/**
 * `globalThis.__wc_importESM` — bridge that AST-rewritten guest code
 * (`import('./foo.js')`) calls instead of the platform's native
 * `import()`.
 *
 * Per dynamic import we:
 *   1. Pin a runtime handle so waitForExit doesn't fire while the
 *      import-then-load chain is in flight (a bin shim that does
 *      `require()` then exits would otherwise drop the runtime
 *      before the imported module's async work registers itself).
 *   2. Choose between native import (http/https URLs, plus one
 *      host-served bundle path kept for an existing consumer)
 *      and our VFS-backed require() (everything else, including
 *      file:// URLs that Vite's config loader synthesizes).
 *   3. On error, attempt builtin fallback; if that fails, dedupe the
 *      diagnostic by `${spec}@${fromDir}` so a missing dep doesn't
 *      spam stderr once per module that imports it.
 *
 * Extracted from NodeRuntime's constructor — the closure capture of
 * `runtime` is the dependency, otherwise this module is pure.
 */

import { evalDiagnosticsEnabled } from './module-eval-diagnostics.js';

export interface ImportEsmDeps {
  /** Resolve a require()-shape specifier through the VFS. */
  require(specifier: string, fromDir: string): unknown;
  /** Track an active import so the runtime stays alive. */
  addHandle(h: object): void;
  removeHandle(h: object): void;
  /** Builtin module table for `node:`-prefixed fallbacks. */
  builtins: Record<string, unknown>;
  /** Default cwd to use when callers didn't pass one. */
  defaultFromDir(): string;
  /**
   * B9: compile any oversized `.wasm` shipped by this package before its
   * module body runs. A dynamic import is the only async window we get
   * ahead of a synchronous `new WebAssembly.Module(bytes)`, and Chromium
   * refuses such a compile above 8MB on a main thread. Optional — when
   * absent, imports behave exactly as before.
   */
  prewarmWasm?(specifier: string, fromDir: string): Promise<void>;
  /**
   * P33b: one-time sweep of napi-rs wasi bindings (`*-wasm32-wasi`) in the
   * cwd's node_modules. MUST run on EVERY dynamic import, not behind
   * WASM_HINT — the import that provides the async window (vite/bin/vite.js
   * importing '../dist/node/cli.js') carries no "wasm" in its specifier, and
   * gating the sweep behind the hint meant it never fired at all. Self-dedupes
   * to one readdir per runtime.
   */
  prewarmWasiBindings?(): Promise<void>;
  /**
   * P30a: attribute this import's promise to the module whose namespace it
   * will resolve with, so a top-level `await import(...)` becomes a visible
   * edge in the loader's wait-graph. Optional — absent, imports behave as
   * before and such awaits are traced `dep=untagged`.
   */
  tagModulePromise?(p: Promise<unknown>, exports: unknown): void;
}

/**
 * Which specifiers are worth a pre-warm probe. Deliberately a cheap name
 * test rather than resolving and scanning every dynamic import: a Vite app
 * issues thousands of them, and a readdir per import would cost far more
 * than it saves. The wasm-bindgen/nodejs-target packages that actually hit
 * the 8MB ceiling all carry `wasm` in the specifier
 * (`@next/swc-wasm-nodejs`, `@rollup/wasm-node`, `esbuild-wasm`). This is a
 * heuristic, and it is stated as one: a package that hides an oversized
 * binary behind a name without `wasm` is not covered.
 */
const WASM_HINT = /wasm/i;

/**
 * Build the importESM function for a runtime. Caller assigns the
 * returned function to `globalThis.__wc_importESM`.
 */

/**
 * Shape a require() result the way native `import()` of a CJS module would:
 * `default` is ALWAYS module.exports, plus the enumerable own properties as
 * named exports (Node uses cjs-module-lexer; enumerable-own is the practical
 * equivalent here).
 *
 * Why (P8a): Vite's SSR module runner externalizes bare CJS deps and loads
 * them via dynamic import, then validates the namespace in
 * analyzeImportedModDifference. cssesc exports a bare function — the bridge
 * used to hand that function back AS the namespace, so `default` was missing
 * and every `import cssesc from 'cssesc'` inside Astro's style pipeline threw
 * "[vite] Named export 'default' not found". Real import() of CJS never
 * behaves that way.
 *
 * ESM-origin modules (our transform marks them __esModule, or a real
 * namespace with Symbol.toStringTag === 'Module') pass through untouched:
 * they already carry their own `default` semantics, and re-wrapping them
 * would double-nest it.
 */
function toImportNamespace(exp: unknown): unknown {
  if (exp === null || (typeof exp !== 'object' && typeof exp !== 'function')) {
    return { default: exp };
  }
  const o = exp as Record<string | symbol, unknown>;
  if (o.__esModule || o[Symbol.toStringTag] === 'Module') return exp;
  if (typeof exp === 'object' && 'default' in o) return exp;
  const ns: Record<string, unknown> = {};
  for (const k of Object.keys(o)) ns[k] = o[k];
  ns.default = exp;
  return ns;
}

export function createImportEsm(deps: ImportEsmDeps): (specifier: string, fromDir?: string) => Promise<unknown> {
  const inner = (specifier: string, fromDir?: string) => {
    /** Set when the PG-3 bare-specifier retry failed, so the error the caller
     *  finally sees can name the real cause instead of the fall-through's. */
    let pg3Error: unknown = null;
    const importHandle = { __kind: 'dynamicImport', spec: specifier };
    deps.addHandle(importHandle);
    const release = () => deps.removeHandle(importHandle);

    // P13c instrument (WC_TRACE_MODULES=1). `[wc-mod] eval` shows which modules
    // were ENTERED; this is the missing half — which imports were REQUESTED,
    // and which of those ever came back. Astro's build stalls after
    // astro/dist/config/index.js with a pending promise and no handle, so an
    // import that is issued and never settles is the shape being looked for,
    // and it is invisible unless both sides are logged.
    const traceImport = (() => {
      const p0 = (globalThis as { process?: { env?: Record<string, string>; stderr?: { write: (s: string) => void } } }).process;
      if (p0?.env?.WC_TRACE_MODULES !== '1') return null;
      // Capture the specifier AS REQUESTED. The file:// branch below
      // reassigns `specifier` to a bare pathname, so the closure logged REQ
      // under one string and ok under another — every REQ/ok pairing analysis
      // on this trace was silently broken (P30a instrument artifact #9).
      const asRequested = specifier;
      return (phase: string) => {
        try { p0.stderr?.write(`[wc-imp] ${phase} ${asRequested}\n`); } catch { /* isolated */ }
      };
    })();
    traceImport?.('REQ ');

    const pipe = <T>(p: Promise<T>): Promise<T> =>
      p.then(
        (v) => { traceImport?.('ok  '); release(); return v; },
        (e) => { traceImport?.('ERR '); release(); throw e; },
      );

    try {
      // HTTP URLs (served by Vite/dev server) should use native import() directly.
      // The third prefix is a host-served bundle path that an existing
      // consumer imports natively; it is kept so that host does not break.
      if (specifier.startsWith('http://') || specifier.startsWith('https://') || specifier.startsWith('/cc-wasm-bundle/')) {
        return pipe(import(/* @vite-ignore */ specifier));
      }
      // file:// URLs — Vite's config loader writes a temp file and does
      // `await import(pathToFileURL(tempFileName).href)`. Strip the
      // prefix and route through the VFS.
      if (specifier.startsWith('file://')) {
        try { specifier = new URL(specifier).pathname; } catch { /* keep original */ }
      }
      const dir = fromDir || deps.defaultFromDir();
      // PG-3 nextjs: Next.js's swc loader does
      //   pathToFileURL("@next/swc-wasm-nodejs").toString()
      // then `await import(url)`. With a relative pkg name (no
      // leading `/`), pathToFileURL produces a `file:///@next/…`
      // URL — pathname is `/@next/swc-wasm-nodejs`, which doesn't
      // exist on the VFS root. Detect this shape (absolute path
      // that looks like a bare package spec — `/<scope>/<pkg>` or
      // `/<pkg>`, no extension, no further path segments past the
      // package name) and re-route as a bare specifier through
      // node_modules resolution.
      if (specifier.startsWith('/@') && !/\.[a-z]+$/i.test(specifier)) {
        const segs = specifier.slice(1).split('/');
        if (segs.length >= 2 && !specifier.includes('/node_modules/')) {
          const bareSpec = segs.slice(0, 2).join('/');
          const subpath = segs.slice(2).join('/');
          const candidate = subpath ? `${bareSpec}/${subpath}` : bareSpec;
          try {
            const exp = deps.require(candidate, dir);
            const asyncResult = (exp as Record<string, unknown> | null)?.__asyncResult;
            if (asyncResult && typeof (asyncResult as Promise<unknown>)?.then === 'function') {
              return pipe((asyncResult as Promise<unknown>).then(() => exp));
            }
            return pipe(Promise.resolve(exp));
          } catch (pgErr) {
            // Do NOT swallow this. The fall-through re-requires the ORIGINAL
            // `/@scope/pkg` specifier, which can only fail as "Cannot find
            // module '/@scope/pkg'" — so whatever really went wrong here is
            // replaced by a resolution error that is always a lie about the
            // cause. A P11a diagnostic chased that lie across two 15-minute
            // runs before this was noticed.
            pg3Error = pgErr;
            const m = (pgErr as { message?: string } | null)?.message ?? String(pgErr);
            const msg = `[wc-render] import-bridge PG3-retry-failed spec='${candidate}' from='${dir}' err=${String(m).slice(0, 300)}`;
            try {
              const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
              if (Array.isArray(log)) log.push(msg);
            } catch { /* isolated */ }
          }
        }
      }
      // All files route through runtime.require() — it runs the AST /
      // regex ESM→CJS pipeline and resolves relative specifiers via
      // the VFS. The old "blob URL for >500KB" shortcut doesn't work
      // in the browser because `blob:` URLs aren't hierarchical, so a
      // module like Vite's config.js that does `import './chunk.js'`
      // fails with "Invalid relative url or base scheme isn't
      // hierarchical". Unifying on require() keeps Node and browser
      // on the same code path.
      //
      // TLA-wrapped modules attach `__asyncResult` (a Promise) to
      // module.exports — the actual body executes inside an async IIFE
      // that returns this promise. require() returns module.exports
      // synchronously, BEFORE the IIFE has finished initializing
      // declarations near the end of the body. Vite's
      // loadConfigFromBundledFile then reads `.default` and sees the
      // hoisted getter return `undefined` (the user's
      // `var vite_config_default = defineConfig({…})` hasn't run yet),
      // bailing with "config must export or return an object". For the
      // dynamic-import path we MUST await the IIFE before resolving so
      // the caller observes a fully-initialized exports object — that
      // matches native ESM `await import()` semantics, where the
      // import promise only resolves after the imported module's
      // top-level evaluation (including TLA) completes.
      const exp = deps.require(specifier, dir);
      const asyncResult = (exp as Record<string, unknown> | null)?.__asyncResult;
      if (asyncResult && typeof (asyncResult as Promise<unknown>)?.then === 'function') {
        const p = pipe((asyncResult as Promise<unknown>).then(() => toImportNamespace(exp)));
        deps.tagModulePromise?.(p, exp);
        return p;
      }
      return pipe(Promise.resolve(toImportNamespace(exp)));
    } catch (err: unknown) {
      // Fallback: try builtins
      const cleanSpec = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
      if (deps.builtins[cleanSpec]) {
        return pipe(Promise.resolve(deps.builtins[cleanSpec]));
      }
      // Log once per spec+dir so we can trace which import failed.
      const key = `${specifier}@${fromDir}`;
      const seen = (globalThis as { __wc_import_fails?: Set<string> }).__wc_import_fails
        ?? ((globalThis as { __wc_import_fails?: Set<string> }).__wc_import_fails = new Set<string>());
      if (!seen.has(key) && evalDiagnosticsEnabled()) {
        seen.add(key);
        const e = err as { message?: string };
        // eslint-disable-next-line no-console
        console.error(`[diag] __wc_importESM failed: ${specifier} from ${fromDir} — ${e?.message ?? err}`);
      }
      // Preserve the ORIGINAL error when it carries one — evalModule
      // attaches __wc_filename and raises real SyntaxError /
      // ReferenceError / etc. Swallowing them as "Cannot find module"
      // masks every CJS wrapper-eval failure behind a bogus
      // missing-file message. Only fall back to "Cannot find module"
      // when the resolver itself said the file wasn't found;
      // propagate everything else.
      const e = err as { message?: string; stack?: string };
      const origMsg = typeof e?.message === 'string' ? e.message : String(err);
      const isMissing = /^Cannot (?:find|read) module|Cannot read '/.test(origMsg);
      if (isMissing) {
        // Keep the message (callers match on it — Next's loader checks for
        // ERR_MODULE_NOT_FOUND-shaped failures) but do NOT discard the
        // original. This branch used to build a bare Error, which erased the
        // resolver's own message and stack; a P11a diagnostic that captured
        // the thrown error got back only this rewritten one and could say
        // nothing about WHY resolution failed.
        const missing = new Error(`Cannot find module '${specifier}'`);
        // Prefer the PG-3 retry's error: the fall-through's "cannot find
        // '/@scope/pkg'" is an artifact of retrying a specifier that never
        // resolves, and is never the real reason.
        (missing as Error & { cause?: unknown }).cause = pg3Error ?? err;
        (missing as Error & { __wc_original?: string }).__wc_original =
          pg3Error
            ? `PG3-retry: ${(pg3Error as { message?: string })?.message ?? String(pg3Error)}`
            : origMsg;
        if (e?.stack) (missing as Error & { __wc_originalStack?: string }).__wc_originalStack = e.stack;
        return pipe(Promise.reject(missing));
      }
      // Surface the real error with the specifier annotated.
      const wrapped = new Error(`${origMsg} (while importing '${specifier}' from '${fromDir}')`);
      (wrapped as Error & { cause?: unknown }).cause = err;
      if (e?.stack) (wrapped as Error & { stack?: string }).stack = e.stack;
      return pipe(Promise.reject(wrapped));
    }
  };

  return (specifier: string, fromDir?: string) => {
    const hinted = (spec2: string, from2?: string) => {
      const dir = from2 || deps.defaultFromDir();
      // Pin the runtime across the pre-warm: without a handle, a bin shim that
      // imports and exits could drop the runtime mid-compile.
      const h = { __kind: 'wasmPrewarm', spec: spec2 };
      deps.addHandle(h);
      const done = () => { deps.removeHandle(h); };
      // A failed pre-warm is never fatal — the sync path then behaves exactly
      // as it did before, including its RangeError if the binary is oversized.
      return deps.prewarmWasm!(spec2, dir).catch(() => undefined).then(
        () => { done(); return inner(spec2, from2); },
        (e) => { done(); throw e; },
      );
    };
    const route = () =>
      (!deps.prewarmWasm || !WASM_HINT.test(specifier)) ? inner(specifier, fromDir) : hinted(specifier, fromDir);
    if (deps.prewarmWasiBindings) {
      // Cheap after the first call; the await is what creates the pre-compile
      // window before any require() chain can reach an oversized binding.
      return deps.prewarmWasiBindings().then(route, route);
    }
    return route();
  };
}

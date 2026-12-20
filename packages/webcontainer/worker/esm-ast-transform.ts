/**
 * AST-based ESM → CJS transform.
 *
 * Uses acorn to parse the source into an ESTree AST, then rewrites the
 * specific nodes that are invalid inside a CommonJS function body:
 *   - ImportDeclaration       → require() + bindings (handles default,
 *                               named, namespace, mixed, side-effect)
 *   - ExportNamedDeclaration  → exports.X = X; (or getter forwarding for
 *                               re-exports)
 *   - ExportDefaultDeclaration → exports.default = …
 *   - ExportAllDeclaration    → Object.keys forwarder from require()
 *   - MetaProperty (import.meta) → object literal with url/env/hot/resolve
 *   - Import (dynamic import() — a CallExpression with callee.type
 *     === 'Import') → globalThis.__wc_importESM or require()
 *
 * Produces a textual CJS source that runs cleanly under `new Function()`
 * / `(0, eval)(src)`. No source-map support (yet); line numbers of
 * untouched code are preserved by applying edits in reverse order so
 * offset math doesn't drift.
 *
 * Designed to replace the regex-based pipelines in esm-transform.ts and
 * esm-bundle-transform.ts. Those scanners can't reliably handle:
 *   - regex char classes containing /
 *   - nested template literals inside ${...}
 *   - identifiers containing $
 *   - import.meta in all of .url / .hot / .env / bare positions
 * All of which appear routinely in modern minified bundles like Vite's
 * dist/node/chunks/*.js.
 */

import * as acorn from 'acorn';
import type { Node } from 'acorn';

type Patch = { start: number; end: number; text: string };

/**
 * Identifiers the CJS wrapper in node-runtime.ts provides as formal
 * parameters. Guest modules that redeclare any of these at module
 * scope (e.g. `const process = require('node:process')`) trigger
 * "Identifier 'X' has already been declared" under `const`. Strip
 * matching top-level VariableDeclarations — the wrapper-provided
 * value is equivalent.
 */
const WRAPPER_PARAM_NAMES = new Set([
  '__dirname',
  '__filename',
  // CJS wrapper provides these as formal parameters — a top-level
  // `const require = createRequire(...)` (used by unctx, vite,
  // unplugin's ESM-to-CJS bridge) collides with the param and throws
  // "Identifier 'require' has already been declared". The column-0
  // regex stripper in node-runtime.ts handles raw text matches; this
  // list is what the AST stripper checks before declarators run.
  'module',
  'require',
  'exports',
  'process',
  'console',
  'global',
  'globalThis',
  'setTimeout',
  'clearTimeout',
  'setInterval',
  'clearInterval',
  'setImmediate',
  'clearImmediate',
]);

/**
 * Check whether a source looks like it uses ESM syntax. Lightweight
 * regex probe — on match we feed the source to the AST transform; on
 * miss we return it unchanged so pure CJS bundles avoid parser cost.
 */

/**
 * An ESM `import`/`export … from` specifier, as the `require()` the transform
 * emits must see it. ESM accepts `file:` URLs (nitro's dev bundle imports
 * `file:///…/node_modules/h3/dist/index.mjs`); CommonJS `require()` does not,
 * so the URL becomes its decoded path here. Plain `require('file:…')` in CJS
 * source is not touched and still fails, as it does in Node.
 */
export function importSpecifierForRequire(value: unknown): unknown {
  if (typeof value !== 'string' || !/^file:/i.test(value)) return value;
  try {
    const u = new URL(value);
    if (u.protocol !== 'file:' || (u.hostname !== '' && u.hostname !== 'localhost')) return value;
    return decodeURIComponent(u.pathname);
  } catch {
    return value;
  }
}

export function looksLikeESMForAst(source: string): boolean {
  return /^(?:[^\n]*?\s)?(?:import|export)\s/m.test(source)
    || /\bimport\.meta\b/.test(source)
    || /\bimport\s*\(/.test(source);
}

/**
 * Detect top-level await via AST walk, tracking function-scope depth.
 * Any `AwaitExpression` whose ancestor chain is free of
 * Function/Method bodies is at module scope. Needed because the
 * simpler column-0 regex misses TLA nested inside `if`/`try`/`{}`
 * blocks (SvelteKit's cli.js, for example).
 */
export function containsTopLevelAwait(source: string): boolean {
  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      allowImportExportEverywhere: true,
    }) as unknown as Node;
  } catch {
    return false;
  }
  const fnTypes = new Set([
    'FunctionDeclaration',
    'FunctionExpression',
    'ArrowFunctionExpression',
    'MethodDefinition',
  ]);
  let depth = 0;
  let found = false;
  walkEnter(ast, {
    enter(n) {
      if (found) return;
      if (fnTypes.has((n as { type?: string }).type ?? '')) depth++;
      else if ((n as { type?: string }).type === 'AwaitExpression' && depth === 0) found = true;
    },
    leave(n) {
      if (fnTypes.has((n as { type?: string }).type ?? '')) depth--;
    },
  });
  return found;
}

/**
 * P30a — rewrite every TOP-LEVEL `await X` to `await __wcTA((X))`.
 *
 * Why: the loader's wait-graph closed the non-cyclic TLA case (P29d restored),
 * but a cycle running through a module's own top-level await stayed invisible —
 * the graph only held edges awaitDeps creates, and measured that way the
 * sveltekit build froze at WAIT=53 / SKIP-CYCLE=0
 * (docs/repros/P29d-loader-graph-blind-spot.md). `__wcTA` reports the awaited
 * value to the loader, which records the missing arc when the value is a
 * promise it can attribute to a module.
 *
 * Only top-level awaits are rewritten (same depth tracking as
 * containsTopLevelAwait); awaits inside functions are the function's business.
 * `__wcTA` is defined by maybeWrapTLA's wrapper — this function must only be
 * called on sources that will be wrapped. Insertion-only patches at distinct
 * positions, so nested top-level awaits (`await f(await g())`) compose.
 * `for await` heads are not AwaitExpressions and are left alone. On any parse
 * failure the source is returned unchanged — instrumentation must never turn
 * a loadable module into a broken one.
 */
export function instrumentTopLevelAwaits(source: string): string {
  let ast;
  try {
    ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: 'module',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      allowImportExportEverywhere: true,
    }) as unknown as Node;
  } catch {
    return source;
  }
  const fnTypes = new Set([
    'FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression', 'MethodDefinition',
  ]);
  const patches: Patch[] = [];
  let depth = 0;
  walkEnter(ast, {
    enter(n) {
      const t = (n as { type?: string }).type ?? '';
      if (fnTypes.has(t)) depth++;
      else if (t === 'AwaitExpression' && depth === 0) {
        const arg = (n as unknown as { argument: Pos }).argument;
        patches.push({ start: arg.start, end: arg.start, text: '__wcTA((' });
        patches.push({ start: arg.end, end: arg.end, text: '))' });
      }
    },
    leave(n) {
      if (fnTypes.has((n as { type?: string }).type ?? '')) depth--;
    },
  });
  if (patches.length === 0) return source;
  return applyPatches(source, patches);
}

/**
 * Rewrite every `await X` to `__wcAlsR(__wcAlsS(), await X)` so an
 * AsyncLocalStorage store survives a native await.
 *
 * The engine resumes an async function without calling any hook user code
 * can see (a native await never calls a patched Promise.prototype.then), so
 * the polyfill in builtins/async_hooks.ts lost the store after the first
 * await. `__wcAlsS()` snapshots the stores before the function suspends;
 * arguments are evaluated left to right, so on resume `__wcAlsR` puts them
 * back and returns the awaited value. A call is a primary expression, so the
 * rewrite is valid wherever the await was. Insertion-only patches compose for
 * nested awaits. `for await` heads are not AwaitExpressions and are left
 * alone. On a parse failure the source is returned unchanged.
 */
/**
 * The string literal a direct `eval("…")` runs, if that is what `call` is:
 * `eval("…")`, or `eval(f("…"))` for webpack's Trusted Types form
 * (`eval(__webpack_require__.ts("…"))`). webpack's eval devtools, which
 * Next.js uses for its dev server's server bundles, put every module's code
 * in such a string, where no await was rewritten: Next lost its request store
 * ("Expected workUnitAsyncStorage to have a store") and every page was a 500.
 * The literal's code is instrumented as code of its own.
 */
function evaluatedLiteral(call: Node): { value: string; start: number; end: number } | null {
  const c = call as unknown as { callee?: { type?: string; name?: string }; arguments?: Array<Node & { type?: string; value?: unknown; arguments?: unknown[] }> };
  if (c.callee?.type !== 'Identifier' || c.callee.name !== 'eval' || c.arguments?.length !== 1) return null;
  let arg = c.arguments[0] as { type?: string; value?: unknown; arguments?: Array<{ type?: string; value?: unknown }> } & Pos;
  if (arg.type === 'CallExpression' && arg.arguments?.length === 1) arg = arg.arguments[0] as typeof arg;
  if (arg.type !== 'Literal' || typeof arg.value !== 'string') return null;
  return { value: arg.value, start: arg.start, end: arg.end };
}

export function instrumentAwaitsForAls(source: string): string {
  let ast: Node | undefined;
  for (const sourceType of ['module', 'script'] as const) {
    try {
      ast = acorn.parse(source, {
        ecmaVersion: 'latest',
        sourceType,
        allowAwaitOutsideFunction: true,
        allowReturnOutsideFunction: true,
        allowImportExportEverywhere: true,
        allowHashBang: true,
      }) as unknown as Node;
      break;
    } catch { /* try the next source type */ }
  }
  if (!ast) return source;
  const patches: Patch[] = [];
  walkEnter(ast, {
    enter(n) {
      const type = (n as { type?: string }).type;
      if (type === 'CallExpression') {
        const code = evaluatedLiteral(n as Node);
        if (code) {
          const inner = /\bawait\b/.test(code.value) ? instrumentAwaitsForAls(code.value) : code.value;
          if (inner !== code.value) patches.push({ start: code.start, end: code.end, text: JSON.stringify(inner) });
        }
        return;
      }
      if (type !== 'AwaitExpression') return;
      const { start, end } = n as unknown as Pos;
      patches.push({ start, end: start, text: '__wcAlsR(__wcAlsS(), ' });
      patches.push({ start: end, end, text: ')' });
    },
    leave() { /* nothing */ },
  });
  if (patches.length === 0) return source;
  return applyPatches(source, patches);
}

/**
 * Transform an ESM source string into a CJS source string via acorn AST
 * rewriting. Throws acorn.SyntaxError on invalid input.
 */
/**
 * Build a sorted array of {start, dir} entries describing which directory
 * each byte range of `source` "belongs to" — used to give dynamic-import
 * calls the importing file's own dirname instead of the bundle wrapper's.
 *
 * Vite's `loadConfigFromBundledFile` runs esbuild with the original module
 * paths visible only via `// wc-vfs:/abs/path/to/file.mjs` comments
 * preceding each chunk's IIFE. Without these per-range hints, a call to
 * `import("../bindings/qwik.wasm.mjs")` inside qwik's bundled optimizer
 * resolves against `.vite-temp/` (the bundle wrapper's __dirname) and
 * crashes with `Cannot find module '../bindings/qwik.wasm.mjs'`. Walking
 * the comments lets us inline the correct `/path/to/qwik/dist` string at
 * the rewritten call site.
 *
 * The map is exported as side-information consumed by the ImportExpression
 * rewrite below — keep it tight (no esbuild-specific assumptions outside
 * the comment regex).
 */
function buildVfsCommentRanges(source: string): Array<{ start: number; dir: string }> {
  const ranges: Array<{ start: number; dir: string }> = [];
  const re = /\/\/\s*wc-vfs:(\/[^\n\r]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    const path = m[1].trim();
    const slash = path.lastIndexOf('/');
    if (slash > 0) {
      ranges.push({ start: m.index, dir: path.slice(0, slash) });
    }
  }
  return ranges;
}

/**
 * Find the directory associated with a given source offset by binary-searching
 * the wc-vfs comment ranges. Returns null if no preceding comment exists
 * (e.g. code at the top of the bundle before the first chunk).
 */
function dirAtOffset(ranges: Array<{ start: number; dir: string }>, offset: number): string | null {
  let lo = 0;
  let hi = ranges.length - 1;
  let best: string | null = null;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].start <= offset) {
      best = ranges[mid].dir;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

// ─────────────────────────────────────────────────────────────────
// Content-keyed transform memo.
//
// Next.js dev evicts require.cache on EVERY webpack assetEmitted (its
// hot-reloader's deleteCache) — so each incremental emit re-requires
// the same multi-megabyte ESM bundles (react-server-dom-webpack et
// al), and each re-require re-ran acorn.parse + the full walk here.
// During an app-router compile that allocation storm put V8 at ~93%
// GC/runtime time (V8 --prof histogram, 2026-07-03) and eventually
// OOM-crashed the tab. The transform is a pure function of source —
// memoize by content hash, bounded by total stored chars (FIFO
// eviction in Map insertion order).
// ─────────────────────────────────────────────────────────────────
const astTransformCache = new Map<string, string>();
let astTransformCacheChars = 0;
const AST_CACHE_MAX_CHARS = 64_000_000;

function astCacheKey(source: string): string {
  let h = 0x811c9dc5 >>> 0;
  for (let i = 0; i < source.length; i++) {
    h ^= source.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return source.length + ':' + h.toString(16);
}

export function transformESMtoCJSViaAst(source: string): string {
  const memoKey = astCacheKey(source);
  const hit = astTransformCache.get(memoKey);
  if (hit !== undefined) return hit;
  const g = globalThis as { __wc_activity_count?: number };
  g.__wc_activity_count = (g.__wc_activity_count ?? 0) + 1;
  const out = transformESMtoCJSViaAstUncached(source);
  astTransformCache.set(memoKey, out);
  astTransformCacheChars += out.length;
  while (astTransformCacheChars > AST_CACHE_MAX_CHARS && astTransformCache.size > 1) {
    const oldest = astTransformCache.keys().next().value as string;
    const evicted = astTransformCache.get(oldest);
    astTransformCache.delete(oldest);
    astTransformCacheChars -= evicted?.length ?? 0;
  }
  return out;
}

function transformESMtoCJSViaAstUncached(source: string): string {
  const ast = acorn.parse(source, {
    ecmaVersion: 'latest',
    sourceType: 'module',
    allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true,
    allowImportExportEverywhere: true,
  }) as unknown as Node;

  // Pre-compute per-byte-range dirnames from esbuild's `// wc-vfs:…`
  // comments. See buildVfsCommentRanges for the qwik wasm-binding bug
  // this defends against.
  const vfsRanges = buildVfsCommentRanges(source);

  const patches: Patch[] = [];
  // Hoisted bindings — Object.defineProperty(exports, …) calls to
  // emit at the VERY TOP of the module, before any imports run.
  // Reason: circular deps. Module A imports B which imports A back
  // while A is still in the middle of loading. A's cached exports
  // object needs its `.X` getters wired up BEFORE the recursive
  // require starts, otherwise B destructures A.X and captures
  // undefined — creating a stale binding even after A finishes.
  // Function declarations are hoisted to the top of their module
  // scope anyway, so the getter will see them immediately; var/let
  // will still return undefined until the relevant line runs, but
  // that matches native ESM live-binding semantics.
  const hoisted: string[] = [];
  /* P29d: the bare `const __wcimp_N = require(...)` for every static import,
   * lifted out of the body so the loader can be asked which are async. */
  const importRequires: string[] = [];

  // Track whether the source has ANY ESM export. If so, the transformed
  // CJS module needs `exports.__esModule = true` so Babel-compiled
  // consumers' _interopRequireDefault(obj) helper passes the module
  // through verbatim instead of double-wrapping it as { default: obj }.
  //
  // Real bug this fixes (mega-matrix cluster, 34 packages):
  //   var dep = require('dep');  // transformed ESM: exports.default=fn, no __esModule
  //   function _interopRequireDefault(e) { return e && e.__esModule ? e : { default: e }; }
  //   var dep__default = _interopRequireDefault(dep);  // wraps as { default: dep }
  //   dep__default.default(...);  // throws - "dep" is an object, not a function
  // Affected: @emotion/css, @leafygreen-ui/* (23 pkgs), @lg-chat/* (5 pkgs),
  // gatsby-core-utils, react-i18next, react-transition-group, @graphql-codegen/*,
  // @graphql-toolkit/*. See tests/babel-interop-double-wrap.test.ts.
  let hadAnyExport = false;

  // Live-binding map for NAMED imports (excludes default/namespace).
  // Keyed by the local binding name in this module. Value is the
  // expression we substitute at each reference site, e.g.
  // `__wcimp_42.locator`. This is what makes `import { locator }
  // from './state.js'` actually see `state.js`'s later reassignment
  // of `locator` inside `set_source()` — destructuring `const
  // { locator } = require(...)` would snapshot the value at import
  // time (undefined, since `export let locator;` has no initializer)
  // and miss every subsequent reassignment. Svelte's compiler
  // depends on this live-binding semantics: state.js's locator is
  // initialized lazily, and element.js's `import { locator }` must
  // see the post-set_source value or it crashes "locator is not a
  // function". rewriteImport() populates this; the scope-aware
  // identifier rewrite at the end of transformESMtoCJSViaAst()
  // consumes it.
  const liveImports = new Map<string, string>();

  // First pre-pass: detect top-level `const|let|var (module|require|exports)
  // = X` declarations. The default strip-and-discard treatment (below) is
  // safe for things like `const __dirname = …` where the user's value
  // duplicates the wrapper param — but for `module/require/exports` the
  // user may be using the name as an ordinary variable that holds a
  // non-CJS-shaped value. Real bug this catches: @nuxt/devtools'
  // shared/devtools chunk does
  //     const module = defineNuxtModule({...});
  //     export { module as m };
  // Stripping the declaration leaves `module` resolving to the wrapper's
  // CJS module object, so the export's getter returns
  // { exports, id, filename, loaded, require } instead of the user's
  // Nuxt module. The fix is to RENAME instead of strip: keep the value,
  // bind it under __wc_redecl_<name>, and rewrite downstream references.
  const RENAMEABLE_PARAMS = new Set(['module', 'require', 'exports']);
  const renamedRedecls = new Set<string>();
  walk(ast, (node, parent) => {
    if (
      node.type === 'VariableDeclaration'
      && parent && (parent as { type?: string }).type === 'Program'
    ) {
      const vd = node as unknown as VariableDeclaration;
      for (const d of vd.declarations ?? []) {
        if (
          d.id && d.id.type === 'Identifier'
          && !!d.id.name && RENAMEABLE_PARAMS.has(d.id.name)
        ) {
          renamedRedecls.add(d.id.name);
        }
      }
    }
  });

  walk(ast, (node, parent) => {
    if (!node || typeof node !== 'object') return;
    switch (node.type) {
      case 'ImportDeclaration':
        patches.push(rewriteImport(node as ImportDeclaration, liveImports, importRequires));
        return;
      case 'VariableDeclaration': {
        // Guest ESM modules often compute __dirname / __filename for
        // themselves via `const __dirname = path.dirname(fileURLToPath
        // (import.meta.url))`. Our CJS wrapper already provides these as
        // parameters, so the redeclaration is a SyntaxError under `const`
        // ("Identifier '__dirname' has already been declared"). Replace
        // the declaration with a dead no-op — the wrapper's values are
        // already correct.
        //
        // Same treatment for `process` / `console` / `global` /
        // `globalThis` — Astro's cli/throw-and-exit.js reaches
        // `import process from 'node:process'` indirectly through one
        // of its transitive deps (probably node-compat glue), and
        // after AST-transformation we'd emit `const process =
        // require('node:process');` which collides with the wrapper's
        // formal parameter named `process`, failing with "Identifier
        // 'process' has already been declared".
        const vd = node as unknown as VariableDeclaration;
        // Only care about top-level program scope.
        if (parent && (parent as { type?: string }).type === 'Program') {
          const declarators = vd.declarations ?? [];
          // Direct identifier form: `const setTimeout = …`
          const directHit = declarators.find(
            (d) =>
              d.id
              && d.id.type === 'Identifier'
              && !!d.id.name
              && WRAPPER_PARAM_NAMES.has(d.id.name)
          );
          if (directHit) {
            // For module/require/exports specifically: the user is
            // binding the name to a non-CJS-shaped value. Rename
            // the declarator id (and downstream refs, see the third
            // walk below) instead of stripping the whole statement.
            const hitId = (directHit as unknown as { id?: { type?: string; name?: string; start?: number; end?: number } }).id;
            if (hitId && hitId.type === 'Identifier' && hitId.name && RENAMEABLE_PARAMS.has(hitId.name) && typeof hitId.start === 'number' && typeof hitId.end === 'number') {
              patches.push({ start: hitId.start, end: hitId.end, text: `__wc_redecl_${hitId.name}` });
              return;
            }
            patches.push({ start: vd.start, end: vd.end, text: '/* wc:redecl stripped */' });
            return;
          }
          // Destructuring form: `const { setTimeout, clearTimeout } = require('node:timers')`.
          // undici's snapshot-recorder hits this. The wrapper params
          // are already bound to the timers module's exports (see
          // node-runtime.ts:1189), so destructuring those same names
          // from a require call is redundant and triggers the same
          // "already been declared" error.
          const destructuringHit = declarators.find((d) => {
            if (!d.id || d.id.type !== 'ObjectPattern') return false;
            const props = (d.id as unknown as { properties?: Array<{ value?: { type?: string; name?: string } }> }).properties ?? [];
            // Strip only when EVERY destructured name maps to a wrapper
            // param — otherwise the un-collided names would be lost.
            if (props.length === 0) return false;
            return props.every((p) => {
              const v = p.value;
              return v && v.type === 'Identifier' && !!v.name && WRAPPER_PARAM_NAMES.has(v.name);
            });
          });
          if (destructuringHit) {
            patches.push({ start: vd.start, end: vd.end, text: '/* wc:redecl-destructure stripped */' });
            return;
          }
        }
        return;
      }
      case 'ExportNamedDeclaration':
        hadAnyExport = true;
        patches.push(...rewriteNamedExport(node as ExportNamedDeclaration, source, hoisted, renamedRedecls, liveImports));
        return;
      case 'ExportDefaultDeclaration':
        hadAnyExport = true;
        patches.push(...rewriteDefaultExport(node as ExportDefaultDeclaration, source));
        return;
      case 'ExportAllDeclaration':
        hadAnyExport = true;
        patches.push(rewriteStarExport(node as ExportAllDeclaration));
        return;
      case 'MetaProperty': {
        // import.meta
        const mp = node as MetaProperty;
        if (mp.meta.name === 'import' && mp.property.name === 'meta') {
          patches.push({
            start: mp.start,
            end: mp.end,
            text: "({ url: (typeof __filename !== 'undefined' ? 'file://' + __filename : ''), env: {}, hot: undefined, resolve: (s) => s })",
          });
        }
        return;
      }
      case 'ImportExpression': {
        // Dynamic `import(x)` — ESTree represents this as ImportExpression
        // (acorn ≥ 8 always emits this node when sourceType:'module').
        //
        // The fromDir we pass MUST be the importing FILE's directory, not
        // the bundle wrapper's `__dirname`. For vite-bundled config files
        // (loadConfigFromBundledFile), esbuild emits the original module
        // path as a `// wc-vfs:/abs/path.mjs` comment before each chunk's
        // IIFE — that's the only reliable scope-independent signal of the
        // importing file's identity. (esbuild renames the per-file
        // `__vite_injected_original_import_meta_url` const with a numeric
        // suffix like `…url4` when chunks collide, so name-based lookup
        // doesn't work either.)
        //
        // Real bug this defends against: qwik's
        // `dist/optimizer.mjs` gets inlined into the .vite-temp bundle
        // and calls `import("../bindings/qwik.wasm.mjs")`. With bare
        // `__dirname` (= the .vite-temp path), the spec resolves to a
        // nonexistent `node_modules/bindings/qwik.wasm.mjs`. Inlining
        // `/home/project/node_modules/@builder.io/qwik/dist` as a
        // string literal at the rewritten call site resolves to the
        // real `bindings/qwik.wasm.mjs`.
        // PG-3 L8ao: do NOT envelope the inner expression with a
        // whole-range patch — that text becomes a frozen source slice
        // and applyPatches drops any inner identifier rewrites that
        // fall inside it (notably the live-import rewrites for renamed
        // named-imports like `pathToFileURL$1`).
        // Captured bug (this session, /tmp/pg-sveltekit-fail.json):
        //   ReferenceError: pathToFileURL$1 is not defined
        //     at loadConfigFromBundledFile (.../vite/.../chunks/dep-Dq2t6Dq0.js:49488:61)
        // Vite's chunk does `import require$$1$1, { pathToFileURL as
        // pathToFileURL$1 } from 'node:url'` (live-import path), then
        // later `await import(pathToFileURL$1(tempFileName).href)`.
        // The named-import rewriter wants to substitute `pathToFileURL$1`
        // with `__wcimp_459.pathToFileURL` — but the import-expression
        // wrapper above swallows the whole `import(<expr>)` and the
        // inner identifier patch is silently dropped.
        // Fix: wrap with an IIFE so the inner expression is referenced
        // ONCE and the source slice for that subtree is preserved in
        // place — live-import patches inside it still apply.
        const ie = node as ImportExpression;
        const fileDir = dirAtOffset(vfsRanges, ie.start);
        const fromDirExpr = fileDir !== null
          ? JSON.stringify(fileDir)
          : '__dirname';
        const arg = `__wcdyn_${ie.start}`;
        // Patch the `import(` prefix (everything up to the inner spec).
        patches.push({
          start: ie.start,
          end: ie.source.start,
          text: `((${arg}) => globalThis.__wc_importESM ? globalThis.__wc_importESM(${arg}, ${fromDirExpr}) : Promise.resolve().then(() => require(${arg})))(`,
        });
        // Patch the trailing `)` of the import call (anything from the
        // end of the spec expression to the end of the ImportExpression
        // node — usually just `)`).
        patches.push({
          start: ie.source.end,
          end: ie.end,
          text: ')',
        });
        return;
      }
      default:
        return;
    }
    // suppress-unused
    void parent;
  });

  // Named-import live-binding pass: rewrite every non-shadowed
  // reference to a live-import local name (`locator`) to a property
  // read on the require()'d module object (`__wcimp_42.locator`).
  // This restores ESM live-binding semantics for named imports —
  // critical for code like svelte's compiler/state.js where
  // `export let locator;` (no initializer) is later assigned inside
  // `set_source()`, and consumers like element.js expect `locator`
  // to reflect that reassignment. The simple `const { locator } =
  // require('./state.js')` form snapshots `undefined` at import
  // time and breaks. See rewriteImport() for the producer.
  //
  // SHADOWING: tracked via a stack of locals sets. Function/method/
  // arrow bodies, BlockStatement (when not the body of a function),
  // ForStatement init, ForIn/Of init, and CatchClause introduce new
  // scopes. var/let/const/function/class declarations register their
  // names in the current scope. References whose name is bound by
  // any enclosing scope (closer than module-level) are left alone.
  if (liveImports.size > 0) {
    rewriteLiveImportReferences(ast, liveImports, patches);
  }

  // Third pass: when a top-level redecl renamed `const module = X` to
  // `const __wc_redecl_module = X`, every subsequent bare-identifier
  // reference to `module` in the same file also needs to point at the
  // renamed binding. Otherwise `export { module as m }` (and any other
  // value-position `module` usage) silently resolves to the wrapper's
  // CJS module parameter.
  if (renamedRedecls.size > 0) {
    /*
     * Scope guard. The rewrite below is a whole-AST walk, so without this it
     * renames every identifier of a renamed name ANYWHERE in the file —
     * including ones bound by an inner scope, which is a different variable.
     *
     * MEASURED 2026-07-31 (docs/repros/P13c-framework-builds.md): this
     * corrupted vite's own dist chunk. `ssrTransformScript` has a local
     * `const exports = []`; its declarator kept the name (the declarator id is
     * skipped below) while its references were rewritten to
     * `__wc_redecl_exports`, so `.push` landed on the unrelated top-level
     * object. Remix's production build died with
     *   TypeError: [commonjs--resolver] __wc_redecl_exports.push is not a function
     *
     * Minimal repro (note the ESM syntax — without it this transform does not
     * run at all, which is why the first version of the locking tests passed
     * vacuously):
     *   var exports = {};
     *   function f() { const exports = []; exports.push(3); return exports; }
     *   export {};
     *
     * Collect the ranges of functions that RE-BIND a renamed name — as a
     * parameter or via any declaration inside them — and skip identifiers
     * falling inside. Shadowing is per-function here rather than per-block:
     * a function that binds the name shadows it throughout, so nothing inside
     * may be rewritten. That over-approximates only for a block-scoped `let`
     * later in a function, where the effect is to leave a name unrenamed —
     * the pre-existing behaviour, and far safer than rewriting to the wrong
     * binding.
     */
    const shadowRanges: Array<{ start: number; end: number }> = [];
    walk(ast, (fnode) => {
      const t = fnode.type;
      if (t !== 'FunctionDeclaration' && t !== 'FunctionExpression' && t !== 'ArrowFunctionExpression') return;
      const fn = fnode as unknown as { start: number; end: number; params?: Array<{ type?: string; name?: string }> };
      let binds = false;
      for (const prm of fn.params ?? []) {
        if (prm && prm.type === 'Identifier' && prm.name && renamedRedecls.has(prm.name)) { binds = true; break; }
      }
      if (!binds) {
        walk(fnode, (inner, innerParent) => {
          if (binds) return;
          if (inner.type !== 'Identifier') return;
          const ip = innerParent as { type?: string; id?: object } | null;
          if (!ip || ip.type !== 'VariableDeclarator' || ip.id !== (inner as unknown as object)) return;
          const nm = (inner as unknown as Identifier).name;
          if (nm && renamedRedecls.has(nm)) binds = true;
        });
      }
      if (binds) shadowRanges.push({ start: fn.start, end: fn.end });
    });
    const isShadowed = (pos: number): boolean =>
      shadowRanges.some((r) => pos >= r.start && pos < r.end);

    walk(ast, (node, parent) => {
      if (node.type !== 'Identifier') return;
      const id = node as unknown as Identifier;
      if (!renamedRedecls.has(id.name)) return;
      // Bound by an inner scope — a different variable entirely.
      if (isShadowed(id.start)) return;
      const p = parent as { type?: string; property?: object; object?: object; computed?: boolean; key?: object; value?: object; shorthand?: boolean; id?: object } | null;
      if (!p) return;
      // Skip the declarator id itself — the VariableDeclaration handler
      // emits the rename patch there.
      if (p.type === 'VariableDeclarator' && p.id === (node as unknown as object)) return;
      // Skip the .X side of `module.X` member access — that's a property
      // name, not a reference to the `module` variable.
      if (p.type === 'MemberExpression' && p.property === (node as unknown as object) && !p.computed) return;
      // Skip the key of `{ module: X }` (key === this, not shorthand).
      if (p.type === 'Property' && p.key === (node as unknown as object) && !p.computed && !p.shorthand) return;
      // Skip function/method parameter declarations.
      if (p.type === 'FunctionDeclaration' || p.type === 'FunctionExpression' || p.type === 'ArrowFunctionExpression') {
        if (p.id === (node as unknown as object)) return;
      }
      patches.push({ start: id.start, end: id.end, text: `__wc_redecl_${id.name}` });
    });
  }

  // Emit `__esModule: true` marker at the top when this module had any
  // ESM exports. Babel-compiled consumers' _interopRequireDefault helper
  // keys on this flag - without it, our transformed module gets wrapped
  // as { default: us }, breaking 34+ Babel-compiled npm packages.
  // Object.defineProperty (non-enumerable) matches what tsc/babel emit;
  // a plain `exports.__esModule = true` would show up under Object.keys
  // and confuse consumers that iterate exports for re-exports.
  if (hadAnyExport) {
    hoisted.unshift('Object.defineProperty(exports, "__esModule", { value: true });');
  }
  const patched = applyPatches(source, patches);
  const hoistedText = hoisted.length > 0 ? hoisted.join(' ') + '\n' : '';

  /*
   * P29d — async-module propagation, decided by the LOADER.
   *
   * A static import compiles to a bare require(), which does not await a
   * TLA-wrapped dependency, so the importer reads its exports as undefined
   * (docs/repros/P27d-tla-static-import.md). P28a tried to decide here and
   * could not: no per-module marker separates a merely-DEFERRED dependency
   * (must wait) from a cycle among already-deferred modules (must not) —
   * both peers have finished their prologues by then.
   *
   * So the transform no longer decides. It hands the required objects to
   * `__wcAwaitDeps`, which owns the module registry and a wait-graph and can
   * answer the cycle question. null means "nothing to wait for" and the body
   * runs inline, so the common case stays synchronous.
   *
   * The hoisted export getters are emitted TWICE: outer copies must exist
   * before any require runs or a circular peer re-entering mid-load sees no
   * properties at all — they are TDZ-safe and return undefined until the inner
   * copies redefine the same configurable properties once the body scope exists.
   *
   * Skipped for sources with top-level await: `await` is illegal inside the
   * non-async __wcbody, and those are already wrapped by maybeWrapTLA.
   */
  if (importRequires.length > 0 && !containsTopLevelAwait(source)) {
    const names = importRequires
      .map((l) => /^const (\S+) =/.exec(l)?.[1])
      .filter((n): n is string => !!n);
    return (
      hoistedText
      + importRequires.join(' ') + '\n'
      + 'const __wcpend = typeof __wcAwaitDeps === "function" ? __wcAwaitDeps('
      + `typeof __filename !== "undefined" ? __filename : "", [${names.join(', ')}]) : null;\n`
      // .then(body, body): a rejected dependency must not leave this module
      // uninitialised forever. Before propagation a failed dep did not stop the
      // importer, and it must not start now.
      + 'if (__wcpend) { module.exports.__asyncResult = __wcpend.then(__wcbody, __wcbody); }'
      + ' else { __wcbody(); }\n'
      + 'function __wcbody() {\n'
      + hoistedText
      + patched
      + '\n}'
    );
  }

  /* Not restructured. The lifted requires must STILL be emitted or their
   * bindings do not exist — dropping them here made every `__wcimp_N.x`
   * reference throw "__wcimp_0 is not defined" (P28a). Emitting them at the top
   * rather than at the import site matches ESM, which hoists imports anyway. */
  const requiresText = importRequires.length > 0 ? importRequires.join(' ') + '\n' : '';
  if (hoistedText || requiresText) return hoistedText + requiresText + patched;
  return patched;
}

// --- AST node shapes we touch (subset of ESTree) ---

interface Pos { start: number; end: number }
interface Identifier extends Pos { type: 'Identifier'; name: string }
interface Literal extends Pos { type: 'Literal'; value: string; raw: string }

interface ImportSpecifier extends Pos {
  type: 'ImportSpecifier';
  imported: Identifier | Literal;
  local: Identifier;
}
interface ImportDefaultSpecifier extends Pos {
  type: 'ImportDefaultSpecifier';
  local: Identifier;
}
interface ImportNamespaceSpecifier extends Pos {
  type: 'ImportNamespaceSpecifier';
  local: Identifier;
}

interface ImportDeclaration extends Pos {
  type: 'ImportDeclaration';
  source: Literal;
  specifiers: (ImportSpecifier | ImportDefaultSpecifier | ImportNamespaceSpecifier)[];
}

interface VariableDeclaration extends Pos {
  type: 'VariableDeclaration';
  kind: 'var' | 'let' | 'const';
  declarations: Array<{ id: { type: string; name?: string } }>;
}

interface ExportSpecifier extends Pos {
  type: 'ExportSpecifier';
  exported: Identifier | Literal;
  local: Identifier | Literal;
}
interface ExportNamedDeclaration extends Pos {
  type: 'ExportNamedDeclaration';
  declaration?: {
    type: string;
    id?: Identifier;
    declarations?: Array<{ id: Identifier; type: string }>;
  };
  specifiers: ExportSpecifier[];
  source?: Literal;
}
interface ExportDefaultDeclaration extends Pos {
  type: 'ExportDefaultDeclaration';
  declaration: { type: string; id?: Identifier };
}
interface ExportAllDeclaration extends Pos {
  type: 'ExportAllDeclaration';
  source: Literal;
  exported?: Identifier | Literal;
}
interface MetaProperty extends Pos {
  type: 'MetaProperty';
  meta: Identifier;
  property: Identifier;
}
interface ImportExpression extends Pos {
  type: 'ImportExpression';
  source: Pos;
}

// --- rewrite helpers ---

function rewriteImport(
  node: ImportDeclaration,
  liveImports?: Map<string, string>,
  /* P29d: when supplied, the bare `const __wcimp_N = require(spec);` is handed
   * BACK to the caller instead of emitted at the import site, so the module can
   * hand every dependency to the loader before running its body. The binding
   * lines (default / namespace) stay at the site — they must be evaluated AFTER
   * an async dependency settles, not before. */
  requireLines?: string[],
): Patch {
  const spec = JSON.stringify(importSpecifierForRequire(node.source.value));
  const tmp = `__wcimp_${node.start}`;

  let defaultBinding: string | null = null;
  let namespaceBinding: string | null = null;
  const namedBindings: Array<{ imported: string; local: string }> = [];

  for (const s of node.specifiers) {
    if (s.type === 'ImportDefaultSpecifier') {
      defaultBinding = s.local.name;
    } else if (s.type === 'ImportNamespaceSpecifier') {
      namespaceBinding = s.local.name;
    } else if (s.type === 'ImportSpecifier') {
      const imp = s.imported.type === 'Identifier' ? s.imported.name : s.imported.value;
      namedBindings.push({ imported: imp, local: s.local.name });
    }
  }

  // Side-effect only. Still bound to a tmp when the caller is collecting: a
  // side-effect import of an async module must be awaited too.
  if (!defaultBinding && !namespaceBinding && namedBindings.length === 0) {
    if (requireLines) {
      requireLines.push(`const ${tmp} = require(${spec});`);
      return { start: node.start, end: node.end, text: '' };
    }
    return { start: node.start, end: node.end, text: `require(${spec});` };
  }

  const lines: string[] = [];
  if (requireLines) requireLines.push(`const ${tmp} = require(${spec});`);
  else lines.push(`const ${tmp} = require(${spec});`);
  if (defaultBinding) {
    // CJS↔ESM default-import interop: prefer `.default` when the module
    // exposes it (either because it's a real ESM module with a default
    // export, or because our builtin shims set `default: Class` alongside
    // named exports — e.g. node:events has `{ EventEmitter, default:
    // EventEmitter, once, on }`). Fall back to the whole module only when
    // no `.default` is present, which matches Node's CJS-loaded-as-ESM
    // semantics. The old __esModule-only check missed our builtin shape
    // and bound `EventEmitter` to the plain object, crashing
    // `class WebSocket extends EventEmitter` at runtime.
    lines.push(`const ${defaultBinding} = ${tmp} != null && ${tmp}.default !== undefined ? ${tmp}.default : ${tmp};`);
  }
  if (namespaceBinding) {
    lines.push(`const ${namespaceBinding} = ${tmp};`);
  }
  if (namedBindings.length > 0) {
    if (liveImports) {
      // Live-binding path: instead of destructuring (which snapshots the
      // value at import time and breaks ESM live-binding semantics — see
      // the locator/svelte/state.js bug), register each local name in
      // the per-module liveImports map. The scope-aware identifier
      // rewriter at the end of transformESMtoCJSViaAst() will replace
      // every non-shadowed reference to `local` with `${tmp}.${imported}`,
      // which re-reads the exporter's current value on every access.
      //
      // SAFETY: Default and namespace bindings are NOT registered here
      // because they are intentionally snapshot-bound (Node's CJS↔ESM
      // interop expects a stable default-binding object). Only the
      // ImportSpecifier kind goes live, which matches Babel's
      // transform-modules-commonjs behavior.
      for (const { imported, local } of namedBindings) {
        liveImports.set(local, `${tmp}.${imported}`);
      }
    } else {
      // Legacy snapshot path retained for tests that call rewriteImport
      // directly without supplying a liveImports map.
      const parts = namedBindings.map(({ imported, local }) =>
        imported === local ? imported : `${imported}: ${local}`
      );
      lines.push(`const { ${parts.join(', ')} } = ${tmp};`);
    }
  }
  return { start: node.start, end: node.end, text: lines.join(' ') };
}

function rewriteNamedExport(
  node: ExportNamedDeclaration,
  source: string,
  hoisted: string[],
  renamedRedecls: Set<string> = new Set(),
  liveImports: Map<string, string> = new Map(),
): Patch[] {
  // Prefer the live-import accessor when an imported name is re-exported
  // (`import { X } from 'a'; export { X };`). The exported getter must
  // re-read from the source module on every access, not snapshot. Fall
  // back to the renamed-redecl form, then to the bare identifier.
  const renameRef = (n: string): string => {
    if (liveImports.has(n)) return liveImports.get(n)!;
    if (renamedRedecls.has(n)) return `__wc_redecl_${n}`;
    return n;
  };
  const hoistBinding = (exported: string, getterExpr: string) => {
    // TDZ-safe getter: wrap in try/catch so that reads BEFORE the
    // local `const`/`let` initializer runs return undefined
    // instead of throwing "Cannot access X before initialization".
    // This matters for circular-dep cases where A's exports
    // getter fires during B's load (from B's re-entrant require
    // into A), before A has finished its top-level init. Function
    // declarations are fine without this — they're hoisted with
    // their definition — but `export const X = …` / `export let X`
    // / Astro-style `const Fragment = …` would TDZ-throw without
    // it. Returning undefined matches native ESM semantics for a
    // not-yet-initialized live binding; consumers reading the
    // value later (after the initializer runs) get the real one.
    hoisted.push(
      `Object.defineProperty(exports, ${JSON.stringify(exported)}, ` +
      `{ get: () => { try { return ${getterExpr}; } catch { return undefined; } }, ` +
      `enumerable: true, configurable: true });`
    );
  };

  // 1. export const/let/var/function/class (with a `declaration` child)
  if (node.declaration) {
    const decl = node.declaration;
    const declStart = (decl as unknown as Pos).start ?? node.start + 7;
    // Only strip the leading `export ` keyword — do NOT patch the
    // whole statement with the declaration's text, because that outer
    // patch would swallow any nested patches (import.meta,
    // dynamic-import, redecl-strip) inside the declaration body.
    // applyPatches skips patches whose start is before `lastEnd`, so
    // an enveloping patch silently erases inner rewrites. Nuxt's
    // `export const definePageMeta = () => { if (import.meta.dev) ...}`
    // is the poster child — we'd drop the MetaProperty rewrite and
    // the CJS wrapper would reject the raw `import.meta`.
    const patches: Patch[] = [{ start: node.start, end: declStart, text: '' }];
    // Track exports whose local binding name collides with a CJS
    // wrapper formal (e.g. `export const setInterval = …` in
    // Nuxt's app/compat/interval.js). Those declarators need the
    // local name renamed so the formal isn't double-declared, with
    // the public export still exposed under the original name via
    // hoistBinding(exportedName, renamedLocal).
    if (decl.type === 'VariableDeclaration' && decl.declarations) {
      for (const d of decl.declarations) {
        if (!d.id) continue;
        /*
         * Destructuring exports: `export const { a, b } = obj` and
         * `export const [x] = arr` are valid ESM and bind EVERY name in the
         * pattern. We skipped them outright, so the module exported nothing and
         * consumers read `undefined`.
         *
         * Measured 2026-08-02: @remix-run/web-stream's lib.node.js is exactly
         *   import streams from "./stream.cjs"
         *   export const { ReadableStream, ... } = streams
         * and @remix-run/web-blob then does `class BlobStream extends
         * ReadableStream`, which threw
         * "Class extends value undefined is not a constructor or null" and
         * killed remix-serve on every built Remix app.
         *
         * Collect the bound names via the same walker the scope tracker uses,
         * so nested/renamed/defaulted/rest patterns all work rather than only
         * the flat shorthand case.
         */
        if (d.id.type !== 'Identifier') {
          // collectPatternNames already handles nested / renamed / defaulted /
          // rest patterns — the same walker the scope tracker uses, so this
          // cannot drift from what the rest of the transform considers bound.
          const bound = new Set<string>();
          collectPatternNames(d.id, bound);
          for (const name of bound) hoistBinding(name, name);
          continue;
        }
        const name = d.id.name;
        if (WRAPPER_PARAM_NAMES.has(name)) {
          const renamed = `__wc_exp_${name}`;
          patches.push({ start: d.id.start, end: d.id.end, text: renamed });
          hoistBinding(name, renamed);
        } else {
          hoistBinding(name, name);
        }
      }
    } else if (decl.id && decl.id.name) {
      const name = decl.id.name;
      if (WRAPPER_PARAM_NAMES.has(name)) {
        const renamed = `__wc_exp_${name}`;
        patches.push({ start: decl.id.start, end: decl.id.end, text: renamed });
        hoistBinding(name, renamed);
      } else {
        hoistBinding(name, name);
      }
    }
    return patches;
  }

  // 2. export { a, b as c } from 'mod' (re-export)
  if (node.source) {
    const spec = JSON.stringify(importSpecifierForRequire(node.source.value));
    const tmp = `__wcexp_${node.start}`;
    const lines = [`const ${tmp} = require(${spec});`];
    // The require must happen at the original position (ordering
    // matters for side effects). But the getters can be hoisted —
    // they read from the tmp binding which will be set by the
    // time any external consumer reads the getter.
    for (const s of node.specifiers) {
      const local = s.local.type === 'Identifier' ? s.local.name : s.local.value;
      const exported = s.exported.type === 'Identifier' ? s.exported.name : s.exported.value;
      const accessor = local === 'default'
        ? `(${tmp}.default !== undefined ? ${tmp}.default : ${tmp})`
        : `${tmp}.${local}`;
      hoistBinding(exported, accessor);
    }
    // Also declare tmp at the hoist position so the getter refs
    // resolve. Use `var` so it's hoisted.
    hoisted.unshift(`var ${tmp};`);
    return [{ start: node.start, end: node.end, text: lines.join(' ').replace(`const ${tmp}`, tmp) }];
  }

  // 3. export { a, b as c }  (local re-export)
  for (const s of node.specifiers) {
    const local = (s.local as Identifier).name;
    const exported = s.exported.type === 'Identifier' ? s.exported.name : s.exported.value;
    hoistBinding(exported, renameRef(local));
  }
  // Delete the original statement entirely — the hoisted bindings
  // cover it. This is the key fix for circular deps: when module A
  // imports B which imports A back mid-load, A's exports object
  // needs its getters set up BEFORE A's top-level code begins.
  return [{ start: node.start, end: node.end, text: '' }];
}

function rewriteDefaultExport(node: ExportDefaultDeclaration, source: string): Patch[] {
  const decl = node.declaration;
  const declPos = decl as unknown as Pos;

  // `export default function NAME() {}` / `export default class NAME {}`
  //   → strip `export default ` keyword prefix, then append `exports.default = NAME`
  // Only patch the leading keyword + trailing statement-end — NOT the
  // declaration body. A whole-range patch would swallow nested
  // MetaProperty / import()/import.meta patches inside the body.
  if (
    (decl.type === 'FunctionDeclaration' || decl.type === 'ClassDeclaration')
    && decl.id && decl.id.name
  ) {
    const name = decl.id.name;
    return [
      { start: node.start, end: declPos.start, text: '' },
      { start: declPos.end, end: node.end, text: `;\nexports.default = ${name};` },
    ];
  }

  // Anonymous or expression default — splice in `exports.default = `
  // before the expression, keep the expression body intact so nested
  // patches apply.
  return [
    { start: node.start, end: declPos.start, text: 'exports.default = ' },
    { start: declPos.end, end: node.end, text: ';' },
  ];
}

function rewriteStarExport(node: ExportAllDeclaration): Patch {
  const spec = JSON.stringify(importSpecifierForRequire(node.source.value));
  const tmp = `__wcstar_${node.start}`;
  if (node.exported) {
    // export * as NS from 'mod'
    const nsName = node.exported.type === 'Identifier' ? node.exported.name : node.exported.value;
    return {
      start: node.start,
      end: node.end,
      text: `const ${tmp} = require(${spec}); Object.defineProperty(exports, ${JSON.stringify(nsName)}, { get: () => ${tmp}, enumerable: true, configurable: true });`,
    };
  }
  return {
    start: node.start,
    end: node.end,
    text: `const ${tmp} = require(${spec}); Object.keys(${tmp}).forEach(k => { if (k !== 'default') Object.defineProperty(exports, k, { get: () => ${tmp}[k], enumerable: true, configurable: true }); });`,
  };
}

// --- scope-aware live-import rewriter ---

/**
 * Collect every binding identifier name introduced by a destructuring
 * Pattern node (or a bare Identifier). Used to register
 * function/method parameters and variable declarators into the
 * current scope's locals set. Handles ObjectPattern, ArrayPattern,
 * RestElement, AssignmentPattern recursively.
 */
function collectPatternNames(pat: unknown, into: Set<string>): void {
  if (!pat || typeof pat !== 'object') return;
  const n = pat as { type?: string; name?: string; properties?: unknown[]; elements?: unknown[]; argument?: unknown; left?: unknown; value?: unknown; key?: unknown; computed?: boolean; shorthand?: boolean };
  switch (n.type) {
    case 'Identifier':
      if (n.name) into.add(n.name);
      return;
    case 'ObjectPattern':
      for (const p of n.properties ?? []) {
        const pp = p as { type?: string; value?: unknown; argument?: unknown };
        if (pp.type === 'Property') collectPatternNames(pp.value, into);
        else if (pp.type === 'RestElement') collectPatternNames(pp.argument, into);
      }
      return;
    case 'ArrayPattern':
      for (const el of n.elements ?? []) {
        if (el) collectPatternNames(el, into);
      }
      return;
    case 'RestElement':
      collectPatternNames(n.argument, into);
      return;
    case 'AssignmentPattern':
      // `function f(x = 1)` — `x` is the binding, default is an expression.
      collectPatternNames(n.left, into);
      return;
  }
}

/**
 * Walk a function/arrow/method body, collecting all `var` declarations
 * and function declarations that hoist to the function scope. `let`/
 * `const` and class declarations are block-scoped and handled by the
 * BlockStatement scope. Stops descending into nested functions (their
 * `var`s belong to their own scope).
 */
function collectHoistedVars(node: unknown, into: Set<string>): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const c of node) collectHoistedVars(c, into);
    return;
  }
  const n = node as { type?: string; declarations?: Array<{ id?: unknown }>; id?: { name?: string }; kind?: string };
  switch (n.type) {
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
      // Don't descend — nested function has its own scope. But a
      // FunctionDeclaration as a child also hoists its NAME into the
      // enclosing function scope; that's handled at the BlockStatement
      // / Program child-collection step (see enterScope below).
      return;
    case 'VariableDeclaration':
      if (n.kind === 'var') {
        for (const d of n.declarations ?? []) {
          collectPatternNames((d as { id?: unknown }).id, into);
        }
      }
      // fall through — descend into initializers to catch nested vars
      break;
  }
  for (const key of Object.keys(node as object)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
    collectHoistedVars((node as Record<string, unknown>)[key], into);
  }
}

/**
 * Collect names bound by the IMMEDIATE statements of a block (not
 * nested into deeper functions/blocks). Picks up `function FOO() {}`,
 * `class FOO {}`, `let`/`const FOO = …` — these are scoped to the
 * enclosing block. `var` is intentionally NOT collected here; it
 * hoists to the function scope and is gathered separately by
 * collectHoistedVars().
 */
function collectBlockBindings(stmts: unknown[], into: Set<string>): void {
  for (const s of stmts) {
    if (!s || typeof s !== 'object') continue;
    const st = s as { type?: string; id?: { name?: string }; declarations?: Array<{ id?: unknown }>; kind?: string };
    if (st.type === 'FunctionDeclaration' && st.id?.name) into.add(st.id.name);
    else if (st.type === 'ClassDeclaration' && st.id?.name) into.add(st.id.name);
    else if (st.type === 'VariableDeclaration' && (st.kind === 'let' || st.kind === 'const')) {
      for (const d of st.declarations ?? []) {
        collectPatternNames((d as { id?: unknown }).id, into);
      }
    }
  }
}

/**
 * Test whether `name` is bound by any scope on the stack. The
 * module-scope (bottom of stack) is intentionally EXCLUDED — a
 * top-level `let locator = …` in the same module would prevent the
 * import rewrite, which is correct since the user explicitly shadowed
 * the import (though in practice the JS spec forbids this — duplicate
 * binding error). For safety we treat module-level redeclarations as
 * shadowing.
 */
function isShadowed(scopeStack: Array<Set<string>>, name: string): boolean {
  // Skip index 0 (module scope) — imports themselves are module-scope
  // names. Any closer scope binding shadows them.
  for (let i = 1; i < scopeStack.length; i++) {
    if (scopeStack[i].has(name)) return true;
  }
  // Also detect module-level rebindings (rare; usually a parse error
  // but acorn accepts some shapes). Treat as shadow to stay safe.
  if (scopeStack.length > 0 && scopeStack[0].has(name)) return true;
  return false;
}

/**
 * Per-position check: should this Identifier be treated as a
 * REFERENCE (i.e. a read of the binding) rather than a binding-site
 * or a member-property name? The parent chain disambiguates.
 */
function isReferencePosition(
  node: { type: string; start: number; end: number; name?: string },
  parent: unknown,
  parentKey: string | null,
): boolean {
  if (!parent || typeof parent !== 'object') return true;
  const p = parent as { type?: string; key?: object; value?: object; computed?: boolean; shorthand?: boolean; id?: object; property?: object; object?: object; label?: object; imported?: object; local?: object; exported?: object; params?: unknown[] };

  switch (p.type) {
    // Member property: `obj.NAME` — NAME is a property, not a ref.
    // BUT computed (`obj[NAME]`) IS a ref.
    case 'MemberExpression':
      if (p.property === (node as unknown as object) && !p.computed) return false;
      return true;

    // Property key in object literal/pattern. `{ NAME: x }` — NAME is
    // a key, not a ref. `{ NAME }` shorthand — NAME is BOTH key and
    // value, so we treat as a ref. `{ [NAME]: x }` computed — ref.
    case 'Property':
      if (p.key === (node as unknown as object) && !p.computed && !p.shorthand) return false;
      return true;

    // Method definition name (class methods).
    case 'MethodDefinition':
    case 'PropertyDefinition':
      if (p.key === (node as unknown as object) && !p.computed) return false;
      return true;

    // Labels: `label: for (...)` and `break label;` / `continue label;`
    case 'LabeledStatement':
    case 'BreakStatement':
    case 'ContinueStatement':
      if (p.label === (node as unknown as object)) return false;
      return true;

    // Declarator id: `let NAME = …` or `function NAME() {}` — binding,
    // not a ref. (Inner pattern names like `let { NAME } = x` are
    // visited inside ObjectPattern's Property → handled above.)
    case 'VariableDeclarator':
      if (p.id === (node as unknown as object)) return false;
      return true;
    case 'FunctionDeclaration':
    case 'FunctionExpression':
    case 'ArrowFunctionExpression':
    case 'ClassDeclaration':
    case 'ClassExpression':
      if (p.id === (node as unknown as object)) return false;
      // Function/method PARAMS slot is a list of patterns — visit
      // recursively elsewhere. A bare-Identifier param will have
      // parentKey === 'params' which we filter via key below.
      if (parentKey === 'params') return false;
      return true;

    // ImportSpecifier: `import { imported as local } from 'x'` — both
    // names are bindings, not refs.
    case 'ImportSpecifier':
    case 'ImportDefaultSpecifier':
    case 'ImportNamespaceSpecifier':
      return false;

    // ExportSpecifier: `export { local as exported }` — both names are
    // binding-shaped (local is a ref but the rewriteNamedExport pass
    // already handled it via renameRef before this pass runs; leaving
    // it alone here is safe).
    case 'ExportSpecifier':
      return false;

    // Destructuring patterns — binding sites.
    case 'ObjectPattern':
    case 'ArrayPattern':
    case 'RestElement':
      return false;

    // AssignmentPattern: `x = DEFAULT` — left is the binding, right is
    // an expression (the default value). Identifiers in .right are
    // references and must be eligible for live-import rewriting.
    // Without this, `class P { constructor(x = SETTINGS_FILE) {} }`
    // leaves SETTINGS_FILE unrewritten → ReferenceError at construct
    // time. Surfaced by Astro's preferences/store.js constructor signature.
    case 'AssignmentPattern':
      if (parentKey === 'right') return true;
      return false;

    // CatchClause param.
    case 'CatchClause':
      if (parentKey === 'param') return false;
      return true;

    default:
      return true;
  }
}

/**
 * Walk the AST with a scope stack and rewrite live-import references.
 * For each Identifier whose name appears in `liveImports` and that is
 * not shadowed by any closer scope, emit a Patch that replaces the
 * identifier text with the live accessor (e.g. `__wcimp_42.locator`).
 *
 * Scope-introducing nodes:
 *   - Program (module scope, index 0 — never shadows imports)
 *   - FunctionDeclaration/Expression, ArrowFunctionExpression — new
 *     function scope; params + hoisted vars/function decls bound here
 *   - BlockStatement — let/const/class block scope. We skip the
 *     BlockStatement when it's a function body (its scope is already
 *     the function scope) to avoid double-pushing.
 *   - ForStatement / ForInStatement / ForOfStatement — let/const in
 *     init are block-scoped to the loop
 *   - CatchClause — catch param scope
 *   - ClassDeclaration/Expression — class name visible inside the body
 */
function rewriteLiveImportReferences(
  ast: unknown,
  liveImports: Map<string, string>,
  patches: Patch[],
): void {
  const scopeStack: Array<Set<string>> = [new Set()];

  // Helpers to push/pop scopes with hoisted-var collection.
  function enterFunctionScope(fnNode: unknown): void {
    const locals = new Set<string>();
    const fn = fnNode as { id?: { name?: string }; params?: unknown[]; body?: unknown; type?: string };
    // The function's own name is visible inside FunctionExpression bodies.
    if (fn.id?.name && fn.type === 'FunctionExpression') locals.add(fn.id.name);
    // Params (incl. destructuring + defaults + rest).
    for (const p of fn.params ?? []) collectPatternNames(p, locals);
    // `arguments` is a magic binding in non-arrow functions. Add it so
    // imports named `arguments` (unlikely but legal as an identifier in
    // module scope) don't get rewritten inside.
    if (fn.type !== 'ArrowFunctionExpression') locals.add('arguments');
    // Hoisted vars + function declarations from the body.
    collectHoistedVars(fn.body, locals);
    // Block-level function/class/let/const inside the immediate body.
    const body = fn.body as { type?: string; body?: unknown[] } | undefined;
    if (body && body.type === 'BlockStatement' && Array.isArray(body.body)) {
      collectBlockBindings(body.body, locals);
    }
    scopeStack.push(locals);
  }

  function enterBlockScope(blockNode: unknown): void {
    const locals = new Set<string>();
    const b = blockNode as { body?: unknown[] };
    if (Array.isArray(b.body)) collectBlockBindings(b.body, locals);
    scopeStack.push(locals);
  }

  // bindingCtx === true means we're descending through a binding
  // pattern slot — identifiers there are binding sites, never refs.
  // We reset to false when entering expression slots that happen to
  // sit inside a binding (e.g. AssignmentPattern.right default value,
  // computed Property key, or a fresh function body).
  function visit(node: unknown, parent: unknown, parentKey: string | null, bindingCtx = false): void {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const c of node) visit(c, parent, parentKey, bindingCtx);
      return;
    }
    const n = node as { type?: string; start?: number; end?: number; name?: string; body?: unknown };

    let pushed = false;
    switch (n.type) {
      case 'FunctionDeclaration':
      case 'FunctionExpression':
      case 'ArrowFunctionExpression':
        enterFunctionScope(n);
        pushed = true;
        break;
      case 'BlockStatement': {
        // Skip if this block is the body of a function — the function
        // already pushed a scope covering its body.
        const pType = (parent as { type?: string } | null)?.type;
        const isFnBody = (pType === 'FunctionDeclaration'
          || pType === 'FunctionExpression'
          || pType === 'ArrowFunctionExpression') && parentKey === 'body';
        if (!isFnBody) {
          enterBlockScope(n);
          pushed = true;
        }
        break;
      }
      case 'ForStatement':
      case 'ForInStatement':
      case 'ForOfStatement': {
        // The init/left of for(let X …) is block-scoped to the loop.
        // Pushing here also covers `for (let X of …) body` correctly.
        const locals = new Set<string>();
        const f = n as { init?: unknown; left?: unknown };
        const decl = (f.init || f.left) as { type?: string; kind?: string; declarations?: Array<{ id?: unknown }> } | undefined;
        if (decl && decl.type === 'VariableDeclaration' && (decl.kind === 'let' || decl.kind === 'const')) {
          for (const d of decl.declarations ?? []) {
            collectPatternNames(d.id, locals);
          }
        }
        scopeStack.push(locals);
        pushed = true;
        break;
      }
      case 'CatchClause': {
        const locals = new Set<string>();
        collectPatternNames((n as { param?: unknown }).param, locals);
        scopeStack.push(locals);
        pushed = true;
        break;
      }
      case 'ClassDeclaration':
      case 'ClassExpression': {
        const locals = new Set<string>();
        const c = n as { id?: { name?: string } };
        if (c.id?.name) locals.add(c.id.name);
        scopeStack.push(locals);
        pushed = true;
        break;
      }
      case 'Identifier': {
        const name = n.name;
        if (name && liveImports.has(name)
            && !bindingCtx
            && isReferencePosition(
              n as { type: string; start: number; end: number; name?: string },
              parent,
              parentKey,
            )
            && !isShadowed(scopeStack, name)
            && typeof n.start === 'number' && typeof n.end === 'number') {
          const accessor = liveImports.get(name)!;
          // Shorthand object property `{ locator }`: acorn emits
          // SEPARATE Identifier nodes for `key` and `value` that share
          // the same start/end. The traversal visits both (key first,
          // value second). A naive plain-replacement on the key would
          // emit `{ __wcimp_N.locator }` which is a syntax error, and
          // the value visit's expanded patch would be skipped by the
          // applicator (same start, key wins). Detect shorthand via
          // `p.shorthand` alone (not `p.value === node`, which only
          // matches the value visit). Both visits then push the same
          // expanded patch and the applicator dedupes by position.
          const p = parent as { type?: string; shorthand?: boolean; key?: object; value?: object } | null;
          if (p && p.type === 'Property' && p.shorthand) {
            patches.push({ start: n.start, end: n.end, text: `${name}: ${accessor}` });
          } else {
            patches.push({ start: n.start, end: n.end, text: accessor });
          }
        }
        return;
      }
    }

    // Descend into children, picking the right bindingCtx per slot.
    //   - AssignmentPattern.left  is binding; .right is expression.
    //   - Property.value inside a Pattern is binding; .key is property
    //     name (skipped via isReferencePosition) UNLESS computed.
    //   - VariableDeclarator.id is binding; .init is expression.
    //   - RestElement.argument is binding.
    //   - ObjectPattern.properties + ArrayPattern.elements are binding.
    //   - Function .params are binding; .body and .id are expression.
    //   - CatchClause.param is binding; .body is expression.
    //   - Everything else: inherit parent bindingCtx.
    const isPattern = n.type === 'ObjectPattern' || n.type === 'ArrayPattern';
    const isFn = n.type === 'FunctionDeclaration' || n.type === 'FunctionExpression' || n.type === 'ArrowFunctionExpression';
    for (const key of Object.keys(node as object)) {
      if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
      let childBinding = bindingCtx;
      if (isPattern && (key === 'properties' || key === 'elements')) childBinding = true;
      else if (n.type === 'AssignmentPattern') childBinding = key === 'left' ? bindingCtx : false;
      else if (n.type === 'RestElement') childBinding = key === 'argument' ? bindingCtx : false;
      else if (n.type === 'Property' && key === 'value') childBinding = bindingCtx;
      else if (n.type === 'Property' && key === 'key') childBinding = false;
      else if (n.type === 'VariableDeclarator') childBinding = key === 'id';
      else if (isFn) childBinding = key === 'params';
      else if (n.type === 'CatchClause') childBinding = key === 'param';
      else if (n.type === 'ClassDeclaration' || n.type === 'ClassExpression') childBinding = false;
      else if (n.type === 'MethodDefinition' || n.type === 'PropertyDefinition') childBinding = false;
      else childBinding = false;
      visit((node as Record<string, unknown>)[key], n, key, childBinding);
    }

    if (pushed) scopeStack.pop();
  }

  visit(ast, null, null);
}

// --- walker & patch applicator ---

function walk(
  node: unknown,
  visit: (n: { type: string } & Pos, parent: unknown) => void,
  parent: unknown = null
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const c of node) walk(c, visit, parent);
    return;
  }
  const n = node as { type?: string } & Pos;
  if (typeof n.type === 'string') {
    visit(n as { type: string } & Pos, parent);
  }
  for (const key of Object.keys(node as object)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
    walk((node as Record<string, unknown>)[key], visit, node);
  }
}

/** Walker with enter/leave hooks — needed for scope-depth tracking. */
function walkEnter(
  node: unknown,
  hooks: { enter(n: unknown): void; leave(n: unknown): void },
): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const c of node) walkEnter(c, hooks);
    return;
  }
  const n = node as { type?: string };
  const hasType = typeof n.type === 'string';
  if (hasType) hooks.enter(node);
  for (const key of Object.keys(node as object)) {
    if (key === 'loc' || key === 'range' || key === 'start' || key === 'end' || key === 'type') continue;
    walkEnter((node as Record<string, unknown>)[key], hooks);
  }
  if (hasType) hooks.leave(node);
}

function applyPatches(source: string, patches: Patch[]): string {
  // Sort by start ascending; apply forward using a running copy. Overlapping
  // patches are possible if walker descends into a rewritten node — we
  // skip nested patches by checking against the previously-applied end.
  patches.sort((a, b) => a.start - b.start);
  let out = '';
  let cursor = 0;
  let lastEnd = -1;
  for (const p of patches) {
    if (p.start < lastEnd) continue; // skip patches inside an already-rewritten region
    if (p.start < cursor) continue;
    out += source.slice(cursor, p.start);
    out += p.text;
    cursor = p.end;
    lastEnd = p.end;
  }
  out += source.slice(cursor);
  return out;
}

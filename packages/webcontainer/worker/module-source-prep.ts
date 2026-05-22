/**
 * Module-level source preparation that runs once per file in
 * `NodeRuntime.require()` BEFORE the per-eval preprocessing pipeline
 * (which runs every time a module body is evaluated).
 *
 * The two steps live here, in order of application:
 *   1. Shebang strip — must happen before any wrap/transform so the
 *      `#!` stays at column 0 where `evalModule` expects it.
 *   2. AST ESM→CJS rewrite + marker stamp — runs on every ESM-shaped
 *      file under 5 MB. Stamping the marker ensures evalModule's
 *      legacy regex pass doesn't double-rewrite even when the AST
 *      pass found nothing to change (template-literal-stored
 *      `export {…}` mentions inside UMD bundles).
 *   3. Top-level-await wrap — for sources that actually use TLA at
 *      module scope, wrap the body in an async IIFE so `await` is
 *      valid inside the CJS function wrapper. The wrap MUST be
 *      regex-pre-filtered + AST-confirmed: the old "match any
 *      `await`" version triggered for every `await` inside
 *      async-function bodies and broke Astro's CLI.
 *
 * Pure string-to-string. Returns the prepared source plus flags so
 * the caller can wire follow-up bookkeeping (TLA handle tracking).
 */

import { looksLikeESM, transformESMtoCJS } from './esm-transform.js';
import { transformESMtoCJSViaAst, containsTopLevelAwait } from './esm-ast-transform.js';

/**
 * Maximum source length we'll attempt to AST-transform / TLA-detect.
 * Raised from 5 MB → 25 MB → 60 MB to cover increasingly large
 * `loadConfigFromBundledFile` outputs:
 *   - SvelteKit + @sveltejs/kit/vite ≈ 17.6 MB
 *   - Qwik + @builder.io/qwik/optimizer ≈ 28 MB (pulls @rollup/pluginutils,
 *     postcss, the qwik compiler, every transitive dep)
 * Under a lower cap, the bundle skipped AST rewrite entirely, leaving
 * raw `import.meta` or the L7 wrong-dirname dynamic-import behaviour
 * (qwik's `import("../bindings/qwik.wasm.mjs")` resolving against the
 * .vite-temp dir instead of qwik's own dist/).
 * Acorn parses ~50 MB/s; 60 MB is ~1.2 s parse + a few seconds of
 * walk/apply — acceptable one-shot for dev-server config bundling.
 */
const MAX_AST_SOURCE_BYTES = 60_000_000;

const AST_MARKER = '/*__wc_ast_marker__*/';

export interface PreparedSource {
  source: string;
  /** True when the body was wrapped in an async IIFE (TLA detected). */
  wrappedTLA: boolean;
}

function stripShebang(src: string): string {
  if (!src.startsWith('#!')) return src;
  const nl = src.indexOf('\n');
  // Replace shebang with a leading newline so line numbers are preserved.
  return nl === -1 ? '' : '\n' + src.slice(nl + 1);
}

/**
 * Backstop replacement for stray `import.meta` references that survived
 * the AST transform — produces `({url:"file://"+__filename,env:{},
 * hot:undefined,resolve:(s)=>s})` inline. Required because:
 *   - Vite's `loadConfigFromBundledFile` writes an esbuild-bundled
 *     `.mjs` to disk and `await import()`s it. The bundle is large
 *     enough that some package shapes confuse the acorn walker (or the
 *     MetaProperty match misses an esbuild-rewritten form), and any
 *     leftover `import.meta` crashes V8 with
 *     "Cannot use 'import.meta' outside a module" inside our CJS
 *     wrapper.
 * The regex matches the JS lexeme exactly. False positives in string
 * literals are harmless (they get rewritten to a no-op object expr).
 */
const IMPORT_META_FALLBACK_RE = /\bimport\.meta\b/g;
const IMPORT_META_REPLACEMENT =
  "({url:(typeof __filename!=='undefined'?'file://'+__filename:''),env:{},hot:undefined,resolve:(s)=>s})";

function maybeRewriteEsm(src: string): string {
  if (!looksLikeESM(src)) return src;
  if (src.length >= MAX_AST_SOURCE_BYTES) return src;
  let out: string;
  try {
    out = transformESMtoCJSViaAst(src);
  } catch {
    // PG-3 L8r: AST parse failure — fall back to the legacy line-
    // based regex transform BEFORE scrubbing import.meta. Without
    // this, top-level `import` statements remain intact and V8 eval
    // throws `SyntaxError: Cannot use import statement outside a
    // module`. Captured by Remix's first run via
    // /tmp/pg3-remix-fail.json importantTrace:
    //   uncaught[1] kind=console.error
    //   msg=Cannot use import statement outside a module
    //   (while importing
    //   '/home/project/vite.config.js.timestamp-...mjs' from
    //   '/home/project/node_modules/vite/dist/node/chunks')
    // The legacy regex transform handles common shapes correctly
    // (import default, named, side-effect, mixed); previously it was
    // ONLY used as the primary path, so this is a safe restore-to-
    // last-known-good fallback path.
    try {
      out = transformESMtoCJS(src);
    } catch {
      out = src;
    }
    // Still scrub bare import.meta in case the legacy transform
    // missed any. False-positive risk on regex literals is the same
    // as before; matches the pre-AST behavior.
    out = out.replace(IMPORT_META_FALLBACK_RE, IMPORT_META_REPLACEMENT);
    return /__wc_ast_marker/.test(out) ? out : `${AST_MARKER}\n${out}`;
  }
  // Mark explicitly so evalModule's legacy regex pass doesn't double-process,
  // even when the AST found nothing to rewrite (UMD bundles with bare
  // `export {` mentions inside template literals).
  return /__wc_ast_marker/.test(out) ? out : `${AST_MARKER}\n${out}`;
}

function maybeWrapTLA(src: string): { source: string; wrapped: boolean } {
  // Cheap regex pre-filter — most modules have no `await` at all.
  if (!/\bawait\s/.test(src)) return { source: src, wrapped: false };
  if (src.length >= MAX_AST_SOURCE_BYTES) return { source: src, wrapped: false };
  if (!containsTopLevelAwait(src)) return { source: src, wrapped: false };
  return {
    source: `module.exports.__asyncResult = (async () => {\n${src}\n})();`,
    wrapped: true,
  };
}

/** Run the per-file source-prep pipeline. */
export function prepareModuleSource(source: string): PreparedSource {
  let s = stripShebang(source);
  s = maybeRewriteEsm(s);
  const tla = maybeWrapTLA(s);
  return { source: tla.source, wrappedTLA: tla.wrapped };
}

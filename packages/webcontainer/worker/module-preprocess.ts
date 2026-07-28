/**
 * Source-text preprocessing pipeline that runs before each module's
 * source is wrapped in the CommonJS IIFE and `eval()`d.
 *
 * Extracted from node-runtime.ts so the multi-stage transform pipeline
 * can be reasoned about as a pipeline of small textual passes rather
 * than a 200-line inline block in `evalModule`. Every stage is a pure
 * string-to-string transform; passing through is always safe.
 *
 * Pipeline order (each step builds on the previous):
 *   1. Strip shebang
 *   2. Detect "AST already ran upstream" markers
 *   3. (When source is large + looks ESM) AST-transform via swc
 *   4. Rewrite `import('lit-spec')` → __wc_importESM(...)  [string-only]
 *   5. Inject __wc_dynimp helper for any remaining `import(`
 *   6. Legacy `export {…}` / `export default <ident>` regex rewrites
 *   7. Rename top-level `const|let|var (module|require|exports|...)`
 *      collisions with the wrapper IIFE's formal params
 *   8. Strip top-level `const { setTimeout,… } = require('node:timers')`
 *      destructure (the names are wrapper params already)
 *
 * Each regex is conservative (column-0 anchored, string-aware where
 * feasible) — many subtle bugs we've shipped were silent corruption
 * inside template literals. See specific comments per-step.
 */

import { transformESMtoCJSViaAst } from './esm-ast-transform.js';
import * as acorn from 'acorn';

export interface PreprocessResult {
  /** Transformed source ready to be wrapped + eval'd. */
  source: string;
  /**
   * True if either an upstream pass or this preprocessor's own AST
   * pass rewrote the source. Downstream code uses this to gate
   * diagnostic noise (legacy regex pass already ran upstream) and to
   * suppress the legacy export-rewrite path which would corrupt
   * AST-touched output.
   */
  astRan: boolean;
}

/**
 * AST-detection thresholds. Keep low-overhead checks that catch the
 * markers our two AST entry points emit, so we don't run regex passes
 * over already-transformed source (the regexes corrupt template
 * literals, and bug history shows that's the exact failure mode).
 */
function detectAstAlreadyRan(source: string): boolean {
  return /\b__wcimp_\d/.test(source)
    || /\bglobalThis\.__wc_importESM\b/.test(source)
    || /__wc_ast_marker__/.test(source);
}

/**
 * Cheap heuristic for "this big source looks like ESM, run the AST
 * transform". Only the first 5 KB of the source is scanned so the
 * check is O(1). The cost of a false positive (running AST on CJS
 * source) is high (acorn parse of MB-scale bundles) so we want a
 * tight predicate, not a permissive one.
 */
function looksLikeEsm(headSlice: string): boolean {
  const esmCheck = /(?:^|[;{})\]\n])\s*import\s*[\{*\w]/m;
  return esmCheck.test(headSlice)
    || /\bimport\.meta\b/.test(headSlice)
    || /\bexport\s+(?:default|\{|const|let|var|function|class|\*)/.test(headSlice);
}

/** Strip a `#!` shebang, replacing with a blank line so source-map line numbers stay correct. */
function stripShebang(source: string): string {
  if (!source.startsWith('#!')) return source;
  const nl = source.indexOf('\n');
  return nl === -1 ? '' : source.slice(nl);
}

/**
 * Rewrite `import('literal-spec')` → globalThis.__wc_importESM(...).
 * The regex is intentionally strict: module specifiers are simple
 * paths and never contain unescaped quotes or `)`. The lazy `.*?`
 * version greedy-matched across string-literal-stored mentions of
 * `import("…")` (svelte's compiler does `t.write("import(")` for
 * error messages — the regex devoured 70 KB and produced invalid JS).
 */
function rewriteLiteralImports(source: string): string {
  return source.replace(
    /\bimport\s*\(\s*(['"`])([^'"`)]*?)\1\s*\)/g,
    `(globalThis.__wc_importESM ? globalThis.__wc_importESM($1$2$1, __dirname) : Promise.resolve().then(() => require($1$2$1)))`,
  );
}

/**
 * For any remaining `import(<expr>)` calls (where <expr> isn't a
 * literal we can match), inject a per-module helper bound to
 * __dirname. Vite's loadConfigFromBundledFile does
 *   await import(pathToFileURL(fileName).href)
 * which the literal-only regex above can't catch.
 *
 * The fallback used to be a bare `import(s)`, but `(0, eval)` parses
 * in sloppy/script mode where dynamic import is sometimes rejected
 * at parse time (V8 in worker contexts). __wc_importESM is always
 * defined in real WebContainer runs, so the reject branch is dead
 * code that exists to give a meaningful error if assumptions break.
 */
const DYNIMP_HELPER =
  'const __wc_dynimp = (s) => globalThis.__wc_importESM ? globalThis.__wc_importESM(s, (typeof __vite_injected_original_dirname !== \'undefined\' ? __vite_injected_original_dirname : __dirname)) : Promise.reject(new Error("__wc_importESM not initialized"));\n';

function rewriteImportsAst(source: string): string {
  if (!/\bimport\s*\(/.test(source)) return source;
  // Position-accurate rewrite of true ImportExpression sites ONLY.
  // Regex predecessors also rewrote `import(` INSIDE STRING/TEMPLATE
  // LITERALS — e.g. next-app-loader's generated-code templates became
  // `__wc_dynimp(...)` in the code webpack parses, so webpack
  // registered NO dependency for any app-router page module: no
  // module-graph connection -> no flight client-entry injection -> no
  // client-reference manifest -> every app render 500'd with
  // "Cannot read properties of undefined (reading 'clientModules')".
  try {
    const ast = acorn.parse(source, {
      ecmaVersion: 'latest',
      sourceType: /^\s*(import|export)\b/m.test(source) ? 'module' : 'script',
      allowAwaitOutsideFunction: true,
      allowReturnOutsideFunction: true,
      allowImportExportEverywhere: true,
    }) as unknown as object;
    interface ImpSite { start: number; end: number; literal: string | null }
    const sites: ImpSite[] = [];
    const seen = new Set<object>();
    const visit = (node: unknown): void => {
      if (!node || typeof node !== 'object') return;
      const n = node as { type?: string; start?: number; end?: number; source?: { type?: string; value?: unknown; raw?: string } } & Record<string, unknown>;
      if (seen.has(n)) return;
      seen.add(n);
      if (n.type === 'ImportExpression' && typeof n.start === 'number' && typeof n.end === 'number') {
        const arg = n.source;
        const literal = (arg && arg.type === 'Literal' && typeof arg.value === 'string' && arg.raw) ? arg.raw : null;
        sites.push({ start: n.start, end: n.end, literal });
      }
      for (const key of Object.keys(n)) {
        const v = n[key];
        if (Array.isArray(v)) v.forEach(visit);
        else if (v && typeof v === 'object' && (v as { type?: unknown }).type) visit(v);
      }
    };
    visit(ast);
    if (sites.length === 0) return source;
    let out = source;
    let needHelper = false;
    for (const site of sites.sort((a, b) => b.start - a.start)) {
      if (site.literal) {
        // Inline form (matches the old literal-regex semantics).
        // Prefer vite's injected original dirname: in .vite-temp
        // bundled configs __dirname is the temp dir, and relative
        // literals like qwik's '../bindings/qwik.wasm.cjs' must
        // resolve against the ORIGINAL module dir.
        out = out.slice(0, site.start)
          + `(globalThis.__wc_importESM ? globalThis.__wc_importESM(${site.literal}, (typeof __vite_injected_original_dirname !== 'undefined' ? __vite_injected_original_dirname : __dirname)) : Promise.resolve().then(() => require(${site.literal})))`
          + out.slice(site.end);
      } else {
        needHelper = true;
        out = out.slice(0, site.start) + '__wc_dynimp' + out.slice(site.start + 'import'.length);
      }
    }
    return needHelper ? DYNIMP_HELPER + out : out;
  } catch {
    // Unparseable source — legacy regex fallbacks (string-literal
    // corruption risk accepted; AST covers everything acorn parses).
    let out = rewriteLiteralImports(source);
    if (/\bimport\s*\(/.test(out)) out = DYNIMP_HELPER + out.replace(/\bimport\s*\(/g, '__wc_dynimp(');
    return out;
  }
}

/**
 * Last-resort regex rewrite of `export {…}` and `export default <ident>`.
 * Only runs when neither AST pass touched the source — the regex
 * corrupts template-literal-stored exports and is known-buggy with
 * complex named-export shapes. Kept around for tiny pure-CJS files
 * with one stray top-level `export` that the AST gating skipped.
 */
function rewriteLegacyExports(source: string): string {
  let out = source.replace(
    /\bexport\s*\{([^}]+)\}\s*;?/g,
    (_m, named: string) => {
      const parts = named.split(',').map((n: string) => {
        const kv = n.trim().split(/\s+as\s+/);
        return kv.length === 2
          ? `${kv[1].trim()}:${kv[0].trim()}`
          : `${kv[0].trim()}:${kv[0].trim()}`;
      });
      return `Object.assign(module.exports,{${parts.join(',')}});`;
    },
  );
  out = out.replace(
    /\bexport\s+default\s+([\w$]+)\s*;?/g,
    'module.exports=$1;',
  );
  return out;
}

/**
 * Belt-and-suspenders rename for top-level identifiers that would
 * shadow our wrapper IIFE's formal parameters. The AST pass handles
 * this for ESM sources, but pure-CJS bundles bypass it entirely. A
 * dep doing
 *   var module = require('module');
 *   const { createRequire } = require('module');
 * at top level collides with our wrapper's formal `module` and eval
 * fails with "Identifier 'module' has already been declared".
 *
 * CRITICAL: this is a regex over text, so we anchor to column 0 (no
 * leading whitespace after the newline/semicolon boundary). Allowing
 * `[ \t]*` leading whitespace silently broke Vite by renaming
 * `let module = …` inside doTransform — later same-scope references
 * to `module` kept pointing at the wrapper's param, causing every
 * transform to treat Vite's own chunk as the importer and fire 504s.
 */
function renameWrapperParamShadows(source: string): string {
  const renamed = new Set<string>();
  let out = source.replace(
    /(^|[\n;])(const|let|var)(\s+)(module|require|exports|__filename|__dirname)(\s*=)/g,
    (_m, boundary, kw, sp, name, eq) => {
      renamed.add(name as string);
      // For `exports`, chain through the wrapper IIFE's `exports`
      // parameter so it tracks `module.exports`. The Node CJS idiom
      //     var exports = module.exports = function () { ... }
      // is followed by `exports.foo = bar` writes that attach
      // properties to the function. Renaming only the declaration
      // leaves the wrapper-supplied `exports` param pointing at the
      // abandoned `{}` from moduleObj.exports, so the .foo writes
      // land on the wrong object and `require('pkg').foo` is
      // undefined. Real failure: config-chain (caw → npm-conf →
      // `Conf extends ConfigChain`): `require('config-chain').ConfigChain`
      // was undefined because `exports.ConfigChain = ConfigChain`
      // landed on the orphaned `{}`. Sync only for `exports`;
      // syncing module/require/__filename/__dirname would clobber
      // wrapper-supplied bindings the inner handling depends on.
      if (name === 'exports') {
        return `${boundary}${kw}${sp}__wc_redecl_${name}${eq} exports =`;
      }
      return `${boundary}${kw}${sp}__wc_redecl_${name}${eq}`;
    },
  );
  if (renamed.size === 0) return out;
  // The user redeclared one of our wrapper params. rewriteLegacyExports
  // has already emitted things like
  //     Object.assign(module.exports,{ m:module, a:require });
  // where the value-side identifiers still point at the wrapper's params.
  // After we rename the declaration to __wc_redecl_X, those value refs
  // need to follow. Repair them by walking the emitted CJS-export object
  // literals and rewriting only the value side of `key:ident` pairs.
  // Real bug this fixes: @nuxt/devtools' shared/devtools chunk declares
  //   const module = defineNuxtModule({...});
  //   export { module as m };
  // which our pipeline was turning into
  //   const __wc_redecl_module = defineNuxtModule({...});
  //   Object.assign(module.exports,{m:module});
  // so `m` resolved to the CJS wrapper object instead of the Nuxt module.
  const fixObjLiteralValues = (inner: string): string => {
    return inner.replace(
      /([\w$]+)\s*:\s*([\w$]+)/g,
      (m, key, val) => renamed.has(val) ? `${key}:__wc_redecl_${val}` : m,
    );
  };
  out = out.replace(
    /Object\.assign\(\s*module\.exports\s*,\s*\{([^}]*)\}\s*\)/g,
    (_m, inner) => `Object.assign(module.exports,{${fixObjLiteralValues(inner)}})`,
  );
  // `module.exports=ident;` from `export default ident`
  out = out.replace(
    /\bmodule\.exports\s*=\s*([\w$]+)\s*;?/g,
    (m, ident) => renamed.has(ident) ? `module.exports=__wc_redecl_${ident};` : m,
  );
  return out;
}

/**
 * Strip `const { setTimeout, clearTimeout, … } = require('node:timers')`
 * because those names are formal wrapper params already bound to the
 * timers module's exports (with ref/unref wrappers). The destructure
 * is a redundant no-op that throws "Identifier 'setTimeout' already
 * declared" under strict mode. Only strip when EVERY destructured
 * name is a wrapper param — never strip arbitrary destructures.
 */
function stripTimersDestructure(source: string): string {
  return source.replace(
    /(^|[\n;])(const|let|var)\s*\{\s*([^}]+)\}\s*=\s*require\(\s*['"]node:timers['"]\s*\)\s*;?/g,
    (m, boundary, _kw, names: string) => {
      const parts = names.split(',').map((n) => n.trim().split(':')[0].trim());
      const allWrapper = parts.every((n) =>
        ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate'].includes(n),
      );
      return allWrapper ? `${boundary}/* wc:redecl-destructure stripped */` : m;
    },
  );
}

/**
 * Run the full preprocessing pipeline.
 *
 * @param source     raw module source
 * @param astSizeMin minimum source length above which we attempt an AST
 *                   pass (smaller files are cheap enough that the regex
 *                   fallbacks suffice; default 50 KB matches historical
 *                   behavior).
 */
export function preprocessModuleSource(
  source: string,
  options: { astSizeMin?: number } = {},
): PreprocessResult {
  let cleanSource = stripShebang(source);

  let astRan = detectAstAlreadyRan(cleanSource);
  const minSize = options.astSizeMin ?? 50_000;
  if (!astRan && cleanSource.length > minSize) {
    if (looksLikeEsm(cleanSource.slice(0, 5_000))) {
      // AST transform — no regex fallback. If acorn can't parse the
      // bundle, the error bubbles up rather than getting hidden behind
      // a regex pass that has historically mangled template literals
      // and char-class expressions.
      cleanSource = transformESMtoCJSViaAst(cleanSource);
      astRan = true;
    }
  } else if (!astRan && looksLikeEsm(cleanSource.slice(0, 5_000))) {
    // SMALL ESM source (≤ minSize). The size gate was a perf guard, but
    // the regex fallbacks below cannot rewrite top-level `import`
    // DECLARATIONS at all — a small ESM file with static imports reached
    // eval as CJS and threw "Cannot use import statement outside a
    // module" (B14: @sveltejs/kit's 8 KB postbuild/analyse.js killed the
    // whole SvelteKit build). Run the AST pass here too; unlike the
    // big-file path, fall back to the legacy pipeline on a parse error
    // so previously-working unparseable-source behavior is unchanged.
    try {
      cleanSource = transformESMtoCJSViaAst(cleanSource);
      astRan = true;
    } catch { /* legacy pipeline below */ }
  }

  if (!astRan) {
    // One AST pass handles BOTH literal and dynamic import() call
    // sites; the two regex passes are parse-failure fallbacks only —
    // each rewrote `import(` occurrences inside string/template
    // literals (see rewriteImportsAst comment for the app-router
    // manifest breakage that caused).
    cleanSource = rewriteImportsAst(cleanSource);
  }

  // Look for the post-AST hoisted-binding marker as well — if it's
  // present, the AST already emitted CJS-shaped exports and the legacy
  // regex would only corrupt them.
  const alreadyTransformed = astRan
    || /\bObject\.defineProperty\(\s*exports\s*,/.test(cleanSource);
  if (!alreadyTransformed) {
    cleanSource = rewriteLegacyExports(cleanSource);
  }

  cleanSource = renameWrapperParamShadows(cleanSource);
  cleanSource = stripTimersDestructure(cleanSource);

  return { source: cleanSource, astRan };
}

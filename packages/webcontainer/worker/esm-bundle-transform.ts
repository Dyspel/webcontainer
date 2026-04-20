/**
 * Transform ESM imports in large minified bundles to CJS require() calls.
 *
 * Unlike the line-by-line esm-transform.ts (for small modules), this
 * handles minified code where import statements appear mid-line and
 * strings contain the word "import" as false positives.
 *
 * Strategy:
 *   1. Replace all string literals with placeholders
 *   2. Transform remaining import statements (guaranteed to be real)
 *   3. Restore string literals
 */

/**
 * Transform all ESM import statements in a large source string to CJS.
 * Safe for minified bundles — protects string contents from corruption.
 */
export function transformBundleImports(source: string): string {
  // Step 1: Protect string literals by replacing with placeholders.
  // We scan character-by-character to correctly handle escapes and
  // nested quotes, which regex struggles with on 12MB files.
  const strings: string[] = [];
  let result = '';
  let i = 0;
  const len = source.length;

  while (i < len) {
    const ch = source[i];

    // Single-line comment
    if (ch === '/' && i + 1 < len && source[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      result += source.slice(start, i);
      continue;
    }

    // Multi-line comment
    if (ch === '/' && i + 1 < len && source[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < len && !(source[i] === '*' && i + 1 < len && source[i + 1] === '/')) i++;
      i += 2; // skip */
      result += source.slice(start, i);
      continue;
    }

    // Regex literal — tricky to distinguish from division. Heuristic:
    // `/` starts a regex when it follows a statement-boundary character,
    // OR one of the keywords that are followed by an expression rather
    // than a value (return, typeof, throw, void, delete, new, in, of,
    // instanceof, yield, await). Without the keyword set, a literal
    // like `return /'"/.test(x)` is parsed as division + string, and
    // the scanner swallows thousands of chars into a fake string —
    // corrupting every subsequent step of the transform.
    if (ch === '/' && i + 1 < len && source[i + 1] !== '/' && source[i + 1] !== '*') {
      // Check if this is a regex by looking at the preceding non-space char
      let j = result.length - 1;
      while (j >= 0 && (result[j] === ' ' || result[j] === '\t')) j--;
      const prevChar = j >= 0 ? result[j] : '\n';
      let isRegex = prevChar === '=' || prevChar === '(' || prevChar === '['
        || prevChar === '!' || prevChar === '&' || prevChar === '|'
        || prevChar === '?' || prevChar === ':' || prevChar === ','
        || prevChar === ';' || prevChar === '{' || prevChar === '}'
        || prevChar === '\n' || prevChar === '~' || prevChar === '^'
        || prevChar === '<' || prevChar === '>';
      // Keyword check: walk backward over identifier chars, then compare
      // the resulting identifier against the "regex-starts-expression"
      // keyword set.
      if (!isRegex && j >= 0 && /[\w$]/.test(result[j])) {
        let kEnd = j + 1;
        while (j >= 0 && /[\w$]/.test(result[j])) j--;
        const ident = result.slice(j + 1, kEnd);
        if (
          ident === 'return' || ident === 'typeof' || ident === 'throw'
          || ident === 'void' || ident === 'delete' || ident === 'new'
          || ident === 'in' || ident === 'of' || ident === 'instanceof'
          || ident === 'yield' || ident === 'await' || ident === 'do'
          || ident === 'else' || ident === 'case'
        ) {
          isRegex = true;
        }
      }
      if (isRegex) {
        const start = i;
        i++; // skip opening /
        // Track character classes: a `/` inside `[...]` is NOT a
        // regex terminator. Vite's deepImportRE is exactly `/[^/]+/`
        // which without this tracking causes the scanner to close
        // the regex halfway, corrupting thousands of subsequent chars.
        let inClass = false;
        while (i < len) {
          const rc = source[i];
          if (rc === '\\') { i += 2; continue; }
          if (rc === '[') { inClass = true; i++; continue; }
          if (rc === ']' && inClass) { inClass = false; i++; continue; }
          if (rc === '/' && !inClass) { i++; break; }
          i++;
        }
        // Skip flags (g, i, m, s, u, y)
        while (i < len && /[gimsuy]/.test(source[i])) i++;
        strings.push(source.slice(start, i));
        result += `__BSTR_${strings.length - 1}__`;
        continue;
      }
    }

    // Template literal
    if (ch === '`') {
      const start = i;
      i++; // skip opening backtick
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '`') { i++; break; }
        // Skip template expressions ${...}
        if (source[i] === '$' && i + 1 < len && source[i + 1] === '{') {
          i += 2;
          let depth = 1;
          while (i < len && depth > 0) {
            if (source[i] === '{') depth++;
            else if (source[i] === '}') depth--;
            else if (source[i] === '\\') i++;
            i++;
          }
          continue;
        }
        i++;
      }
      strings.push(source.slice(start, i));
      result += `__BSTR_${strings.length - 1}__`;
      continue;
    }

    // Double-quoted string
    if (ch === '"') {
      const start = i;
      i++; // skip opening quote
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '"') { i++; break; }
        i++;
      }
      strings.push(source.slice(start, i));
      result += `__BSTR_${strings.length - 1}__`;
      continue;
    }

    // Single-quoted string
    if (ch === "'") {
      const start = i;
      i++; // skip opening quote
      while (i < len) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === "'") { i++; break; }
        i++;
      }
      strings.push(source.slice(start, i));
      result += `__BSTR_${strings.length - 1}__`;
      continue;
    }

    // Regular character
    result += ch;
    i++;
  }

  // Step 2: Transform import statements. Since all strings are now
  // placeholders, any remaining `import` keyword is a real statement.
  //
  // ORDER MATTERS. We must handle the more specific patterns BEFORE the
  // plainer ones — otherwise `import X from '...'` eats the `X` out of
  // `import X, { a } from '...'` and leaves a dangling `{ a } from …`.

  let tmpCounter = 0;

  // import X, { a, b as c } from __BSTR_N__   (mixed default + named)
  // Used heavily by Vite's `dist/node/chunks/*` bundles, e.g.
  //   import fs, { existsSync, promises, readFileSync } from "node:fs";
  result = result.replace(
    /\bimport\s+([$\w]+)\s*,\s*\{([^}]+)\}\s*from\s*__BSTR_(\d+)__\s*;?/g,
    (_m, defaultName: string, bindings: string, idx: string) => {
      const spec = strings[parseInt(idx)].slice(1, -1);
      const tmp = `__bimp_${tmpCounter++}`;
      const parts = bindings.split(',').map((n: string) => {
        const kv = n.trim().split(/\s+as\s+/);
        return kv.length === 2 ? `${kv[0].trim()}: ${kv[1].trim()}` : kv[0].trim();
      });
      // Resolve the default via the standard __esModule dance so that
      // consumers that rely on `import fs from "node:fs"` (default) see
      // the module object, matching Node's interop rules.
      return (
        `const ${tmp} = require("${spec}");` +
        `const ${defaultName} = ${tmp} != null && ${tmp}.default !== undefined ? ${tmp}.default : ${tmp};` +
        `const { ${parts.join(', ')} } = ${tmp};`
      );
    }
  );

  // import X, * as NS from __BSTR_N__   (mixed default + namespace)
  result = result.replace(
    /\bimport\s+([$\w]+)\s*,\s*\*\s*as\s+([$\w]+)\s+from\s*__BSTR_(\d+)__\s*;?/g,
    (_m, defaultName: string, nsName: string, idx: string) => {
      const spec = strings[parseInt(idx)].slice(1, -1);
      const tmp = `__bimp_${tmpCounter++}`;
      return (
        `const ${tmp} = require("${spec}");` +
        `const ${defaultName} = ${tmp} != null && ${tmp}.default !== undefined ? ${tmp}.default : ${tmp};` +
        `const ${nsName} = ${tmp};`
      );
    }
  );

  // import { a, b as c } from __BSTR_N__
  result = result.replace(
    /\bimport\s*\{([^}]+)\}\s*from\s*__BSTR_(\d+)__\s*;?/g,
    (_m, bindings: string, idx: string) => {
      const spec = strings[parseInt(idx)].slice(1, -1);
      const parts = bindings.split(',').map((n: string) => {
        const kv = n.trim().split(/\s+as\s+/);
        return kv.length === 2 ? `${kv[0].trim()}: ${kv[1].trim()}` : kv[0].trim();
      });
      return `const { ${parts.join(', ')} } = require("${spec}");`;
    }
  );

  // import * as X from __BSTR_N__
  result = result.replace(
    /\bimport\s*\*\s*as\s+([$\w]+)\s+from\s*__BSTR_(\d+)__\s*;?/g,
    (_m, name: string, idx: string) => {
      const spec = strings[parseInt(idx)].slice(1, -1);
      return `const ${name} = require("${spec}");`;
    }
  );

  // import X from __BSTR_N__
  result = result.replace(
    /\bimport\s+([$\w]+)\s+from\s*__BSTR_(\d+)__\s*;?/g,
    (_m, name: string, idx: string) => {
      const spec = strings[parseInt(idx)].slice(1, -1);
      return `const ${name} = require("${spec}");`;
    }
  );

  // import __BSTR_N__   (side-effect)
  result = result.replace(
    /\bimport\s+__BSTR_(\d+)__\s*;?/g,
    (_m, idx: string) => {
      const spec = strings[parseInt(idx)].slice(1, -1);
      return `require("${spec}");`;
    }
  );

  // export * from __BSTR_N__   (namespace re-export)
  result = result.replace(
    /\bexport\s*\*\s*from\s*__BSTR_(\d+)__\s*;?/g,
    (_m, idx: string) => {
      const spec = strings[parseInt(idx)].slice(1, -1);
      const tmp = `__star_${tmpCounter++}`;
      return (
        `const ${tmp} = require("${spec}");` +
        `Object.keys(${tmp}).forEach(k => { if (k !== 'default') Object.defineProperty(exports, k, { get: () => ${tmp}[k], enumerable: true }); });`
      );
    }
  );

  // export { a, b as c } from __BSTR_N__   (named re-export)
  result = result.replace(
    /\bexport\s*\{([^}]+)\}\s*from\s*__BSTR_(\d+)__\s*;?/g,
    (_m, names: string, idx: string) => {
      const spec = strings[parseInt(idx)].slice(1, -1);
      const tmp = `__reexp_${tmpCounter++}`;
      const lines = [`const ${tmp} = require("${spec}");`];
      for (const n of names.split(',')) {
        const kv = n.trim().split(/\s+as\s+/);
        const src = kv[0].trim();
        const dst = kv.length === 2 ? kv[1].trim() : src;
        const accessor = src === 'default'
          ? `(${tmp}.default !== undefined ? ${tmp}.default : ${tmp})`
          : `${tmp}.${src}`;
        lines.push(`Object.defineProperty(exports, '${dst}', { get: () => ${accessor}, enumerable: true });`);
      }
      return lines.join(' ');
    }
  );

  // Step 2b: Rewrite every bare `import.meta` that survived the earlier
  // passes. By this point `import.meta` is only reachable as real code
  // (strings are placeholders), so a simple global substitution is safe.
  //
  // We replace the WHOLE expression with an object literal that carries
  // the fields bundlers actually probe:
  //   .url     → set by node-runtime's narrower regex to a file:// URL,
  //              but any bare reference picks up the placeholder '';
  //              the runtime rewrites .url separately on a per-file
  //              basis so __filename is in scope.
  //   .env     → empty object (Vite normally populates this at build
  //              time; at runtime we just need the reference to exist).
  //   .hot     → undefined (HMR is a Phase 5 concern; guests already
  //              guard `if (import.meta.hot)` so undefined is correct).
  //   .resolve → identity function fallback.
  //
  // Order: we do this AFTER string protection so user strings like
  //   "import.meta is not available"
  // don't get mangled.
  result = result.replace(
    /\bimport\.meta\b/g,
    "({ url: (typeof __filename !== 'undefined' ? 'file://' + __filename : ''), env: {}, hot: undefined, resolve: (s) => s })"
  );

  // Step 3: Restore all string literals
  result = result.replace(/__BSTR_(\d+)__/g, (_m, idx: string) => strings[parseInt(idx)]);

  return result;
}

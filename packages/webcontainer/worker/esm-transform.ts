/**
 * Minimal ESM → CJS source transform.
 *
 * Detects import/export syntax in JavaScript source code and rewrites
 * it to CommonJS require/exports. This lets the CJS-only Node runtime
 * load modules that ship as ESM.
 *
 * Supported patterns:
 *   import X from 'y'               → const X = (auto-extract .default)
 *   import { a, b } from 'y'        → const { a, b } = require('y')
 *   import * as X from 'y'          → const X = require('y')
 *   import 'y'                      → require('y')
 *   export default X                → exports.default = X
 *   export { a, b }                 → Object.defineProperty(exports, ...)
 *   export const/let/var NAME = ... → const NAME = ...; exports.NAME = NAME
 *   export function NAME(...)       → function NAME(...); exports.NAME = NAME
 *   export class NAME               → class NAME; exports.NAME = NAME
 *
 * Not handled (intentionally — too complex for a line-by-line transform):
 *   - Dynamic import()
 *   - export * from 'y' (re-exports)
 *   - import.meta
 *   - Top-level await
 */

/**
 * Returns true if the source appears to use ESM import/export syntax.
 * Quick regex check — false positives are OK (the transform is safe
 * on CJS code that happens to mention "import" in a string).
 */
export function looksLikeESM(source: string): boolean {
  // Check for ESM syntax at line start OR at statement boundaries
  // (minified code may have export{...} mid-line after ;}).
  // Also detect bare `import.meta` usage — Vite's
  // loadConfigFromBundledFile produces a .mjs bundle where esbuild
  // has already inlined every import/export but left `import.meta`
  // untouched. Without this branch, the bundle falls through to
  // CJS eval and throws `SyntaxError: Cannot use 'import.meta'
  // outside a module` in V8.
  return /^(import\s+|export\s+|export\s*\{|export\s+default\s)/m.test(source)
    || /[;}\)]\s*export\s*\{/.test(source)
    // PG-3 L8am: also detect mid-line `}export function/const/let/var`
    // (clsx/dist/clsx.mjs is single-line minified with
    // `function r(){...}export function clsx(){...}module.exports=...`).
    || /[;}\)]\s*export\s+(function|const|let|var|default|async)\s/.test(source)
    // export-star barrels, incl. minified `export*from"x";` with NO space
    // after `export` (lit / @lit/reactive-element ship dozens of these:
    // `export*from"lit-html/async-directive.js";`). The `^export\s+`
    // branch above requires whitespace, so `export*` slipped past the
    // gate untransformed and reached V8 as raw ESM -> `Cannot use import
    // statement outside a module` / `Unexpected token 'export'`.
    // `import*as ns from"y"` is the symmetric minified import-star form.
    || /(^|[;}\)])\s*export\s*\*/m.test(source)
    || /(^|[;}\)])\s*import\s*\*/m.test(source)
    || /\bimport\.meta\b/.test(source);
}

/**
 * Transform ESM source to CJS. Each line is processed independently
 * (no AST parsing), which is fast but means multi-line import/export
 * statements won't be caught. In practice, most npm ESM builds use
 * single-line statements.
 */
export function transformESMtoCJS(source: string): string {
  // Pre-pass: join multi-line import statements into single lines.
  // Handles: import {\n  a,\n  b,\n} from 'y';
  source = source.replace(
    /import\s*\{([^}]*)\}\s*from/gs,
    (match, names) => `import {${names.replace(/\n/g, ' ').replace(/\s+/g, ' ')}} from`
  );

  const lines = source.split('\n');
  const transformed: string[] = [];
  const exportedNames: string[] = [];

  for (const rawLine of lines) {
    // PG-3 L8al: minified ESM often has `export{a as b,c as d};` mid-line
    // after a function body — e.g. clsx/dist/clsx.mjs ends with
    //   `function r(e){...}export{r as clsx,r as default};`
    // Our per-line regex tests below all require `^...$` (whole-line
    // matches), so the trailing export is missed and V8 eval fails with
    // 'Unexpected token export'. Pre-split the line: extract the trailing
    // `;export{...};?` segment (if any) onto its own line so the per-line
    // matchers below can process it normally.
    let line = rawLine;
    // PG-3 L8al/L8am: split a line that has STUFF followed by an
    // export statement. clsx/dist/clsx.mjs ships as:
    //   function r(){...}export function clsx(){...}module.exports=clsx;
    // Pre-split into "function r(){...}" + "export function clsx(){...}"
    // + "module.exports=..." so the per-line matchers can process each.
    const midLineExportObj = line.match(/^(.*?[;}])\s*(export\s*\{[^}]*\}\s*;?)\s*(.*)$/);
    if (midLineExportObj && !line.trimStart().startsWith('export')) {
      transformed.push(midLineExportObj[1]);
      line = midLineExportObj[2];
      if (midLineExportObj[3]) transformed.push(midLineExportObj[3]);
    }
    const midLineExportDecl = line.match(/^(.*?[;}])\s*(export\s+(?:function|const|let|var|default|async)\s+.*?[;}])\s*(.*)$/);
    if (midLineExportDecl && !line.trimStart().startsWith('export')) {
      transformed.push(midLineExportDecl[1]);
      line = midLineExportDecl[2];
      if (midLineExportDecl[3]) transformed.push(midLineExportDecl[3]);
    }
    const trimmed = line.trim();

    // PG-3 L8ao: identifier captures below use `[$\w]+` instead of
    // `\w+` so names with `$` are accepted. Vite's
    // loadConfigFromBundledFile output for Remix
    // (vite.config.js.timestamp-*.mjs, ~69 MB) contains lines like
    //   import require$$0 from "path";
    //   import require$$0__default from "fs";
    // produced by esbuild for CJS interop helpers. `\w+` excludes `$`,
    // so these slipped through unrewritten and V8 threw 'Cannot use
    // import statement outside a module' inside our CJS wrapper.
    // Captured via the L8ao-investigation diagnostic
    // (node-runtime.ts:reportModuleEvalFailure path).
    // import X, { a, b } from 'y'  (mixed default + named)
    const mixedImport = trimmed.match(
      /^import\s+([$\w]+)\s*,\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]\s*;?\s*$/
    );
    if (mixedImport) {
      const [, defaultName, names, specifier] = mixedImport;
      const bindings = names.split(',').map((n) => {
        const parts = n.trim().split(/\s+as\s+/);
        return parts.length === 2
          ? `${parts[0].trim()}: ${parts[1].trim()}`
          : parts[0].trim();
      });
      transformed.push(`const _imp_${transformed.length} = require('${specifier}');`);
      transformed.push(`const ${defaultName} = _imp_${transformed.length - 1} && _imp_${transformed.length - 1}.__esModule ? _imp_${transformed.length - 1}.default : _imp_${transformed.length - 1};`);
      transformed.push(`const { ${bindings.join(', ')} } = _imp_${transformed.length - 2};`);
      continue;
    }

    // import X from 'y'
    const defaultImport = trimmed.match(
      /^import\s+([$\w]+)\s+from\s+['"]([^'"]+)['"]\s*;?\s*$/
    );
    if (defaultImport) {
      const [, name, specifier] = defaultImport;
      transformed.push(
        `const ${name} = (function() { const _m = require('${specifier}'); return _m && _m.__esModule ? _m.default : _m; })();`
      );
      continue;
    }

    // import { a, b } from 'y'  OR  import { a as b } from 'y'
    const namedImport = trimmed.match(
      /^import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]\s*;?\s*$/
    );
    if (namedImport) {
      const [, names, specifier] = namedImport;
      const bindings = names.split(',').map((n) => {
        const parts = n.trim().split(/\s+as\s+/);
        return parts.length === 2
          ? `${parts[0].trim()}: ${parts[1].trim()}`
          : parts[0].trim();
      });
      transformed.push(`const { ${bindings.join(', ')} } = require('${specifier}');`);
      continue;
    }

    // import * as X from 'y'
    const namespaceImport = trimmed.match(
      /^import\s+\*\s+as\s+([$\w]+)\s+from\s+['"]([^'"]+)['"]\s*;?\s*$/
    );
    if (namespaceImport) {
      const [, name, specifier] = namespaceImport;
      transformed.push(`const ${name} = require('${specifier}');`);
      continue;
    }

    // import 'y' (side-effect)
    const bareImport = trimmed.match(/^import\s+['"]([^'"]+)['"]\s*;?\s*$/);
    if (bareImport) {
      transformed.push(`require('${bareImport[1]}');`);
      continue;
    }

    // export * from 'module'  (namespace re-export)
    const exportStar = trimmed.match(/^export\s*\*\s*from\s*['"]([^'"]+)['"]\s*;?\s*$/);
    if (exportStar) {
      const tmpVar = `__star_${transformed.length}`;
      transformed.push(`const ${tmpVar} = require('${exportStar[1]}');`);
      transformed.push(`Object.keys(${tmpVar}).forEach(k => { if (k !== 'default') Object.defineProperty(exports, k, { get: () => ${tmpVar}[k], enumerable: true }); });`);
      continue;
    }

    // export default EXPR
    const exportDefault = trimmed.match(/^export\s+default\s+(.+)$/);
    if (exportDefault) {
      const expr = exportDefault[1].replace(/;$/, '');
      transformed.push(`exports.default = ${expr};`);
      exportedNames.push('__default__');
      continue;
    }

    // export { a, b } from 'module'  (re-exports)
    const exportFrom = trimmed.match(/^export\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]\s*;?\s*$/);
    if (exportFrom) {
      const [, names, specifier] = exportFrom;
      const tmpVar = `__reexport_${transformed.length}`;
      transformed.push(`const ${tmpVar} = require('${specifier}');`);
      for (const n of names.split(',')) {
        const parts = n.trim().split(/\s+as\s+/);
        const importName = parts[0].trim();
        const exportName = parts.length === 2 ? parts[1].trim() : importName;
        // Handle 'default as X' pattern
        const accessor = importName === 'default' ? `(${tmpVar}.default !== undefined ? ${tmpVar}.default : ${tmpVar})` : `${tmpVar}.${importName}`;
        transformed.push(
          `Object.defineProperty(exports, '${exportName}', { get: () => ${accessor}, enumerable: true });`
        );
      }
      continue;
    }

    // export { a, b, c }
    const exportNamed = trimmed.match(/^export\s*\{([^}]+)\}\s*;?\s*$/);
    if (exportNamed) {
      const names = exportNamed[1].split(',').map((n) => n.trim());
      for (const n of names) {
        const parts = n.split(/\s+as\s+/);
        const localName = parts[0].trim();
        const exportName = parts.length === 2 ? parts[1].trim() : localName;
        transformed.push(
          `Object.defineProperty(exports, '${exportName}', { get: () => ${localName}, enumerable: true });`
        );
      }
      continue;
    }

    // export const/let/var NAME = ...
    const exportDecl = trimmed.match(
      /^export\s+(const|let|var)\s+([$\w]+)\s*=\s*(.+)$/
    );
    if (exportDecl) {
      const [, keyword, name, init] = exportDecl;
      transformed.push(`${keyword} ${name} = ${init}`);
      exportedNames.push(name);
      continue;
    }

    // export function NAME(...)
    const exportFunc = trimmed.match(/^export\s+function\s+([$\w]+)/);
    if (exportFunc) {
      transformed.push(line.replace(/^(\s*)export\s+/, '$1'));
      exportedNames.push(exportFunc[1]);
      continue;
    }

    // export class NAME
    const exportClass = trimmed.match(/^export\s+class\s+([$\w]+)/);
    if (exportClass) {
      transformed.push(line.replace(/^(\s*)export\s+/, '$1'));
      exportedNames.push(exportClass[1]);
      continue;
    }

    // Pass through unchanged
    transformed.push(line);
  }

  // Append exports for named declarations
  for (const name of exportedNames) {
    if (name === '__default__') continue;
    transformed.push(`exports.${name} = ${name};`);
  }

  if (exportedNames.length > 0) {
    transformed.push('exports.__esModule = true;');
  }

  return transformed.join('\n');
}

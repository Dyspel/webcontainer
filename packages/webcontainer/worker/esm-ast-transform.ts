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

export function transformESMtoCJSViaAst(source: string): string {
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
        patches.push(rewriteImport(node as ImportDeclaration));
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
        patches.push(...rewriteNamedExport(node as ExportNamedDeclaration, source, hoisted, renamedRedecls));
        return;
      case 'ExportDefaultDeclaration':
        patches.push(...rewriteDefaultExport(node as ExportDefaultDeclaration, source));
        return;
      case 'ExportAllDeclaration':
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
        const ie = node as ImportExpression;
        const spec = source.slice(ie.source.start, ie.source.end);
        const fileDir = dirAtOffset(vfsRanges, ie.start);
        const fromDirExpr = fileDir !== null
          ? JSON.stringify(fileDir)
          : '__dirname';
        patches.push({
          start: ie.start,
          end: ie.end,
          text: `(globalThis.__wc_importESM ? globalThis.__wc_importESM(${spec}, ${fromDirExpr}) : Promise.resolve().then(() => require(${spec})))`,
        });
        return;
      }
      default:
        return;
    }
    // suppress-unused
    void parent;
  });

  // Third pass: when a top-level redecl renamed `const module = X` to
  // `const __wc_redecl_module = X`, every subsequent bare-identifier
  // reference to `module` in the same file also needs to point at the
  // renamed binding. Otherwise `export { module as m }` (and any other
  // value-position `module` usage) silently resolves to the wrapper's
  // CJS module parameter.
  if (renamedRedecls.size > 0) {
    walk(ast, (node, parent) => {
      if (node.type !== 'Identifier') return;
      const id = node as unknown as Identifier;
      if (!renamedRedecls.has(id.name)) return;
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

  const patched = applyPatches(source, patches);
  if (hoisted.length > 0) {
    return hoisted.join(' ') + '\n' + patched;
  }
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

function rewriteImport(node: ImportDeclaration): Patch {
  const spec = JSON.stringify(node.source.value);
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

  // Side-effect only
  if (!defaultBinding && !namespaceBinding && namedBindings.length === 0) {
    return { start: node.start, end: node.end, text: `require(${spec});` };
  }

  const lines: string[] = [`const ${tmp} = require(${spec});`];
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
    const parts = namedBindings.map(({ imported, local }) =>
      imported === local ? imported : `${imported}: ${local}`
    );
    lines.push(`const { ${parts.join(', ')} } = ${tmp};`);
  }
  return { start: node.start, end: node.end, text: lines.join(' ') };
}

function rewriteNamedExport(
  node: ExportNamedDeclaration,
  source: string,
  hoisted: string[],
  renamedRedecls: Set<string> = new Set(),
): Patch[] {
  const renameRef = (n: string): string => renamedRedecls.has(n) ? `__wc_redecl_${n}` : n;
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
        if (!d.id || d.id.type !== 'Identifier') continue;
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
    const spec = JSON.stringify(node.source.value);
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
  const spec = JSON.stringify(node.source.value);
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

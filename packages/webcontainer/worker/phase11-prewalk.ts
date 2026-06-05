/**
 * Phase 11 FINAL — import-graph pre-walk.
 *
 * esbuild-wasm's `transform()` is async; the kernel's `require()`
 * is sync. The cache in worker/builtins/esbuild-stub.ts bridges
 * them — but only if the cache is populated BEFORE the sync
 * require chain starts.
 *
 * This module performs the population. Called from executeScript /
 * executeCode at the top of the async entry, it:
 *   1. Reads the entry source.
 *   2. Regex-scans for `require('./...')`, `import ... from './...'`,
 *      `import('./...')`, and bare imports that end in .ts/.tsx/.jsx.
 *   3. For every reachable .ts/.tsx/.jsx file, reads its source and
 *      calls `globalThis.__wc_esbuild_sync.prewarm(source, loader)`.
 *   4. Recurses through that file's own imports.
 *   5. Awaits every prewarm call, so when the sync require chain
 *      starts, every .ts/.tsx/.jsx file already has a cache entry.
 *
 * Design notes (alternative bridges considered + ruled out):
 *   - Defer-at-require: yield from inside the sync require, await
 *     the transform, resume. Requires generator-based require or
 *     fiber-style suspend — not available in V8 and would break
 *     every existing caller that holds onto require()'s sync return.
 *   - Full async require: refactor every `require()` callsite in
 *     the kernel to `await require()`. Massive blast radius; would
 *     break every guest .js file that does `const x = require()`
 *     at top level.
 *   - Pre-walk (this approach): host-side async pass before the
 *     guest's require chain starts. Zero blast radius — the sync
 *     require contract is preserved; only the wrapper around it
 *     becomes async.
 *
 * Cycle handling: visited set keyed on absolute path. A → B → A
 * stops at the second visit. Missing files (resolve errors) are
 * skipped silently — the real require will surface them naturally.
 */

interface PrewalkRpc {
  fsReadFileUtf8: (path: string) => string;
  // Optional kernel node-resolve. When present, the walk also follows
  // BARE specifiers (e.g. `require('some-pkg')`) into their resolved
  // entry so a package whose main/exports points at a .ts/.tsx/.jsx
  // file gets pre-warmed. The concrete KernelRpc passed by the runtime
  // already implements this; older RPC adapters that don't are fine —
  // the walk just keeps following relative specifiers as before.
  nodeResolve?: (specifier: string, fromDir: string) => { type: 'builtin' | 'file' | 'notFound'; path: string; error?: string };
}

interface EsbuildSync {
  lookup: (s: string, l: 'ts' | 'tsx' | 'jsx') => { code: string; map: string } | null;
  prewarm: (s: string, l: 'ts' | 'tsx' | 'jsx') => Promise<{ code: string; map: string }>;
}

type Loader = 'ts' | 'tsx' | 'jsx';

const LOADER_FOR_EXT: Record<string, Loader> = {
  ts: 'ts',
  tsx: 'tsx',
  jsx: 'jsx',
};

function loaderForPath(p: string): Loader | null {
  const dotIdx = p.lastIndexOf('.');
  if (dotIdx < 0) return null;
  const ext = p.slice(dotIdx + 1).toLowerCase();
  return LOADER_FOR_EXT[ext] ?? null;
}

/**
 * Pull every relative-path string out of a source's require()
 * and import statements. Conservative regex — won't catch dynamic
 * computed specifiers (`require(varName)`), but those can't be
 * resolved at pre-walk time anyway.
 */
function extractRelativeSpecifiers(src: string): string[] {
  const specs = new Set<string>();
  // require('./x') / require("./x") / require(`./x`)
  const reqRe = /\brequire\s*\(\s*['"`]([./][^'"`]*?)['"`]\s*\)/g;
  // import ... from './x' / import('./x') / import './x'
  const importRe = /(?:\bimport\b(?:[^;'"{}]*?\bfrom\b\s*)?|\bimport\s*\()\s*['"]([./][^'"]*?)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = reqRe.exec(src)) !== null) specs.add(m[1]);
  while ((m = importRe.exec(src)) !== null) specs.add(m[1]);
  return Array.from(specs);
}

/**
 * Like extractRelativeSpecifiers but also returns BARE specifiers
 * (`require('pkg')`, `import x from 'pkg'`). Used when the walk has a
 * nodeResolve so it can follow bare requires into a package's TS
 * entry. Node builtins / bare deps that resolve to plain JS are
 * cheaply skipped downstream (loaderForPath null => no prewarm).
 */
function extractAllSpecifiers(src: string): string[] {
  const specs = new Set<string>();
  const reqRe = /\brequire\s*\(\s*['"`]([^'"`]+?)['"`]\s*\)/g;
  const importRe = /(?:\bimport\b(?:[^;'"{}]*?\bfrom\b\s*)?|\bimport\s*\()\s*['"]([^'"]+?)['"]/g;
  // `export { X } from './y.ts'` / `export * from './y.ts'` barrels —
  // common in TS index entries (e.g. stf-datatable's index.js re-exports
  // ./datatable.module.ts). Without this the TS re-export target never
  // gets pre-warmed and the sync require hits a cold transform cache.
  const exportFromRe = /\bexport\b[^;'"]*?\bfrom\b\s*['"]([^'"]+?)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = reqRe.exec(src)) !== null) specs.add(m[1]);
  while ((m = importRe.exec(src)) !== null) specs.add(m[1]);
  while ((m = exportFromRe.exec(src)) !== null) specs.add(m[1]);
  return Array.from(specs);
}

/**
 * Resolve a relative specifier from `fromPath` to an absolute
 * VFS path. Tries the literal path first; if no extension, tries
 * .ts / .tsx / .jsx. Returns the first path that exists in the
 * VFS (probed via the rpc's read). Returns null if none.
 */
function resolveRel(fromPath: string, spec: string, rpc: PrewalkRpc): string | null {
  // Resolve fromPath's directory + spec.
  const lastSlash = fromPath.lastIndexOf('/');
  const dir = lastSlash >= 0 ? fromPath.slice(0, lastSlash) : '';
  let p = spec;
  if (p.startsWith('./')) p = p.slice(2);
  // Compose; handle `../`.
  const parts = (dir + '/' + p).split('/');
  const out: string[] = [];
  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') { out.pop(); continue; }
    out.push(part);
  }
  const composed = '/' + out.join('/');
  const candidates = [
    composed,
    composed + '.ts',
    composed + '.tsx',
    composed + '.jsx',
    composed + '.js',
    composed + '/index.ts',
    composed + '/index.tsx',
    composed + '/index.jsx',
    composed + '/index.js',
  ];
  for (const c of candidates) {
    try {
      rpc.fsReadFileUtf8(c);
      return c;
    } catch { /* try next */ }
  }
  return null;
}

/**
 * Pre-warm every TS/JSX file reachable from `entryPath`. Returns
 * after every prewarm has settled (success or failure).
 *
 * The walk treats `entryPath` itself as a source — if it's a
 * .ts/.tsx/.jsx file, it's pre-warmed too. If `entryPath` is plain
 * .js, the walk still visits its require/import targets and
 * pre-warms any TS reachable from them.
 *
 * The `entrySource` parameter lets callers pre-fetch the entry to
 * avoid a double-read; pass null to have the walker read it.
 */
export async function prewalkTsImports(
  rpc: PrewalkRpc,
  entryPath: string,
  entrySource: string | null,
): Promise<{ visited: number; prewarmed: number }> {
  // Phase 11 — fast no-op path. If the entry source mentions no
  // .ts/.tsx/.jsx specifier AND the entry path itself isn't TS,
  // skip the whole dance — no dynamic imports, no allocations.
  // This keeps non-TS scripts (the majority of test fixtures and
  // production node calls) free of pre-walk overhead.
  {
    if (loaderForPath(entryPath) === null) {
      // Read entry source if not provided so we can scan it.
      let src = entrySource;
      if (src === null) {
        try { src = rpc.fsReadFileUtf8(entryPath); } catch { src = ''; }
      }
      // Bail only when the entry source neither mentions a TS
      // specifier NOR require/import-s any specifier. A bare
      // `require('pkg')` (no TS token) can still resolve to a TS
      // entry, so we must not skip the walk in that case.
      const hasTsToken = /\.(?:ts|tsx|jsx)\b/.test(src);
      const hasAnySpecifier = /\b(?:require|import)\b\s*[(]?\s*['"`]/.test(src);
      if (!hasTsToken && !hasAnySpecifier) {
        return { visited: 0, prewarmed: 0 };
      }
    }
  }

  // Phase 11 — ensure the source-map stack remapper is installed
  // before any TS file gets transformed. Side-effect import on
  // first call; the module installs Error.prepareStackTrace at
  // load time so subsequent throws get remapped.
  try { await import('./phase11-stack-mapper.js'); } catch { /* non-fatal */ }

  // The cache infra is closure-local to createEsbuildModule(). It
  // exposes itself on globalThis at factory time. The runtime calls
  // createEsbuildModule() during NodeRuntime construction — but
  // pre-walk runs BEFORE NodeRuntime is constructed. So we eagerly
  // invoke the factory here to ensure the cache bridge exists, then
  // pick it up off globalThis. Safe to call repeatedly — each call
  // re-installs the bridge but `_reset()` is only called from tests.
  let syncMaybe = (globalThis as { __wc_esbuild_sync?: EsbuildSync }).__wc_esbuild_sync;
  if (!syncMaybe) {
    try {
      const { createEsbuildModule } = await import('./builtins/esbuild-stub.js');
      // Pass a minimal vfs reader — we're not using the bundle path here.
      createEsbuildModule({ read: (p: string) => rpc.fsReadFileUtf8(p) });
      syncMaybe = (globalThis as { __wc_esbuild_sync?: EsbuildSync }).__wc_esbuild_sync;
    } catch { /* fallthrough — return no-op */ }
  }
  if (!syncMaybe) {
    return { visited: 0, prewarmed: 0 };
  }
  const sync: EsbuildSync = syncMaybe;

  const visited = new Set<string>();
  const prewarmPromises: Promise<unknown>[] = [];

  function walk(path: string, src: string): void {
    if (visited.has(path)) return;
    visited.add(path);

    const loader = loaderForPath(path);
    if (loader !== null) {
      // Skip if already cached.
      if (sync.lookup(src, loader) === null) {
        prewarmPromises.push(
          sync.prewarm(src, loader).catch(() => {
            // Swallow prewarm errors — the sync require will surface
            // the cache-miss with the right [wc:phase11] context.
          }),
        );
      }
    }

    // Recurse through specifiers. Relative specifiers resolve by
    // path arithmetic; bare specifiers (when an rpc.nodeResolve is
    // available) resolve through the kernel's node-resolve so a
    // package whose entry is .ts/.tsx/.jsx (or relatively re-exports
    // one) gets pre-warmed before the sync require chain runs.
    const fromDir = (() => {
      const i = path.lastIndexOf('/');
      return i > 0 ? path.slice(0, i) : '/';
    })();
    for (const spec of extractAllSpecifiers(src)) {
      let resolved: string | null = null;
      if (spec.startsWith('./') || spec.startsWith('../') || spec.startsWith('/')) {
        resolved = resolveRel(path, spec, rpc);
      } else if (rpc.nodeResolve) {
        try {
          const r = rpc.nodeResolve(spec, fromDir);
          if (r && r.type === 'file' && r.path) resolved = r.path;
        } catch { /* unresolvable bare specifier — skip */ }
      }
      if (resolved === null) continue;
      if (visited.has(resolved)) continue;
      let childSrc: string;
      try {
        childSrc = rpc.fsReadFileUtf8(resolved);
      } catch {
        continue;
      }
      walk(resolved, childSrc);
    }
  }

  // Read entry source if not provided.
  let src = entrySource;
  if (src === null) {
    try {
      src = rpc.fsReadFileUtf8(entryPath);
    } catch {
      return { visited: 0, prewarmed: 0 };
    }
  }

  walk(entryPath, src);

  // Await every prewarm settled (success or failure).
  await Promise.allSettled(prewarmPromises);

  return { visited: visited.size, prewarmed: prewarmPromises.length };
}

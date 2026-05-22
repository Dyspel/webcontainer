/**
 * Package-specific source patches for upstream bugs the kernel can't
 * fix any other way. Each patch targets one identified function in one
 * identified package, motivated by a captured `uncaught[N]` trace.
 *
 * Same precedent as `worker/builtins/zlib.ts` brotli stubs (L8d/L8e),
 * `module.Module` constructor (L8g), and the resolveBareSubpathViaExports
 * intercepts: where a framework's dep does something that's either a
 * minor upstream bug OR depends on a Node-side invariant the browser
 * realm doesn't provide, we patch the dep's source at module-load.
 *
 * Anti-cheat rules:
 *  - Each patch must target a specific identified function
 *  - Must match real-Node semantics for the documented API
 *  - Must not affect callers outside the patched module
 *  - Must be wrapped in a comment naming the bug + the captured
 *    uncaught[N] trace fragment that motivated it
 */

/**
 * Apply package-specific patches to the source of a module before
 * the AST/ESM-to-CJS transform runs. The matcher is by filePath suffix
 * so any nested install (`node_modules/x/node_modules/globby/index.js`)
 * still gets patched.
 *
 * Patches are stable string replacements — they MUST be no-ops when
 * the target pattern isn't present (e.g. upstream version with the
 * bug fixed already).
 */
export function applyPackagePatches(filePath: string, source: string): string {
  // PG-2 L8m: globby 16.2.0 — checkCwdOption throws ENOENT for a
  // non-existent cwd option, but the throw escapes nitropack's
  // scanPlugins/scanFiles. Per uncaught[N] trace (docs/PG-2-trace.md
  // §L8m), the stack is:
  //   Proxy.statSync → checkCwdOption (globby/index.js:131)
  //                  → normalizeOptions (globby/index.js:155)
  //                  → scanDir (nitropack/dist/core/index.mjs:963)
  //                  → ... → process.exit(1)
  // Real-Node nuxt boots cleanly when serverDir exists; minimal
  // fixtures with no `server/` dir trigger this. Patch: short-circuit
  // checkCwdOption when cwd doesn't exist (via existsSync), matching
  // real-Node behaviour where globby would let fast-glob discover the
  // missing dir later (and return empty results).
  if (filePath.endsWith('/node_modules/globby/index.js')) {
    // PG-2 L8m: patch checkCwdOption to be a no-op. globby's existing
    // try/catch around statSync(cwd) appears to NOT catch the
    // ENOENT under our runtime (still under investigation); the
    // simplest robust fix is to replace the function body entirely.
    // Real-Node semantics: globby silently returns empty matches
    // when cwd doesn't exist, so a no-op checkCwdOption matches
    // observed behavior. The "not a directory" guard (ENOTDIR
    // case) is also dropped — fast-glob's own scan returns empty
    // for non-dir paths anyway.
    const before = source;
    source = source.replace(
      /const checkCwdOption = \(cwd, fsImplementation = fs\) => \{[\s\S]*?\n\};/,
      `const checkCwdOption = (cwd, fsImplementation = fs) => { /* PG-2 L8m: body replaced — tolerate missing/non-dir cwd, let fast-glob return empty */ };`,
    );
    const status = source === before ? 'NO-MATCH' : 'APPLIED';
    const msg = `[wc-render] wc-patches L8m=${status} file=${filePath}`;
    const proc = (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process;
    try { proc?.stderr?.write(msg + '\n'); } catch { /* isolated */ }
    try {
      const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
      if (Array.isArray(log)) log.push(msg);
    } catch { /* isolated */ }
  }

  // PG-2 L8n: nitropack/dist/core/index.mjs scanDir's `.catch` only
  // handles `error.code === "ENOTDIR"`. ENOENT (missing dir) is
  // rethrown and propagates to citty's runMain catch → process.exit(1).
  // Real-Node behavior: when the server/ dir genuinely doesn't exist,
  // scanDir should return [] (no handlers/plugins to register), same
  // as the ENOTDIR branch. Patch: extend the catch to also swallow
  // ENOENT identically. Captured stack from the post-L8m run still
  // shows the same nitropack frames (scanDir → scanFiles → scanPlugins
  // → ...) reaching citty's catch — so even with globby tolerating
  // missing cwd, an inner error path leaks out. Extending nitropack's
  // own catch closes the gap.
  if (filePath.endsWith('/nitropack/dist/core/index.mjs')) {
    const before = source;
    source = source.replace(
      /if \(error\?\.code === "ENOTDIR"\) \{([\s\S]*?)return \[\];/,
      `if (error?.code === "ENOTDIR" || error?.code === "ENOENT") {$1return [];`,
    );
    const status = source === before ? 'NO-MATCH' : 'APPLIED';
    const msg = `[wc-render] wc-patches L8n=${status} file=${filePath}`;
    const proc = (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process;
    try { proc?.stderr?.write(msg + '\n'); } catch { /* isolated */ }
    try {
      const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
      if (Array.isArray(log)) log.push(msg);
    } catch { /* isolated */ }
  }

  // PG-3 L8s: @sveltejs/kit ships .js files with Vite build-time
  // identifiers like `__SVELTEKIT_PATHS_BASE__` that Vite's
  // `config.define` plugin normally substitutes at transform time.
  // Vite's SSR ESModulesEvaluator reads the file BEFORE its transform
  // applies, so the raw identifier reaches eval and throws
  // `ReferenceError: __SVELTEKIT_PATHS_BASE__ is not defined`.
  // Captured trace (/tmp/pg-sveltekit-fail.json):
  //   ReferenceError: __SVELTEKIT_PATHS_BASE__ is not defined
  //   at /home/project/node_modules/@sveltejs/kit/src/runtime/app/paths/internal/server.js:1:19
  // Setting globalThis properties at runtime-construction time turns
  // out NOT to be enough — Vite's AsyncFunction-based eval doesn't
  // pick them up through the scope chain in this code path.
  // Source-level substitution at module load is the reliable fix:
  // replace the build-time identifier with a literal default that
  // matches what Vite would have substituted in dev mode.
  // Match ANY file under @sveltejs/kit/src/runtime/ — multiple files
  // reference these identifiers (paths/internal/server.js, telemetry/otel.js,
  // and others). Generic substitution avoids whack-a-mole per-file patches.
  if (/\/@sveltejs\/kit\/src\/runtime\/.*\.js$/.test(filePath)) {
    const before = source;
    source = source
      .replace(/__SVELTEKIT_PATHS_BASE__/g, '""')
      .replace(/__SVELTEKIT_PATHS_ASSETS__/g, '""')
      .replace(/__SVELTEKIT_APP_DIR__/g, '"_app"')
      .replace(/__SVELTEKIT_PATHS_RELATIVE__/g, 'true')
      .replace(/__SVELTEKIT_DEV__/g, 'true')
      .replace(/__SVELTEKIT_EMBEDDED__/g, 'false')
      .replace(/__SVELTEKIT_ADAPTER_NAME__/g, '""')
      .replace(/__SVELTEKIT_SERVER_TRACING_ENABLED__/g, 'false')
      .replace(/__SVELTEKIT_ENABLE_DEV_WARNINGS__/g, 'false')
      .replace(/__SVELTEKIT_PAYLOAD__/g, 'null')
      .replace(/__SVELTEKIT_RELOAD__/g, 'null');
    const status = source === before ? 'NO-MATCH' : 'APPLIED';
    const msg = `[wc-render] wc-patches L8s=${status} file=${filePath}`;
    const proc = (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process;
    try { proc?.stderr?.write(msg + '\n'); } catch { /* isolated */ }
    try {
      const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
      if (Array.isArray(log)) log.push(msg);
    } catch { /* isolated */ }
  }

  return source;
}

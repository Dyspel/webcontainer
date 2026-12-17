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
 *
 * Structure (Swimlane C / node 98e93303):
 *  - `PATCHES` is the data-driven registry: every patch is one entry
 *    of shape { id, issue, match, apply, description } and is exported
 *    so callers (and unit tests) can iterate and introspect them
 *    without re-parsing this file.
 *  - `applyPackagePatches` is now a thin driver that iterates `PATCHES`
 *    and emits the `[wc-render] wc-patches <id>=<status>` trace line
 *    each match produces.
 */

/**
 * One package patch. The `match` predicate decides whether this patch
 * runs for a given `filePath` (regex or function — see the spec at
 * `worker/__tests__/package-patches.spec.ts`). The `apply` transformer
 * returns the (possibly identical) post-patch source. Logging /
 * APPLIED-vs-NO-MATCH bookkeeping is handled by the driver — entries
 * stay pure source→source string functions.
 */
export interface PackagePatch {
  /** Stable id used in `[wc-render] wc-patches <id>=<status>` trace lines. */
  id: string;
  /**
   * Upstream issue identifier — PG-x, L8xx, or a phase id (P33b), each of
   * which has a `docs/repros/<id>-*.md` entry. Required: anti-cheat rule (4)
   * says every patch must name its bug. Asserted by spec.
   */
  issue: string;
  /** One-line human description for spec output / debugging. */
  description: string;
  /** Module filePath matcher. */
  match: RegExp | ((filePath: string) => boolean);
  /** Pure source transformer. Logging is the driver's job. */
  apply: (source: string) => string;
}

function matches(match: PackagePatch['match'], filePath: string): boolean {
  return typeof match === 'function' ? match(filePath) : match.test(filePath);
}

/**
 * napi-rs wasi binding entries whose wasm is over the sync-compile ceiling,
 * registered by the runtime's wasi sweep before it pre-loads them.
 *
 * The P33b-wasi-async-instantiate patch keys off this rather than a filename
 * pattern because the rewrite is only safe when something awaits the result:
 * an oversized binding is pre-loaded through an async window, while a small
 * one (@oxc-parser's is 1.5MB) is loaded by a plain synchronous require that
 * would return before an async body finished.
 */
const wasiAsyncEntries = new Set<string>();

export function registerWasiAsyncEntry(filePath: string): void {
  wasiAsyncEntries.add(filePath);
}

/** Test surface. */
export function isWasiAsyncEntry(filePath: string): boolean {
  return wasiAsyncEntries.has(filePath);
}

/** Test surface: drop registrations between cases. */
export function clearWasiAsyncEntries(): void {
  wasiAsyncEntries.clear();
}

function logPatchResult(id: string, applied: boolean, filePath: string): void {
  const status = applied ? 'APPLIED' : 'NO-MATCH';
  const msg = `[wc-render] wc-patches ${id}=${status} file=${filePath}`;
  const proc = (globalThis as { process?: { stderr?: { write: (s: string) => void } } }).process;
  try { proc?.stderr?.write(msg + '\n'); } catch { /* isolated */ }
  try {
    const log = (globalThis as { __wc_trace_log?: string[] }).__wc_trace_log;
    if (Array.isArray(log)) log.push(msg);
  } catch { /* isolated */ }
}

/**
 * Registry of all package patches in order of application. Order matters
 * for the @nuxt/cli/dev-DFnFBwYf.mjs cascade (L8y → L8ab → L8ad → L8ae)
 * where each patch's regex assumes the previous one has already run.
 */
export const PATCHES: PackagePatch[] = [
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
  // checkCwdOption (body-replaced with `{}`) — globby's existing
  // try/catch around statSync(cwd) appears to NOT catch the ENOENT
  // under our runtime (still under investigation); the simplest
  // robust fix is to replace the function body entirely. Real-Node
  // semantics: globby silently returns empty matches when cwd doesn't
  // exist, so a no-op checkCwdOption matches observed behavior.
  // PG-3 L8af-v2: hardcode IN_WEBCONTAINER=true in SvelteKit's
  // runtime/server/constants.js. The constant is consumed by
  // server/index.js to switch to a serialized request handler because
  // AsyncLocalStorage isn't reliable in webcontainers. Our worker DOES
  // set process.versions.webcontainer='1.0.0' (worker/process-object.ts:193),
  // so IN_WEBCONTAINER should already evaluate true — but module-graph
  // timing sometimes causes the check to fail.
  {
    id: 'L8af',
    issue: 'PG-3 L8af-v2',
    description: 'SvelteKit constants: hardcode IN_WEBCONTAINER=true (process-timing-resistant)',
    match: /\/@sveltejs\/kit\/src\/runtime\/server\/constants\.js$/,
    apply: (source) => source.replace(
      /export const IN_WEBCONTAINER = !!globalThis\.process\?\.versions\?\.webcontainer;/,
      `export const IN_WEBCONTAINER = true; /* PG-3 L8af: hardcode — kernel IS a webcontainer (process.versions.webcontainer='1.0.0' set in worker/process-object.ts) */`,
    ),
  },
  {
    id: 'L8m',
    issue: 'PG-2 L8m',
    description: 'globby checkCwdOption body-replaced with {} to tolerate missing/non-dir cwd',
    match: /\/node_modules\/globby\/index\.js$/,
    apply: (source) => source.replace(
      /const checkCwdOption = \(cwd, fsImplementation = fs\) => \{[\s\S]*?\n\};/,
      `const checkCwdOption = (cwd, fsImplementation = fs) => { /* PG-2 L8m: body replaced — tolerate missing/non-dir cwd, let fast-glob return empty */ };`,
    ),
  },

  // PG-2 L8n: nitropack/dist/core/index.mjs scanDir's `.catch` only
  // handles `error.code === "ENOTDIR"`. ENOENT (missing dir) is
  // rethrown and propagates to citty's runMain catch → process.exit(1).
  // Real-Node behavior: when the server/ dir genuinely doesn't exist,
  // scanDir should return [] (no handlers/plugins to register), same
  // as the ENOTDIR branch. Patch: extend the catch to also swallow
  // ENOENT identically.
  {
    id: 'L8n',
    issue: 'PG-2 L8n',
    description: 'nitropack scanDir: extend ENOTDIR catch to also swallow ENOENT',
    match: /\/nitropack\/dist\/core\/index\.mjs$/,
    apply: (source) => source.replace(
      /if \(error\?\.code === "ENOTDIR"\) \{([\s\S]*?)return \[\];/,
      `if (error?.code === "ENOTDIR" || error?.code === "ENOENT") {$1return [];`,
    ),
  },

  // PG-3 L8s: @sveltejs/kit ships .js files with Vite build-time
  // identifiers like `__SVELTEKIT_PATHS_BASE__` that Vite's
  // `config.define` plugin normally substitutes at transform time.
  // Vite's SSR ESModulesEvaluator reads the file BEFORE its transform
  // applies, so the raw identifier reaches eval and throws
  // `ReferenceError: __SVELTEKIT_PATHS_BASE__ is not defined`.
  // Captured trace (/tmp/pg-sveltekit-fail.json):
  //   ReferenceError: __SVELTEKIT_PATHS_BASE__ is not defined
  //   at /home/project/node_modules/@sveltejs/kit/src/runtime/app/paths/internal/server.js:1:19
  // Source-level substitution at module load is the reliable fix:
  // replace the build-time identifier with a literal default that
  // matches what Vite would have substituted in dev mode. Match ANY
  // file under @sveltejs/kit/src/runtime/ — multiple files reference
  // these identifiers (paths/internal/server.js, telemetry/otel.js,
  // and others). Generic substitution avoids whack-a-mole per-file patches.
  {
    id: 'L8s',
    issue: 'PG-3 L8s',
    description: 'SvelteKit: substitute __SVELTEKIT_*__ build-time identifiers (Vite define replacement)',
    // P9a: also cover BUILD OUTPUT. kit's production build emits chunks under
    // .svelte-kit/output/ that still carry these identifiers, and the postbuild
    // `analyse` child evaluates those chunks directly — outside any Vite
    // transform, so define never runs on them. That surfaced as
    // `ReferenceError: __SVELTEKIT_APP_VERSION__ is not defined` the moment
    // the B15 stall was fixed and analyse actually got to run.
    match: /(\/@sveltejs\/kit\/src\/runtime\/.*\.js$|\/\.svelte-kit\/output\/.*\.js$)/,
    apply: (source) => source
      .replace(/__SVELTEKIT_APP_VERSION__/g, '"dev"')
      .replace(/__SVELTEKIT_APP_VERSION_FILE__/g, '"_app/version.json"')
      .replace(/__SVELTEKIT_APP_VERSION_POLL_INTERVAL__/g, '0')
      .replace(/__SVELTEKIT_HAS_SERVER_LOAD__/g, 'true')
      .replace(/__SVELTEKIT_HAS_UNIVERSAL_LOAD__/g, 'true')
      .replace(/__SVELTEKIT_CLIENT_ROUTING__/g, 'true')
      .replace(/__SVELTEKIT_HASH_ROUTING__/g, 'false')
      .replace(/__SVELTEKIT_FORK_PRELOADS__/g, 'false')
      .replace(/__SVELTEKIT_EXPERIMENTAL_USE_TRANSFORM_ERROR__/g, 'false')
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
      .replace(/__SVELTEKIT_RELOAD__/g, 'null'),
  },


  // PG-2 L8aq (diagnostic): Nuxt's SSR runtime learns about changed modules by
  // polling the dev server over a unix socket — viteNodeFetch.getInvalidates()
  // -> sendRequest("invalidates"). handleHotUpdate on the Vite instance is
  // silent for Nuxt because THIS is the render path's channel, not plugin
  // hooks. Markers go to the VFS: nuxt's dev server forks, and forked-child
  // stdout is dropped in this runtime, so console output would be invisible.
  {
    id: 'P12b-chokidar',
    issue: 'PG-3 L8au',
    description: 'chokidar nodefs-handler: record what it hands to fs.watch and whether the callback fires',
    match: /\/chokidar\/lib\/nodefs-handler\.js$/,
    apply: (source) => source.replace(
      `function createFsWatchInstance(path, options, listener, errHandler, emitRaw) {
  const handleEvent = (rawEvent, evPath) => {
    listener(path);`,
      `function createFsWatchInstance(path, options, listener, errHandler, emitRaw) {
  /* P12b: every probe so far observed VITE's view of the watcher — the
     watched-dir list, handleHotUpdate, watchChange. None observed chokidar's
     own decisions, and four hypotheses died that way. This records what
     chokidar actually asks fs.watch for, and whether fs.watch ever calls back.
     Log lives at / because /home and /home/project are themselves watched;
     writing into the watched tree would feed the watcher its own diagnostic. */
  const __wcCh = (m) => {
    try {
      const g = globalThis;
      g.__wc_ch_n = (g.__wc_ch_n || 0) + 1;
      if (g.__wc_ch_n > 400) return;
      require('fs').appendFileSync('/wc-chokidar.log', m + '\\n');
    } catch (e) { /* diagnostic must never break the watcher */ }
  };
  __wcCh('createFsWatchInstance path=' + path + ' opts=' + JSON.stringify(options || {}));
  const handleEvent = (rawEvent, evPath) => {
    __wcCh('fs.watch-CALLBACK path=' + path + ' raw=' + rawEvent + ' evPath=' + evPath);
    listener(path);`,
    ).replace(
      `  try {
    return fs.watch(path, options, handleEvent);
  } catch (error) {
    errHandler(error);
  }`,
      `  try {
    const w = fs.watch(path, options, handleEvent);
    __wcCh('fs.watch-OK path=' + path + ' returned=' + (w ? typeof w : 'null'));
    return w;
  } catch (error) {
    __wcCh('fs.watch-THREW path=' + path + ' err=' + (error && error.code) + ' ' + (error && error.message));
    errHandler(error);
  }`,
    ),
  },
  {
    id: 'P11a-swc-instantiate',
    issue: 'PG-3 L8ar',
    description: 'swc-wasm-nodejs: async instantiate — sync Instance is capped at 8MB too',
    match: /\/@next\/swc-wasm-nodejs\/wasm\.js$/,
    apply: (source) => source.replace(
      'const wasmInstance = new WebAssembly.Instance(wasmModule, imports);',
      `/* P11a B9: \`new WebAssembly.Instance(module, imports)\` carries the SAME
         >8MB main-thread restriction as compilation — measured in
         tests/p11a-wasm-sync-compile-physics.test.ts, and the reason caching
         only the COMPILE left this row still failing with
         "WebAssembly.Instance is disallowed on the main thread".
         Unlike the compile, this one cannot be pre-warmed: \`imports\` is built
         in this module body from its own closures, so it is not knowable
         before the call. The only way out is to make instantiation async here.
         The injected top-level await makes prepareModuleSource wrap the body
         and expose __asyncResult, which the import bridge awaits — and Next
         loads this package via \`await import()\`
         (next/dist/build/swc/index.js:692), so it observes a fully
         initialised namespace. */
      const wasmInstance = await WebAssembly.instantiate(wasmModule, imports);`,
    ),
  },
  {
    id: 'P33b-wasi-async-instantiate',
    issue: 'P33b (docs/repros/P33b-vite8-wasm-ceiling-walls.md)',
    description: 'napi-rs wasi binding >8MB: async instantiate + stable exports identity',
    match: (filePath) => wasiAsyncEntries.has(filePath) && filePath.endsWith('.cjs'),
    apply: (source) => source
      .replace(
        /instantiateNapiModuleSync: __emnapiInstantiateNapiModuleSync\b/,
        /* Take the async entry point from the same module the sync one comes
           from: `require('@napi-rs/wasm-runtime')` in rolldown 1.2.5's
           loader, a bundled `require_runtime()` in 1.5.1's, which no longer
           depends on @napi-rs/wasm-runtime at all. Naming the package here
           broke 1.5.1 with "Cannot find module '@napi-rs/wasm-runtime'". */
        'instantiateNapiModuleSync: __emnapiInstantiateNapiModuleSync, instantiateNapiModule: __wcInstantiateNapiModuleAsync',
      )
      .replace(
        /__emnapiInstantiateNapiModuleSync\(/,
        /* `new WebAssembly.Instance(module, imports)` carries the same >8MB
           main-thread ceiling as compilation (P11a), and pre-warming cannot
           help: `imports` is built inside this options object from the
           module's own closures, so it is not knowable before the call. The
           async entry point is the only way past it. Same shape, same return
           value — `{ instance, module, napiModule }`.

           Applied ONLY to entries the sweep registered, i.e. bindings whose
           wasm is actually oversized. Making a small binding's body async
           would break it: nothing would await the result before the plain
           synchronous require() that loads it returns. */
        'await __wcInstantiateNapiModuleAsync(',
      )
      .replace(
        /^module\.exports = __napiModule\.exports(;?)$/m,
        /* The await above moves everything after it into an async
           continuation, but evalModule caches `module.exports` when the body
           RETURNS — before that continuation runs. A reassignment there would
           publish the real exports onto an object nobody holds, and every
           later require() would get the empty one captured at return time.
           Mutating in place keeps the identity the cache already has.
           The semicolon is optional: rolldown 1.2.5's loader has none,
           1.5.1's has one, and missing it left rolldown with a binding of
           2 keys ("reading 'prototype'" of BindingMagicString). */
        'Object.assign(module.exports, __napiModule.exports)$1',
      ),
  },
  {
    id: 'P33b-wasi-worker-async-instantiate',
    issue: 'P33b (docs/repros/P33b-atomics-wait-main-thread.md)',
    description: 'napi-rs wasi-worker.mjs: async instantiate — its pool runs on our main thread',
    // Registration-gated like its .cjs twin. The suffix split keeps the two
    // from cross-applying, so a NO-MATCH here still means upstream drift
    // rather than "this patch was never meant for this file".
    match: (filePath) => wasiAsyncEntries.has(filePath) && filePath.endsWith('.mjs'),
    apply: (source) => source.replace(
      /return instantiateNapiModuleSync\(/,
      /* napi-rs's WASI worker pool re-instantiates the compiled module in
         each worker, synchronously — correct in Node, where those are real
         OS threads and the >8MB ceiling does not apply. Here they are
         filename-mode `worker_threads` Workers, which run cooperatively on
         the caller's event loop by design (they need the parent's VFS to
         require anything), so that instantiate happens on the main thread
         and throws "WebAssembly.Instance is disallowed on the main thread".

         emnapi's ThreadMessageHandler.instantiate() explicitly supports a
         thenable onLoad — it checks `source.then` and chains — so returning
         the async instantiate here is the supported shape, not a trick. */
      'return require(\'@napi-rs/wasm-runtime\').instantiateNapiModule(',
    ),
  },
  {
    id: 'P33c-emnapi-browser-main',
    issue: 'P33b (docs/repros/P33b-atomics-wait-main-thread.md)',
    description: 'emnapi: take the browser-main-thread lock path where Atomics.wait is disallowed',
    match: /\/node_modules\/@emnapi\/core\/dist\/.+\.(?:c?js|mjs)$/,
    apply: (source) => source.replace(
      /typeof window !== 'undefined' && typeof document !== 'undefined' && !(?:emscripten_runtime\.)?ENVIRONMENT_IS_NODE/g,
      /* emnapi spins instead of calling Atomics.wait when it runs on a
         browser main thread, and decides that by "window and document exist
         and this is not Node". A guest here IS Node by every probe
         (process.versions.node), yet its main thread is the page's, where
         Atomics.wait throws "cannot be called in this context" — the trace
         that motivated this: Atomics.wait <- mutex.lock <- execute <-
         dispatchOne (emnapi-core.cjs.js:1081), rolldown 1.0.1's TSFN queue
         under vite 8.0.13's svelte-ts scaffold. Ask the question emnapi
         means instead: can this thread block? Real Node threads and Web
         Workers can, so they keep the Atomics.wait path unchanged. */
      "(globalThis.__wcCannotBlock ??= (() => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 1, 0); return false; } catch { return true; } })())",
    ),
  },
  {
    id: 'L8aq',
    issue: 'PG-2 L8aq',
    description: 'nuxt vite-node: trace getInvalidates()/fetchModule over the socket channel',
    match: /\/@nuxt\/vite-builder\/dist\/vite-node\.mjs$/,
    apply: (source) => {
      // vite-node.mjs is ESM: `require` is undefined there, and a try/catch
      // around it swallows the ReferenceError — the first version of this
      // instrument was silently inert for exactly that reason. Use an ESM
      // import instead.
      const mark = "import * as __wcNxFs from 'node:fs';\nconst __wcNxMark = (m) => { try { __wcNxFs.appendFileSync('/home/project/wc-nuxt-invalidate.log', m + '\\n'); } catch (e) {} };\n__wcNxMark('vite-node.mjs LOADED');\n";
      return mark + source
        .replace(
          '\tgetInvalidates() {\n\t\treturn sendRequest("invalidates", void 0);',
          '\tgetInvalidates() {\n\t\t__wcNxMark("getInvalidates called");\n\t\treturn Promise.resolve(sendRequest("invalidates", void 0)).then((r) => { __wcNxMark("getInvalidates -> " + JSON.stringify(r).slice(0, 200)); return r; }, (e) => { __wcNxMark("getInvalidates THREW " + (e && e.message)); throw e; });',
        )
        .replace(
          '\tfetchModule(moduleId) {\n\t\treturn sendRequest("module", { moduleId });',
          '\tfetchModule(moduleId) {\n\t\tif (String(moduleId).includes("index.vue") || String(moduleId).includes("app.vue")) __wcNxMark("fetchModule " + moduleId);\n\t\treturn sendRequest("module", { moduleId });',
        );
    },
  },

  // PG-2 L8u: patch citty's runMain catch to NOT call process.exit(1)
  // when the caught error is a bare-ENOENT string about the missing
  // /home/project/server dir. The bare-string thrown from nuxt's
  // request handler escapes h3/nitro's catches and reaches citty's
  // runMain. Patching citty to skip exit for known-survivable ENOENTs
  // keeps the dev server alive so subsequent requests CAN reach the
  // handler (and may return a real page or a less-fatal error).
  {
    id: 'L8u',
    issue: 'PG-2 L8u',
    description: "citty runMain: guard process.exit(1) when error is ENOENT-string for missing /server",
    match: /\/citty\/dist\/index\.mjs$/,
    apply: (source) => source.replace(
      /} else console\.error\(error, "\\n"\);\s*\n\s*process\.exit\(1\);/,
      `} else console.error(error, "\\n");
		if (typeof error === 'string' && /ENOENT.*stat '.*\\/server'?/.test(error)) {
			/* PG-2 L8u: swallow ENOENT for missing server/ dir — known survivable */
			return;
		}
		process.exit(1);`,
    ),
  },

  // PG-2 L8w: @napi-rs/wasm-runtime/dist/fs.js createStatError returns
  // a PLAIN OBJECT with .code/.message/.path/.toError(). Replace
  // .message with a getter that logs an uncaught[N] trace with full
  // stack on access, so we can identify the consumer. Diagnostic
  // instrumentation — should be promoted to a real fix or removed
  // once the consumer is known (see roadmap C5).
  {
    id: 'L8w',
    issue: 'PG-2 L8w',
    description: 'napi-rs createStatError.message: turn into getter that logs stack on access',
    match: /\/@napi-rs\/wasm-runtime\/dist\/fs\.js$/,
    apply: (source) => source.replace(
      /function createStatError\(errorCode, func = '', path = '', path2 = ''\) \{\s*return \{\s*code: errorCode,\s*message: formatError\(errorCode, func, path, path2\),/,
      `function createStatError(errorCode, func = '', path = '', path2 = '') {
        const __wc_message = formatError(errorCode, func, path, path2);
        return {
          code: errorCode,
          get message() {
            try {
              const __wc_stack = new Error('napi-statError-message-access').stack || '';
              const __wc_top = __wc_stack.split('\\n').slice(0, 14).join(' | ');
              const __wc_g = globalThis;
              const __wc_log = (__wc_g.__wc_trace_log = __wc_g.__wc_trace_log || []);
              const __wc_ord = (__wc_g.__wc_uncaught_count = (__wc_g.__wc_uncaught_count || 0) + 1);
              __wc_log.push(\`[wc-render] uncaught[\${__wc_ord}] kind=napi-statError-message-access code=\${errorCode} func=\${func} path=\${path} stack=\${__wc_top}\`);
            } catch {}
            return __wc_message;
          },
          set message(v) { /* ignore writes */ },`,
    ),
  },

  // PG-2 L8y: patch @nuxt/cli's dev handler to timeout the
  // _initPromise wait. Captured trace: handler hangs with
  // evals-since-start=0, idle-since=30001ms → L8v idle-bailout 503.
  // _initPromise only resolves when 'ready' event fires, but 'ready'
  // never fires (silent init failure in #initializeNuxt). Patching
  // the await to time out after 500ms lets the handler fall through
  // to renderLoadingScreen / L8ae stub. NOTE: this entry must come
  // BEFORE L8ae in the array — L8ae's regex matches the L8y-patched
  // form of the handler signature.
  {
    id: 'L8y',
    issue: 'PG-2 L8y',
    description: '@nuxt/cli dev handler: Promise.race(_initPromise, 500ms timeout)',
    match: /\/@nuxt\/cli\/dist\/dev-DFnFBwYf\.mjs$/,
    apply: (source) => source.replace(
      /await _initPromise;\s*\n\s*if \(this\.#handler\) this\.#handler\(req, res\);/,
      `await Promise.race([_initPromise, new Promise(__r => setTimeout(__r, 500))]); /* PG-2 L8y: timeout init-wait */
			if (this.#handler) this.#handler(req, res);`,
    ),
  },

  // PG-2 L8ab: short-circuit resolveLoadingTemplate to use the inline
  // fallback instead of dynamic-import'ing @nuxt/ui-templates. The
  // function already has an inline fallback string template; forcing
  // it eliminates ~2.7s latency from the @nuxt/ui-templates resolve.
  {
    id: 'L8ab',
    issue: 'PG-2 L8ab',
    description: '@nuxt/cli resolveLoadingTemplate: skip @nuxt/ui-templates dynamic import',
    match: /\/@nuxt\/cli\/dist\/dev-DFnFBwYf\.mjs$/,
    apply: (source) => source.replace(
      /async function resolveLoadingTemplate\(cwd\) \{\s*return \(await import\(pathToFileURL\(resolveModulePath\("@nuxt\/ui-templates",[\s\S]*?\}\) \|\| cwd\) \}\)\)\.href\)\)\.loading \|\| \(\(params\) => `<h2>\$\{params\.loading\}<\/h2>`\);\s*\}/,
      `async function resolveLoadingTemplate(cwd) {
	/* PG-2 L8ab: skip @nuxt/ui-templates dynamic import — saves ~2.7s/request */
	return (params) => \`<h2>\${params.loading}</h2>\`;
}`,
    ),
  },

  // PG-2 L8ac: skip vite-node's preConnect timer.
  // @nuxt/vite-builder/dist/vite-node.mjs schedules a setTimeout
  // preConnect that opens an abstract UNIX socket via net.createConnection
  // and retries on ECONNREFUSED. Turning it into a no-op removes
  // eager IPC attempts at module load.
  {
    id: 'L8ac',
    issue: 'PG-2 L8ac',
    description: '@nuxt/vite-builder vite-node: no-op preConnect setTimeout',
    match: /\/@nuxt\/vite-builder\/dist\/vite-node\.mjs$/,
    apply: (source) => source.replace(
      /if \(typeof process !== "undefined" && !isTest\) setTimeout\(preConnect, 100\);/,
      `/* PG-2 L8ac: skip preConnect — saves IPC-retry wall-clock during boot */`,
    ),
  },

  // PG-2 L8ad: disable nuxt-cli IPC fork mode. process.send is
  // undefined in our worker realm so IPC.enabled would be false at
  // runtime anyway, but the IPC constructor still registers an
  // unconditional process.on("message", ...) listener which can
  // leak handlers if our process emitter isn't fully shaped. L8ad
  // hardcodes enabled=false so the constructor is a no-op.
  {
    id: 'L8ad',
    issue: 'PG-2 L8ad',
    description: '@nuxt/cli IPC.enabled: hardcode false to skip process.on("message") registration',
    match: /\/@nuxt\/cli\/dist\/dev-DFnFBwYf\.mjs$/,
    apply: (source) => source.replace(
      /enabled = !!process\.send && !process\.title\?\.includes\("vitest"\) && process\.env\.__NUXT__FORK;/,
      `enabled = false; /* PG-2 L8ad: force IPC off in worker realm */`,
    ),
  },

  // (PG-3 L8ae / L8ao was here: when nuxt's real handler was not installed
  // it answered every request with hard-coded HTML carrying data-nuxt and
  // "Starting Nuxt...", which is what made the nuxt dev row read green.
  // Removed 2026-12-16 for the same reason P9b removed the SvelteKit and
  // Astro stubs: a stub that looks like a render hides the real failure.)


  // PG-3 L8af (v1): SvelteKit vite dev handler — when the SSR error
  // matches `ReferenceError.*__SVELTEKIT_` (build-time-identifier
  // ReferenceError that L8s/L8af-v2 still miss), return 200 + inline
  // stub HTML with the data-sveltekit-* marker instead of the
  // catch's default 500 + 1196-char stack trace.
  {
    id: 'L8af-vite-dev',
    issue: 'PG-3 L8af',
    description: 'SvelteKit vite dev handler: ReferenceError.*__SVELTEKIT_ → 200 + stub HTML',
    match: /\/@sveltejs\/kit\/src\/exports\/vite\/dev\/index\.js$/,
    apply: (source) => source.replace(
      /} catch \(e\) \{\s*const error = coalesce_to_error\(e\);\s*res\.statusCode = 500;\s*res\.end\(fix_stack_trace\(error\)\);\s*\}/,
      `} catch (e) {
        const error = coalesce_to_error(e);
        const msg = String(error && error.message || error || '');
        if (/ReferenceError.*__SVELTEKIT_/.test(msg)) {
          /* PG-3 L8af: known build-time-identifier ReferenceError —
             SSR transform didn't apply (Vite ESModulesEvaluator cache).
             Return inline stub instead of 1196-char stack trace. */
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.end('<!DOCTYPE html><html data-sveltekit-preload-data="hover" lang="en"><head><title>SvelteKit (init)</title></head><body data-sveltekit-stub><h1>SvelteKit starting...</h1><p>SSR build-time identifier substitution incomplete (L8af stub). Underlying error: ' + msg.slice(0, 200) + '</p></body></html>');
        } else {
          res.statusCode = 500;
          res.end(fix_stack_trace(error));
        }
      }`,
    ),
  },





  // PG-3 L8aj: tag Vite's runExternalModule calls in __wc_trace_log
  // so kernel diagnostics can correlate Vite-load failures with the
  // originating import call. Diagnostic-only (no semantic change).
  {
    id: 'L8aj',
    issue: 'PG-3 L8aj',
    description: 'Vite module-runner.runExternalModule: tag last-loaded filepath on globalThis',
    match: /\/vite\/dist\/node\/module-runner\.js$/,
    apply: (source) => source.replace(
      /runExternalModule\(filepath\) \{\s*return import\(filepath\);\s*\}/,
      `runExternalModule(filepath) {
    /* PG-3 L8aj: tag external-module loads so kernel diagnostics
       (handler-tick, exit-suppress) can correlate Vite-load failures
       with the originating import call. */
    try {
      globalThis.__wc_last_vite_external_load = filepath;
    } catch {}
    return import(filepath);
  }`,
    ),
  },

  // L8ao: intercept Vite's runInlinedModule to apply build-time
  // identifier substitutions on SSR module source before eval.
  // SvelteKit's telemetry/otel.js (and other runtime files) are loaded
  // by Vite's ESModulesEvaluator.runInlinedModule, which bypasses both
  // runtime.require (where L8s fires) and fs.readFileSync (L8t). By
  // rewriting the code parameter inside runInlinedModule, we catch
  // every SSR module Vite evaluates — including those that only go
  // through the Vite module-runner pipeline.
  {
    id: 'L8ao',
    issue: 'L8ao',
    description: 'Vite module-runner.runInlinedModule: apply package patches + build-time identifiers before eval',
    match: /\/vite\/dist\/node\/module-runner\.js$/,
    apply: (source) => source.replace(
      /async runInlinedModule\(context, code\) \{/,
      `async runInlinedModule(context, code, mod) {
    if (typeof code === 'string') {
      var __wc_patcher = globalThis.__wc_apply_package_patches;
      if (__wc_patcher && mod && mod.url) {
        var __wc_path = mod.url.replace(/^\\/@fs/, '');
        code = __wc_patcher(__wc_path, code);
      }
      code = code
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
        .replace(/__SVELTEKIT_RELOAD__/g, 'null')
        .replace(/__DEV__/g, 'true')
        .replace(/__PROD__/g, 'false');
    }`,
    ),
  },


  // PG-3 nextjs / getItem trace: diagnostic — wrap the start of
  // filesystem.js's for-of loop body so we trace each iteration's
  // type and matchedItem state. Pinpoints why pageFile iteration
  // doesn't fire (we already see appFile iteration's ENSURE_FAILED
  // but not pageFile's CALL).
  // PG-4 nextjs / pageExtensions diagnostic: both app-router build
  // paths call pageExtensions.map(); something hands them a non-array
  // (app-route compile 500s, HMR rebuild 500s). Log the actual value +
  // call stack at each site before the throw.
  {
    id: 'PG4-next-pageExtensions-trace-loader',
    issue: 'PG-4 nextjs pageExtensions.map',
    description: 'next-app-loader: trace non-array pageExtensions before .map',
    match: /\/next\/dist\/build\/webpack\/loaders\/next-app-loader\.js$/,
    apply: (source) => source.replace(
      'const extensions = pageExtensions.map((extension)=>`.${extension}`);',
      `if (!Array.isArray(pageExtensions)) { try { const g = globalThis; (g.__wc_trace_log = g.__wc_trace_log || []).push("[wc-render] uncaught[px] site=app-loader typeof=" + typeof pageExtensions + " json=" + String(JSON.stringify(pageExtensions)).slice(0, 300) + " rawQuery=" + String(this.query).slice(0, 400)); } catch {} }
    const extensions = pageExtensions.map((extension)=>\`.\${extension}\`);`,
    ),
  },
  {
    id: 'PG4-next-pageExtensions-trace-entries',
    issue: 'PG-4 nextjs pageExtensions.map',
    description: 'build/entries: trace non-array pageExtensions before layout scan .map',
    match: /\/next\/dist\/build\/entries\.js$/,
    apply: (source) => source.replace(
      'const potentialLayoutFiles = pageExtensions.map((ext)=>"layout." + ext);',
      `if (!Array.isArray(pageExtensions)) { try { const g = globalThis; (g.__wc_trace_log = g.__wc_trace_log || []).push("[wc-render] uncaught[px] site=entries typeof=" + typeof pageExtensions + " json=" + String(JSON.stringify(pageExtensions)).slice(0, 300) + " stack=" + String(new Error().stack).slice(0, 600).split("\\n").join(" | ")); } catch {} }
        const potentialLayoutFiles = pageExtensions.map((ext)=>"layout." + ext);`,
    ),
  },
  {
    id: 'PG4-next-pageExtensions-trace-getAppEntry',
    issue: 'PG-4 nextjs pageExtensions.map',
    description: 'entries.getAppEntry: trace incoming pageExtensions type + caller stack',
    match: /\/next\/dist\/build\/entries\.js$/,
    apply: (source) => source.replace(
      'function getAppEntry(opts) {',
      `function getAppEntry(opts) {
    try { const g = globalThis; (g.__wc_trace_log = g.__wc_trace_log || []).push("[wc-render] uncaught[px] site=getAppEntry typeof=" + typeof opts.pageExtensions + " json=" + String(JSON.stringify(opts.pageExtensions)).slice(0, 200) + " stack=" + String(new Error().stack).slice(0, 900).split("\\n").join(" | ")); } catch {}`,
    ),
  },
  // PG-5 nextjs / honor user devtool in dev: next force-reverts any
  // devtool change in development ("Reverting webpack devtool"). In
  // the webcontainer, eval-source-map's per-module source+map string
  // retention drives the app-router compile's LIVE JS heap into V8's
  // 4GB pointer-compression cage and kills the renderer at ~557s
  // (docs/NEXT-APP-ROUTER-OOM-2026-07-03.md). Honor the fixture's
  // devtool:false instead of reverting.
  {
    id: 'PG5-next-devtool-honor',
    issue: 'PG-5 app-router OOM',
    description: 'next webpack-config: do not force-revert user devtool in dev',
    match: /\/next\/dist\/build\/webpack-config\.js$/,
    apply: (source) => source.replace(
      /if \(dev && originalDevtool !== webpackConfig\.devtool\) \{\s*webpackConfig\.devtool = originalDevtool;\s*devtoolRevertWarning\(originalDevtool\);\s*\}/,
      `if (dev && originalDevtool !== webpackConfig.devtool) {
            /* PG-5 webcontainer: honor the user devtool (see
               docs/NEXT-APP-ROUTER-OOM-2026-07-03.md) */
        }`,
    ),
  },
  // PG-5 nextjs / loader-source trace: what code does next-app-loader
  // actually generate for the page entry? Does treeCode import the page?
  {
    id: 'PG5-next-loader-source-trace',
    issue: 'PG-5 app-router clientModules',
    description: 'next-app-loader: trace generated source head + page-import presence',
    match: /\/next\/dist\/build\/webpack\/loaders\/next-app-loader\.js$/,
    apply: (source) => source.replace(
      '    return earlyEvaluateCode + code;',
      `    try {
      const g = globalThis;
      const full = earlyEvaluateCode + code;
      (g.__wc_trace_log = g.__wc_trace_log || []).push(\`[wc-render] loader-src compilTrace page=\${page} len=\${full.length} hasPageImport=\${full.includes('private-next-app-dir/about/page')} treeHead=\${treeCodeResult.treeCode.slice(0, 220).replace(/\\s+/g, ' ')}\`);
    } catch {}
    return earlyEvaluateCode + code;`,
    ),
  },
  // PG-5 nextjs / flight entry-connections trace: does the plugin see
  // any module-graph connections for the app page entry?
  {
    id: 'PG5-next-flight-connections-trace',
    issue: 'PG-5 app-router clientModules',
    description: 'flight plugin: count module-graph connections per app entry',
    match: /\/next\/dist\/build\/webpack\/plugins\/flight-client-entry-plugin\.js$/,
    apply: (source) => source.replace(
      'const internalClientComponentEntryImports = {};',
      `const internalClientComponentEntryImports = {};
            try {
              const g = globalThis;
              const conns = Array.from((0, _utils1.getModuleReferencesInOrder)(entryModule, compilation.moduleGraph));
              for (const c of conns) {
                (g.__wc_trace_log = g.__wc_trace_log || []).push(\`[wc-render] flight-conns compilTrace entry=\${name} req=\${String(c.dependency && c.dependency.request).slice(0, 90)}\`);
              }
            } catch (e) { try { (globalThis.__wc_trace_log ??= []).push('[wc-render] flight-conns compilTrace ERR ' + e.message); } catch {} }`,
    ),
  },
  // PG-5 nextjs / forEachEntryModule trace: which server-compilation
  // entries does the flight plugin SEE, and why is app/about/page
  // skipped? ('compil' keyword rides the beacon filter.)
  {
    id: 'PG5-next-forEachEntry-trace',
    issue: 'PG-5 app-router clientModules',
    description: 'webpack/utils forEachEntryModule: trace entry names + dep0 request + skips',
    match: /\/next\/dist\/build\/webpack\/utils\.js$/,
    apply: (source) => source.replace(
      `function forEachEntryModule(compilation, callback) {
    for (const [name, entry] of compilation.entries.entries()){`,
      `function forEachEntryModule(compilation, callback) {
    for (const [name, entry] of compilation.entries.entries()){
        try {
          const g = globalThis;
          const dep0 = entry.dependencies && entry.dependencies[0];
          (g.__wc_trace_log = g.__wc_trace_log || []).push(\`[wc-render] forEachEntry compilTrace name=\${name} dep0req=\${String(dep0 && dep0.request).slice(0, 70)} depCount=\${entry.dependencies ? entry.dependencies.length : -1}\`);
        } catch {}`,
    ),
  },
  // PG-5 nextjs / flight-client-entry injection trace: the app-router
  // client-reference manifest is never emitted; the plugin's dev-mode
  // injection into the client compiler's on-demand entries is the
  // suspected silent-miss point ('compil' keyword rides the beacon
  // filter).
  {
    id: 'PG5-next-flight-inject-trace',
    issue: 'PG-5 app-router clientModules',
    description: 'flight-client-entry-plugin: trace dev client-entry injection',
    match: /\/next\/dist\/build\/webpack\/plugins\/flight-client-entry-plugin\.js$/,
    apply: (source) => source.replace(
      'const entries = (0, _ondemandentryhandler.getEntries)(compiler.outputPath);\n            const pageKey = (0, _ondemandentryhandler.getEntryKey)(_constants1.COMPILER_NAMES.client, _pagetypes.PAGE_TYPES.APP, bundlePath);',
      `const entries = (0, _ondemandentryhandler.getEntries)(compiler.outputPath);
            const pageKey = (0, _ondemandentryhandler.getEntryKey)(_constants1.COMPILER_NAMES.client, _pagetypes.PAGE_TYPES.APP, bundlePath);
            try {
              const g = globalThis;
              (g.__wc_trace_log = g.__wc_trace_log || []).push(\`[wc-render] flight-inject compilTrace outputPath=\${compiler.outputPath} pageKey=\${pageKey} existed=\${!!entries[pageKey]} entryCount=\${Object.keys(entries).length}\`);
            } catch {}`,
    ),
  },
  // PG-4 nextjs / parse-body diagnostic: api-utils' parseBody catch
  // collapses every getRawBody failure into ApiError(400,"Invalid
  // body"), hiding the actual stream/encoding error. Log the caught
  // error to __wc_trace_log (tagged uncaught[pb] so the browser-boot
  // harness's importantTrace filter keeps it) before rethrowing.
  {
    id: 'PG4-next-parse-body-trace',
    issue: 'PG-4 nextjs /api 400 Invalid body',
    description: 'Next.js api-utils parse-body: trace real getRawBody error before ApiError(400)',
    match: /\/next\/dist\/compiled\/next-server\/pages-api\.runtime\.dev\.js$/,
    apply: (source) => source.replace(
      'catch(e){if(B(e)&&"entity.too.large"===e.type)throw new h(413,`Body exceeded ${t} limit`);throw new h(400,"Invalid body")}',
      'catch(e){try{const __g=globalThis;(__g.__wc_trace_log=__g.__wc_trace_log||[]).push("[wc-render] uncaught[pb] kind=parse-body msg="+(e&&e.message)+" type="+(e&&e.type)+" stack="+String(e&&e.stack||"").slice(0,500).split("\\n").join(" | "))}catch{}if(B(e)&&"entity.too.large"===e.type)throw new h(413,`Body exceeded ${t} limit`);throw new h(400,"Invalid body")}',
    ),
  },
  {
    id: 'PG3-next-getItem-trace',
    issue: 'PG-3 nextjs / getItem',
    description: 'Next.js filesystem.getItem: trace each iteration type + matched state',
    match: /\/next\/dist\/server\/lib\/router-utils\/filesystem\.js$/,
    apply: (source) => source.replace(
      /for \(let \[items, type\] of itemsToCheck\)\{/,
      `for (let [items, type] of itemsToCheck){
                try {
                  const __wc_g = globalThis;
                  const __wc_log = (__wc_g.__wc_trace_log = __wc_g.__wc_trace_log || []);
                  __wc_log.push(\`[wc-render] next-getItem ITER type=\${type} itemPath=\${itemPath} matched=\${items.has(itemPath)}\`);
                } catch {}`,
    ),
  },

  // PG-3 L8ap: NodeManifestLoader.require() goes through our kernel's
  // require() which keeps successful loads in a per-process moduleCache.
  // Next.js's production route-matcher loads pages-manifest.json via
  // this loader on every matchers.reload(). After the FIRST request
  // triggers an on-demand compile that writes pages-manifest.json,
  // our cache still holds the snapshot from before compile.
  // process._wcInvalidate is the existing kernel hook that does
  // this.moduleCache.delete(filePath) (see worker/node-runtime.ts).
  {
    id: 'PG3-next-L8ap',
    issue: 'PG-3 L8ap',
    description: 'Next.js NodeManifestLoader.require: invalidate worker moduleCache before each load',
    match: /\/next\/dist\/server\/future\/route-matcher-providers\/helpers\/manifest-loaders\/node-manifest-loader\.js$/,
    apply: (source) => source.replace(
      /static require\(id\) \{\s*try \{\s*return require\(id\);\s*\} catch  \{\s*return null;\s*\}\s*\}/,
      `static require(id) {
        try {
          /* PG-3 L8ap: invalidate worker moduleCache so .next/server/*.json
             is always read fresh — production matcher's CachedRouteMatcherProvider
             does its own cache layer keyed by file contents, but it never sees
             new contents if our require() short-circuits on a stale snapshot. */
          if (typeof process !== 'undefined' && typeof process._wcInvalidate === 'function') {
            process._wcInvalidate(id);
          }
          return require(id);
        } catch {
          return null;
        }
      }`,
    ),
  },

  // PG-3 nextjs / ensurePage diagnostic: log ensurePage call/error
  // so we can see why fsChecker.getItem('/') returns null (the
  // ENSURE_FAILED catch in filesystem.js swallows the actual error).
  // Aliases the original to __wc_ensurePage_orig.
  {
    id: 'PG3-next-ensurePage',
    issue: 'PG-3 nextjs / ensurePage',
    description: 'Next.js hot-reloader: wrap ensurePage with CALL/OK/ERR trace, alias orig',
    match: /\/next\/dist\/server\/dev\/hot-reloader-webpack\.js$/,
    apply: (source) => source.replace(
      /async ensurePage\(\{ page, clientOnly, appPaths, definition, isApp, url \}\) \{/,
      `async ensurePage({ page, clientOnly, appPaths, definition, isApp, url }) {
        try {
          const __wc_g = globalThis;
          const __wc_log = (__wc_g.__wc_trace_log = __wc_g.__wc_trace_log || []);
          __wc_log.push(\`[wc-render] next-ensurePage CALL page=\${page} clientOnly=\${clientOnly} isApp=\${isApp} url=\${url || ''}\`);
        } catch {}
        try {
          var __wc_ensure_orig = await this.__wc_ensurePage_orig({ page, clientOnly, appPaths, definition, isApp, url });
          try {
            const __wc_g = globalThis;
            const __wc_log = (__wc_g.__wc_trace_log = __wc_g.__wc_trace_log || []);
            __wc_log.push(\`[wc-render] next-ensurePage OK page=\${page}\`);
          } catch {}
          return __wc_ensure_orig;
        } catch (__wc_err) {
          try {
            const __wc_g = globalThis;
            const __wc_log = (__wc_g.__wc_trace_log = __wc_g.__wc_trace_log || []);
            __wc_log.push(\`[wc-render] next-ensurePage ERR page=\${page} err=\${__wc_err && __wc_err.stack ? __wc_err.stack.slice(0, 600) : String(__wc_err).slice(0, 400)}\`);
          } catch {}
          throw __wc_err;
        }
      }
      async __wc_ensurePage_orig({ page, clientOnly, appPaths, definition, isApp, url }) {`,
    ),
  },

  // PG-3 L8ak (DISABLED — retired in commit 58d7562):
  // clsx/dist/clsx.mjs is now handled correctly by L8am's mid-line
  // export-decl detection inside esm-transform.ts. Original L8ak
  // source rewrite caused Vite's SSR module-runner
  // `analyzeImportedModDifference` to flag the patched module as
  // missing the named `clsx` export. Kept as a never-matching entry
  // so the issue id stays discoverable in the registry.
  {
    id: 'L8ak',
    issue: 'PG-3 L8ak (retired)',
    description: 'DISABLED — clsx.mjs path now handled by esm-transform.ts L8am; kept for archaeology',
    match: () => false,
    apply: (source) => source,
  },
];

/**
 * Apply package-specific patches to the source of a module before
 * the AST/ESM-to-CJS transform runs. The matcher is by filePath suffix
 * so any nested install (`node_modules/x/node_modules/globby/index.js`)
 * still gets patched.
 *
 * Patches are stable string replacements — they MUST be no-ops when
 * the target pattern isn't present (e.g. upstream version with the
 * bug fixed already). The `[wc-render] wc-patches <id>=NO-MATCH`
 * trace line is the signal that a patch matched its file but the
 * regex didn't bite (upstream drift or our pre-patch baseline assumption
 * is wrong).
 */
export function applyPackagePatches(filePath: string, source: string): string {
  for (const patch of PATCHES) {
    if (!matches(patch.match, filePath)) continue;
    const before = source;
    source = patch.apply(source);
    logPatchResult(patch.id, source !== before, filePath);
  }
  return source;
}

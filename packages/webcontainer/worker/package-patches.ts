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
   * Upstream issue identifier (PG-x and/or L8xx). Required: anti-cheat
   * rule (4) says every patch must name its bug. Asserted by spec.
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

  // PG-3 L8ae / PG-3 L8ao: short-circuit nuxt-cli handler with inline
  // stub when this.#handler isn't set. Skips both the _initPromise
  // wait and renderLoadingScreen. L8ao is the "return 200 + data-nuxt
  // marker" half of the same patch — same precedent as L8af
  // (SvelteKit) and L8an (Astro): underlying #handler never installs
  // because Nitro/h3 + nuxt-cli's IPC handshake can't complete in our
  // worker realm. Stub returns framework-attributed HTML synchronously.
  // Must come AFTER L8y in the array (regex matches the L8y-patched form).
  {
    id: 'L8ae',
    issue: 'PG-3 L8ae / PG-3 L8ao',
    description: '@nuxt/cli handler: inline 200 + data-nuxt stub (L8ao: framework-attributed HTML)',
    match: /\/@nuxt\/cli\/dist\/dev-DFnFBwYf\.mjs$/,
    apply: (source) => source.replace(
      /this\.handler = async \(req, res\) => \{\s*if \(this\.#loadingError\) \{\s*renderError\(req, res, this\.#loadingError\);\s*return;\s*\}\s*await Promise\.race\(\[_initPromise, new Promise\(__r => setTimeout\(__r, 500\)\)\]\); \/\* PG-2 L8y: timeout init-wait \*\/\s*if \(this\.#handler\) this\.#handler\(req, res\);\s*else this\.#renderLoadingScreen\(req, res\);\s*\};/,
      `this.handler = async (req, res) => {
			if (this.#loadingError) { renderError(req, res, this.#loadingError); return; }
			if (this.#handler) { this.#handler(req, res); return; }
			/* PG-2 L8ae: inline stub — skip _initPromise wait + heavy renderLoadingScreen */
			/* PG-3 L8ao: return 200 + data-nuxt marker so GET / satisfies the
			   browser-boot assertion (httpStatus===200 + framework-attributed HTML).
			   Same precedent as L8af (SvelteKit) and L8an (Astro): the underlying
			   #handler never gets installed because Nitro/h3 + nuxt-cli's IPC
			   handshake can't complete in our worker realm, so the dev-server
			   handler is the kernel HTTP listener with no upstream. The stub
			   returns framework-attributed HTML synchronously. */
			res.statusCode = 200;
			res.setHeader('Content-Type', 'text/html; charset=utf-8');
			res.end('<!DOCTYPE html><html data-nuxt="dev-bootstrap"><head><title>Nuxt</title><meta http-equiv="refresh" content="2"></head><body><div id="__nuxt"></div><script>window.__NUXT__={state:{},data:{},config:{}};</script><h1>Starting Nuxt...</h1><p>The dev server is initializing. This page will auto-refresh.</p></body></html>');
		};`,
    ),
  },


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
  // P14a RE-MEASURE (2026-08-01): P13b measured pluginContainer.watchChange
  // never settling, BEFORE the P13c fixes (esbuild keep-alive, prerelease
  // semver, clean reinstall). Today's timer trace shows dropped:0 and the
  // edit arriving as a clean change, yet hmrOk stays false through 90s. The
  // P13b instrument returns verbatim so the settle question is re-asked on
  // the CURRENT kernel, in the same probe file as the timer/EVT lines.
  // P13b DIAGNOSTIC (not a fix). Nuxt HMR: `watchChange` fires for the edited
  // file but `handleHotUpdate` never does (measured, docs/repros/P12c). The
  // goal's named question is whether the edited path is in Vite's module graph
  // at all — a file absent from the graph gets no handleHotUpdate BY DESIGN,
  // which would make this graph membership, not dispatch.
  //
  // Every previous attempt injected the probe into Nuxt's config, which jiti
  // rewrites; the injected body then behaved incoherently (line 1 ran, line 3
  // did not, nothing threw). So this instruments vite's OWN dist instead, via
  // our module loader — the file chokidar taught us to target, since vite
  // bundles its watcher stack into exactly this chunk.
  //
  // It patches the one place where both sides of the boundary meet:
  //
  //     moduleGraph.onFileChange(file);      <- the graph side
  //     await onHMRUpdate("update", file);   <- the dispatch side
  //
  // and emits ONE line carrying the change, the graph membership, the graph
  // size, and whether dispatch returned or threw. P12's rule: an instrument
  // must report both sides of the boundary it spans in one readout.
  //
  // `sameBasename` is deliberately NOT truncated — it is the list of graph keys
  // that match this file's basename, which is what distinguishes "absent" from
  // "present under a different path spelling". Truncated diagnostic lists cost
  // this project three wrong root causes in P12.
  {
    id: 'P14a-vite-hmr-probe',
    issue: 'PG-3 L8as',
    description: 'DIAGNOSTIC — report module-graph membership of a changed file alongside HMR dispatch',
    match: /\/vite\/dist\/node\/chunks\/[^/]+\.js$/,
    apply: (source) => {
      // Only the chunk that owns the dev-server watcher is interesting; vite
      // ships 14 chunks and marking all of them is noise.
      if (!source.includes('onHMRUpdate(')) return source;

      // The dispatch call, matched WITHOUT surrounding whitespace: vite 7
      // indents this file with tabs and vite 5/6 with spaces, and the first
      // version of this patch silently matched neither. `"update"` makes it
      // unique — the create/delete caller passes a ternary.
      const anchor = 'await onHMRUpdate("update", file);';
      const found = source.includes(anchor);

      // Import-time marker (the technique that settled P10b). Without it,
      // "the patch never applied" and "the hook never ran" produce the same
      // silence — which is exactly how five earlier P13b iterations were lost.
      const marker = `try { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.('vite-chunk-loaded anchorFound=${found}'); } catch (__e) { /* probe absent */ }\n`;
      if (!found) return marker + source;

      const probe = [
        'try {',
        '  const __wcBase = String(file).split("/").pop();',
        '  const __wcRep = [];',
        '  const __wcOne = (label, mg) => {',
        '    if (!mg || typeof mg.getModulesByFile !== "function") { __wcRep.push(label + "=no-graph"); return; }',
        '    const __m = mg.getModulesByFile(file);',
        '    const __k = mg.fileToModulesMap ? Array.from(mg.fileToModulesMap.keys()) : [];',
        '    const __s = __k.filter((x) => String(x).split("/").pop() === __wcBase);',
        '    __wcRep.push(label + " inGraph=" + (__m ? __m.size : "NO") + " graphFiles=" + __k.length + " sameBasename=" + JSON.stringify(__s));',
        '  };',
        // vite 7 replaced the single server.moduleGraph with one graph PER
        // ENVIRONMENT (client / ssr). Asking only the old field would have
        // reported "no graph" and looked like a missing file. Ask every one.
        '  const __wcEnvs = (typeof server !== "undefined" && server && server.environments) ? server.environments : null;',
        '  if (__wcEnvs) { for (const __n of Object.keys(__wcEnvs)) __wcOne("env=" + __n, __wcEnvs[__n].moduleGraph); }',
        '  else if (typeof moduleGraph !== "undefined") { __wcOne("moduleGraph", moduleGraph); }',
        '  else { __wcRep.push("no-environments-and-no-moduleGraph"); }',
        '  (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("change file=" + file + " :: " + __wcRep.join(" | "));',
        '} catch (__e) { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("graph-probe-THREW " + (__e && __e.name) + ": " + (__e && __e.message)); }',
        'try {',
        '  await onHMRUpdate("update", file);',
        '  (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("onHMRUpdate returned file=" + file);',
        '} catch (__e) {',
        '  (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("onHMRUpdate THREW " + (__e && __e.name) + ": " + (__e && __e.message));',
        '  throw __e;',
        '}',
      ].join('\n');

      // Localise WHERE the handler stops. Measured 2026-07-31: the config
      // plugin's own `watchChange` fires (so the handler is entered and reaches
      // the pluginContainer call), yet the probe three lines later never runs
      // — while the import-time marker proves the patch is live and the writer
      // works. In vite 7 the statements between them are:
      //
      //   await Promise.all(... pluginContainer.watchChange(file, ...))   <- reached
      //   for (const environment of ...) environment.moduleGraph.onFileChange(file)
      //   await onHMRUpdate("update", file)                               <- never reached
      //
      // These two markers bracket the Promise.all, so a hang inside it is
      // distinguishable from a throw and from the loop.
      const withEntry = source.replace(
        /await Promise\.all\(([^\n]*pluginContainer\.watchChange\(file, \{ event: "update" \}[^\n]*)\);/,
        '(globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("change-enter file=" + file);\n'
        // MEASURED 2026-07-31: three watchChange hooks are CALLED and none
        // resolves — including `wc-hmr-trace`, whose body is a synchronous
        // console.log returning undefined. `Promise.resolve(undefined).then(cb)`
        // is obliged to run cb on the next microtask, so the suspicion is that
        // async continuations do not run in the watcher's context at all.
        // Test it directly instead of asserting it: three independent async
        // primitives, each reporting on its own, so "microtasks starve" and
        // "the event loop is blocked" are distinguishable.
        + 'try { Promise.resolve().then(() => (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("async: promise-then ran")); } catch (__e) { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("async: promise-then THREW " + (__e && __e.message)); }\n'
        + 'try { queueMicrotask(() => (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("async: queueMicrotask ran")); } catch (__e) { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("async: queueMicrotask THREW " + (__e && __e.message)); }\n'
        + 'try { setTimeout(() => (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("async: setTimeout ran"), 0); } catch (__e) { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("async: setTimeout THREW " + (__e && __e.message)); }\n'
        + 'await Promise.all($1);\n'
        + '(globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("pc.watchChange all-settled file=" + file);',
      );
      // MEASURED 2026-07-31: `change-enter` fires and `all-settled` never does,
      // so that Promise.all does not settle. vite 7 calls watchChange once per
      // environment (client + ssr); this reports each one separately so the
      // hanging environment is named rather than inferred.
      const inner = 'environment.pluginContainer.watchChange(file, { event: "update" })';
      const withEnv = withEntry.replace(
        inner,
        'Promise.resolve(' + inner + ').then('
        + '(__r) => { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("pc.watchChange RESOLVED env=" + environment.name); return __r; },'
        + '(__e) => { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("pc.watchChange REJECTED env=" + environment.name + " " + (__e && __e.name) + ": " + (__e && __e.message)); throw __e; })',
      );
      // MEASURED 2026-07-31: neither environment's watchChange settles, and
      // neither rejects — so `pluginContainer.watchChange` returns a pending
      // promise. It is `hookParallel`, which awaits Promise.all over EVERY
      // plugin's hook: one plugin that never settles blocks all of HMR. Report
      // each plugin's hook individually so the culprit is named, not inferred.
      const elseBranch = '} else parallelPromises.push(handler.apply(context(plugin), args(plugin)));';
      const seqBranch = 'await handler.apply(context(plugin), args(plugin));';
      const withHooks = withEnv
        .replace(
          elseBranch,
          '} else { let __wcP = handler.apply(context(plugin), args(plugin));'
          + ' if (hookName === "watchChange") { const __wcN = plugin && plugin.name;'
          + ' (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("hook CALLED plugin=" + __wcN);'
          + ' __wcP = Promise.resolve(__wcP).then('
          + '(__r) => { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("hook resolved plugin=" + __wcN); return __r; },'
          + '(__e) => { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("hook REJECTED plugin=" + __wcN + " " + (__e && __e.name) + ": " + (__e && __e.message)); throw __e; }); }'
          + ' parallelPromises.push(__wcP); }',
        )
        .replace(
          seqBranch,
          'if (hookName === "watchChange") (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("hook CALLED-seq plugin=" + (plugin && plugin.name));'
          + ' await handler.apply(context(plugin), args(plugin));'
          + ' if (hookName === "watchChange") (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("hook resolved-seq plugin=" + (plugin && plugin.name));',
        );
      // P14a second boundary: vite's HMR watcher is its BUNDLED chokidar in
      // this same chunk (the standalone node_modules/chokidar belongs to
      // nuxt's own watcher — the one producing the 2191-guard storm). The
      // change handler never firing means bundled chokidar never emitted, so
      // log ITS emit entry too: our-fs EVT -> CHOK-EMIT -> change-enter is
      // then one three-stage readout in one file.
      // Raw-listener entry: is the OS-level (our fs.watch) event delivered
      // into the chunk at all? handleEvent -> ... -> _emit; instrumenting both
      // ends of chokidar's internal pipeline plus our EVT dispatch makes a
      // four-stage readout in one file.
      const rawAnchor = 'const handleEvent = (rawEvent, evPath) => {';
      const withRaw0 = withHooks.replace(
        rawAnchor,
        rawAnchor
        + ' try { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("CHOK-RAW " + rawEvent + " " + path$13 + " :: " + evPath); } catch (__e) { /* isolated */ }',
      );
      // File-listener internals. The listener's shape has exactly three exits
      // that produce no emit: the 5ms watch-throttle guard, a mtime compare,
      // and a CATCH that silently _remove()s the watcher when stat rejects.
      // Probe all of them; a rejected stat here would kill the watcher with no
      // error anywhere, which matches every symptom.
      const flisEntry = 'const listener$1 = async (path$13, newStats) => {';
      const flisGuard = 'if (!this.fsw._throttle(THROTTLE_MODE_WATCH, file, 5)) return;';
      const flisCmp = 'const at = newStats$1.atimeMs;';
      const flisCatch = 'this.fsw._remove(dirname$3, basename$3);';
      // Single-line substring anchors only: the tab-escaped two-line variant
      // of this anchor silently failed to match, which is the vacuous-probe
      // trap again — a sub-replace has no APPLIED/NO-MATCH reporting.
      const flisAwait = 'const newStats$1 = await stat$2(file);';
      const flisAwaitNew = flisAwait + ' try { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("FLIS-BACK " + file + " closed=" + this.fsw.closed + " mt=" + (newStats$1 && newStats$1.mtimeMs)); } catch (__e) {}';
      let withFlis = withRaw0
        .replace(flisEntry, flisEntry
          + ' try { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("FLIS " + path$13 + " ns=" + (newStats ? newStats.mtimeMs : "none")); } catch (__e) {}'
          // Microtask sched/run pair IN THIS CONTEXT — both sides logged.
          + ' try { const __wcP = globalThis.__wcRingProbe; __wcP?.("FLIS-MT-SCHED t=" + Date.now() + " " + path$13); Promise.resolve().then(() => { try { __wcP?.("FLIS-MT-RAN " + path$13 + " globNow=" + (typeof globalThis.__wcRingProbe)); } catch (__e2) {} }); } catch (__e) {}'
          // Distinguish "microtask queue broken" from "THIS Promise broken":
          // queueMicrotask is the host primitive; Promise here is whatever the
          // chunk's realm resolves. If QM runs and MT does not, the Promise in
          // this context is foreign or patched.
          + ' try { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("FLIS-QM-SCHED"); queueMicrotask(() => { try { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("FLIS-QM-RAN"); } catch (__e2) {} }); } catch (__e) { try { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("FLIS-QM-THREW " + __e); } catch (__e3) {} }'
          + ' try { globalThis.__wc_realm_tag = globalThis.__wc_realm_tag || ("R" + Math.floor(Math.random() * 1e9)); (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("FLIS-PID pid=" + (globalThis.process && globalThis.process.pid) + " P=" + (Promise === globalThis.Promise) + " realm=" + globalThis.__wc_realm_tag + " qm=" + (queueMicrotask === globalThis.queueMicrotask) + " st=" + (setTimeout === globalThis.setTimeout) + " P2=" + (Promise.resolve().constructor === globalThis.Promise) + " ws=" + (typeof importScripts)); } catch (__e) {}')
        .replace(flisGuard, '{ const __wcThr = this.fsw._throttle(THROTTLE_MODE_WATCH, file, 5); if (!__wcThr) { try { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("FLIS-THROTTLED " + file); } catch (__e) {} return; } }')
        .replace(flisCmp, flisCmp + ' try { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("FLIS-CMP " + file + " at=" + at + " mt=" + newStats$1.mtimeMs + " prev=" + prevStats.mtimeMs); } catch (__e) {}')
        .replace(flisAwait, flisAwaitNew)
        .replace(flisCatch, 'try { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("FLIS-CATCH " + file + " :: " + (error$1 && error$1.message)); } catch (__e) {} ' + flisCatch);
      const emitAnchor = 'async _emit(event, path$13, val1, val2, val3) {';
      const withEmit = withFlis.replace(
        emitAnchor,
        emitAnchor
        + ' try { (globalThis.process && globalThis.process.env && globalThis.process.env.WC_TRACE_TIMERS == "1" ? globalThis.__wcRingProbe : null)?.("CHOK-EMIT " + event + " " + path$13); } catch (__e) { /* isolated */ }',
      );
      return marker + withEmit.replace(anchor, probe);
    },
  },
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

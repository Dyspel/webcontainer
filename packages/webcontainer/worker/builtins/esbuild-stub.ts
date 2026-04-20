/**
 * Virtual `esbuild` module backed (where possible) by esbuild-wasm.
 *
 * Real esbuild ships a platform-specific native binary under
 * `@esbuild/<platform>-<arch>`. No such binary exists for a browser-hosted
 * WebContainer kernel, so `require('esbuild')` would throw at load time.
 *
 * This module stands in for the esbuild package. It:
 *   - Exposes the full esbuild surface so modules can destructure every
 *     known field without TypeError.
 *   - Lazily loads esbuild-wasm when `transform` / `build` / `context` /
 *     `formatMessages` are actually called — Vite's dev-server boot path
 *     imports esbuild eagerly but doesn't always need to transform code
 *     synchronously, so lazy init keeps the import cheap.
 *   - Falls back to a pass-through transform when esbuild-wasm isn't
 *     reachable. The pass-through returns the input unchanged, matching
 *     esbuild's `loader: 'default'` behavior for plain JS.
 *
 * transformSync / buildSync throw with ERR_WEBCONTAINER_NO_SYNC_ESBUILD
 * because esbuild-wasm's browser mode can't do sync (no SharedArrayBuffer
 * available on our `none` isolation path). Callers that need sync must
 * catch and use the async variant.
 */

// Future: route real transforms through esbuild-wasm's browser-mode
// (`useWorker: false`). The Node-mode entry (main.js) spawns a child
// `node wasm_exec_node.js esbuild.wasm` which our child_process cannot
// satisfy, so calling it produces "spawn node ENOENT" errors. Until
// we wire browser-mode, everything falls through to passthrough below.

function passthroughTransform(input: string): { code: string; map: string; warnings: unknown[] } {
  // Pass-through transform: esbuild is commonly used for .ts/.jsx →
  // .js, but a lot of Vite's internal calls transform already-JS sources
  // (e.g. to inject HMR shims). For those, returning the input verbatim
  // is correct. For real TS/JSX, callers will see raw syntax — acceptable
  // fallback while esbuild-wasm is loading or when it's unavailable.
  // The source map has to be a valid (if identity) mapping — Vite's
  // plugin pipeline feeds it to @jridgewell/trace-mapping via
  // @ampproject/remapping, which throws "invalid source map:" on
  // an empty `sources: []`. Emit at least one source and empty
  // mappings so the walker has a degenerate-but-valid map.
  const map = JSON.stringify({
    version: 3,
    sources: ['<anonymous>'],
    sourcesContent: [input],
    names: [],
    mappings: '',
  });
  return { code: input, map, warnings: [] };
}

/**
 * Build an `inputs` record that tolerates lookups for keys we never
 * pre-populated. Vite's dep optimizer walks
 * `metafile.outputs[*].inputs` to discover input paths, then reads
 * `metafile.inputs[path].imports` — and if our stub only seeded the
 * user-provided entryPoints (but Vite probed paths we didn't know
 * about), `.imports` on undefined blows up and surfaces as an
 * unhandled rejection after the ready banner. Proxy return a
 * sensible default for any missing key so the walk succeeds.
 */
function tolerantInputs(seed: Record<string, { bytes: number; imports: unknown[]; format?: string }>): Record<string, { bytes: number; imports: unknown[]; format?: string }> {
  return new Proxy(seed, {
    get(target, key) {
      if (typeof key !== 'string') return Reflect.get(target, key);
      if (key in target) return target[key];
      return { bytes: 0, imports: [], format: 'esm' };
    },
  });
}

/**
 * Same pattern for the `outputs` record. Vite's dep-optimizer
 * iterates `metafile.outputs` keys and reads `.imports` /
 * `.exports` / `.inputs` off each. Any key we didn't pre-populate
 * needs to hand back the full shape so the chain doesn't throw.
 */
function tolerantOutputs(seed: Record<string, {
  imports: unknown[];
  exports: unknown[];
  inputs: Record<string, { bytesInOutput: number }>;
  bytes: number;
  entryPoint?: string;
}>): Record<string, {
  imports: unknown[];
  exports: unknown[];
  inputs: Record<string, { bytesInOutput: number }>;
  bytes: number;
  entryPoint?: string;
}> {
  return new Proxy(seed, {
    get(target, key) {
      if (typeof key !== 'string') return Reflect.get(target, key);
      if (key in target) return target[key];
      return { imports: [], exports: [], inputs: {}, bytes: 0 };
    },
  });
}

export interface VfsIO {
  /** Read a file's UTF-8 contents from the VFS. */
  read: (path: string) => string;
  /** Write UTF-8 contents to the VFS. */
  write?: (path: string, data: string) => void;
  /** Resolve a bare specifier against a dir using kernel node-resolve. */
  resolve?: (spec: string, fromDir: string) => { type: string; path?: string };
  /** Create a directory (recursive). */
  mkdir?: (path: string) => void;
}

/**
 * Build the virtual esbuild module. Pass a VFS IO bundle so build()
 * can actually BUNDLE deps with esbuild-wasm: we wire an `onResolve` /
 * `onLoad` plugin that uses the kernel's node-resolve + VFS reads,
 * and when the caller passes `write: true` we persist the output
 * files to the VFS. Without this Vite's dep-optimizer thinks it
 * pre-bundled `.vite/deps/react_jsx-dev-runtime.js` etc. but those
 * files never exist on disk and the iframe's `<script>` imports all
 * 404.
 */
export function createEsbuildModule(io?: VfsIO | ((p: string) => string)): Record<string, unknown> {
  // Back-compat: the old signature was a bare reader function.
  const vfs: VfsIO = typeof io === 'function'
    ? { read: io }
    : (io ?? { read: () => { throw new Error('no VFS reader'); } });
  const readFromVfs = vfs.read;
  // Lazily-initialized esbuild-wasm handle. Browser mode is async
  // and needs the .wasm bytes up-front; we keep the first call's
  // initialization promise so subsequent transforms reuse it.
  interface WasmEsbuild {
    transform: (src: string, opts: unknown) => Promise<{ code: string; map: string; warnings: unknown[] }>;
    build: (opts: unknown) => Promise<{
      errors: unknown[];
      warnings: unknown[];
      outputFiles?: Array<{ path: string; text: string; contents: Uint8Array; hash: string }>;
      metafile?: { inputs: Record<string, unknown>; outputs: Record<string, unknown> };
    }>;
  }
  let wasmEsbuild: Promise<WasmEsbuild> | null = null;
  const initWasm = async () => {
    if (wasmEsbuild) return wasmEsbuild;
    wasmEsbuild = (async () => {
      // Dynamic import the browser-mode entry. The URL paths point at
      // the package files as served by the host dev-server (@fs
      // virtual mount that Vite dev exposes). initialize() uses a
      // worker by default; disabling the worker keeps us on the main
      // thread so we don't need SharedArrayBuffer / COOP+COEP.
      // Use Function() to defeat TS's resolution for this @fs URL;
      // it only resolves at runtime under the host dev-server's
      // virtual mount.
      const esmUrl = '/@fs/data4/ex-cc/webcontainer-oss/packages/webcontainer/node_modules/esbuild-wasm/esm/browser.js';
      const importer = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
      const mod = (await importer(esmUrl)) as {
        initialize: (opts: { wasmURL: string; worker: boolean }) => Promise<void>;
        transform: WasmEsbuild['transform'];
        build: WasmEsbuild['build'];
      };
      await mod.initialize({
        wasmURL: '/@fs/data4/ex-cc/webcontainer-oss/packages/webcontainer/node_modules/esbuild-wasm/esbuild.wasm',
        worker: false,
      });
      return mod;
    })().catch((err) => {
      // One-shot initialization failure — fall back to passthrough
      // forever on this runtime. Recording the error in a global so
      // consumers can diagnose.
      (globalThis as { __wc_esbuild_wasm_error?: string }).__wc_esbuild_wasm_error = String(err?.message ?? err);
      wasmEsbuild = null;
      throw err;
    });
    return wasmEsbuild;
  };

  /**
   * Real esbuild-wasm bundle through an onResolve / onLoad plugin
   * backed by the container's VFS + kernel node-resolve. Returns
   * `null` if we can't (missing resolver, wasm init failure, etc.)
   * so the caller falls back to the passthrough path.
   */
  const runRealBuild = async (options: Record<string, unknown>): Promise<null | {
    errors: unknown[];
    warnings: unknown[];
    outputFiles: Array<{ path: string; text: string; contents: Uint8Array; hash: string }>;
    metafile: { inputs: Record<string, unknown>; outputs: Record<string, unknown> };
  }> => {
    if (!vfs.resolve || !vfs.read) return null;
    const wasm = await initWasm();
    const resolveFn = vfs.resolve;
    const readFn = vfs.read;
    // Root for all absolute VFS paths the plugin touches. Vite's
    // dep-optimizer passes entry paths like "react" (bare) and the
    // outdir is relative. Anchor relative resolution at the project
    // root so bare specifiers resolve through node_modules there.
    const projectRoot = (options as { absWorkingDir?: string }).absWorkingDir
      ?? (globalThis as { process?: { cwd?: () => string } }).process?.cwd?.()
      ?? '/home/project';

    const inferLoader = (p: string) => {
      const ext = p.slice(p.lastIndexOf('.'));
      return ext === '.tsx' ? 'tsx'
        : ext === '.ts' ? 'ts'
        : ext === '.jsx' ? 'jsx'
        : ext === '.json' ? 'json'
        : ext === '.mjs' ? 'js'
        : 'js';
    };

    const toVfsPath = (p: string): string => {
      // Normalize incoming path to an absolute VFS path.
      if (p.startsWith('/')) return p;
      if (p.startsWith('./') || p.startsWith('../')) {
        // resolveDir-relative — caller already resolved to the
        // node-compat path most of the time.
        return projectRoot.replace(/\/$/, '') + '/' + p.replace(/^\.\//, '');
      }
      // Bare: trust the node-compat result.
      return p;
    };

    const trace = (globalThis as { __WC_ESBUILD_TRACE?: boolean }).__WC_ESBUILD_TRACE;
    const stderr = (globalThis as { __wc_host_process?: { stderr?: { write: (s: string) => void } } }).__wc_host_process?.stderr;
    const log = (s: string) => { if (trace) stderr?.write('[wc-vfs] ' + s + '\n'); };

    const vfsPlugin = {
      name: 'wc-vfs',
      setup(build: {
        onResolve: (opts: { filter: RegExp; namespace?: string }, cb: (args: { path: string; importer: string; resolveDir: string; kind: string; namespace?: string }) => unknown) => unknown;
        onLoad: (opts: { filter: RegExp; namespace?: string }, cb: (args: { path: string; namespace?: string }) => unknown) => unknown;
      }): void {
        // Entry points arrive in the default namespace with kind
        // 'entry-point'. Plugin resolvers run for both entry and
        // import; filter /.*/ matches every path.
        build.onResolve({ filter: /.*/ }, (args) => {
          log('resolve ' + args.path + ' from ' + (args.importer || args.resolveDir));
          let resolvedPath: string | null = null;
          if (args.path.startsWith('/')) {
            resolvedPath = args.path;
          } else {
            const fromDir = args.resolveDir
              || (args.importer ? args.importer.slice(0, args.importer.lastIndexOf('/')) : projectRoot);
            const res = resolveFn(args.path, fromDir);
            if (res.type === 'builtin') {
              // Mark node builtins external so esbuild doesn't try
              // to bundle them. Vite's dep-optimizer expects this.
              return { path: args.path, external: true };
            }
            if (res.type === 'notFound' || !res.path) {
              log('  NOT FOUND');
              return null;
            }
            resolvedPath = toVfsPath(res.path);
          }
          log('  -> ' + resolvedPath);
          return { path: resolvedPath, namespace: 'wc-vfs' };
        });
        // Catch loads in both namespaces: 'wc-vfs' (our own) and
        // the default file namespace (for absolute paths that
        // esbuild's internal resolver produces before any plugin
        // can namespace them — e.g. when bundle:false or when
        // esbuild pre-resolves relatives on its own).
        const loadHandler = (args: { path: string; namespace?: string }) => {
          try {
            const contents = readFn(args.path);
            return { contents, loader: inferLoader(args.path) };
          } catch (err) {
            log('  LOAD FAIL ' + args.path + ': ' + (err as Error).message);
            return null;
          }
        };
        build.onLoad({ filter: /.*/, namespace: 'wc-vfs' }, loadHandler);
        build.onLoad({ filter: /.*/, namespace: 'file' }, loadHandler);
      },
    };

    // Preserve the caller's entryPoints / format / outdir but force
    // `write: false` — we handle file writing ourselves so we can
    // target the container VFS instead of the host filesystem.
    const buildResult = await wasm.build({
      ...options,
      bundle: options.bundle ?? true,
      write: false,
      // Our plugin FIRST so its onResolve runs before any upstream
      // plugins Vite passes through — without this, Vite's own
      // plugin chain tries to resolve things via real fs and hits
      // "not implemented on js" from esbuild-wasm's Go layer.
      plugins: [vfsPlugin, ...((options as { plugins?: unknown[] }).plugins ?? [])],
    });
    const outputFiles = buildResult.outputFiles ?? [];
    // If the caller asked for write:true OR gave us an outdir, emit
    // the files into the VFS so Vite's dep-optimizer can find them
    // on the next subresource fetch.
    const shouldWrite = options.write !== false && !!vfs.write;
    if (shouldWrite && vfs.write) {
      for (const f of outputFiles) {
        const p = f.path.startsWith('/') ? f.path : '/' + f.path;
        // mkdir -p the parent.
        const parent = p.slice(0, p.lastIndexOf('/'));
        try { vfs.mkdir?.(parent); } catch { /* best-effort */ }
        try { vfs.write(p, f.text); } catch { /* best-effort */ }
      }
    }
    return {
      errors: buildResult.errors ?? [],
      warnings: buildResult.warnings ?? [],
      outputFiles,
      metafile: {
        inputs: tolerantInputs(buildResult.metafile?.inputs as Record<string, { bytes: number; imports: unknown[]; format?: string }> ?? {}),
        outputs: tolerantOutputs(buildResult.metafile?.outputs as Record<string, { imports: unknown[]; exports: unknown[]; inputs: Record<string, { bytesInOutput: number }>; bytes: number; entryPoint?: string }> ?? {}),
      },
    };
  };

  const mod = {
    version: '0.28.0-webcontainer-wasm',

    transform: async (input: string | Uint8Array, options?: Record<string, unknown>) => {
      const src = typeof input === 'string' ? input : new TextDecoder().decode(input);
      // Route JSX / TSX / TS through esbuild-wasm so Vite's
      // @vitejs/plugin-react + import-analysis pass get real JS.
      // Plain .js goes through the passthrough because there's
      // nothing to transform and booting the wasm module has a
      // fixed cost.
      const loader = (options as { loader?: string } | undefined)?.loader;
      const needsTransform = loader === 'jsx' || loader === 'tsx' || loader === 'ts';
      if (needsTransform) {
        try {
          const wasm = await initWasm();
          const result = await wasm.transform(src, { ...options, loader });
          return { code: result.code, map: result.map, warnings: result.warnings ?? [] };
        } catch (err) {
          // Fall through to passthrough so the request doesn't 500;
          // callers will still see broken output at import-analysis
          // time but at least the failure mode has a clear label.
          const stderr = (globalThis as { __wc_host_process?: { stderr?: { write: (s: string) => void } } }).__wc_host_process?.stderr;
          stderr?.write(`[esbuild-stub] wasm transform failed: ${(err as Error).message}\n`);
        }
      }
      return passthroughTransform(src);
    },

    transformSync: (input: string | Uint8Array) => {
      // esbuild-wasm browser mode can't do sync. Rather than throw,
      // return the input verbatim — callers that rely on transform
      // output for .ts/.jsx will surface syntax errors later; callers
      // that just want any string back (Vite's banner injection) keep
      // working.
      const src = typeof input === 'string' ? input : new TextDecoder().decode(input);
      return passthroughTransform(src);
    },

    build: async (options: Record<string, unknown>) => {
      // Try a real esbuild-wasm bundle first. Vite's dep-optimizer
      // calls `esbuild.build({ entryPoints, bundle: true, outdir:
      // '.vite/deps', write: true, … })` and then expects the output
      // files to exist on disk so the browser can import them.
      // Without real bundling every `.vite/deps/<pkg>.js` 404s and
      // the iframe's React imports fail.
      const realResult = await runRealBuild(options).catch((err) => {
        const stderr = (globalThis as { __wc_host_process?: { stderr?: { write: (s: string) => void } } }).__wc_host_process?.stderr;
        stderr?.write(`[esbuild-stub] real build failed: ${(err as Error).message}\n`);
        return null;
      });
      if (realResult) return realResult;
      // Fallback: passthrough — keeps Vite's config bundling path
      // alive even when the wasm build fails.
      const outputFiles: Array<{ path: string; text: string; contents: Uint8Array; hash: string }> = [];
      const inputs: Record<string, { bytes: number; imports: unknown[]; format?: string }> = {};
      const outputs: Record<string, { imports: unknown[]; exports: unknown[]; inputs: Record<string, { bytesInOutput: number }>; bytes: number; entryPoint?: string }> = {};
      const entryPoints = (options as { entryPoints?: string[] | Record<string, string> }).entryPoints;
      const entryList = Array.isArray(entryPoints)
        ? entryPoints
        : entryPoints && typeof entryPoints === 'object'
          ? Object.values(entryPoints)
          : [];
      for (const entry of entryList) {
        let text = '';
        if (readFromVfs) {
          try { text = readFromVfs(entry); } catch { /* emit empty */ }
        }
        outputFiles.push({
          path: entry,
          text,
          contents: new TextEncoder().encode(text),
          hash: '0',
        });
        inputs[entry] = { bytes: text.length, imports: [], format: 'esm' };
        outputs[entry] = {
          imports: [],
          exports: [],
          entryPoint: entry,
          inputs: { [entry]: { bytesInOutput: text.length } },
          bytes: text.length,
        };
      }
      if (outputFiles.length === 0) {
        outputFiles.push({ path: '<stub>', text: '', contents: new Uint8Array(), hash: '0' });
      }
      return {
        errors: [],
        warnings: [{ text: '[webcontainer] esbuild.build passthrough — no real bundling.' }],
        outputFiles,
        metafile: { inputs: tolerantInputs(inputs), outputs: tolerantOutputs(outputs) },
      };
    },

    buildSync: () => {
      const err = new Error(
        '[webcontainer] esbuild.buildSync is not supported — esbuild-wasm browser mode is async-only.'
      ) as Error & { code?: string };
      err.code = 'ERR_WEBCONTAINER_NO_SYNC_ESBUILD';
      throw err;
    },

    context: async (options: Record<string, unknown>) => {
      // Fake context — rebuild() mirrors build() so Vite's dep
      // optimizer (which reads `metafile.inputs[path].imports` and
      // `metafile.outputs[path].inputs`) has enough structure to
      // walk without crashing on `undefined.imports`.
      const doRebuild = async () => {
        // Same real-build pipeline used by the top-level build().
        const real = await runRealBuild(options).catch(() => null);
        if (real) return real;
        // Fallback: passthrough shape so Vite's dep-optimizer at
        // least has something to walk.
        const entryPoints = (options as { entryPoints?: string[] | Record<string, string> }).entryPoints;
        const entryList = Array.isArray(entryPoints)
          ? entryPoints
          : entryPoints && typeof entryPoints === 'object'
            ? Object.values(entryPoints)
            : [];
        const inputs: Record<string, { bytes: number; imports: unknown[]; format?: string }> = {};
        const outputs: Record<string, { imports: unknown[]; exports: unknown[]; inputs: Record<string, { bytesInOutput: number }>; bytes: number; entryPoint?: string }> = {};
        const outputFiles: Array<{ path: string; text: string; contents: Uint8Array; hash: string }> = [];
        for (const entry of entryList) {
          let text = '';
          if (readFromVfs) {
            try { text = readFromVfs(entry); } catch { /* empty */ }
          }
          outputFiles.push({
            path: entry,
            text,
            contents: new TextEncoder().encode(text),
            hash: '0',
          });
          inputs[entry] = { bytes: text.length, imports: [], format: 'esm' };
          outputs[entry] = {
            imports: [],
            exports: [],
            entryPoint: entry,
            inputs: { [entry]: { bytesInOutput: text.length } },
            bytes: text.length,
          };
        }
        return {
          errors: [],
          warnings: [],
          outputFiles,
          metafile: { inputs: tolerantInputs(inputs), outputs: tolerantOutputs(outputs) },
        };
      };
      return {
        rebuild: doRebuild,
        watch: async () => {},
        serve: async () => ({ host: 'localhost', port: 0, errors: [], warnings: [] }),
        dispose: async () => {},
        cancel: async () => {},
      };
    },

    formatMessages: async (messages: unknown[]) => {
      return (messages ?? []).map((m) => {
        const msg = m as { text?: string; location?: { file?: string; line?: number } } | null;
        if (!msg) return '';
        const loc = msg.location ? `${msg.location.file ?? ''}:${msg.location.line ?? 0}: ` : '';
        return `${loc}${msg.text ?? ''}`;
      });
    },

    formatMessagesSync: (messages: unknown[]) => {
      return (messages ?? []).map((m) => {
        const msg = m as { text?: string } | null;
        return msg?.text ?? '';
      });
    },

    analyzeMetafile: async (_metafile: string | object) => '',

    analyzeMetafileSync: () => '',

    initialize: async () => { /* lazy — loadEsbuildWasm does this */ },

    stop: () => { /* async services aren't held open in our stub */ },

    // default export so `import esbuild from 'esbuild'` works the same
    // way as named imports.
    __esModule: true,
  };
  (mod as { default?: unknown }).default = mod;
  return mod;
}

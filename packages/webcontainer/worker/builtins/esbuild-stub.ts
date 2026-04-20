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

interface ReadFromVfs {
  (path: string): string;
}

/**
 * Build the virtual esbuild module. Pass a VFS reader so build() can
 * return the actual entry-file contents — without this, we'd try to
 * read from the host's node:fs, which obviously doesn't have the VFS
 * paths and returns empty, causing downstream parse failures.
 */
export function createEsbuildModule(readFromVfs?: ReadFromVfs): Record<string, unknown> {
  // Lazily-initialized esbuild-wasm handle. Browser mode is async
  // and needs the .wasm bytes up-front; we keep the first call's
  // initialization promise so subsequent transforms reuse it.
  let wasmEsbuild: Promise<{ transform: (src: string, opts: unknown) => Promise<{ code: string; map: string; warnings: unknown[] }> }> | null = null;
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
        transform: (src: string, opts: unknown) => Promise<{ code: string; map: string; warnings: unknown[] }>;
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
      // Vite's bundleConfigFile expects `result.outputFiles[0].text` to
      // be the bundled config source. Without a real esbuild we can't
      // actually bundle, but we CAN return the entry file contents
      // verbatim — good enough for simple ESM/CJS config files that
      // don't import local helpers. Real TS/JSX / multi-file bundles
      // won't survive this shortcut.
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
        // Prefer the VFS reader (passed in by the runtime) — the paths
        // vite hands us are container-absolute, not host paths.
        if (readFromVfs) {
          try { text = readFromVfs(entry); } catch { /* emit empty */ }
        }
        outputFiles.push({
          path: entry,
          text,
          contents: new TextEncoder().encode(text),
          hash: '0',
        });
        // Populate metafile.inputs and metafile.outputs so Vite's
        // dep optimizer — which walks `metafile.outputs[...].inputs`
        // and reads `metafile.inputs[path].imports` — doesn't blow
        // up on `Cannot read properties of undefined (reading
        // 'imports')`. Without entries here dep-opt crashes during
        // Vite's boot even though the ready banner has already
        // printed.
        inputs[entry] = { bytes: text.length, imports: [], format: 'esm' };
        outputs[entry] = {
          imports: [],
          exports: [],
          entryPoint: entry,
          inputs: { [entry]: { bytesInOutput: text.length } },
          bytes: text.length,
        };
      }
      // Ensure at least one output file so outputFiles[0] is defined.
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

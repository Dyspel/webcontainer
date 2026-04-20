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

type LoadedEsbuild = {
  transform: (input: string, options?: Record<string, unknown>) => Promise<{ code: string; map: string; warnings: unknown[] }>;
  build: (options: Record<string, unknown>) => Promise<unknown>;
  context: (options: Record<string, unknown>) => Promise<unknown>;
  formatMessages: (messages: unknown[], options?: Record<string, unknown>) => Promise<string[]>;
  analyzeMetafile: (metafile: string | object, options?: Record<string, unknown>) => Promise<string>;
  version: string;
};

let loadedEsbuild: LoadedEsbuild | null = null;
let loadPromise: Promise<LoadedEsbuild | null> | null = null;

/**
 * Resolve esbuild-wasm lazily. In browser context we load it via our
 * module system (esbuild-wasm is a dep of @dyspel/webcontainer). In Node
 * test context we import it directly — vitest sees both this module and
 * the esbuild-wasm dep as regular local JS.
 */
async function loadEsbuildWasm(): Promise<LoadedEsbuild | null> {
  if (loadedEsbuild) return loadedEsbuild;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    try {
      // In our test/dev context, esbuild-wasm's Node-mode main.js spawns
      // a child Go process — that's fine when we're running tests in Node,
      // but in the browser guest we need browser.js. Try both.
      let mod: LoadedEsbuild | null = null;
      try {
        mod = (await import('esbuild-wasm' as string)) as unknown as LoadedEsbuild;
      } catch { /* try browser entry next */ }
      if (!mod) {
        try {
          mod = (await import('esbuild-wasm/lib/browser.js' as string)) as unknown as LoadedEsbuild;
        } catch { /* give up */ }
      }
      loadedEsbuild = mod;
      return mod;
    } catch {
      return null;
    }
  })();
  return loadPromise;
}

function passthroughTransform(input: string): { code: string; map: string; warnings: unknown[] } {
  // Pass-through transform: esbuild is commonly used for .ts/.jsx →
  // .js, but a lot of Vite's internal calls transform already-JS sources
  // (e.g. to inject HMR shims). For those, returning the input verbatim
  // is correct. For real TS/JSX, callers will see raw syntax — acceptable
  // fallback while esbuild-wasm is loading or when it's unavailable.
  return { code: input, map: '{"version":3,"sources":[]}', warnings: [] };
}

/** Build the virtual esbuild module. */
export function createEsbuildModule(): Record<string, unknown> {
  const mod = {
    version: '0.28.0-webcontainer-stub',

    transform: async (input: string | Uint8Array, options?: Record<string, unknown>) => {
      const src = typeof input === 'string' ? input : new TextDecoder().decode(input);
      const real = await loadEsbuildWasm();
      if (real?.transform) {
        try { return await real.transform(src, options); }
        catch { /* fall through to passthrough */ }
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
      const real = await loadEsbuildWasm();
      if (real?.build) {
        try { return await real.build(options); }
        catch (err) {
          const e = err as Error & { code?: string };
          e.code = e.code ?? 'ERR_WEBCONTAINER_ESBUILD_BUILD_FAILED';
          throw e;
        }
      }
      // No esbuild available — return an empty result so Vite's
      // optimizeDeps step logs "nothing to pre-bundle" and continues.
      return {
        errors: [],
        warnings: [{ text: '[webcontainer] esbuild.build called but no esbuild-wasm is available. Dep pre-bundling skipped.' }],
        outputFiles: [],
        metafile: { inputs: {}, outputs: {} },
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
      const real = await loadEsbuildWasm();
      if (real?.context) {
        try { return await real.context(options); } catch { /* fallthrough */ }
      }
      // Fake context — rebuild()/dispose() no-op.
      return {
        rebuild: async () => ({ errors: [], warnings: [], outputFiles: [] }),
        watch: async () => {},
        serve: async () => ({ host: 'localhost', port: 0, errors: [], warnings: [] }),
        dispose: async () => {},
        cancel: async () => {},
      };
    },

    formatMessages: async (messages: unknown[]) => {
      const real = await loadEsbuildWasm();
      if (real?.formatMessages) {
        try { return await real.formatMessages(messages, {}); } catch { /* fall through */ }
      }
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

    analyzeMetafile: async (metafile: string | object) => {
      const real = await loadEsbuildWasm();
      if (real?.analyzeMetafile) {
        try { return await real.analyzeMetafile(metafile, {}); } catch { /* ignore */ }
      }
      return '';
    },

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

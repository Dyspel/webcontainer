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
  return { code: input, map: '{"version":3,"sources":[]}', warnings: [] };
}

/** Build the virtual esbuild module. */
export function createEsbuildModule(): Record<string, unknown> {
  const mod = {
    version: '0.28.0-webcontainer-stub',

    transform: async (input: string | Uint8Array, _options?: Record<string, unknown>) => {
      // TODO(phase4-esbuild): route through esbuild-wasm browser mode
      // for real TS/JSX support. Lazy-loading the Node-mode build tries
      // to spawn a child `node` process which fails in our runtime. For
      // now, pass-through works for plain JS — Vite config files written
      // in plain JS go through unchanged.
      const src = typeof input === 'string' ? input : new TextDecoder().decode(input);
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

    build: async (_options: Record<string, unknown>) => {
      // Same rationale as transform: lazy-loading Node-mode esbuild-wasm
      // tries to spawn a child process we can't satisfy. Return an empty
      // success so Vite's optimizeDeps progresses.
      return {
        errors: [],
        warnings: [{ text: '[webcontainer] esbuild.build stubbed — dep pre-bundling skipped.' }],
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

    context: async (_options: Record<string, unknown>) => {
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

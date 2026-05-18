import { defineConfig } from 'vite';

// Optional runtime modules the webcontainer's dynamic imports reach for
// when forge/prettier/solidity tooling is wired in. Stub them at the
// demo level so Vite's import-analysis stops choking on missing
// optional deps.
//
// NOTE: @foundry-webc/forge-lite is INTENTIONALLY ABSENT from this
// list. The demo installs the real package via a `file:` dep
// pointing at packages/webcontainer/assets/foundry/forge-lite.tgz —
// the terminal demo (terminal-cli-demo.html) statically imports it
// and pre-injects globalThis.__wc_forgeLite so the dispatcher can
// actually run forge/anvil/cast. If we re-stubbed it here, every
// `anvil --version` would report the addon as "missing" because
// the stub re-exports nothing.
const optionalRuntimeStubs = [
  'prettier',
  'prettier-plugin-solidity',
];

// Vite plugin: when the page fetches the WebContainer's service-worker
// script from a non-root path (Vite serves it via `@fs/.../dist/sw/`),
// send `Service-Worker-Allowed: /` so the browser permits root scope
// from the non-root script path. Without this,
// `navigator.serviceWorker.register(url, { scope: '/' })` throws
// SecurityError ("not under the max scope allowed") and the SW bridge
// silently disables — `process.versions.webcontainer` is still set
// and direct dispatch via __webcontainerNetworkBridge still works,
// but real `fetch()` from page scripts is no longer intercepted.
const serviceWorkerScopePlugin = () => ({
  name: 'wc-sw-allowed-scope',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const url = req.url || '';
      if (url.includes('/sw/service-worker.js')) {
        res.setHeader('Service-Worker-Allowed', '/');
      }
      next();
    });
  },
});

// The StackBlitz parity demo (`sb-side-by-side.html`) imports the real
// `@webcontainer/api` package side-by-side with `@dyspel/webcontainer`.
// That package is installed once at the kernel level as a devDependency
// (`packages/webcontainer/node_modules/@webcontainer/api`) and is NOT
// duplicated into `demo/node_modules`. Alias the bare specifier to the
// nested install so Vite can resolve it without an extra `npm install`
// in this directory.
const sbApiPath = new URL(
  '../packages/webcontainer/node_modules/@webcontainer/api/dist/index.js',
  import.meta.url,
).pathname;

export default defineConfig({
  plugins: [serviceWorkerScopePlugin()],
  server: {
    port: 5199,
    headers: {
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
    fs: {
      allow: ['..'],
    },
    hmr: {
      // Don't block the page on transform errors from optional
      // runtime modules — they only matter when those features run.
      overlay: false,
    },
  },
  optimizeDeps: {
    exclude: ['@dyspel/webcontainer', '@webcontainer/api', ...optionalRuntimeStubs],
    // Re-bundle on every dev start. Without this, swapping
    // `@foundry-webc/forge-lite` from the optional stub to the real
    // tarball (or vice versa) leaves Vite's `.vite/deps` cache
    // pointing at the previous module — manifesting as
    // `[forge-lite] keys=default,format,setWasmUrl` (the stub) even
    // after `npm install` brings in the real package. `force: true`
    // makes `npm run start:*` always reflect the current
    // node_modules state.
    force: true,
  },
  resolve: {
    alias: [
      { find: /^@webcontainer\/api$/, replacement: sbApiPath },
      ...optionalRuntimeStubs.map((id) => ({
        find: new RegExp('^' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'),
        replacement: new URL('./optional-stub.js', import.meta.url).pathname,
      })),
    ],
  },
});

import { defineConfig } from 'vite';

// Optional runtime modules the webcontainer's dynamic imports reach for
// when forge/prettier/solidity tooling is wired in. Stub them at the
// demo level so Vite's import-analysis stops choking on missing
// optional deps.
const optionalRuntimeStubs = [
  '@foundry-webc/forge-lite',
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
    exclude: ['@dyspel/webcontainer', ...optionalRuntimeStubs],
  },
  resolve: {
    alias: optionalRuntimeStubs.map((id) => ({
      find: new RegExp('^' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'),
      replacement: new URL('./optional-stub.js', import.meta.url).pathname,
    })),
  },
});

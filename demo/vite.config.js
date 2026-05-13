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

export default defineConfig({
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

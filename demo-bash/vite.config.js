import { defineConfig } from 'vite';

export default defineConfig({
  server: {
    port: 5210,
    headers: {
      // Required for SharedArrayBuffer (WebContainer needs it)
      'Cross-Origin-Embedder-Policy': 'credentialless',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
    fs: {
      allow: ['/data4/ex-cc'],
      strict: false,
    },
  },
  optimizeDeps: {
    exclude: ['@dyspel/webcontainer'],
  },
  build: {
    rollupOptions: {
      external: ['@foundry-webc/forge-lite'],
    },
  },
  plugins: [
    // Stub out optional dependency that may not exist
    {
      name: 'ignore-optional-deps',
      resolveId(id) {
        if (id === '@foundry-webc/forge-lite') {
          return { id: '\0empty-module', external: false };
        }
      },
      load(id) {
        if (id === '\0empty-module') {
          return 'export default {}';
        }
      },
    },
  ],
});

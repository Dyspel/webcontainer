import { defineConfig } from 'vite';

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
  },
  optimizeDeps: {
    exclude: ['@dyspel/webcontainer'],
  },
});

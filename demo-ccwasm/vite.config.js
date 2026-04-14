import { defineConfig } from 'vite';
import { resolve } from 'path';

export default defineConfig({
  server: {
    port: 5200,
    headers: {
      // Required for SharedArrayBuffer (WebContainer needs it)
      'Cross-Origin-Embedder-Policy': 'credentialless',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
    fs: {
      // Allow serving files from parent dirs (our WebContainer package + cc-wasm bundle)
      allow: ['..', '/data4/ex-cc/cc-wasm'],
    },
  },
  optimizeDeps: {
    exclude: ['@dyspel/webcontainer'],
  },
  plugins: [
    // Serve the cc-wasm pre-built bundle at /cc-wasm-bundle/
    {
      name: 'serve-ccwasm-bundle',
      configureServer(server) {
        const bundlePath = resolve('/data4/ex-cc/cc-wasm/dist/webcontainers/webcontainers.js');
        server.middlewares.use('/cc-wasm-bundle/webcontainers.js', async (_req, res) => {
          const { readFile } = await import('fs/promises');
          try {
            const content = await readFile(bundlePath);
            res.setHeader('Content-Type', 'application/javascript');
            res.setHeader('Cache-Control', 'public, max-age=3600');
            res.end(content);
          } catch (err) {
            res.statusCode = 404;
            res.end(`Bundle not found at ${bundlePath}: ${err.message}`);
          }
        });
      },
    },
  ],
});

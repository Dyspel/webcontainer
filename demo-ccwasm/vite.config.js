import { defineConfig } from 'vite';
import { resolve } from 'path';
import { readFile } from 'fs/promises';
import { fileURLToPath } from 'url';

const __dirname = resolve(fileURLToPath(import.meta.url), '..');

export default defineConfig({
  server: {
    port: 5200,
    headers: {
      // Required for SharedArrayBuffer (WebContainer needs it)
      'Cross-Origin-Embedder-Policy': 'credentialless',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
    fs: {
      // Allow Vite to serve files from the entire project tree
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
    // Suppress optional dependency errors (forge-lite is loaded dynamically and may not exist)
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
    // Serve the cc-wasm pre-built bundle at /cc-wasm-bundle/
    {
      name: 'serve-ccwasm-bundle',
      configureServer(server) {
        // Serve the CJS-ified bundle (ESM imports/exports converted to require/module.exports)
        const bundlePath = resolve('/data4/ex-cc/cc-wasm/dist/webcontainers/webcontainers.cjs.js');

        server.middlewares.use('/cc-wasm-bundle/webcontainers.js', async (_req, res) => {
          try {
            const content = await readFile(bundlePath);
            res.setHeader('Content-Type', 'application/javascript');
            res.setHeader('Cache-Control', 'no-cache');
            res.end(content);
          } catch (err) {
            res.statusCode = 404;
            res.end(`Bundle not found at ${bundlePath}: ${err.message}`);
          }
        });

        // Serve WASM files from the correct location
        const wasmDir = resolve(__dirname, '../packages/webcontainer/wasm');
        server.middlewares.use('/@fs/data4/ex-cc/webcontainer-oss/packages/wasm', async (req, res, next) => {
          const filename = req.url.split('/').pop().split('?')[0];
          const filePath = resolve(wasmDir, filename);
          try {
            const content = await readFile(filePath);
            if (filename.endsWith('.wasm')) {
              res.setHeader('Content-Type', 'application/wasm');
            } else if (filename.endsWith('.js')) {
              res.setHeader('Content-Type', 'application/javascript');
            }
            res.end(content);
          } catch {
            next();
          }
        });
      },
    },
  ],
});

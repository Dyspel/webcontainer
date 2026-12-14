// Production build config for the PUBLIC playground served at
// webcontainer.dyspel.xyz/playground — a deliberately narrow slice of
// the demo harness: one page, one template zip, no test plumbing.
//
//   npx vite build -c vite.playground.config.js      → dist-playground/
//   npx vite preview -c vite.playground.config.js    → local check with
//                                                      COOP/COEP headers
//
// The kernel's Service Worker is NOT part of this build: the deploy
// step copies packages' service-worker.js to the SITE ROOT so it can
// claim scope '/' (path-based /_container/<port>/ preview URLs).
import { defineConfig } from 'vite';
import { copyFileSync, mkdirSync } from 'node:fs';

const optionalRuntimeStubs = ['prettier', 'prettier-plugin-solidity'];

// Ship the one template zip the page references alongside the build.
const copyTemplateZip = () => ({
  name: 'wc-copy-template-zip',
  closeBundle() {
    const out = new URL('./dist-playground/', import.meta.url).pathname;
    mkdirSync(out + 'esbuild', { recursive: true });
    copyFileSync(
      new URL('./test-dispel-master.zip', import.meta.url).pathname,
      out + 'test-dispel-master.zip',
    );
    // The kernel's in-container esbuild loads its browser ESM + wasm
    // from the host origin at runtime (see worker/builtins/esbuild-stub:
    // __wc_esbuild_wasm_urls). Under the dev harness these resolve from
    // /node_modules/; a static deploy has to ship them.
    const esb = new URL('../../packages/webcontainer/node_modules/esbuild-wasm/', import.meta.url).pathname;
    copyFileSync(esb + 'esm/browser.js', out + 'esbuild/browser.js');
    copyFileSync(esb + 'esbuild.wasm', out + 'esbuild/esbuild.wasm');
  },
});

export default defineConfig({
  // Per-build version for FIXED-PATH assets (template zip, esbuild
  // esm/wasm). Vite hashes its own bundles, but these are copied verbatim,
  // and the staging CDN caches them for 4h — a redeploy behind the same
  // URL serves stale bytes (observed: the try_files HTML fallback for the
  // zip stayed pinned in the edge cache long after the file was fixed).
  // A fresh ?v= per build is a new cache key, so every deploy cuts over
  // instantly. Timestamp, not content hash: cheap, and false-fresh only
  // costs one re-download.
  define: { __PG_ASSET_V__: JSON.stringify(String(Date.now())) },
  plugins: [copyTemplateZip()],
  base: '/playground/',
  publicDir: false, // demo/reference/public holds unrelated test fixtures
  build: {
    outDir: 'dist-playground',
    emptyOutDir: true,
    rollupOptions: {
      input: new URL('./playground-dyspel.html', import.meta.url).pathname,
    },
  },
  preview: {
    port: 5198,
    headers: {
      'Cross-Origin-Embedder-Policy': 'credentialless',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
  },
  optimizeDeps: { exclude: ['@dyspel/webcontainer', ...optionalRuntimeStubs] },
  resolve: {
    alias: optionalRuntimeStubs.map((id) => ({
      find: new RegExp('^' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$'),
      replacement: new URL('./optional-stub.js', import.meta.url).pathname,
    })),
  },
});

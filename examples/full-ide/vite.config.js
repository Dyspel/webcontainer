import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Two things the page needs from the server it is loaded from:
//
//   1. The cross-origin isolation headers.
//   2. The package's service worker at the site root, so its scope covers the
//      whole page. Preview URLs are served through it. Here it is read
//      straight out of node_modules; in an app with a build step, copy it to
//      public/service-worker.js instead.
const serviceWorker = fileURLToPath(
  new URL('./node_modules/@dyspel/webcontainer/dist/sw/service-worker.js', import.meta.url),
);

export default {
  server: {
    headers: {
      'Cross-Origin-Embedder-Policy': 'require-corp',
      'Cross-Origin-Opener-Policy': 'same-origin',
    },
  },
  plugins: [
    {
      name: 'webcontainer-service-worker',
      configureServer(server) {
        server.middlewares.use('/service-worker.js', (_req, res) => {
          res.setHeader('Content-Type', 'text/javascript');
          res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
          res.end(readFileSync(serviceWorker));
        });
      },
    },
  ],
};

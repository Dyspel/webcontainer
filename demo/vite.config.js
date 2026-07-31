import { defineConfig } from 'vite';
import { appendFileSync } from 'node:fs';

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
// Crash-proof log sink: the page beacons compile-time markers here
// (navigator.sendBeacon survives renderer death and adds no CDP
// backpressure — every console/CDP channel either stalls boots or
// dies with the tab; see docs/NEXT-APP-ROUTER-OOM-2026-07-03.md).
const beaconLogPlugin = () => ({
  name: 'wc-beacon-log',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if (req.url === '/__wc-log' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          try {
            appendFileSync('/tmp/wc-beacon.log', `${Date.now()} ${body.slice(0, 500)}\n`);
          } catch { /* ignore */ }
          res.statusCode = 204;
          res.end();
        });
        return;
      }
      next();
    });
  },
});

// Host-origin secret endpoint for the isolation escape probe
// (tests/isolation-escape-probe.test.ts). The sandboxed guest's
// cross-origin fetch of this path must be CSP-blocked; if isolation ever
// regressed, the guest would read HOST_FETCH_SECRET and the test fails.
// P4a: a same-origin endpoint the HOST relay resolves guest "external"
// requests to. Mirrors the real integration pattern — the embedder maps an
// outside URL onto its own proxy — without needing a second origin.
const outboundTargetPlugin = () => ({
  name: 'wc-outbound-target',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if ((req.url || '').startsWith('/outbound-target')) {
        res.setHeader('content-type', 'text/plain');
        res.end('BROWSER_RELAY_OK');
        return;
      }
      next();
    });
  },
});

// P13c: a same-origin proxy for npm registry METADATA, so the host page's
// outbound relay can observe real HTTP statuses. npm omits CORS headers on
// non-2xx responses (measured: 404 has no access-control-allow-origin, 200
// does), which makes genuinely-absent packages indistinguishable from network
// failures in a browser realm. This middleware fetches server-side — where
// CORS does not apply — and passes the status through. Restricted to the npm
// registry origin: it is a metadata proxy, not a generic one.
const npmProxyPlugin = () => ({
  name: 'wc-npm-proxy',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const u = req.url || '';
      if (!u.startsWith('/wc-npm-proxy?u=')) { next(); return; }
      const target = decodeURIComponent(u.slice('/wc-npm-proxy?u='.length));
      if (!target.startsWith('https://registry.npmjs.org/')) {
        res.statusCode = 400;
        res.end('wc-npm-proxy: only registry.npmjs.org URLs are allowed');
        return;
      }
      fetch(target, { headers: { Accept: 'application/json' } }).then(async (r) => {
        res.statusCode = r.status;
        res.setHeader('content-type', r.headers.get('content-type') || 'application/json');
        const buf = Buffer.from(await r.arrayBuffer());
        res.end(buf);
      }).catch((e) => {
        res.statusCode = 502;
        res.end(`wc-npm-proxy upstream failure: ${e && e.message}`);
      });
    });
  },
});

const escapeSecretPlugin = () => ({
  name: 'wc-escape-secret',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      if ((req.url || '').startsWith('/escape-secret')) {
        res.setHeader('content-type', 'text/plain');
        res.end('HOST_FETCH_SECRET');
        return;
      }
      next();
    });
  },
});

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

// Repo root resolved relative to this config file (NOT a hardcoded
// absolute path). Used by the middleware below to expose
// `/compat-testing/...` from the parent directory so demo HTMLs can
// reference scripts that live outside demo/ in a portable way.
const repoRoot = new URL('..', import.meta.url).pathname.replace(/\/$/, '');

// Middleware: serve `/compat-testing/...` from `${repoRoot}/compat-testing/...`
// so demo pages can `<script src="/compat-testing/.../driver.mjs">` without
// hardcoding a `/@fs/<absolute-checkout-path>/...` URL that only works on the
// author's machine. The stackblitz-parity browser shim
// (`stackblitz-parity-browser.html`) depends on this — it's a thin loader
// that defers to the canonical driver at
// `compat-testing/stackblitz-parity/driver.mjs` so the harness stays beside
// its index.html + parity.test.ts.
const compatTestingProxyPlugin = () => ({
  name: 'wc-compat-testing-proxy',
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const url = req.url || '';
      if (url.startsWith('/compat-testing/')) {
        // Strip any query/hash so we can build a clean @fs URL.
        const [path, suffix = ''] = url.split(/(?=[?#])/);
        req.url = `/@fs${repoRoot}${path}${suffix}`;
      }
      next();
    });
  },
});

export default defineConfig({
  plugins: [serviceWorkerScopePlugin(), compatTestingProxyPlugin(), beaconLogPlugin(), escapeSecretPlugin(), outboundTargetPlugin(), npmProxyPlugin()],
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

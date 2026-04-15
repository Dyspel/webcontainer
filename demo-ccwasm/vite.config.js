import { defineConfig } from 'vite';
import { resolve } from 'path';
import { readFile, readdir } from 'fs/promises';
import { fileURLToPath } from 'url';
import { existsSync, readFileSync } from 'fs';
import https from 'https';

const __dirname = resolve(fileURLToPath(import.meta.url), '..');

// ─── Credential Pool ────────────────────────────────────────────────────
// Reads OAuth credentials from demo-ccwasm/data/credentials/*.json
// Each file should contain: { claudeAiOauth: { accessToken, refreshToken, ... } }
// The pool selects the least-used credential for each request.

const credDir = resolve(__dirname, 'data/credentials');
const credentials = [];

async function loadCredentials() {
  if (!existsSync(credDir)) return;
  const files = await readdir(credDir);
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    try {
      const data = JSON.parse(await readFile(resolve(credDir, f), 'utf-8'));
      if (data.claudeAiOauth?.accessToken) {
        credentials.push({
          id: f.replace('.json', ''),
          ...data.claudeAiOauth,
          inputTokens: 0, outputTokens: 0, requestCount: 0,
          lastUsedAt: 0, rateLimitCooldownUntil: null, disabled: false,
        });
      }
    } catch {}
  }
  if (credentials.length > 0) {
    console.log(`[credential-pool] Loaded ${credentials.length} credential(s)`);
  }
}
const credentialsReady = loadCredentials();

function getCredential(excludeIds = []) {
  const now = Date.now();
  const available = credentials.filter(c =>
    !c.disabled && !excludeIds.includes(c.id) &&
    (!c.rateLimitCooldownUntil || now > c.rateLimitCooldownUntil)
  );
  if (available.length === 0) return null;
  available.sort((a, b) => (a.inputTokens + a.outputTokens) - (b.inputTokens + b.outputTokens));
  return available[0];
}

function recordUsage(credId, usage) {
  const c = credentials.find(x => x.id === credId);
  if (!c || !usage) return;
  c.inputTokens += usage.input_tokens || 0;
  c.outputTokens += usage.output_tokens || 0;
  c.requestCount++;
  c.lastUsedAt = Date.now();
}

// ─── OAuth Token Refresh ────────────────────────────────────────────────
const OAUTH_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
const OAUTH_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
const OAUTH_SCOPES = 'user:profile user:inference user:sessions:claude_code user:mcp_servers';
const refreshingCreds = new Set();

async function refreshCredential(cred) {
  if (!cred.refreshToken || refreshingCreds.has(cred.id)) return false;
  refreshingCreds.add(cred.id);
  try {
    const resp = await fetch(OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        grant_type: 'refresh_token',
        refresh_token: cred.refreshToken,
        client_id: OAUTH_CLIENT_ID,
        scope: OAUTH_SCOPES,
      }),
    });
    if (!resp.ok) {
      console.log(`[cred-pool] refresh ${cred.id} failed: ${resp.status}`);
      return false;
    }
    const data = await resp.json();
    cred.accessToken = data.access_token;
    if (data.refresh_token) cred.refreshToken = data.refresh_token;
    cred.expiresAt = Date.now() + (data.expires_in || 3600) * 1000;
    console.log(`[cred-pool] refreshed ${cred.id} — expires in ${data.expires_in || 3600}s`);

    // Persist refreshed tokens back to credential file
    const credFile = resolve(credDir, `${cred.id}.json`);
    try {
      const raw = JSON.parse(readFileSync(credFile, 'utf-8'));
      raw.claudeAiOauth.accessToken = cred.accessToken;
      if (data.refresh_token) raw.claudeAiOauth.refreshToken = cred.refreshToken;
      raw.claudeAiOauth.expiresAt = cred.expiresAt;
      const { writeFileSync } = await import('fs');
      writeFileSync(credFile, JSON.stringify(raw, null, 2), { mode: 0o600 });
    } catch (e) {
      console.log(`[cred-pool] persist ${cred.id} failed: ${e.message}`);
    }
    return true;
  } catch (e) {
    console.log(`[cred-pool] refresh ${cred.id} error: ${e.message}`);
    return false;
  } finally {
    refreshingCreds.delete(cred.id);
  }
}

async function refreshExpiredCredentials() {
  const now = Date.now();
  for (const cred of credentials) {
    if (cred.disabled || !cred.refreshToken) continue;
    if (cred.expiresAt && cred.expiresAt < now + 5 * 60 * 1000) {
      await refreshCredential(cred);
    }
  }
}

// Refresh on load and periodically
credentialsReady.then(() => refreshExpiredCredentials());
setInterval(() => refreshExpiredCredentials(), 60_000);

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
        // Serve the ORIGINAL ESM bundle — loaded via native import() with import map
        const bundlePath = resolve('/data4/ex-cc/cc-wasm/dist/webcontainers/webcontainers.js');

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
    // Credential pool endpoint + Anthropic API proxy
    {
      name: 'credential-pool-and-proxy',
      configureServer(server) {
        // GET /credential-pool/wasm-credentials — return a credential from the pool
        server.middlewares.use('/credential-pool/wasm-credentials', async (_req, res) => {
          // Refresh expired tokens before selecting
          await refreshExpiredCredentials();
          const cred = getCredential();
          if (!cred) {
            res.statusCode = 503;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: 'No credentials available in pool' }));
            return;
          }
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({
            claudeAiOauth: {
              accessToken: cred.accessToken,
              refreshToken: cred.refreshToken || null,
              expiresAt: cred.expiresAt || 0,
              scopes: cred.scopes || ['user:inference'],
              subscriptionType: cred.subscriptionType || null,
              rateLimitTier: cred.rateLimitTier || null,
            },
          }));
        });

        // GET /credential-pool/status — pool health check
        server.middlewares.use('/credential-pool/status', (_req, res) => {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({
            total: credentials.length,
            active: credentials.filter(c => !c.disabled).length,
            credentials: credentials.map(c => ({
              id: c.id, requestCount: c.requestCount,
              inputTokens: c.inputTokens, outputTokens: c.outputTokens,
              disabled: c.disabled,
            })),
          }));
        });

        // Proxy /anthropic-api/* → api.anthropic.com with Bearer auth from pool
        server.middlewares.use('/anthropic-api', async (req, res) => {
          await refreshExpiredCredentials();
          const apiPath = req.url || '/';
          const targetUrl = `https://api.anthropic.com${apiPath}`;

          // Collect request body
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const body = Buffer.concat(chunks);

          // Build clean headers — matching Dyspel's approach exactly.
          // Must include host + user-agent to look like a CLI request.
          const headers = {
            'host': 'api.anthropic.com',
            'user-agent': req.headers['user-agent'] || 'claude-code/1.0.0',
            'content-type': req.headers['content-type'] || 'application/json',
            'accept': 'application/json',
            'x-stainless-lang': 'js',
            'x-stainless-runtime': 'node',
            'x-stainless-os': 'Linux',
            'x-stainless-arch': 'x64',
          };
          if (body.length > 0) headers['content-length'] = String(body.length);
          for (const key of Object.keys(req.headers)) {
            if (key.startsWith('anthropic-') || key === 'authorization' || key === 'x-api-key'
                || key === 'x-app' || key.startsWith('x-claude-')) {
              headers[key] = req.headers[key];
            }
          }

          // Inject pool credential
          const usePool = credentials.length > 0;
          let activeCred = null;
          if (usePool) {
            activeCred = getCredential();
            if (activeCred) {
              if (apiPath.startsWith('/api/oauth/')) {
                // OAuth profile/auth endpoints need Bearer auth
                headers['authorization'] = `Bearer ${activeCred.accessToken}`;
                delete headers['x-api-key'];
              } else {
                // API endpoints use x-api-key
                headers['x-api-key'] = activeCred.accessToken;
                delete headers['authorization'];
              }
            }
          }
          if (!headers['anthropic-version']) {
            headers['anthropic-version'] = '2023-06-01';
          }

          try {
            // Use https.request (not fetch) — matches Dyspel's approach
            await new Promise((resolve, reject) => {
              const proxyReq = https.request(targetUrl, {
                method: req.method || 'POST',
                headers,
              }, (proxyRes) => {
                res.statusCode = proxyRes.statusCode || 502;
                for (const [k, v] of Object.entries(proxyRes.headers)) {
                  if (v && !['content-encoding', 'transfer-encoding', 'content-length'].includes(k)) {
                    res.setHeader(k, Array.isArray(v) ? v.join(', ') : v);
                  }
                }
                proxyRes.on('data', (chunk) => {
                  res.write(chunk);
                  // Track usage from SSE events
                  if (activeCred) {
                    const text = chunk.toString();
                    for (const line of text.split('\n')) {
                      if (!line.startsWith('data: ')) continue;
                      try {
                        const evt = JSON.parse(line.slice(6));
                        if (evt.usage) recordUsage(activeCred.id, evt.usage);
                      } catch {}
                    }
                  }
                });
                proxyRes.on('end', () => { res.end(); resolve(); });
                proxyRes.on('error', reject);
              });
              proxyReq.on('error', reject);
              if (body.length > 0) proxyReq.write(body);
              proxyReq.end();
            });
          } catch (err) {
            res.statusCode = 502;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ error: { type: 'proxy_error', message: err.message } }));
          }
        });

        // Proxy /claude-oauth/* → platform.claude.com (auth verification)
        server.middlewares.use('/claude-oauth', (req, res) => {
          const targetUrl = `https://platform.claude.com${req.url || '/'}`;
          const headers = {};
          if (req.headers['authorization']) headers['authorization'] = req.headers['authorization'];
          if (req.headers['content-type']) headers['content-type'] = req.headers['content-type'];
          headers['host'] = 'platform.claude.com';
          headers['user-agent'] = 'claude-cli/1.0.0';

          const bodyChunks = [];
          req.on('data', (chunk) => bodyChunks.push(chunk));
          req.on('end', () => {
            const body = Buffer.concat(bodyChunks);
            const proxyReq = https.request(targetUrl, { method: req.method, headers }, (proxyRes) => {
              res.statusCode = proxyRes.statusCode || 502;
              for (const [k, v] of Object.entries(proxyRes.headers)) {
                if (v && !['content-encoding', 'transfer-encoding'].includes(k)) {
                  res.setHeader(k, Array.isArray(v) ? v.join(', ') : v);
                }
              }
              res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
              proxyRes.pipe(res);
            });
            proxyReq.on('error', (err) => {
              res.statusCode = 502;
              res.end(JSON.stringify({ error: err.message }));
            });
            if (body.length > 0) proxyReq.write(body);
            proxyReq.end();
          });
        });

        // Proxy /claude-downloads/* → downloads.claude.ai
        server.middlewares.use('/claude-downloads', (req, res) => {
          const targetUrl = `https://downloads.claude.ai${req.url || '/'}`;
          const proxyReq = https.request(targetUrl, { method: req.method, headers: {
            'host': 'downloads.claude.ai',
            'user-agent': 'claude-code/1.0.0',
          }}, (proxyRes) => {
            res.statusCode = proxyRes.statusCode || 502;
            for (const [k, v] of Object.entries(proxyRes.headers)) {
              if (v && !['content-encoding', 'transfer-encoding'].includes(k)) {
                res.setHeader(k, Array.isArray(v) ? v.join(', ') : v);
              }
            }
            res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
            proxyRes.pipe(res);
          });
          proxyReq.on('error', (err) => {
            res.statusCode = 502;
            res.end(JSON.stringify({ error: err.message }));
          });
          proxyReq.end();
        });
      },
    },
  ],
});

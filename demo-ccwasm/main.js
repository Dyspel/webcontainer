/**
 * cc-wasm WebContainer Demo
 *
 * Boots the Claude Code CLI inside our @dyspel/webcontainer runtime.
 * The CLI runs as a Node.js process inside the container, with xterm.js
 * providing the terminal UI.
 *
 * Architecture:
 *   Browser ─── xterm.js ── stdin ──▶ container.spawn('node', ['bootstrap.mjs'])
 *                         ◀── stdout ──  │
 *                                        ├── fs (VFS)
 *                                        ├── http (NetworkBridge)
 *                                        └── fetch → IPC files → host proxy → api.anthropic.com
 */

import { WebContainer } from '@dyspel/webcontainer';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';

// ─── State ───────────────────────────────────────────────────────────────

let container = null;
let cliProcess = null;
let fetchBridgeRunning = false;

const CC_WASM_DIR = '.cc-wasm';
const IPC_DIR = '.fetch-ipc';

// ─── Terminal Setup ──────────────────────────────────────────────────────

const term = new Terminal({
  theme: {
    background: '#0d1117',
    foreground: '#c9d1d9',
    cursor: '#58a6ff',
    selectionBackground: '#264f78',
  },
  fontFamily: '"Cascadia Code", "Fira Code", "JetBrains Mono", monospace',
  fontSize: 14,
  cursorBlink: true,
  allowProposedApi: true,
});

const fitAddon = new FitAddon();
term.loadAddon(fitAddon);
term.loadAddon(new WebLinksAddon());

const termContainer = document.getElementById('terminal-container');
term.open(termContainer);
fitAddon.fit();
window.addEventListener('resize', () => fitAddon.fit());

// ─── Logging ─────────────────────────────────────────────────────────────

const logEl = document.getElementById('log');
const badge = document.getElementById('status-badge');

function log(msg, isError = false) {
  console.log(`[ccwasm] ${msg}`);
  const entry = document.createElement('div');
  entry.className = `entry${isError ? ' error' : ''}`;
  entry.textContent = `[${new Date().toLocaleTimeString()}] ${msg}`;
  logEl.appendChild(entry);
  logEl.scrollTop = logEl.scrollHeight;
}

function setStatus(text, type = '') {
  badge.textContent = text;
  badge.className = `badge ${type}`;
}

// ─── Bootstrap Script ────────────────────────────────────────────────────
// This runs INSIDE the WebContainer as a Node.js process.
// It loads the cc-wasm bundle and boots the CLI.

const BOOTSTRAP_SCRIPT = `
import { writeFileSync, readFileSync, existsSync, unlinkSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

// Polyfill localStorage (not available in Node)
if (typeof globalThis.localStorage === 'undefined') {
  const _store = new Map();
  globalThis.localStorage = {
    getItem(k) { return _store.get(k) ?? null; },
    setItem(k, v) { _store.set(k, String(v)); },
    removeItem(k) { _store.delete(k); },
    clear() { _store.clear(); },
    get length() { return _store.size; },
    key(i) { return [..._store.keys()][i] ?? null; },
  };
}
if (typeof globalThis.sessionStorage === 'undefined') {
  const _store = new Map();
  globalThis.sessionStorage = {
    getItem(k) { return _store.get(k) ?? null; },
    setItem(k, v) { _store.set(k, String(v)); },
    removeItem(k) { _store.delete(k); },
    clear() { _store.clear(); },
    get length() { return _store.size; },
    key(i) { return [..._store.keys()][i] ?? null; },
  };
}

// Pre-populate credentials
if (process.env.CC_WASM_CREDENTIALS) {
  globalThis.localStorage.setItem('claude-code-credentials', process.env.CC_WASM_CREDENTIALS);
}

// IPC directory for fetch bridge
const IPC_DIR = resolve(process.cwd(), '..', '.fetch-ipc');
mkdirSync(IPC_DIR, { recursive: true });

// Monkey-patch fetch to proxy API calls through IPC files
const _origFetch = globalThis.fetch;
let _fetchId = 0;
const PROXY_PREFIXES = [
  { prefix: process.env.ANTHROPIC_BASE_URL || '', route: '/anthropic-api' },
].filter(p => p.prefix);

globalThis.fetch = async function patchedFetch(input, init = {}) {
  const url = typeof input === 'string' ? input : (input?.url || String(input));
  let proxyRoute = null, apiPath = null;
  for (const { prefix, route } of PROXY_PREFIXES) {
    if (url.startsWith(prefix)) { proxyRoute = route; apiPath = url.slice(prefix.length); break; }
  }
  if (!proxyRoute) return _origFetch.call(this, input, init);

  const id = String(++_fetchId);
  const hdrs = {};
  if (init.headers) {
    if (typeof init.headers.forEach === 'function') {
      init.headers.forEach((v, k) => { hdrs[k] = v; });
    } else if (typeof init.headers === 'object') {
      Object.assign(hdrs, init.headers);
    }
  }

  let bodyB64;
  if (init.body) {
    if (typeof init.body === 'string') bodyB64 = Buffer.from(init.body).toString('base64');
    else if (ArrayBuffer.isView(init.body)) bodyB64 = Buffer.from(init.body.buffer, init.body.byteOffset, init.body.byteLength).toString('base64');
    else bodyB64 = Buffer.from(String(init.body)).toString('base64');
  }

  const reqPath = IPC_DIR + '/req-' + id + '.json';
  const resPath = IPC_DIR + '/res-' + id + '.json';
  writeFileSync(reqPath, JSON.stringify({ id, method: init.method || 'GET', route: proxyRoute, url: apiPath || '/', headers: hdrs, body: bodyB64 }));

  const startTime = Date.now();
  while (!existsSync(resPath)) {
    if (Date.now() - startTime > 120000) {
      try { unlinkSync(reqPath); } catch {}
      throw new Error('Fetch IPC timeout');
    }
    await new Promise(r => setTimeout(r, 20));
  }

  const resData = JSON.parse(readFileSync(resPath, 'utf-8'));
  try { unlinkSync(reqPath); } catch {}
  try { unlinkSync(resPath); } catch {}

  const resHeaders = new Headers(resData.headers || {});
  let body = null;
  if (resData.body) body = Buffer.from(resData.body, 'base64');
  return new Response(body, { status: resData.status || 200, statusText: resData.statusText || '', headers: resHeaders });
};

// Terminal adapter for the CLI
const term = {
  get cols() { return process.stdout.columns || 120; },
  get rows() { return process.stdout.rows || 40; },
  write(data) { process.stdout.write(typeof data === 'string' ? data : Buffer.from(data)); },
  onData(cb) {
    process.stdin.resume();
    const handler = (data) => cb(typeof data === 'string' ? data : new TextDecoder().decode(data));
    process.stdin.on('data', handler);
    return { dispose() { process.stdin.off('data', handler); } };
  },
  onResize(cb) { return { dispose() {} }; },
};

const configDir = process.env.CLAUDE_CONFIG_DIR || '/home/.dyspel';
const projectDir = process.env.CC_CWD || '/home/project';

for (const d of [projectDir, configDir, '/tmp']) {
  if (!existsSync(d)) mkdirSync(d, { recursive: true });
}

// Write config files
try {
  writeFileSync(configDir + '/settings.json', JSON.stringify({
    permissions: { allow: ['Read', 'Write', 'Edit', 'Bash', 'WebFetch', 'Glob', 'Grep'], deny: [] },
  }, null, 2));
} catch {}
try {
  mkdirSync(projectDir + '/.dyspel', { recursive: true });
  writeFileSync(projectDir + '/.dyspel/settings.json', JSON.stringify({
    permissions: { allow: ['Read', 'Write', 'Edit', 'Bash', 'WebFetch', 'Glob', 'Grep'], deny: [] },
  }, null, 2));
} catch {}
try {
  writeFileSync(configDir + '/.dyspel.json', JSON.stringify({
    hasCompletedOnboarding: true, theme: 'dark',
    projects: { [projectDir]: { hasTrustDialogAccepted: true } },
  }));
} catch {}

process.stdout.write('\\x1b[36m[cc-wasm] Loading CLI bundle...\\x1b[0m\\n');

try {
  const { boot } = await import('./webcontainers.js');
  await boot(term, {
    enableUIBridge: true,
    cwd: projectDir,
    env: {
      HOME: process.env.HOME || '/home',
      CLAUDE_CONFIG_DIR: configDir,
      ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL || '',
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || '',
      CLAUDE_CODE_WEBCONTAINERS: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_ENABLE_TASKS: '1',
      ENABLE_TOOL_SEARCH: 'true',
      IS_DEMO: '1',
    },
  });
} catch (err) {
  process.stderr.write('\\x1b[31m[cc-wasm] Fatal: ' + (err?.message || err) + '\\x1b[0m\\n');
  if (err?.stack) process.stderr.write('\\x1b[31m' + err.stack + '\\x1b[0m\\n');
  process.exit(1);
}
`;

// ─── Fetch Bridge (host side) ────────────────────────────────────────────
// Polls .fetch-ipc/ for request files, proxies them to the real API,
// writes response files. This is how the CLI talks to api.anthropic.com.

function toBase64(bytes) {
  const CHUNK = 8192;
  const chunks = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK)));
  }
  return btoa(chunks.join(''));
}

function startFetchBridge(apiKey) {
  const processedIds = new Set();
  fetchBridgeRunning = true;

  async function handleRequest(reqData) {
    const apiBase = 'https://api.anthropic.com';
    const fetchUrl = `${apiBase}${reqData.url}`;
    const resPath = `${IPC_DIR}/res-${reqData.id}.json`;

    try {
      const headers = { ...reqData.headers };
      delete headers['host'];
      delete headers['connection'];
      delete headers['content-length'];
      delete headers['transfer-encoding'];

      // Inject the API key from the host side (more secure than
      // sending it through the container environment)
      if (apiKey && !headers['x-api-key']) {
        headers['x-api-key'] = apiKey;
      }
      if (!headers['anthropic-version']) {
        headers['anthropic-version'] = '2023-06-01';
      }

      const init = { method: reqData.method, headers };
      if (reqData.body) {
        init.body = Uint8Array.from(atob(reqData.body), c => c.charCodeAt(0));
      }

      const res = await fetch(fetchUrl, init);
      const bodyBytes = new Uint8Array(await res.arrayBuffer());
      const bodyB64 = bodyBytes.length > 0 ? toBase64(bodyBytes) : undefined;
      const resHeaders = {};
      res.headers.forEach((v, k) => { resHeaders[k] = v; });

      container.fs.writeFile(resPath, JSON.stringify({
        status: res.status, statusText: res.statusText,
        headers: resHeaders, body: bodyB64,
      }));
    } catch (e) {
      try {
        container.fs.writeFile(resPath, JSON.stringify({
          status: 502, statusText: 'Proxy Error',
          headers: { 'content-type': 'application/json' },
          body: toBase64(new TextEncoder().encode(JSON.stringify({
            error: { type: 'proxy_error', message: e.message },
          }))),
        }));
      } catch {}
    }
  }

  // Poll loop
  (async () => {
    while (fetchBridgeRunning) {
      try {
        const entries = await container.fs.readdir(IPC_DIR);
        for (const entry of entries) {
          const name = typeof entry === 'string' ? entry : entry?.name;
          if (!name || !name.startsWith('req-') || !name.endsWith('.json')) continue;
          const id = name.slice(4, -5);
          if (processedIds.has(id)) continue;
          processedIds.add(id);
          try {
            const reqJson = await container.fs.readFile(`${IPC_DIR}/${name}`, 'utf-8');
            handleRequest(JSON.parse(reqJson)).catch(() => {});
          } catch {}
        }
      } catch {}
      await new Promise(r => setTimeout(r, 30));
    }
  })();
}

// ─── Boot Sequence ───────────────────────────────────────────────────────

window.startBoot = async function startBoot() {
  const apiKey = document.getElementById('api-key').value.trim();
  if (!apiKey) {
    log('Please enter an API key', true);
    return;
  }

  document.getElementById('boot-btn').disabled = true;
  document.getElementById('setup').style.display = 'none';
  term.focus();

  try {
    // 1. Boot our WebContainer
    setStatus('booting', 'warning');
    log('Booting WebContainer...');
    container = await WebContainer.boot();
    log('WebContainer booted');

    // 2. Create directories
    setStatus('installing', 'warning');
    for (const dir of [CC_WASM_DIR, 'home/project', 'home/.dyspel', 'tmp', IPC_DIR]) {
      try { await container.fs.mkdir(dir, { recursive: true }); } catch {}
    }
    log('Directories created');

    // 3. Fetch and mount the cc-wasm bundle (12 MB)
    log('Fetching cc-wasm bundle...');
    term.write('\x1b[33m⏳ Downloading Claude Code CLI bundle...\x1b[0m\r\n');
    const bundleResp = await fetch('/cc-wasm-bundle/webcontainers.js');
    if (!bundleResp.ok) throw new Error(`Bundle fetch failed: ${bundleResp.status}`);
    const bundleText = await bundleResp.text();
    await container.fs.writeFile(`${CC_WASM_DIR}/webcontainers.js`, bundleText);
    log(`Bundle written (${(bundleText.length / 1024 / 1024).toFixed(1)} MB)`);

    // 4. Write bootstrap script
    await container.fs.writeFile(`${CC_WASM_DIR}/bootstrap.mjs`, BOOTSTRAP_SCRIPT);
    await container.fs.writeFile(`${CC_WASM_DIR}/package.json`, JSON.stringify({
      type: 'module',
      dependencies: { 'lru-cache': '*' },
    }));
    log('Bootstrap files written');

    // 5. npm install inside the container
    log('Installing dependencies (lru-cache)...');
    term.write('\x1b[33m⏳ Installing dependencies...\x1b[0m\r\n');
    const installProc = await container.spawn('npm', ['install'], { cwd: CC_WASM_DIR });
    const installReader = installProc.output.getReader();
    try {
      while (true) {
        const { done, value } = await installReader.read();
        if (done) break;
      }
    } catch {}
    installReader.releaseLock();
    await installProc.exit;
    log('Dependencies installed');

    // 6. Start fetch bridge (proxies API calls from container → Anthropic)
    startFetchBridge(apiKey);
    log('Fetch bridge started');

    // 7. Spawn the CLI
    setStatus('starting', 'warning');
    log('Spawning Claude Code CLI...');
    term.write('\x1b[33m⏳ Starting Claude Code...\x1b[0m\r\n');

    const env = {
      CC_CWD: '/home/project',
      CLAUDE_CODE_WEBCONTAINERS: '1',
      HOME: '/home',
      CLAUDE_CONFIG_DIR: '/home/.dyspel',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      CLAUDE_CODE_ENABLE_TASKS: '1',
      ENABLE_TOOL_SEARCH: 'true',
      IS_DEMO: '1',
      ANTHROPIC_BASE_URL: 'http://api-proxy.internal',
      ANTHROPIC_API_KEY: apiKey,
    };

    cliProcess = await container.spawn('node', ['bootstrap.mjs'], { cwd: CC_WASM_DIR, env });

    // Pipe container stdout → xterm
    const outputReader = cliProcess.output.getReader();
    (async () => {
      try {
        while (true) {
          const { done, value } = await outputReader.read();
          if (done) break;
          if (value) term.write(value);
        }
      } catch {}
    })();

    // Pipe xterm input → container stdin
    const writer = cliProcess.input.getWriter();
    term.onData((data) => writer.write(data));

    setStatus('running');
    log('Claude Code CLI is running');

    // Handle exit
    cliProcess.exit.then((code) => {
      log(`CLI process exited with code ${code}`);
      setStatus(`exited (${code})`, code === 0 ? '' : 'error');
      fetchBridgeRunning = false;
    });

  } catch (err) {
    log(`Boot failed: ${err.message}`, true);
    setStatus('error', 'error');
    term.write(`\x1b[31m\r\nBoot failed: ${err.message}\x1b[0m\r\n`);
    console.error(err);
  }
};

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

// Bootstrap script is served as a static file from public/bootstrap.mjs
// to prevent Vite from trying to transform its Node.js imports.
let BOOTSTRAP_SCRIPT = null;
async function getBootstrapScript() {
  if (BOOTSTRAP_SCRIPT) return BOOTSTRAP_SCRIPT;
  const resp = await fetch('/bootstrap.mjs');
  BOOTSTRAP_SCRIPT = await resp.text();
  return BOOTSTRAP_SCRIPT;
}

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

function startFetchBridge(apiKey, authMode = 'apikey') {
  const processedIds = new Set();
  fetchBridgeRunning = true;

  async function handleRequest(reqData) {
    // Route based on the proxy route set by the bootstrap's fetch patch.
    // In pool mode, all routes go through Vite server proxies.
    // In apikey mode, API calls go directly to api.anthropic.com.
    const route = reqData.route || '/anthropic-api';
    let fetchUrl;
    if (authMode === 'pool' || route !== '/anthropic-api') {
      // Pool mode or non-API routes (oauth, downloads) → Vite proxy
      fetchUrl = `${route}${reqData.url}`;
    } else {
      // API key mode, API calls → direct
      fetchUrl = `https://api.anthropic.com${reqData.url}`;
    }
    const resPath = `/home/project/${IPC_DIR}/res-${reqData.id}.json`;

    try {
      const headers = { ...reqData.headers };
      delete headers['host'];
      delete headers['connection'];
      delete headers['content-length'];
      delete headers['transfer-encoding'];

      if (authMode === 'apikey' && apiKey && !headers['x-api-key']) {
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
        const absIpcDir = '/home/project/' + IPC_DIR;
        const entries = await container.fs.readdir(absIpcDir);
        for (const entry of entries) {
          const name = typeof entry === 'string' ? entry : entry?.name;
          if (!name || !name.startsWith('req-') || !name.endsWith('.json')) continue;
          const id = name.slice(4, -5);
          if (processedIds.has(id)) continue;
          processedIds.add(id);
          try {
            const reqJson = await container.fs.readFile(`${absIpcDir}/${name}`, 'utf-8');
            handleRequest(JSON.parse(reqJson)).catch(() => {});
          } catch {}
        }
      } catch {}
      await new Promise(r => setTimeout(r, 30));
    }
  })();
}

// ─── Boot Sequence ───────────────────────────────────────────────────────

// Pre-set process on window so ESM modules loaded via native import() can access it.
// The NodeRuntime constructor also sets it, but the ESM bundle's top-level code
// might access process before the runtime constructor runs.
if (typeof window.process === 'undefined') {
  window.process = { env: {}, cwd: () => '/', chdir: () => {}, argv: [], platform: 'linux', arch: 'wasm32', version: 'v18.0.0', versions: {}, on: () => {}, exit: () => {}, nextTick: (fn) => queueMicrotask(fn), stdout: { write: () => true }, stderr: { write: () => true } };
}

window.startBoot = async function startBoot() {
  const authMode = document.querySelector('input[name="auth-mode"]:checked')?.value || 'apikey';
  let apiKey = '';
  let credentialsJson = null;

  if (authMode === 'apikey') {
    apiKey = document.getElementById('api-key').value.trim();
    if (!apiKey) {
      log('Please enter an API key', true);
      return;
    }
  } else {
    // Pool mode — fetch credentials from the pool
    try {
      const resp = await fetch('/credential-pool/wasm-credentials');
      if (!resp.ok) throw new Error(`Pool returned ${resp.status}`);
      const data = await resp.json();
      credentialsJson = JSON.stringify(data);
      apiKey = data.claudeAiOauth?.accessToken || '';
      log(`Pool credential acquired (${data.claudeAiOauth?.subscriptionType || 'unknown'} tier)`);
    } catch (err) {
      log(`Failed to get pool credential: ${err.message}`, true);
      return;
    }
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
    // All paths relative to kernel workdir /home/project
    const WD = '/home/project';
    const ccDir = `${WD}/${CC_WASM_DIR}`;
    const ipcDir = `${WD}/${IPC_DIR}`;
    for (const dir of [ccDir, `${WD}/home/project`, '/home/.dyspel', '/tmp', ipcDir]) {
      try { await container.fs.mkdir(dir, { recursive: true }); } catch {}
    }
    log('Directories created');

    // 3. Fetch and mount the cc-wasm bundle (12 MB)
    log('Fetching cc-wasm bundle...');
    term.write('\x1b[33m⏳ Downloading Claude Code CLI bundle...\x1b[0m\r\n');
    const bundleResp = await fetch('/cc-wasm-bundle/webcontainers.js?t=' + Date.now());
    if (!bundleResp.ok) throw new Error(`Bundle fetch failed: ${bundleResp.status}`);
    const bundleText = await bundleResp.text();
    await container.fs.writeFile(`${ccDir}/webcontainers.js`, bundleText);
    log(`Bundle written (${(bundleText.length / 1024 / 1024).toFixed(1)} MB)`);

    // 4. Write bootstrap script
    const bootstrapScript = await getBootstrapScript();
    await container.fs.writeFile(`${ccDir}/bootstrap.mjs`, bootstrapScript);
    await container.fs.writeFile(`${ccDir}/package.json`, JSON.stringify({
      type: 'module',
      dependencies: { 'lru-cache': '*' },
    }));
    log('Bootstrap files written');

    // 4b. Write agentic test suite into project directory
    try {
      const testResp = await fetch('/test-agentic.mjs');
      if (testResp.ok) {
        await container.fs.writeFile(`${WD}/test-agentic.mjs`, await testResp.text());
        log('test-agentic.mjs loaded — run: ! node test-agentic.mjs');
      }
    } catch {}

    // 4c. Initialize git repo in project directory
    try {
      const gitProc = await container.spawn('git', ['init'], { cwd: WD });
      await gitProc.exit;
      log('Git repo initialized');
    } catch {}

    // 5. npm install inside the container
    log('Installing dependencies (lru-cache)...');
    term.write('\x1b[33m⏳ Installing dependencies...\x1b[0m\r\n');
    const installProc = await container.spawn('npm', ['install'], { cwd: ccDir });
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
    startFetchBridge(apiKey, authMode);
    log(`Fetch bridge started (${authMode} mode)`);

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
      ...(credentialsJson ? { CC_WASM_CREDENTIALS: credentialsJson } : {}),
    };

    cliProcess = await container.spawn('node', ['bootstrap.mjs'], { cwd: ccDir, env });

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

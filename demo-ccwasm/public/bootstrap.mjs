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

// Pre-populate credentials — both localStorage AND file-based storage.
// The CLI's browserStorage reads from localStorage, but some code paths
// (like oauth/profile checks) use file-based storage as fallback.
if (process.env.CC_WASM_CREDENTIALS) {
  try {
    const parsed = JSON.parse(process.env.CC_WASM_CREDENTIALS);
    process.stderr.write('[cc-wasm] CC_WASM_CREDENTIALS present (' + process.env.CC_WASM_CREDENTIALS.length + ' chars) — accessToken=' + !!parsed?.claudeAiOauth?.accessToken + '\n');
  } catch { process.stderr.write('[cc-wasm] CC_WASM_CREDENTIALS present but unparseable\n'); }
  globalThis.localStorage.setItem('claude-code-credentials', process.env.CC_WASM_CREDENTIALS);
} else {
  process.stderr.write('[cc-wasm] WARNING: CC_WASM_CREDENTIALS missing — CLI will show "Not logged in"\n');
}

// IPC directory for fetch bridge
const IPC_DIR = resolve(process.cwd(), '..', '.fetch-ipc');
mkdirSync(IPC_DIR, { recursive: true });

// Monkey-patch fetch to proxy API calls through IPC files
const _origFetch = globalThis.fetch;
let _fetchId = 0;
const PROXY_PREFIXES = [
  { prefix: process.env.ANTHROPIC_BASE_URL || '', route: '/anthropic-api' },
  { prefix: 'https://api.anthropic.com', route: '/anthropic-api' },
  { prefix: 'https://platform.claude.com', route: '/claude-oauth' },
  { prefix: 'https://downloads.claude.ai', route: '/claude-downloads' },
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

// Write credentials file (the CLI also reads from <configDir>/.credentials.json)
if (process.env.CC_WASM_CREDENTIALS) {
  try {
    writeFileSync(configDir + '/.credentials.json', process.env.CC_WASM_CREDENTIALS);
  } catch (e) {
    process.stderr.write('[cc-wasm] Failed to write credentials file: ' + e.message + '\n');
  }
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

// Catch unhandled rejections so nothing is silently swallowed
process.on('unhandledRejection', (reason) => {
  process.stderr.write('\x1b[31m[cc-wasm] Unhandled rejection: ' + (reason?.message || reason) + '\x1b[0m\n');
  if (reason?.stack) process.stderr.write('\x1b[31m' + reason.stack + '\x1b[0m\n');
});

process.stdout.write('\x1b[36m[cc-wasm] Loading CLI bundle...\x1b[0m\n');

try {
  process.stdout.write('\x1b[36m[cc-wasm] Importing webcontainers.js...\x1b[0m\n');
  // Use the HTTP-served bundle URL for native ESM import.
  // The import map on the page resolves bare specifiers (crypto, fs, etc.)
  const mod = await import('/cc-wasm-bundle/webcontainers.js');
  process.stdout.write('\x1b[36m[cc-wasm] Bundle imported. Exports: ' + Object.keys(mod).join(', ') + '\x1b[0m\n');

  if (typeof mod.boot !== 'function') {
    process.stderr.write('\x1b[31m[cc-wasm] ERROR: boot is not a function. Type: ' + typeof mod.boot + '\x1b[0m\n');
    process.stderr.write('\x1b[31m[cc-wasm] Available exports: ' + Object.keys(mod).join(', ') + '\x1b[0m\n');
    process.exit(1);
  }

  // Set argv to simulate 'claude' CLI invocation — Commander uses this to parse commands
  process.argv = ['node', 'claude'];

  process.stdout.write('\x1b[36m[cc-wasm] Calling boot()...\x1b[0m\n');

  await mod.boot(term, {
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
  process.stdout.write('\x1b[36m[cc-wasm] boot() returned. Waiting...\x1b[0m\n');
  // Keep process alive indefinitely — Ink rendering is async
  await new Promise(() => {});
} catch (err) {
  process.stderr.write('\x1b[31m[cc-wasm] Fatal: ' + (err?.message || err) + '\x1b[0m\n');
  if (err?.stack) process.stderr.write('\x1b[31m' + err.stack + '\x1b[0m\n');
  process.exit(1);
}

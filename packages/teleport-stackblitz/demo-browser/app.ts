/**
 * Demo page. Two roles:
 *
 *   ?role=client (default) — boots @webcontainer/api, instruments it,
 *     streams events to the teleport-server. Drives mutations from the
 *     UI; also offers a button to open a second window in mirror mode.
 *
 *   ?role=mirror — boots its OWN @webcontainer/api, fetches the
 *     session's current state from the server's HTTP API, mounts it,
 *     then subscribes via /v1/sessions/:id/subscribe and applies each
 *     incoming event to the local container. Read-only.
 *
 * Open the same `?session=<id>` in two windows side by side to watch
 * mutations propagate browser → server → second browser in real time.
 */

// Client = StackBlitz (statically bundled). Mirror = our own kernel
// (dynamically imported from /pkg as native ESM — the bundle path
// broke the kernel's port→SW bridge; native ESM matches the working
// /demo/playground.html flow).
import { WebContainer as StackblitzWebContainer } from '@webcontainer/api';
import {
  instrumentStackblitz,
  StackblitzTeleportClient,
  type SbWebContainer,
  type StoredEvent,
} from '../src/index.js';

type AnyWebContainer = typeof StackblitzWebContainer;

async function loadDyspelWebContainer(): Promise<AnyWebContainer> {
  // The package's dist tree is served at /pkg/dist/. Browser loads as
  // native ESM and resolves all relative imports + import.meta.url
  // chains correctly. We hide the dynamic import behind `new Function`
  // so esbuild's static analyzer doesn't try to resolve it at bundle
  // time (it would fail — the path is server-route, not on disk).
  const dynImport = new Function('u', 'return import(u)') as (u: string) => Promise<unknown>;
  const mod = (await dynImport('/lib/dyspel-webcontainer.js')) as { WebContainer: AnyWebContainer };
  return mod.WebContainer;
}

declare global {
  interface Window {
    __demo: Record<string, unknown>;
  }
}

// ───── DOM handles ─────
const statusEl = document.getElementById('status')!;
const logEl = document.getElementById('log')!;
const stateEl = document.getElementById('state')!;
const treeEl = document.getElementById('tree')!;
const roleBadgeEl = document.getElementById('role-badge')!;
const controlsEl = document.getElementById('controls')!;
const titleEl = document.querySelector('h1')!;
const terminalEl = document.getElementById('terminal')!;
const previewFrameEl = document.getElementById('preview-frame') as HTMLIFrameElement;
const previewPlaceholderEl = document.getElementById('preview-placeholder')!;
const previewUrlEl = document.getElementById('preview-url')!;

// ───── Params ─────
const params = new URL(location.href).searchParams;
const sessionId = params.get('session') ?? `demo-${Date.now()}`;
const role = (params.get('role') === 'mirror' ? 'mirror' : 'client') as 'client' | 'mirror';

const teleportHttp = `${location.protocol}//${location.host}`;
const teleportWs = `${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}`;

// ───── Helpers ─────
function log(line: string, level: 'info' | 'ok' | 'err' = 'info'): void {
  const div = document.createElement('div');
  div.textContent = `[${new Date().toLocaleTimeString()}] ${line}`;
  div.className = level;
  logEl.prepend(div);
}

function setStatus(s: string): void {
  statusEl.textContent = s;
}

/** Append a line to the terminal pane, trimming if it grows huge. */
function term(line: string): void {
  // Strip ANSI escape codes for readability.
  const clean = line.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '');
  terminalEl.textContent =
    terminalEl.textContent === '(no process yet)' ? clean : (terminalEl.textContent ?? '') + clean;
  // Cap at ~30KB to avoid blowing memory in long runs.
  const t = terminalEl.textContent ?? '';
  if (t.length > 30000) terminalEl.textContent = t.slice(-30000);
  terminalEl.scrollTop = terminalEl.scrollHeight;
}

/** Wire a spawned process's output to the terminal pane. */
async function pipeOutput(proc: { output: ReadableStream<string> }, label: string): Promise<void> {
  term(`\n$ ${label}\n`);
  const reader = proc.output.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (typeof value === 'string') term(value);
  }
}

/** Hook server-ready to populate the preview iframe. */
function attachPreviewHook(container: { on: (ev: 'server-ready', cb: (port: number, url: string) => void) => void }): void {
  container.on('server-ready', (port, url) => {
    log(`server-ready port=${port} url=${url}`, 'ok');
    previewUrlEl.textContent = `${url}  (port ${port})`;
    previewFrameEl.style.display = 'block';
    previewPlaceholderEl.style.display = 'none';
    previewFrameEl.src = url;
  });
}

async function pollState(): Promise<void> {
  try {
    const res = await fetch(`${teleportHttp}/v1/sessions/${sessionId}/state`);
    if (!res.ok) {
      stateEl.textContent = `(server returned ${res.status})`;
      return;
    }
    const state = await res.json();
    stateEl.textContent = JSON.stringify(state, null, 2);
  } catch (err) {
    stateEl.textContent = `(fetch failed: ${(err as Error).message})`;
  }
}

/** Refresh the "local container files" tree pane from the *running* container. */
async function pollTree(container: SbWebContainer): Promise<void> {
  const entries: Array<{ path: string; size: number; isDir: boolean }> = [];
  await walk(container, '/', entries, new Set(['/node_modules', '/.git', '/dist', '/tmp', '/home']));
  entries.sort((a, b) => a.path.localeCompare(b.path));
  treeEl.textContent = entries.length
    ? entries.map((e) => `${e.isDir ? '📁' : '📄'} ${e.path}${e.isDir ? '' : `  (${e.size} B)`}`).join('\n')
    : '(empty)';
}

async function walk(
  c: SbWebContainer,
  dir: string,
  out: Array<{ path: string; size: number; isDir: boolean }>,
  skip: Set<string>,
): Promise<void> {
  if (skip.has(dir)) return;
  let entries: Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>;
  try {
    entries = (await c.fs.readdir(dir, { withFileTypes: true })) as never;
  } catch {
    return;
  }
  for (const ent of entries) {
    const childPath = dir === '/' ? `/${ent.name}` : `${dir}/${ent.name}`;
    if (skip.has(childPath)) continue;
    if (ent.isDirectory()) {
      out.push({ path: childPath, size: 0, isDir: true });
      await walk(c, childPath, out, skip);
    } else if (ent.isFile()) {
      try {
        const buf = (await c.fs.readFile(childPath)) as Uint8Array;
        out.push({ path: childPath, size: buf.byteLength, isDir: false });
      } catch {
        out.push({ path: childPath, size: -1, isDir: false });
      }
    }
  }
}

// ───── Boot ─────
async function bootContainer(roleArg: 'client' | 'mirror'): Promise<InstanceType<AnyWebContainer>> {
  const label = roleArg === 'mirror' ? '@dyspel/webcontainer (our kernel)' : '@webcontainer/api (StackBlitz)';
  setStatus(`booting ${label}...`);
  log(`starting ${label} WebContainer.boot()`);
  const Impl = roleArg === 'mirror' ? await loadDyspelWebContainer() : StackblitzWebContainer;
  const container = await Impl.boot();
  log(`${label} booted`, 'ok');
  return container as InstanceType<AnyWebContainer>;
}

async function ensureSession(): Promise<void> {
  const created = await fetch(`${teleportHttp}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ id: sessionId, label: `${role}-demo` }),
  });
  if (!created.ok && created.status !== 409) {
    throw new Error(`POST /v1/sessions failed: ${created.status}`);
  }
  log(`session ${sessionId} ready (HTTP ${created.status})`, 'ok');
}

// ───── Role: CLIENT ─────
async function runClient(): Promise<void> {
  roleBadgeEl.textContent = 'CLIENT (source of truth)';
  roleBadgeEl.style.background = '#1f3c2f';
  roleBadgeEl.style.color = '#98c379';
  titleEl.textContent = 'teleport-stackblitz · client';

  const container = await bootContainer(role);
  await ensureSession();

  setStatus('connecting client to teleport-server...');
  const client = new StackblitzTeleportClient({
    url: teleportWs,
    sessionId,
    container: container as unknown as SbWebContainer,
    flushIntervalMs: 50,
    snapshotEveryEvents: 50,
    snapshotOptions: { skipPaths: ['/node_modules', '/.git', '/dist'] },
    log: (level, msg, extra) => {
      log(`[client/${level}] ${msg}${extra ? ' ' + String(extra) : ''}`, level === 'error' ? 'err' : 'info');
    },
  });
  client.start();
  await client.firstRecovery;
  log('first recovery complete', 'ok');
  setStatus(`live — client on session ${sessionId}`);

  const wrapped = instrumentStackblitz(container as unknown as SbWebContainer, client, {
    onProcessExit: (pid, code) => {
      log(`process exit pid=${pid} code=${code} — snapshot signal`, 'info');
      client.notifyBulkMutation();
    },
  });

  // Hydrate controls
  controlsEl.innerHTML = `
    <div style="margin-bottom:8px;">
      <button id="btn-load-template" style="background:#2f1f48;color:#c678dd;">1. load redswan-template</button>
      <button id="btn-install" style="background:#1f3148;color:#6cb6ff;">2. npm install</button>
      <button id="btn-dev" style="background:#1f3c2f;color:#98c379;">3. npm run dev</button>
      <button id="btn-open-mirror" style="background:#48211f;color:#e06c75;">open mirror tab</button>
    </div>
    <label>Path</label>
    <input id="inp-path" value="/src/App.jsx" />
    <label>Contents</label>
    <textarea id="inp-contents">// edited from client at LIVE</textarea>
    <div style="margin-top: 6px;">
      <button id="btn-write">fs.writeFile</button>
      <button id="btn-snapshot">force snapshot</button>
    </div>
  `;
  document.getElementById('btn-write')!.addEventListener('click', async () => {
    const path = (document.getElementById('inp-path') as HTMLInputElement).value || '/hello.txt';
    const contents = (document.getElementById('inp-contents') as HTMLTextAreaElement).value || 'hello';
    try {
      // Ensure parent dirs (StackBlitz requires them to exist).
      const parts = path.split('/').filter(Boolean);
      parts.pop();
      if (parts.length) await wrapped.fs.mkdir('/' + parts.join('/'), { recursive: true });
      await wrapped.fs.writeFile(path, contents);
      log(`wrote ${path} (${contents.length} B)`, 'ok');
    } catch (err) {
      log(`write failed: ${(err as Error).message}`, 'err');
    }
  });
  document.getElementById('btn-install')!.addEventListener('click', async () => {
    await runInstall(wrapped as unknown as SbWebContainer, 'client');
  });
  document.getElementById('btn-dev')!.addEventListener('click', async () => {
    await runDev(wrapped as unknown as SbWebContainer, 'client');
  });
  document.getElementById('btn-snapshot')!.addEventListener('click', async () => {
    log('forcing snapshot', 'info');
    await client.requestSnapshot();
    log('snapshot acked', 'ok');
  });
  document.getElementById('btn-open-mirror')!.addEventListener('click', () => {
    const url = new URL(location.href);
    url.searchParams.set('role', 'mirror');
    url.searchParams.set('session', sessionId);
    window.open(url.toString(), '_blank', 'width=900,height=900');
  });
  document.getElementById('btn-load-template')!.addEventListener('click', async () => {
    const btn = document.getElementById('btn-load-template') as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = 'loading…';
    const t0 = performance.now();
    try {
      log('fetching redswan-template dump from host', 'info');
      const r = await fetch('/template/redswan/dump');
      if (!r.ok) throw new Error(`dump status ${r.status}`);
      const { root, files } = (await r.json()) as {
        root: string;
        files: Array<{ path: string; encoding: 'utf8' | 'base64'; data: string; size: number }>;
      };
      log(`template @ ${root} → ${files.length} files; writing…`, 'info');
      // Pre-create unique parent dirs so writeFile doesn't ENOENT.
      const parents = new Set<string>();
      for (const f of files) {
        const parts = f.path.split('/').filter(Boolean);
        parts.pop();
        if (!parts.length) continue;
        let cur = '';
        for (const p of parts) {
          cur += '/' + p;
          parents.add(cur);
        }
      }
      for (const d of [...parents].sort((a, b) => a.length - b.length)) {
        try {
          await wrapped.fs.mkdir(d, { recursive: true });
        } catch {
          /* ignore */
        }
      }
      // Write files. emit-then-mutate semantics → each surfaces as an event.
      let bytes = 0;
      for (const f of files) {
        if (f.encoding === 'utf8') {
          await wrapped.fs.writeFile(f.path, f.data);
        } else {
          const buf = Uint8Array.from(atob(f.data), (ch) => ch.charCodeAt(0));
          await wrapped.fs.writeFile(f.path, buf);
        }
        bytes += f.size;
      }
      const dt = ((performance.now() - t0) / 1000).toFixed(2);
      log(`template loaded: ${files.length} files, ${(bytes / 1024).toFixed(1)} KB in ${dt}s`, 'ok');
      btn.textContent = `reload redswan-template (${files.length} files)`;
    } catch (err) {
      log(`template load failed: ${(err as Error).message}`, 'err');
      btn.textContent = 'load redswan-template';
    } finally {
      btn.disabled = false;
    }
  });

  // Prime with a README so something is visible.
  try {
    await wrapped.fs.writeFile('/README.md', '# Client\n\nThis is the source-of-truth tab.\n');
    log('wrote /README.md', 'ok');
  } catch (err) {
    log(`prime write failed: ${(err as Error).message}`, 'err');
  }

  attachPreviewHook(container as unknown as SbWebContainer);

  window.__demo = { role, container, wrapped, client, sessionId, runInstall, runDev };
  setInterval(() => pollTree(container as unknown as SbWebContainer), 1500);
}

/** Spawn `npm install` and pipe output. Works on both raw and wrapped containers. */
async function runInstall(c: SbWebContainer, sideLabel: string): Promise<void> {
  log(`[${sideLabel}] npm install`, 'info');
  try {
    const proc = await c.spawn('npm', ['install']);
    void pipeOutput(proc as unknown as { output: ReadableStream<string> }, 'npm install');
    const code = await proc.exit;
    log(`[${sideLabel}] npm install exited ${code}`, code === 0 ? 'ok' : 'err');
  } catch (err) {
    log(`[${sideLabel}] npm install failed: ${(err as Error).message}`, 'err');
  }
}

/** Overwrite fsevents with a no-op stub. Our kernel self-reports as
 *  darwin (so chokidar takes the fsevents code path) but the native
 *  fsevents binary doesn't actually export a `.watch` function under
 *  our runtime — calling it throws. A JS-only stub that returns an
 *  inert subscription quiets chokidar and lets it fall through to its
 *  polling path silently. We try both possible install locations. */
async function stubFsevents(c: SbWebContainer, sideLabel: string): Promise<void> {
  const wd = (c as unknown as { workdir?: string }).workdir ?? '/';
  const stub = [
    'module.exports = {',
    '  watch(path, since) {',
    '    return Object.assign(Promise.resolve(), {',
    '      stop() {}, off() {}, on() {}, addListener() {}, removeListener() {},',
    '    });',
    '  },',
    '  getInfo() { return null; },',
    '  constants: {},',
    '};',
    'module.exports.watch.stop = () => {};',
    '',
  ].join('\n');
  const candidates = [
    `${wd}/node_modules/fsevents/fsevents.js`,
    `${wd}/node_modules/chokidar/node_modules/fsevents/fsevents.js`,
  ];
  let stubbed = 0;
  for (const p of candidates) {
    try {
      await c.fs.writeFile(p, stub);
      stubbed++;
    } catch {
      // path doesn't exist — fine
    }
  }
  if (stubbed) log(`[${sideLabel}] stubbed fsevents at ${stubbed} location(s)`, 'info');
}

async function runDev(c: SbWebContainer, sideLabel: string): Promise<void> {
  await stubFsevents(c, sideLabel);
  // Force-override vite.config.js to enable usePolling. Our kernel's npm
  // installs into a virtualized store so we can't stub the on-disk
  // fsevents package; making Vite tell chokidar to use polling bypasses
  // the fsevents code path entirely. This is mirror-local — if the
  // client later edits vite.config.js it'll re-overwrite, which is fine
  // for the demo.
  if (sideLabel === 'mirror') {
    const wd = (c as unknown as { workdir?: string }).workdir ?? '/';
    const cfg = [
      "import { defineConfig } from 'vite';",
      "import react from '@vitejs/plugin-react';",
      '',
      'export default defineConfig({',
      '  plugins: [react()],',
      "  build: { outDir: 'dist' },",
      '  server: {',
      "    host: '0.0.0.0',",
      '    watch: { usePolling: true, interval: 300, useFsEvents: false },',
      '  },',
      '});',
      '',
    ].join('\n');
    try {
      await c.fs.writeFile(`${wd}/vite.config.js`, cfg);
      log(`[${sideLabel}] vite.config.js overridden (usePolling)`, 'info');
    } catch (err) {
      log(`[${sideLabel}] could not patch vite.config.js: ${(err as Error).message}`, 'err');
    }
  }
  log(`[${sideLabel}] npm run dev`, 'info');
  try {
    const proc = await c.spawn('npm', ['run', 'dev'], {
      env: { CHOKIDAR_USEPOLLING: 'true', CHOKIDAR_INTERVAL: '300' },
    });
    void pipeOutput(proc as unknown as { output: ReadableStream<string> }, 'npm run dev');
    // Don't await exit — dev server runs forever.
  } catch (err) {
    log(`[${sideLabel}] npm run dev failed: ${(err as Error).message}`, 'err');
  }
}

/** Rebase a teleport path (rooted at /) under the container's workdir.
 *  StackBlitz auto-treats `/x` as workdir-relative; our kernel's `/` is
 *  the real root and npm spawns inside workdir, so paths must be moved
 *  under it for the synced FS to be visible to the dev tooling. */
function rebase(workdir: string | undefined, p: string): string {
  if (!workdir || workdir === '/' || workdir === '') return p;
  if (p.startsWith(workdir + '/') || p === workdir) return p;
  return workdir.replace(/\/$/, '') + p;
}

// ───── Role: MIRROR ─────
async function runMirror(): Promise<void> {
  roleBadgeEl.textContent = 'MIRROR (read-only, server-driven)';
  roleBadgeEl.style.background = '#3c1f2f';
  roleBadgeEl.style.color = '#e06c75';
  titleEl.textContent = 'teleport-stackblitz · mirror';
  controlsEl.innerHTML = `<div style="color:#888;font-size:13px;">read-only — driven by the server's subscribe channel</div>`;

  const container = await bootContainer(role);

  // Make sure the session exists before subscribing. The client tab is
  // the usual creator, but if the mirror loads first we'd 404 on the
  // files list and 4004 on subscribe.
  await ensureSession();

  setStatus('fetching initial state from server...');
  // Initial hydration: walk the server's file listing and copy each file
  // into the local mirror container. This is the "catch up" before we
  // start the live subscribe stream.
  try {
    const listResp = await fetch(
      `${teleportHttp}/v1/sessions/${sessionId}/files?prefix=/&limit=5000`,
    );
    if (!listResp.ok) throw new Error(`files list: ${listResp.status}`);
    const list = (await listResp.json()) as {
      entries: Array<{ path: string; isDir: boolean }>;
    };
    const wd = (container as unknown as { workdir?: string }).workdir;
    log(`mirror workdir = ${wd ?? '(none)'}; rebasing synced paths`, 'info');
    // Process dirs first (sorted by depth) so writes have parents.
    const dirs = list.entries.filter((e) => e.isDir).sort((a, b) => a.path.length - b.path.length);
    const files = list.entries.filter((e) => !e.isDir);
    for (const d of dirs) {
      if (d.path === '/') continue;
      try {
        await container.fs.mkdir(rebase(wd, d.path), { recursive: true });
      } catch {
        // ignore
      }
    }
    for (const f of files) {
      try {
        const r = await fetch(
          `${teleportHttp}/v1/sessions/${sessionId}/file?path=${encodeURIComponent(f.path)}`,
        );
        if (!r.ok) continue;
        const buf = new Uint8Array(await r.arrayBuffer());
        const target = rebase(wd, f.path);
        const parentParts = target.split('/').filter(Boolean);
        parentParts.pop();
        if (parentParts.length) {
          try {
            await container.fs.mkdir('/' + parentParts.join('/'), { recursive: true });
          } catch {
            // ignore
          }
        }
        await container.fs.writeFile(target, buf);
      } catch (err) {
        log(`hydrate ${f.path} failed: ${(err as Error).message}`, 'err');
      }
    }
    log(`hydrated ${files.length} files from server (under ${wd ?? '/'})`, 'ok');
  } catch (err) {
    log(`hydration failed: ${(err as Error).message}`, 'err');
  }

  await pollTree(container as unknown as SbWebContainer);

  // Live subscribe channel.
  setStatus('subscribing to live event stream...');
  const ws = new WebSocket(`${teleportWs}/v1/sessions/${sessionId}/subscribe`);
  ws.onopen = () => {
    log('subscribe channel open', 'ok');
    setStatus(`live mirror — session ${sessionId}`);
  };
  ws.onerror = (err) => log(`subscribe error: ${(err as Event).type}`, 'err');
  ws.onclose = (ev) => log(`subscribe closed code=${ev.code}`, 'info');
  ws.onmessage = async (ev) => {
    let frame: { kind: string } & Record<string, unknown>;
    try {
      frame = JSON.parse(typeof ev.data === 'string' ? ev.data : '');
    } catch {
      return;
    }
    if (frame.kind === 'subscribe.hello') {
      log(`subscribe.hello state=${JSON.stringify(frame.state)}`, 'info');
      return;
    }
    if (frame.kind === 'subscribe.events') {
      const evs = (frame as unknown as { events: StoredEvent[] }).events;
      for (const e of evs) {
        await applyToMirror(container, e);
      }
      await pollTree(container as unknown as SbWebContainer);
      return;
    }
    if (frame.kind === 'subscribe.snapshot') {
      log(`subscribe.snapshot seq=${(frame as { meta: { seq: number } }).meta.seq}`, 'info');
      // Snapshots arrive on subscribe without bytes; the stream of events
      // since the last applied seq is still sufficient for the mirror as
      // long as we joined before this snapshot. No-op here.
      return;
    }
    if (frame.kind === 'subscribe.intents') {
      // Not surfaced in this demo.
      return;
    }
  };

  attachPreviewHook(container as unknown as SbWebContainer);

  // Wire the same install/dev buttons in mirror mode too — useful so the
  // mirror can independently run npm install once hydration is done.
  controlsEl.innerHTML += `
    <div style="margin-top:8px;">
      <button id="m-btn-install" style="background:#1f3148;color:#6cb6ff;">npm install (here)</button>
      <button id="m-btn-dev" style="background:#1f3c2f;color:#98c379;">npm run dev (here)</button>
    </div>
  `;
  document.getElementById('m-btn-install')!.addEventListener('click', () =>
    runInstall(container as unknown as SbWebContainer, 'mirror'),
  );
  document.getElementById('m-btn-dev')!.addEventListener('click', () =>
    runDev(container as unknown as SbWebContainer, 'mirror'),
  );

  window.__demo = { role, container, sessionId, runInstall, runDev };
  setInterval(pollTree.bind(null, container as unknown as SbWebContainer), 1500);
}

/** Apply a single StoredEvent to the local mirror container. */
async function applyToMirror(c: InstanceType<AnyWebContainer>, ev: StoredEvent): Promise<void> {
  const wd = (c as unknown as { workdir?: string }).workdir;
  try {
    switch (ev.kind) {
      case 'fs.write': {
        const target = rebase(wd, ev.path);
        const parts = target.split('/').filter(Boolean);
        parts.pop();
        if (parts.length) {
          try {
            await c.fs.mkdir('/' + parts.join('/'), { recursive: true });
          } catch {
            // ignore
          }
        }
        const bytes =
          ev.encoding === 'utf8'
            ? new TextEncoder().encode(ev.data)
            : Uint8Array.from(atob(ev.data), (ch) => ch.charCodeAt(0));
        await c.fs.writeFile(target, bytes);
        log(`← fs.write ${ev.path} → ${target} (${bytes.byteLength} B)`, 'ok');
        return;
      }
      case 'fs.mkdir':
        await c.fs.mkdir(rebase(wd, ev.path), { recursive: ev.recursive });
        log(`← fs.mkdir ${ev.path}`, 'ok');
        return;
      case 'fs.rm':
        await c.fs.rm(rebase(wd, ev.path), { recursive: ev.recursive, force: true });
        log(`← fs.rm ${ev.path}`, 'ok');
        return;
      case 'fs.rename':
        await c.fs.rename(rebase(wd, ev.from), rebase(wd, ev.to));
        log(`← fs.rename ${ev.from} → ${ev.to}`, 'ok');
        return;
      case 'process.spawn':
        log(`← process.spawn pid=${ev.pid} ${ev.argv.join(' ')}`, 'info');
        return;
      case 'process.exit':
        log(`← process.exit pid=${ev.pid} code=${ev.code}`, 'info');
        return;
      case 'port.register':
        log(`← port.register port=${ev.port} url=${ev.url}`, 'info');
        return;
      case 'port.unregister':
        log(`← port.unregister port=${ev.port}`, 'info');
        return;
      default:
        return;
    }
  } catch (err) {
    log(`apply ${ev.kind} failed: ${(err as Error).message}`, 'err');
  }
}

// ───── Entry ─────
(async function main() {
  try {
    if (role === 'client') {
      await runClient();
    } else {
      await runMirror();
    }
    setInterval(pollState, 1000);
  } catch (err) {
    setStatus(`FAILED: ${(err as Error).message}`);
    log(`fatal: ${(err as Error).message}`, 'err');
  }
})();

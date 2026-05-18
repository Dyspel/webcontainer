/**
 * Browser-side: thin client. Connects to the Node host via WS and
 * drives a server-resident WebContainer through @dyspel/webcontainer/remote-client.
 *
 * The page never imports @webcontainer/api or @dyspel/webcontainer
 * (no WASM in the tab). Every fs/spawn/mount goes over the wire.
 */
import { connectRemoteContainer, type RemoteContainer } from '@dyspel/webcontainer/remote-client';

declare global {
  interface Window {
    __RPC_URL__: string;
  }
}

const statusEl = document.getElementById('status')!;
const logEl = document.getElementById('log')!;
const previewFrame = document.getElementById('preview') as HTMLIFrameElement;
const bootBtn = document.getElementById('boot') as HTMLButtonElement;

function log(line: string): void {
  const ts = new Date().toISOString().slice(11, 19);
  const div = document.createElement('div');
  div.textContent = `[${ts}] ${line}`;
  logEl.prepend(div);
  if (logEl.childElementCount > 200) logEl.removeChild(logEl.lastChild!);
}

function setStatus(s: string): void {
  statusEl.textContent = s;
}

async function pipeProcess(
  label: string,
  proc: { output: ReadableStream<string>; exit: Promise<number> },
): Promise<number> {
  const reader = proc.output.getReader();
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (typeof value === 'string') {
      for (const line of value.split('\n')) {
        if (line.trim()) log(`[${label}] ${line.trim()}`);
      }
    }
  }
  const code = await proc.exit;
  log(`[${label}] exit=${code}`);
  return code;
}

async function bootAndRun(): Promise<void> {
  bootBtn.disabled = true;
  setStatus('connecting…');
  let remote: RemoteContainer;
  try {
    remote = await connectRemoteContainer(window.__RPC_URL__);
  } catch (err) {
    setStatus('connect failed');
    log(`connect error: ${err instanceof Error ? err.message : String(err)}`);
    bootBtn.disabled = false;
    return;
  }
  setStatus('connected — mounting template');
  log(`connected to ${window.__RPC_URL__}`);

  // Smallest possible Vite app: index.html, vite.config.js, package.json,
  // and a single main script. Keeping the template inline avoids any
  // network fetch from the browser to ship the demo.
  await remote.mount({
    'package.json': {
      file: {
        contents: JSON.stringify(
          {
            name: 'remote-demo',
            type: 'module',
            scripts: { dev: 'vite --host 0.0.0.0' },
            dependencies: { vite: '^5.0.0' },
          },
          null,
          2,
        ),
      },
    },
    'vite.config.js': {
      file: {
        contents:
          "export default { server: { host: '0.0.0.0', port: 5173, strictPort: true } };\n",
      },
    },
    'index.html': {
      file: {
        contents:
          '<!doctype html><html><body><h1 id="hi">Server-resident Vite</h1>' +
          '<script type="module" src="/main.js"></script></body></html>',
      },
    },
    'main.js': {
      file: {
        contents:
          'document.getElementById("hi").textContent = "Server-resident Vite — running at " + new Date().toLocaleTimeString();\n',
      },
    },
  });
  log('template mounted');

  // Listen for the dev-server-ready event BEFORE we kick the install
  // off — the dev server can come up faster than the listener can be
  // attached if we wait.
  remote.on('server-ready', (port, guestUrl, hostUrl) => {
    log(`server-ready guest-port=${port} guest-url=${guestUrl} host-url=${hostUrl ?? '(none)'}`);
    if (!hostUrl) {
      log('No host URL — preview transport not configured server-side. Aborting.');
      return;
    }
    // The host URL contains the host the SERVER thinks it's on. The
    // demo's server uses 0.0.0.0 for binding; rewrite to the page's
    // location.hostname so the iframe lands on the right name.
    const url = new URL(hostUrl);
    url.hostname = location.hostname;
    previewFrame.src = url.toString();
    previewFrame.style.display = 'block';
  });

  setStatus('installing — this is the server doing the work, not your tab');
  log('npm install (this runs in the server-resident kernel)');
  const installProc = await remote.spawn('npm', ['install']);
  await pipeProcess('install', installProc);

  setStatus('starting dev server');
  log('npm run dev');
  const devProc = await remote.spawn('npm', ['run', 'dev']);
  // Don't await — dev server runs forever.
  pipeProcess('dev', devProc);
  setStatus('dev server starting…');
}

bootBtn.addEventListener('click', () => {
  bootAndRun().catch((err) => {
    log(`fatal: ${err instanceof Error ? err.message : String(err)}`);
    setStatus('failed');
    bootBtn.disabled = false;
  });
});

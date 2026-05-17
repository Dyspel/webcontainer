/**
 * Template-driven demo. Pre-populates the kernel with a real Vite +
 * React project (the test-dispel-master template), then mutates the
 * code on a slow loop so a connected web viewer can watch it evolve.
 *
 * Two browser tabs pointed at /web both subscribe to the same session
 * and stay in sync via the server's WS subscribe channel.
 *
 * Run:
 *   TEMPLATE_DIR=/path/to/extracted-template PORT=8788 \
 *     npx tsx demo/web-template.ts
 *
 * Defaults: PORT=8788, TEMPLATE_DIR=$CLAUDE_JOB_DIR/tpl/test-dispel-master.
 */

import { startServer } from '../src/server.js';
import { WebSocket as WsImpl } from 'ws';
import { mkdtempSync, readFileSync, readdirSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as httpMod from 'node:http';
import {
  TeleportClient,
  instrumentKernel,
} from '../../packages/webcontainer/src/teleport/index.js';
import { makeStubKernel } from '../test/fixtures/stub-kernel.js';

const PORT = Number(process.env.PORT ?? 8788);
const TEMPLATE_DIR =
  process.env.TEMPLATE_DIR ??
  (process.env.CLAUDE_JOB_DIR
    ? path.join(process.env.CLAUDE_JOB_DIR, 'tpl', 'test-dispel-master')
    : '');

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ───────── pretty logging ─────────

const t0 = Date.now();
function ms(): string {
  return `+${String(Date.now() - t0).padStart(4, ' ')}ms`;
}
function line(tag: string, msg: string): void {
  console.log(`[${ms()}] [${tag.padEnd(10)}] ${msg}`);
}
function header(s: string): void {
  console.log('');
  console.log('━'.repeat(60));
  console.log('  ' + s);
  console.log('━'.repeat(60));
}

// ───────── template walker ─────────

interface TemplateFile {
  relPath: string;   // joined with '/', starts with '/'
  contents: string;
  encoding: 'utf8' | 'base64';
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.vite']);
const SKIP_FILES = new Set(['package-lock.json']); // huge

function walkTemplate(root: string): TemplateFile[] {
  const out: TemplateFile[] = [];
  function walk(dir: string, rel: string): void {
    const entries = readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isDirectory()) {
        if (SKIP_DIRS.has(e.name)) continue;
        walk(path.join(dir, e.name), rel + '/' + e.name);
      } else if (e.isFile()) {
        if (SKIP_FILES.has(e.name)) continue;
        if (e.name.startsWith('.DS_Store')) continue;
        const abs = path.join(dir, e.name);
        const sz = statSync(abs).size;
        if (sz > 256 * 1024) continue; // skip huge blobs for demo speed
        const bytes = readFileSync(abs);
        // utf8-clean? (no nulls, mostly printable). Otherwise base64.
        let utf8 = true;
        for (let i = 0; i < bytes.length; i++) {
          const c = bytes[i];
          if (c === 0 || (c < 9 || (c > 13 && c < 32 && c !== 27))) { utf8 = false; break; }
        }
        out.push({
          relPath: rel + '/' + e.name,
          contents: utf8 ? bytes.toString('utf8') : bytes.toString('base64'),
          encoding: utf8 ? 'utf8' : 'base64',
        });
      }
    }
  }
  walk(root, '');
  return out;
}

// ───────── mutation patterns for App.jsx ─────────

function mutatedAppJsx(tickN: number, ts: string, originalApp: string): string {
  // Inject a "// live tick: N at ts" line near the top + an annotation
  // inside the component (if we can find the `function App` declaration).
  const banner = `// live tick: ${tickN} @ ${ts}\n`;
  if (originalApp.includes('export default function App')) {
    return banner + originalApp.replace(
      'export default function App',
      `// updated by teleport demo, tick=${tickN}\nexport default function App`,
    );
  }
  return banner + originalApp;
}

function mutatedStyles(tickN: number, originalCss: string): string {
  // Add a comment + a counter custom prop. Keeps the file valid CSS.
  return `/* tick ${tickN} */\n:root { --teleport-tick: ${tickN}; }\n${originalCss}`;
}

// ───────── main ─────────

async function main(): Promise<void> {
  if (!TEMPLATE_DIR) {
    console.error(
      'TEMPLATE_DIR (or CLAUDE_JOB_DIR with tpl/test-dispel-master) must be set.',
    );
    process.exit(2);
  }
  let templateFiles: TemplateFile[];
  try {
    templateFiles = walkTemplate(TEMPLATE_DIR);
  } catch (err) {
    console.error(`failed to read template at ${TEMPLATE_DIR}:`, err);
    process.exit(2);
  }
  if (templateFiles.length === 0) {
    console.error(`no files found in template at ${TEMPLATE_DIR}`);
    process.exit(2);
  }

  const dataDir = mkdtempSync(path.join(tmpdir(), 'teleport-tpl-'));
  const webHtml = readFileSync(path.join(__dirname, 'web.html'), 'utf8');

  header('Teleport — template demo (Vite + React)');
  line('demo', `template: ${TEMPLATE_DIR}`);
  line('demo', `files:    ${templateFiles.length}`);
  line('demo', `dataDir:  ${dataDir}`);

  const customHttpHandler = (
    req: httpMod.IncomingMessage,
    res: httpMod.ServerResponse,
  ): boolean => {
    const u = req.url ?? '/';
    if (req.method === 'GET' && (u === '/' || u === '/web' || u.startsWith('/web?'))) {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('cache-control', 'no-cache');
      res.end(webHtml);
      return true;
    }
    return false;
  };

  // diskMirrorDir lets the server write every committed event to disk.
  // Vite (already running on the template directory) sees the writes
  // and HMRs the preview live. Disabled until after the initial bulk
  // load so we don't re-touch the 38 template files for no reason.
  const enableDiskMirror = process.env.DISK_MIRROR !== '0';
  const server = await startServer({ port: PORT, dataDir, customHttpHandler });
  const addr = server.http.address();
  if (!addr || typeof addr === 'string') throw new Error('no http address');
  const port = addr.port;
  const url = `http://127.0.0.1:${port}`;
  line('server', `listening on ${url}`);

  // Create the session.
  const sess = await fetch(`${url}/v1/sessions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ label: 'template-demo' }),
  }).then((r) => r.json() as Promise<{ id: string }>);
  line('session', `id = ${sess.id}`);
  line('session', `direct: ${url}/web?session=${sess.id}`);

  // Spin up the ingest client + wrap the stub kernel.
  const kernel = makeStubKernel();
  const client = new TeleportClient({
    url,
    sessionId: sess.id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 30,
    snapshotEveryEvents: 100,
    maxBufferedEvents: 20000,
  });
  const wrapped = instrumentKernel(kernel, client, {
    onBulkMutation: () => client.notifyBulkMutation(),
  });
  client.start();
  await client.firstRecovery;
  line('clientA', 'connected');

  // Pre-populate the kernel with the template, one file at a time, so
  // every file shows up in the event feed (and the file tree). Mkdir
  // ancestors as we go. /package.json first so the viewer sees the
  // project shape immediately.
  const dirs = new Set<string>();
  for (const tf of templateFiles) {
    const parts = tf.relPath.split('/').filter(Boolean);
    let cur = '';
    for (let i = 0; i < parts.length - 1; i++) {
      cur += '/' + parts[i];
      if (!dirs.has(cur)) {
        dirs.add(cur);
        wrapped.fs_mkdir(cur, false);
      }
    }
    if (tf.encoding === 'utf8') {
      wrapped.fs_write_file_str(tf.relPath, tf.contents);
    } else {
      wrapped.fs_write_file(tf.relPath, Buffer.from(tf.contents, 'base64'));
    }
  }
  line('clientA', `wrote ${templateFiles.length} template files`);

  // Mimic `npm run dev` having started. If a real Vite is running at
  // VITE_URL, register the port with that URL so the viewer's port link
  // opens the actual rendered preview.
  const vitePort = Number(process.env.VITE_PORT ?? 5174);
  const viteUrl = process.env.VITE_URL ?? `http://127.0.0.1:${vitePort}`;
  const pid = wrapped.process_spawn('node', JSON.stringify(['vite', '--port', String(vitePort)]), '/', '{}');
  wrapped.port_register(vitePort, pid, viteUrl);
  client.emitIntent({
    kind: 'intent.spawn',
    role: 'dev-server',
    argv: ['npm', 'run', 'dev'],
    cwd: '/',
    env: {},
    at: Date.now(),
  });

  // Snapshot once everything's settled.
  await new Promise((r) => setTimeout(r, 200));
  await client.requestSnapshot();
  line('clientA', 'baseline snapshot cut');

  // Now that the bulk load is done, enable the disk-mirror so live
  // mutations (App.jsx, README.md, styles.css) flow through to the
  // template dir on disk. Vite's watcher picks them up → HMR fires →
  // the rendered preview at :5180 updates.
  //
  // We re-route via a tiny "live" disk mirror running here in the demo
  // process instead of the server flag — that way the bulk load above
  // (which is already on disk because we read it from there) doesn't
  // get re-applied. The server is the broadcaster; this is just a
  // local subscriber.
  if (enableDiskMirror) {
    const { DiskMirror } = await import('../src/disk-mirror.js');
    const liveMirror = new DiskMirror(TEMPLATE_DIR);
    await liveMirror.ensureRoot();
    const { TeleportSdk } = await import('../src/sdk.js');
    const sdk = new TeleportSdk({
      baseUrl: url,
      WebSocket: WsImpl as unknown as typeof WebSocket,
    });
    sdk.session(sess.id).subscribe({
      onEvents(events) {
        for (const ev of events) {
          liveMirror.applyEvent(ev).catch((err) => {
            line('disk-mirror', `failed: ${(err as Error).message}`);
          });
        }
      },
    });
    line('disk-mirror', `live mutations → ${TEMPLATE_DIR}`);
  }

  console.log('');
  console.log('  ┌─────────────────────────────────────────────────────────────┐');
  console.log(`  │ 🌐  Open in browser (open TWICE for sync demo):              │`);
  console.log(`  │     ${(url + '/web').padEnd(56)}    │`);
  console.log('  │                                                             │');
  console.log('  │  Both tabs will subscribe to the same session and update    │');
  console.log('  │  in lockstep. Watch /src/App.jsx mutate every 1.5s,         │');
  console.log('  │  /styles.css every 6s. Ctrl-C to stop.                      │');
  console.log('  │                                                             │');
  if (enableDiskMirror) {
    console.log('  │  Disk mirror: ON — Vite at :5180 will HMR every tick.       │');
  } else {
    console.log('  │  Disk mirror: OFF (DISK_MIRROR=0).                          │');
  }
  console.log('  └─────────────────────────────────────────────────────────────┘');
  console.log('');

  // The file we'll mutate live.
  const appJsxOriginal = templateFiles.find((f) => f.relPath === '/src/App.jsx')?.contents ?? '';
  const stylesOriginal = templateFiles.find((f) => f.relPath === '/styles.css')?.contents ?? '';
  if (!appJsxOriginal) {
    line('warn', '/src/App.jsx not found in template; live mutations will be README only');
  }

  let tick = 0;
  const driver = setInterval(() => {
    tick++;
    try {
      if (appJsxOriginal) {
        const ts = new Date().toISOString();
        wrapped.fs_write_file_str('/src/App.jsx', mutatedAppJsx(tick, ts, appJsxOriginal));
      }
      // Always touch a README-ish file so even templates without App.jsx show motion.
      wrapped.fs_write_file_str('/README.md', `# template demo\n\nTick: ${tick}\nUpdated: ${new Date().toISOString()}\n`);
      if (tick % 4 === 0 && stylesOriginal) {
        wrapped.fs_write_file_str('/styles.css', mutatedStyles(tick, stylesOriginal));
      }
      if (tick % 20 === 0) {
        void client.requestSnapshot().then(() => line('driver', `tick ${tick}: snapshot`));
      } else if (tick % 5 === 0) {
        line('driver', `tick ${tick}: mutated App.jsx + README.md`);
      }
    } catch (err) {
      line('driver', `tick ${tick}: error: ${(err as Error).message}`);
    }
  }, 1500);

  await new Promise<void>((resolve) => {
    const shutdown = (): void => {
      clearInterval(driver);
      line('demo', 'shutting down…');
      resolve();
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });

  await client.stop();
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
  line('demo', 'done');
}

main().catch((err) => {
  console.error('template demo failed:', err);
  process.exit(1);
});

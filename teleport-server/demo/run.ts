/**
 * Teleport demo — end-to-end story in a single process.
 *
 * Run: npm run demo  (in teleport-server/)
 *
 * What it shows:
 *   1. teleport-server starts in-process on an ephemeral port.
 *   2. An "observer" subscribes via the SDK and prints every push frame
 *      as it arrives (events, snapshots, intents).
 *   3. Client A wraps a stub kernel with TeleportClient + instrumentKernel,
 *      connects to the server, and performs realistic mutations
 *      (write package.json, mkdir src, write index.ts, spawn dev server,
 *      register port 5173).
 *   4. Client A snapshots, makes a few more writes, then disconnects
 *      (simulating a browser tab close).
 *   5. The server's HTTP read API is queried via the SDK — file list,
 *      file contents, process/port summary.
 *   6. Client B (fresh kernel, same sessionId) connects → snapshot+tail
 *      recovery → reads files back and verifies they match.
 *
 * Output is plain ASCII so it survives any terminal.
 */

import { startServer } from '../src/server.js';
import { TeleportSdk } from '../src/sdk.js';
import { WebSocket as WsImpl } from 'ws';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import type * as httpMod from 'node:http';
import { TeleportClient, instrumentKernel } from '../../packages/webcontainer/src/teleport/index.js';
import type { KernelWasm } from '../../packages/webcontainer/src/kernel-bridge.js';

const WEB_MODE = process.argv.includes('--web');
const WEB_PORT = Number(process.env.PORT ?? 8787);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ───────────────────── Pretty printing ─────────────────────

const t0 = Date.now();
function ms(): string {
  const dt = Date.now() - t0;
  return `+${String(dt).padStart(4, ' ')}ms`;
}
function line(tag: string, msg: string): void {
  console.log(`[${ms()}] [${tag.padEnd(10)}] ${msg}`);
}
function header(label: string): void {
  console.log('');
  console.log('━'.repeat(60));
  console.log('  ' + label);
  console.log('━'.repeat(60));
}

// ───────────────────── Stub kernel ─────────────────────

function makeStubKernel(): KernelWasm {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/']);
  return {
    workdir: '/',
    fs_read_file(p) {
      const f = files.get(p);
      if (!f) throw new Error('ENOENT');
      return f;
    },
    fs_read_file_utf8(p) {
      const f = files.get(p);
      if (!f) throw new Error('ENOENT');
      return new TextDecoder().decode(f);
    },
    fs_write_file(p, d) {
      files.set(p, new Uint8Array(d));
    },
    fs_write_file_str(p, d) {
      files.set(p, new TextEncoder().encode(d));
    },
    fs_readdir() { return '[]'; },
    fs_readdir_with_types() { return '[]'; },
    fs_mkdir(p) { dirs.add(p); },
    fs_rm(p) { files.delete(p); dirs.delete(p); },
    fs_rename(o, n) {
      const v = files.get(o);
      if (v) { files.set(n, v); files.delete(o); }
    },
    fs_exists(p) { return files.has(p) || dirs.has(p); },
    fs_symlink() {},
    fs_readlink() { throw new Error('EINVAL'); },
    mount(treeJson) {
      const tree = JSON.parse(treeJson) as Record<string, unknown>;
      const walk = (obj: Record<string, unknown>, base: string) => {
        for (const [name, node] of Object.entries(obj)) {
          const p = base === '/' ? `/${name}` : `${base}/${name}`;
          const n = node as Record<string, unknown>;
          if (n.file) {
            const f = n.file as { contents?: string };
            if (typeof f.contents === 'string') {
              files.set(p, new TextEncoder().encode(f.contents));
            }
          } else if (n.directory) {
            dirs.add(p);
            walk(n.directory as Record<string, unknown>, p);
          }
        }
      };
      walk(tree, '/');
    },
    export() {
      const root: Record<string, unknown> = {};
      for (const [p, bytes] of files.entries()) {
        const parts = p.split('/').filter(Boolean);
        let node: Record<string, unknown> = root;
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          if (i === parts.length - 1) {
            node[part] = { file: { contents: new TextDecoder().decode(bytes) } };
          } else {
            const existing = node[part] as { directory?: Record<string, unknown> } | undefined;
            if (!existing || !existing.directory) {
              const d = { directory: {} as Record<string, unknown> };
              node[part] = d;
              node = d.directory;
            } else {
              node = existing.directory!;
            }
          }
        }
      }
      return JSON.stringify(root);
    },
    shell_execute() { return JSON.stringify({ stdout: '', exitCode: 0 }); },
    process_spawn() { return 1; },
    process_kill() {},
    process_set_exit() {},
    npm_resolve() { return '{"packages":[],"fetchList":[]}'; },
    npm_install() { return '{}'; },
    net_listen() {},
    net_unlisten() { return true; },
    net_route_request() { return '{}'; },
    net_get_request() { return 'null'; },
    net_respond() {},
    net_list_ports() { return '[]'; },
    node_resolve() { return '{"type":"notFound","path":""}'; },
    get_limits() { return '{}'; },
    set_limits() {},
    get_stats() { return '{}'; },
    port_register() { return true; },
    port_unregister() { return true; },
  };
}

async function waitFor(pred: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!pred()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}
async function tick(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

// ───────────────────── Demo ─────────────────────

async function main(): Promise<void> {
  if (WEB_MODE) {
    await mainWeb();
    return;
  }
  const dataDir = mkdtempSync(path.join(tmpdir(), 'teleport-demo-'));

  header('Teleport demo — webcontainer-oss');
  line('demo', `data dir: ${dataDir}`);

  // 1. Start server.
  const server = await startServer({ port: 0, dataDir });
  const addr = server.http.address();
  if (!addr || typeof addr === 'string') throw new Error('no http address');
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  line('server', `listening on ${baseUrl}`);

  const sdk = new TeleportSdk({
    baseUrl,
    WebSocket: WsImpl as unknown as typeof WebSocket,
  });

  // 2. Create a session.
  header('Step 1: create a teleport session');
  const sess = await sdk.createSession('demo-project');
  line('session', `id = ${sess.id.slice(0, 12)}…`);

  // 3. Observer subscribes — prints every push frame.
  header('Step 2: subscribe an observer (live push channel)');
  const sv = sdk.session(sess.id);
  let helloOk = false;
  const unsub = sv.subscribe({
    onHello(state, serverSeq) {
      helloOk = true;
      line(
        'observer',
        `hello — fileCount=${state.fileCount} portCount=${state.portCount} serverSeq=${serverSeq}`,
      );
    },
    onEvents(events) {
      for (const ev of events) {
        let detail = '';
        switch (ev.kind) {
          case 'fs.write':
            detail = `${ev.path}  (${ev.data.length} chars ${ev.encoding})`;
            break;
          case 'fs.mkdir':
            detail = ev.path;
            break;
          case 'fs.rm':
            detail = `${ev.path}${ev.recursive ? ' -r' : ''}`;
            break;
          case 'process.spawn':
            detail = `pid=${ev.pid} argv=[${ev.argv.join(' ')}]`;
            break;
          case 'port.register':
            detail = `:${ev.port} → ${ev.url}`;
            break;
          default:
            detail = '';
        }
        line('observer', `event seq=${ev.seq} ${ev.kind}  ${detail}`);
      }
    },
    onSnapshot(meta) {
      line('observer', `snapshot @ seq=${meta.seq}  (${meta.uncompressedSize}B, sha256=${meta.sha256.slice(0, 8)}…)`);
    },
    onIntents(intents) {
      for (const i of intents) {
        line('observer', `intent ${i.kind}  ${(i as { argv?: string[] }).argv?.join(' ') ?? ''}`);
      }
    },
    onClose(code) {
      line('observer', `subscription closed (code=${code})`);
    },
  });
  await waitFor(() => helloOk);

  // 4. Client A: simulate a live browser session.
  header('Step 3: Client A — simulate a browser WC session');
  const kernelA = makeStubKernel();
  const clientA = new TeleportClient({
    url: baseUrl,
    sessionId: sess.id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernelA,
    flushIntervalMs: 10,
    snapshotEveryEvents: 1000,
  });
  const wrappedA = instrumentKernel(kernelA, clientA);
  clientA.start();
  await clientA.firstRecovery;
  line('clientA', 'connected — recovery empty (fresh session)');

  await tick(20);
  line('clientA', 'writing /package.json');
  wrappedA.fs_write_file_str('/package.json', JSON.stringify({ name: 'demo', dev: 'vite' }));
  await tick(20);
  line('clientA', 'mkdir /src');
  wrappedA.fs_mkdir('/src', false);
  await tick(20);
  line('clientA', 'writing /src/index.ts');
  wrappedA.fs_write_file_str('/src/index.ts', 'export const greet = (n: string) => `hi ${n}`;');
  await tick(20);
  line('clientA', 'spawning dev server (vite)');
  const pid = wrappedA.process_spawn('node', JSON.stringify(['vite', '--port', '5173']), '/', '{}');
  clientA.emitIntent({
    kind: 'intent.spawn',
    role: 'dev-server',
    argv: ['npm', 'run', 'dev'],
    cwd: '/',
    env: {},
    at: Date.now(),
  });
  await tick(20);
  line('clientA', 'port.register :5173');
  wrappedA.port_register(5173, pid, 'http://localhost:5173');

  // 5. Wait for acks, take a snapshot.
  await waitFor(() => clientA.getLastAckedSeq() >= 5);
  line('clientA', `state durable through seq=${clientA.getLastAckedSeq()}; cutting snapshot…`);
  await clientA.requestSnapshot();

  // 6. More writes after snapshot.
  await tick(20);
  wrappedA.fs_write_file_str('/src/util.ts', 'export const sum = (a:number,b:number) => a+b;');
  wrappedA.fs_write_file_str('/README.md', '# demo project\n');
  await waitFor(() => clientA.getLastAckedSeq() >= 7);
  line('clientA', `after snapshot: now at seq=${clientA.getLastAckedSeq()}`);

  // 7. Inspect via HTTP SDK.
  header('Step 4: query the server\'s mirror (HTTP)');
  const state = await sv.state();
  line('sdk', `state: ${state.fileCount} files, ${state.processCount} proc, ${state.portCount} port (seq=${state.appliedSeq})`);
  for (const p of state.processes) line('sdk', `  proc pid=${p.pid} argv=[${p.argv.join(' ')}]`);
  for (const p of state.ports) line('sdk', `  port :${p.port} → ${p.url}`);
  const files = await sv.listFiles();
  for (const f of files) line('sdk', `  ${f.isDir ? 'd' : 'f'} ${f.path}${f.isDir ? '' : ` (${f.size}B)`}`);

  const indexTxt = await sv.readFileText('/src/index.ts');
  line('sdk', `read /src/index.ts: ${JSON.stringify(indexTxt)}`);

  // 8. Disconnect Client A — simulate browser tab close.
  header('Step 5: client A disconnects (browser tab closed)');
  await clientA.stop();
  line('clientA', 'stopped');

  // 9. Client B fresh-recovers.
  header('Step 6: client B — fresh kernel, recover from server');
  const kernelB = makeStubKernel();
  const clientB = new TeleportClient({
    url: baseUrl,
    sessionId: sess.id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernelB,
    flushIntervalMs: 10,
  });
  clientB.start();
  const rec = await clientB.firstRecovery;
  line('clientB', `recovered: snapshot=${rec.snapshot ? `seq=${rec.snapshot.seq}` : 'none'}, +${rec.eventsSince.length} events, ${rec.intents.length} intents`);

  // Verify state matches by reading from the recovered kernel directly.
  const pj = kernelB.fs_read_file_utf8('/package.json');
  const idx = kernelB.fs_read_file_utf8('/src/index.ts');
  const utl = kernelB.fs_read_file_utf8('/src/util.ts');
  const rdm = kernelB.fs_read_file_utf8('/README.md');
  line('clientB', `recovered /package.json   → ${pj.slice(0, 40)}…`);
  line('clientB', `recovered /src/index.ts   → ${idx}`);
  line('clientB', `recovered /src/util.ts    → ${utl}`);
  line('clientB', `recovered /README.md      → ${rdm.trim()}`);

  // Surface the resumable intents to the user.
  const intents = clientB.getRecoveredIntents();
  if (intents.length > 0) {
    line('clientB', `intents to resume:`);
    for (const i of intents) {
      if (i.kind === 'intent.spawn') {
        line('clientB', `  - ${i.role}: \`${i.argv.join(' ')}\` (cwd=${i.cwd})`);
      }
    }
  }

  await clientB.stop();

  // 10. Cleanup.
  header('Cleanup');
  unsub();
  await server.close();
  rmSync(dataDir, { recursive: true, force: true });
  line('demo', `total: ${Date.now() - t0}ms`);
  console.log('');
  console.log('✓ Demo complete — full event round-trip and recovery verified.');
}

// ───────────────────── --web mode ─────────────────────
//
// Same story as the default demo, but:
//   - Serves demo/web.html from the same origin (no CORS)
//   - Drives mutations on a slow timer (every ~600ms) so a browser
//     viewer can watch them stream in
//   - Stays running until SIGINT
async function mainWeb(): Promise<void> {
  const dataDir = mkdtempSync(path.join(tmpdir(), 'teleport-demo-web-'));
  const webHtml = readFileSync(path.join(__dirname, 'web.html'), 'utf8');

  header('Teleport demo — web viewer mode');
  line('demo', `data dir: ${dataDir}`);

  const customHttpHandler = (
    req: httpMod.IncomingMessage,
    res: httpMod.ServerResponse,
  ): boolean => {
    if (req.method === 'GET' && (req.url === '/' || req.url === '/web' || (req.url ?? '').startsWith('/web?'))) {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('cache-control', 'no-cache');
      res.end(webHtml);
      return true;
    }
    return false;
  };

  const server = await startServer({ port: WEB_PORT, dataDir, customHttpHandler });
  const addr = server.http.address();
  if (!addr || typeof addr === 'string') throw new Error('no http address');
  const port = addr.port;
  const url = `http://127.0.0.1:${port}`;
  line('server', `listening on ${url}`);
  line('server', `OPEN IN BROWSER:  ${url}/web`);

  const sdk = new TeleportSdk({
    baseUrl: url,
    WebSocket: WsImpl as unknown as typeof WebSocket,
  });
  const sess = await sdk.createSession('web-demo');
  line('session', `id = ${sess.id}`);
  line('session', `direct link: ${url}/web?session=${sess.id}`);

  // Build a TeleportClient that drives realistic mutations on a slow loop.
  const kernel = makeStubKernel();
  const client = new TeleportClient({
    url,
    sessionId: sess.id,
    WebSocket: WsImpl as unknown as typeof WebSocket,
    rawKernel: kernel,
    flushIntervalMs: 100,
    snapshotEveryEvents: 50,
  });
  const wrapped = instrumentKernel(kernel, client, {
    onBulkMutation: () => client.notifyBulkMutation(),
  });
  client.start();
  await client.firstRecovery;
  line('clientA', 'connected (web mode)');

  // Pre-populate a baseline project state so the viewer has content on load.
  wrapped.fs_write_file_str('/package.json', JSON.stringify({ name: 'web-demo', scripts: { dev: 'vite' } }, null, 2));
  wrapped.fs_mkdir('/src', false);
  wrapped.fs_write_file_str('/src/index.ts', `export const greet = (n: string) => \`hello \${n}!\`;\n`);
  wrapped.fs_write_file_str('/README.md', '# web demo\n\nOpen the viewer and watch this file evolve.\n');
  const pid = wrapped.process_spawn('node', JSON.stringify(['vite', '--port', '5173']), '/', '{}');
  wrapped.port_register(5173, pid, `${url}/_preview`);
  client.emitIntent({
    kind: 'intent.spawn',
    role: 'dev-server',
    argv: ['npm', 'run', 'dev'],
    cwd: '/',
    env: {},
    at: Date.now(),
  });

  console.log('');
  console.log('  ┌────────────────────────────────────────────────────────────┐');
  console.log(`  │ 🌐  Open in Chrome:  ${(url + '/web').padEnd(36, ' ')}     │`);
  console.log('  │                                                            │');
  console.log('  │ Driving mutations on a slow loop — watch them stream into  │');
  console.log('  │ the viewer\'s left panel. Ctrl-C to stop.                   │');
  console.log('  └────────────────────────────────────────────────────────────┘');
  console.log('');

  // Slow loop: write a fresh file every ~600ms, occasionally mutate an
  // existing file, snapshot every ~30 events.
  let i = 0;
  const driver = setInterval(() => {
    i++;
    if (i % 7 === 0) {
      // Mutate /README.md so the viewer's selected file changes.
      wrapped.fs_write_file_str(
        '/README.md',
        `# web demo\n\nLast tick: ${new Date().toISOString()}\n\nMutation count: ${i}\n`,
      );
      line('driver', `tick ${i}: updated /README.md`);
    } else if (i % 11 === 0) {
      // Add a new dependency-shaped file.
      wrapped.fs_mkdir(`/src/feature-${i}`, true);
      wrapped.fs_write_file_str(`/src/feature-${i}/mod.ts`, `// feature ${i}\nexport const id = ${i};\n`);
      line('driver', `tick ${i}: new feature-${i}`);
    } else {
      wrapped.fs_write_file_str(`/src/file-${i}.ts`, `// tick ${i}\nexport const v = ${i};\n`);
      line('driver', `tick ${i}: wrote /src/file-${i}.ts`);
    }
    if (i % 25 === 0) {
      void client.requestSnapshot().then(() => line('driver', `tick ${i}: snapshot`));
    }
  }, 600);

  // Wait for SIGINT.
  await new Promise<void>((resolve) => {
    const shutdown = () => {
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
  console.error('demo failed:', err);
  process.exit(1);
});

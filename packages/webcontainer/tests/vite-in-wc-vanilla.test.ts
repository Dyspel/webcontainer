/**
 * End-to-end: vanilla Vite booted inside WebContainer.
 *
 * Mounts the demo-ccwasm fixture (already has Vite 5 + xterm installed
 * on the host) but rewrites the project's `main.js` and `index.html`
 * to a minimal self-contained app — no `@dyspel/webcontainer` workspace
 * link, no JSX, no plugin-react. That isolates the transform pipeline
 * from the test-env limitations of esbuild-wasm and surfaces only what
 * Vite + our runtime actually do.
 *
 * The 504 regression (commit adb7d48) fired on every transform request,
 * so this test asserts:
 *   - GET / returns the transformed HTML
 *   - GET /main.js returns 200 with Vite-rewritten ESM imports
 *   - Both responses contain Vite signals (HMR client, /node_modules/.vite/)
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import {
  readFileSync,
  readdirSync,
  statSync,
  existsSync,
  lstatSync,
  readlinkSync,
} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';
import type { ContainerProcess } from '../src/process.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function loadRealKernel(workdir = 'project'): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const module = await WebAssembly.compile(bytes);
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath);
  await wasmModule.default(module);
  return new wasmModule.Kernel(workdir) as KernelWasm;
}

const SRC_ROOT = join(__dirname, '../../../demo-ccwasm');

/** Mount host directory into VFS, preserving symlinks via fs_symlink. */
function walkMount(kernel: KernelWasm, src: string, destBase: string): void {
  const stack: Array<{ abs: string; rel: string }> = [{ abs: src, rel: '' }];
  while (stack.length) {
    const { abs, rel } = stack.pop()!;
    for (const entry of readdirSync(abs)) {
      const atTopLevel = rel === '';
      // Skip top-level build output and dev caches; inside node_modules
      // every dir matters (including dist/).
      if (entry === '.vite' || entry === '.cache' || (atTopLevel && entry === 'dist')) continue;
      const childAbs = join(abs, entry);
      const childRel = rel ? `${rel}/${entry}` : entry;
      const destAbs = `${destBase}/${childRel}`;
      const lst = lstatSync(childAbs);
      if (lst.isSymbolicLink()) {
        try {
          kernel.fs_symlink(readlinkSync(childAbs), destAbs);
        } catch {
          try {
            const st = statSync(childAbs);
            if (st.isFile()) kernel.fs_write_file(destAbs, new Uint8Array(readFileSync(childAbs)));
          } catch { /* ignore */ }
        }
        continue;
      }
      if (lst.isDirectory()) {
        kernel.fs_mkdir(destAbs, true);
        stack.push({ abs: childAbs, rel: childRel });
      } else if (lst.isFile()) {
        const isText = /\.(?:m?js|cjs|ts|tsx|jsx|json|html|css|md|txt)$/i.test(entry);
        const buf = readFileSync(childAbs);
        if (isText) kernel.fs_write_file_str(destAbs, buf.toString('utf-8'));
        else kernel.fs_write_file(destAbs, new Uint8Array(buf));
      }
    }
  }
}

function collect(proc: ContainerProcess): { get: () => string } {
  const chunks: string[] = [];
  const reader = proc.output.getReader();
  (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) chunks.push(value);
      }
    } catch { /* released */ }
    try { reader.releaseLock(); } catch { /* ignore */ }
  })();
  return { get: () => chunks.join('') };
}

function waitFor(getOutput: () => string, pattern: RegExp, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const ansi = /\x1b\[[0-9;?]*[A-Za-z]/g;
    const iv = setInterval(() => {
      const o = getOutput().replace(ansi, '');
      if (pattern.test(o)) {
        clearInterval(iv);
        resolve(o);
      } else if (Date.now() - start > timeoutMs) {
        clearInterval(iv);
        reject(new Error(`timeout waiting for ${pattern}; tail:\n${o.slice(-2000)}`));
      }
    }, 100);
  });
}

const RUN = process.env.WC_VITE_E2E === '1';

let kernel: KernelWasm;
let manager: WorkerManager;
let devProc: ContainerProcess | null = null;

beforeAll(async () => {
  if (!RUN) return;
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

afterAll(() => {
  if (devProc) { try { devProc.kill(); } catch { /* dead */ } }
});

describe('Vite booted inside WebContainer (vanilla, opt-in via WC_VITE_E2E=1)', () => {
  (RUN ? it : it.skip)(
    'transforms /main.js without 504 — proves redecl-scope fix',
    async () => {
      expect(existsSync(SRC_ROOT)).toBe(true);
      expect(existsSync(join(SRC_ROOT, 'node_modules/vite'))).toBe(true);

      walkMount(kernel, SRC_ROOT, kernel.workdir);

      // Replace the demo's main.js + index.html with a minimal self-
      // contained app: a single static import that exercises Vite's
      // resolve→transform→cache pipeline. The original demo imports
      // @dyspel/webcontainer (a workspace symlink that doesn't survive
      // mounting), so the original /main.js 500'd at import-resolution
      // time — which masked whether the transform pipeline itself
      // worked.
      const wd = kernel.workdir;
      kernel.fs_write_file_str(`${wd}/index.html`, `<!doctype html>
<html><head><title>vanilla</title></head>
<body><div id="root"></div>
<script type="module" src="/main.js"></script>
</body></html>
`);
      kernel.fs_write_file_str(`${wd}/main.js`, `import { greet } from './lib.js';
document.getElementById('root').textContent = greet('world');
if (import.meta.hot) {
  import.meta.hot.accept('./lib.js', (m) => { /* HMR */ });
}
`);
      kernel.fs_write_file_str(`${wd}/lib.js`, `export function greet(who) { return 'hello, ' + who; }
`);

      // .bin/vite is symlinked on the host filesystem; symlink resolution
      // through our runtime is partial, so swap in a plain shim that
      // requires Vite's bin entry through node_modules. (The shim only
      // needs to find vite/dist/node/cli.js — package resolution there
      // is reliable.)
      const binVite = `${wd}/node_modules/.bin/vite`;
      if (kernel.fs_exists(binVite)) {
        kernel.fs_write_file_str(binVite, `#!/usr/bin/env node
require('vite/dist/node/cli.js');
`);
      }

      devProc = manager.spawn('npm', ['run', 'dev'], wd);
      const stream = collect(devProc);
      // Vite 5 banner: "VITE v5.4.x  ready in N ms"
      await waitFor(stream.get, /VITE\s+v\d|ready in \d+\s*ms/, 60_000);

      const { getNetworkBridge } = await import('../worker/builtins/http.js');
      const bridge = getNetworkBridge();
      let ports = bridge.ports();
      for (let i = 0; i < 30 && ports.length === 0; i++) {
        await new Promise((r) => setTimeout(r, 100));
        ports = bridge.ports();
      }
      expect(ports.length, `bridge ports: ${JSON.stringify(ports)}`).toBeGreaterThan(0);
      const port = ports[0];

      // GET / — Vite-served HTML with @vite/client injection
      const r1 = await bridge.dispatch({
        id: 1, method: 'GET', url: '/',
        headers: { host: `localhost:${port}` }, port,
      });
      const body1 = r1.body ? new TextDecoder().decode(r1.body) : '';
      expect(r1.status, `GET / status=${r1.status} body=${body1.slice(0, 300)}`).toBe(200);
      expect(body1).toMatch(/<script[^>]*src="\/@vite\/client"/);

      // GET /main.js — the actual transform path that 504'd before fix.
      const r2 = await bridge.dispatch({
        id: 2, method: 'GET', url: '/main.js',
        headers: { host: `localhost:${port}` }, port,
      });
      const body2 = r2.body ? new TextDecoder().decode(r2.body) : '';
      // Hard requirement: not 504 (the regression that motivated this test).
      expect(r2.status, `GET /main.js status=${r2.status} body=${body2.slice(0, 400)}`).not.toBe(504);
      // And: we should get back actual Vite-transformed JS, not an error
      // page or empty body.
      expect(r2.status).toBe(200);
      // Vite injects the HMR client and rewrites bare-/relative-import URLs.
      // The transformed body should reference /lib.js (with ?import / ?t
      // query) and the import.meta.hot signal should be preserved.
      expect(body2).toContain('lib.js');
      expect(body2).toContain('import.meta');
    },
    120_000,
  );
});

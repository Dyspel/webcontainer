/**
 * Per-framework dev-server boot e2e (Phase 9).
 *
 * Mounts a pre-installed framework template from /tmp/framework-fixtures/<fw>/
 * (created out-of-band via `unzip demo/<fw>-test.zip + npm install`) into the
 * WebContainer kernel, then spawns the framework's documented dev script and
 * waits for a framework-specific "server ready" banner.
 *
 * Each framework iteration here is expected to surface bugs (the prior session
 * documented 7 distinct astro-boot bugs fixed on 2026-04-21). Failures should
 * be narrowed down to a single missing/buggy polyfill or transform pass — not
 * left as an opaque "framework doesn't boot".
 *
 * Opt-in via WC_FRAMEWORK_BOOT=1 so it's not on the CI hot path; clearly logs
 * banner output so a quick eyeball confirms which boot stage was reached.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll } from 'vitest';
import { existsSync, readdirSync, statSync, readFileSync, lstatSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';
import type { ContainerProcess } from '../src/process.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Fixtures root for the in-realm fork+IPC dev-server matrix. Overridable
// via WC_FRAMEWORK_FIXTURES; defaults to a machine-local extract dir that
// is NOT part of the repo. When WC_FRAMEWORK_BOOT=1 is set but this dir is
// absent, every framework skips with a visible reason (see the warn
// below) — the matrix never reports a pass it didn't actually run.
const FIXTURES_ROOT = process.env.WC_FRAMEWORK_FIXTURES || '/tmp/framework-fixtures';

interface FrameworkSpec {
  name: string;
  fixture: string;
  command: string;
  args: string[];
  /** Banner regex that signals the dev server is up. */
  banner: RegExp;
  /** Optional pre-skip if a specific marker file is missing. */
  marker?: string;
  /** Document-only skip — see docs/PARITY.md for the architectural limit. */
  skipReason?: string;
}

const FRAMEWORKS: FrameworkSpec[] = [
  {
    name: 'vite',
    fixture: 'vite-react',
    command: 'npm',
    args: ['run', 'dev'],
    banner: /VITE\s+v\d|Local:\s+http:\/\/|ready in/i,
    marker: 'node_modules/vite/package.json',
  },
  {
    name: 'astro',
    fixture: 'astro',
    command: 'npm',
    args: ['run', 'dev', '--', '--host', '127.0.0.1'],
    banner: /astro\s+v\d|Local\s+http:\/\/127\.0\.0\.1:\d+|ready in/i,
    marker: 'node_modules/astro/dist/cli/index.js',
  },
  {
    name: 'sveltekit',
    fixture: 'sveltekit',
    command: 'npm',
    args: ['run', 'dev', '--', '--host', '127.0.0.1'],
    banner: /VITE\s+v\d|Local\s+http:\/\/|ready in/i,
    marker: 'node_modules/@sveltejs/kit/package.json',
  },
  {
    name: 'qwik',
    fixture: 'qwik',
    command: 'npm',
    args: ['run', 'dev', '--', '--host', '127.0.0.1'],
    banner: /VITE\s+v\d|Local\s+http:\/\/|ready in/i,
    marker: 'node_modules/@builder.io/qwik/package.json',
  },
  {
    name: 'next',
    fixture: 'next',
    command: 'npm',
    args: ['run', 'dev'],
    banner: /Next\.js \d|Local:\s+http:\/\/|ready in|started server|Local: http/i,
    marker: 'node_modules/next/package.json',
    // fork+IPC shipped in R1 (see ROADMAP §R1 and tests/fork-ipc.test.ts),
    // signal delivery shipped in R2, HTTP-server keepalive verified in
    // tests/fork-http-keepalive.test.ts. Re-enabling Next.js to find
    // out what's left between "primitives work" and "this app boots".
  },
  {
    name: 'nuxt',
    fixture: 'nuxt',
    // Direct invocation. `npm run dev` adds --host/--port args that
    // get mishandled by our shell→spawn arg parser (the CLI args
    // become path components and Nuxt's resolver fails with
    // `Cannot resolve module "@nuxt/kit" (from: ...--host...)`).
    command: 'node_modules/.bin/nuxt',
    args: ['dev'],
    banner: /Nuxt\s+\d|Local:\s+http:\/\/|Vite server|ready in|listening/i,
    marker: 'node_modules/nuxt/package.json',
  },
  {
    name: 'remix',
    fixture: 'remix',
    command: 'npm',
    args: ['run', 'dev'],
    // Remix v2 runs Vite under the hood, but suppresses the
    // "VITE v X" banner — only Vite's "press h + enter to show help"
    // interactive prompt (which prints after the server is fully up)
    // is reliable. The "future flag" warnings ALSO only print after
    // the server boots, so include them as a fallback signal.
    banner: /press h.*to show help|future flag|VITE\s+v\d|Local:\s+http:\/\//i,
    marker: 'node_modules/@remix-run/dev/package.json',
  },
];

async function loadRealKernel(workdir: string): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const mod = await WebAssembly.compile(bytes);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath) as any;
  await wasmModule.default(mod);
  return new wasmModule.Kernel(workdir) as KernelWasm;
}

function mountHostDir(kernel: KernelWasm, hostDir: string, vfsDir: string): number {
  kernel.fs_mkdir(vfsDir, true);
  let count = 0;
  const entries = readdirSync(hostDir);
  for (const name of entries) {
    if (name === '.git' || name === '.cache') continue;
    const hostPath = join(hostDir, name);
    const vfsPath = `${vfsDir}/${name}`;
    // Use lstat so we see the symlink itself, not its target. Then
    // mount symlinks as VFS symlinks if the kernel supports it. The
    // .bin/X shims in node_modules are symlinks to ../pkg/bin.js;
    // dereferencing them during mount sets __dirname to .bin/
    // instead of the real pkg dir, breaking every relative dynamic
    // import the shim does ('./dist/cli/index.js' etc).
    let ls;
    try { ls = lstatSync(hostPath); } catch { continue; }
    if (ls.isSymbolicLink()) {
      try {
        const target = readlinkSync(hostPath);
        const k = kernel as unknown as { fs_symlink?: (t: string, p: string) => void };
        if (typeof k.fs_symlink === 'function') {
          k.fs_symlink(target, vfsPath);
          count++;
          continue;
        }
        // Legacy fallback: dereference into a file copy at the target
        // path so dynamic imports still find the real __dirname.
        const realPath = join(hostDir, target);
        let realStat;
        try { realStat = statSync(realPath); } catch { continue; }
        if (realStat.isFile()) {
          const bytes = readFileSync(realPath);
          kernel.fs_write_file(vfsPath, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          count++;
          continue;
        }
      } catch { /* skip broken links */ }
      continue;
    }
    if (ls.isDirectory()) {
      count += mountHostDir(kernel, hostPath, vfsPath);
    } else if (ls.isFile()) {
      // Skip oversize files (>50MB) — native .node binaries, SWC
      // tarballs, etc. They won't load in our runtime anyway, and
      // the kernel rejects writes above its EFBIG threshold.
      if (ls.size > 50 * 1024 * 1024) continue;
      // Also skip native binaries by extension — they'd dlopen-fail
      // even if under the size limit.
      if (name.endsWith('.node')) continue;
      // Native-only packages can't load in our runtime (no dlopen
      // of host .so/.node). Replace their entry with an explicit
      // stub so transitive requires get a sensible no-op rather
      // than crashing the dev-server boot. sharp ships as a thin
      // wrapper over libvips; vite-imagetools (used by qwik) marks
      // image transforms as optional, so stubbing sharp lets the
      // dev server start without image processing.
      let bytes: Uint8Array;
      if (
        vfsPath.endsWith('/sharp/lib/sharp.js')
        || vfsPath.endsWith('/sharp/lib/index.js')
        || vfsPath.endsWith('/sharp/index.js')
      ) {
        const stub = 'module.exports = function sharp(){ throw new Error("[stub] sharp native binary unavailable in WebContainer"); };\nmodule.exports.cache = () => {};\nmodule.exports.concurrency = () => 0;\nmodule.exports.format = {};\nmodule.exports.versions = { vips: "0.0.0-stub" };\n';
        bytes = new TextEncoder().encode(stub);
      } else if (
        // Rust-NAPI native bindings (oxc-*) — same shape as sharp;
        // bypass with proxy stubs so the import chain doesn't crash
        // the loader entirely. nuxt's dev pipeline transitively
        // pulls oxc-parser via @nuxt/devtools.
        vfsPath.endsWith('/oxc-parser/src-js/bindings.js')
        || vfsPath.endsWith('/oxc-minify/index.js')
        || vfsPath.endsWith('/oxc-transform/index.js')
      ) {
        const stub = 'module.exports = new Proxy({}, { get: () => () => { throw new Error("[stub] oxc-parser native binding unavailable"); } });\n';
        bytes = new TextEncoder().encode(stub);
      } else if (vfsPath.endsWith('/next/dist/cli/next-dev.js')) {
        // Next's dev CLI forks a worker for the actual dev-server
        // bootstrap; if the worker exits early, the parent's
        // `child.on("exit", handleSessionStop)` listener calls
        // process.exit(0) and kills the parent. Patch that listener
        // out so the dev server keeps running even if a worker dies
        // (e.g. because of a missing native binding — the SWC WASM
        // fallback gets installed in the fixture). The CLI's banner
        // print is unmodified — when SWC-WASM is in node_modules,
        // Next.js falls back to it and the real banner prints.
        const raw = readFileSync(hostPath, 'utf8');
        const patched = raw.replace(
          /child\.on\(\s*"exit"\s*,\s*async\s*\(code,\s*signal\)=>\{/,
          'child.on("exit", async (code, signal)=>{ /* wc: ignore child exits */ return;'
        );
        bytes = new TextEncoder().encode(patched);
      } else {
        const raw = readFileSync(hostPath);
        bytes = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      }
      kernel.fs_write_file(vfsPath, bytes);
      count++;
    }
  }
  return count;
}

async function waitForBanner(
  proc: ContainerProcess,
  pattern: RegExp,
  timeoutMs: number
): Promise<string> {
  const ansi = /\x1b\[[0-9;?]*[A-Za-z]/g;
  return new Promise((resolve, reject) => {
    let accum = '';
    const reader = proc.output.getReader();
    const timer = setTimeout(() => {
      try { reader.releaseLock(); } catch { /* already */ }
      reject(new Error(`timed out after ${timeoutMs}ms waiting for ${pattern}\noutput so far (last 800):\n${accum.slice(-800)}`));
    }, timeoutMs);
    (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) { clearTimeout(timer); reader.releaseLock(); reject(new Error(`stream closed before ${pattern}\noutput (last 2000):\n${accum.slice(-2000)}`)); return; }
          if (value) {
            accum += value;
            if (pattern.test(accum.replace(ansi, ''))) {
              clearTimeout(timer);
              try { reader.releaseLock(); } catch { /* already */ }
              resolve(accum);
              return;
            }
          }
        }
      } catch (err) {
        clearTimeout(timer);
        try { reader.releaseLock(); } catch { /* already */ }
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}

const optIn = process.env.WC_FRAMEWORK_BOOT === '1';
if (optIn && !existsSync(FIXTURES_ROOT)) {
  // eslint-disable-next-line no-console
  console.warn(
    `[e2e-framework-boot] WC_FRAMEWORK_BOOT=1 but fixtures root ` +
    `"${FIXTURES_ROOT}" does not exist — every framework will be SKIPPED, ` +
    `not passed. Provide extracted framework fixtures and/or set ` +
    `WC_FRAMEWORK_FIXTURES to their parent directory.`
  );
}

describe.skipIf(!optIn)('E2E: framework dev-server boot matrix', () => {
  let activeProc: ContainerProcess | null = null;

  // Reset the globalThis singletons between framework boots. Each
  // framework constructs its own kernel + WorkerManager but the
  // realm-wide NetworkBridge, ProcessBridge, and IPC-channel registry
  // are shared across them. Without this teardown the first
  // framework's listen() leaves a port handler that EADDRINUSEs the
  // next framework, and stale `process` pointers on globalThis
  // misdirect later writes. Real users never run 7 dev servers in
  // one tab — but the cross-test bleed-through is real for our
  // matrix, and clearing the singletons is the same hygiene the
  // production WebContainer.boot() path uses (NetworkBridge.reset).
  beforeEach(() => {
    if (activeProc) {
      try { activeProc.kill(); } catch { /* already dead */ }
      activeProc = null;
    }
    const g = globalThis as Record<string, unknown>;
    const nb = g['__webcontainerNetworkBridge'] as { reset?: () => void } | undefined;
    nb?.reset?.();
    // Nuke every `__wc_*` and `__webcontainer*` key the runtime
    // sets on globalThis — the safe-deletion default is "if it
    // belongs to us, drop it" since the next runtime constructs
    // its own fresh copies. Without this, vite (which dynamic-
    // imports the user's vite.config.js through our __wc_importESM
    // bridge) sees a stale import cache from the prior framework's
    // run and resolves a wrong module shape ("config must export
    // or return an object").
    for (const key of Object.keys(g)) {
      if (key.startsWith('__wc_') || key.startsWith('__webcontainer')) {
        delete g[key];
      }
    }
  });

  afterAll(() => {
    if (activeProc) {
      try { activeProc.kill(); } catch { /* already dead */ }
    }
  });

  for (const fw of FRAMEWORKS) {
    const fxPath = join(FIXTURES_ROOT, fw.fixture);
    const markerOk = !fw.marker || existsSync(join(fxPath, fw.marker));
    const hasFixture = existsSync(fxPath) && markerOk;

    it.skipIf(!hasFixture || !!fw.skipReason)(fw.name + ' boots and reaches its ready banner', async () => {
      const kernel = await loadRealKernel(fw.name + '-project');
      const manager = new WorkerManager(kernel);
      const mounted = mountHostDir(kernel, fxPath, kernel.workdir);
      process.stderr.write(`[fw:${fw.name}] mounted ${mounted} files into ${kernel.workdir}\n`);

      activeProc = manager.spawn(fw.command, fw.args, kernel.workdir);
      try {
        const seen = await waitForBanner(activeProc, fw.banner, 120_000);
        const clean = seen.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
        process.stderr.write(`[fw:${fw.name}] banner (last 600):\n${clean.slice(-600)}\n`);
        expect(clean).toMatch(fw.banner);
      } finally {
        try { activeProc?.kill(); } catch { /* already dead */ }
        activeProc = null;
      }
    }, 150_000);

    // PG-3: banner is not enough. For Next.js specifically, also assert
    // the dev-server actually serves GET / with HTTP 200. The goal item
    // requires "200 OK on `GET /`", not just banner reach. Other
    // frameworks have their own browser-boot tests covering this; Next
    // doesn't have a browser-boot test of its own (browser env adds
    // its own gaps unrelated to fork+IPC), so we do the 200 check
    // here against the in-realm NetworkBridge instead.
    if (fw.name === 'next') {
      it.skipIf(!hasFixture || !!fw.skipReason)(`${fw.name} serves GET / with 200`, async () => {
        const kernel = await loadRealKernel(fw.name + '-project-200');
        const manager = new WorkerManager(kernel);
        mountHostDir(kernel, fxPath, kernel.workdir);
        activeProc = manager.spawn(fw.command, fw.args, kernel.workdir);
        try {
          await waitForBanner(activeProc, fw.banner, 120_000);
          // Pull the bridge from globalThis (set by worker/builtins/http.ts).
          // Poll up to 30 s after banner for an actual port registration —
          // some frameworks print the banner before the listener is up.
          const g = globalThis as { __webcontainerNetworkBridge?: { ports: () => number[]; dispatch: (req: unknown) => Promise<{ status: number }> } };
          let port = 0;
          for (let t = 0; t < 30_000; t += 250) {
            await new Promise((r) => setTimeout(r, 250));
            const ports = g.__webcontainerNetworkBridge?.ports?.() ?? [];
            if (ports.length > 0) { port = ports[0]; break; }
          }
          expect(port, `${fw.name} never registered a port with the bridge after banner`).toBeGreaterThan(0);
          const r = await g.__webcontainerNetworkBridge!.dispatch({
            id: 1, method: 'GET', url: '/', headers: { host: `localhost:${port}` }, port,
          }) as { status: number; body?: Uint8Array };
          const bodyText = r.body ? new TextDecoder().decode(r.body).slice(0, 1500) : '(no body)';
          // Embed the response body in the assertion message so the diagnostic
          // surfaces in vitest's failure output (console.error / stderr writes
          // get swallowed by some reporters).
          expect(r.status, `${fw.name} GET / returned ${r.status}, expected 200. Body:\n${bodyText}\nPort=${port} bridge=[${g.__webcontainerNetworkBridge?.ports?.().join(',')}]`).toBe(200);
        } finally {
          try { activeProc?.kill(); } catch { /* already dead */ }
          activeProc = null;
        }
      }, 180_000);
    }
  }
});

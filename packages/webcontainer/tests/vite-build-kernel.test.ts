/**
 * Production `npm run build` through the kernel — the untested frontier.
 *
 * Mounts a real Vite+React+TS app (demo/vite-react-ts-test.zip, whose
 * build script is `tsc -b && vite build`) into the kernel VFS and runs
 * `npm run build` through the WorkerManager, exactly as a developer
 * would. Asserts the build completes and emits dist/ output in the VFS.
 *
 * Heavy (mount + tsc + rollup bundle); opt-in via WC_RUN_BUILD=1 so it
 * does not slow the default suite. Skipped-visible otherwise.
 *
 * This probe found B2 (compound `npm run` scripts couldn't resolve
 * node_modules/.bin commands — fixed, see npm-run-compound-scripts.test.ts).
 * It now surfaces B3: this Node-side harness's `buildTree` follows
 * symlinks (statSync) and stores the `.bin/tsc` shim's TARGET content as
 * a plain file, so its relative `require('../lib/tsc.js')` resolves
 * against `.bin/` instead of `typescript/bin/`. That is a TEST-FIXTURE
 * artifact (flattened symlinks), not a platform bug; the browser-boot
 * path preserves symlinks. Resolving B3 (symlink-preserving mount or an
 * in-kernel `npm install`) is the next step to drive a full build.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, mkdtempSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const ZIP = join(__dirname, '../../../demo/vite-react-ts-test.zip');
const RUN = process.env.WC_RUN_BUILD === '1';
const enabled = RUN && existsSync(ZIP);

type TreeNode =
  | { file: { contents: string; encoding?: string } }
  | { directory: Record<string, TreeNode> };

function buildTree(hostDir: string): Record<string, TreeNode> {
  const out: Record<string, TreeNode> = {};
  for (const name of readdirSync(hostDir)) {
    const hostPath = join(hostDir, name);
    let s: ReturnType<typeof statSync>;
    try { s = statSync(hostPath); } catch { continue; }
    if (s.isDirectory()) {
      out[name] = { directory: buildTree(hostPath) };
    } else if (s.isFile()) {
      const bytes = readFileSync(hostPath);
      let text: string | null = null;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch { text = null; }
      out[name] = text !== null
        ? { file: { contents: text } }
        : { file: { contents: bytes.toString('base64'), encoding: 'base64' } };
    }
  }
  return out;
}

function mountHostDir(kernel: KernelWasm, hostDir: string, vfsDir: string): void {
  try { kernel.fs_mkdir(vfsDir, true); } catch { /* exists */ }
  const tree = buildTree(hostDir);
  try {
    (kernel as unknown as { mount: (j: string, m: string) => void }).mount(JSON.stringify(tree), vfsDir);
  } catch {
    for (const [name, node] of Object.entries(tree)) {
      const vfsPath = `${vfsDir}/${name}`;
      if ('directory' in node) mountHostDir(kernel, join(hostDir, name), vfsPath);
      else {
        try {
          const bytes = readFileSync(join(hostDir, name));
          (kernel as unknown as { fs_write_file: (p: string, b: Uint8Array) => void })
            .fs_write_file(vfsPath, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        } catch { /* drop */ }
      }
    }
  }
}

async function collect(proc: { output: ReadableStream<string> }, cap = 200_000): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  let n = 0;
  try {
    while (n < cap) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) { chunks.push(value); n += value.length; }
    }
  } catch { /* closed */ }
  try { reader.releaseLock(); } catch { /* released */ }
  return chunks.join('');
}

let kernel: KernelWasm;
let manager: WorkerManager;
let appDir = '';

beforeAll(async () => {
  if (!enabled) return;
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('project');
  manager = new WorkerManager(kernel);
  const dir = mkdtempSync(join(tmpdir(), 'wc-build-'));
  execSync(`unzip -q "${ZIP}" -d "${dir}"`, { stdio: 'inherit' });
  appDir = dir;
}, 120_000);

describe.skipIf(!enabled)('production `npm run build` through the kernel (Vite+React+TS)', () => {
  it('runs `npm run build` (tsc -b && vite build) and emits dist/', async () => {
    mountHostDir(kernel, appDir, kernel.workdir);
    expect(kernel.fs_exists(kernel.workdir + '/package.json')).toBe(true);
    expect(kernel.fs_exists(kernel.workdir + '/node_modules/vite')).toBe(true);

    const proc = manager.spawn('npm', ['run', 'build'], kernel.workdir);
    const out = await collect(proc);
    const code = await proc.exit;

    // Surface the tail so a break is diagnosable from the failure message.
    const tail = out.replace(/\r/g, '').split('\n').slice(-40).join('\n');
    const distIndex = kernel.fs_exists(kernel.workdir + '/dist/index.html');
    expect(code, `build exited ${code}; output tail:\n${tail}`).toBe(0);
    expect(distIndex, `dist/index.html not emitted; output tail:\n${tail}`).toBe(true);
  }, 300_000);
});

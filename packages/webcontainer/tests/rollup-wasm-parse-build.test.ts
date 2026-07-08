/**
 * B7 VALIDATION: with @rollup/wasm-node present, rollup's native binding is
 * routed to the wasm parser (real AST buffer), so a rollup PRODUCTION bundle
 * completes through the kernel — no "Unknown node type" from convertProgram.
 * Gated on an external version-matched rollup+wasm-node dir (WC_ROLLUP_PROBE_DIR).
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROBE = process.env.WC_ROLLUP_PROBE_DIR || '/tmp/claude-1000/-data4-ex-cc-webcontainer-oss/8d284178-0695-49e3-8a1e-d08ba5f2a42d/scratchpad/rollup-probe';
const enabled = existsSync(join(PROBE, 'node_modules/@rollup/wasm-node/dist/native.js'));

type TreeNode = { file: { contents: string; encoding?: string } } | { directory: Record<string, TreeNode> };
function buildTree(hostDir: string): Record<string, TreeNode> {
  const out: Record<string, TreeNode> = {};
  for (const name of readdirSync(hostDir)) {
    const hp = join(hostDir, name);
    let s: ReturnType<typeof statSync>; try { s = statSync(hp); } catch { continue; }
    if (s.isDirectory()) out[name] = { directory: buildTree(hp) };
    else if (s.isFile()) {
      const b = readFileSync(hp); let t: string | null = null;
      try { t = new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { t = null; }
      out[name] = t !== null ? { file: { contents: t } } : { file: { contents: b.toString('base64'), encoding: 'base64' } };
    }
  }
  return out;
}
async function collect(proc: { output: ReadableStream<string> }): Promise<string> {
  const r = proc.output.getReader(); const c: string[] = [];
  try { while (true) { const { done, value } = await r.read(); if (done) break; if (value) c.push(value); } } catch { /**/ }
  try { r.releaseLock(); } catch { /**/ } return c.join('');
}

let kernel: KernelWasm; let manager: WorkerManager;
beforeAll(async () => {
  if (!enabled) return;
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const mod = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (w: string) => KernelWasm; };
  await mod.default(compiled);
  kernel = new mod.Kernel('rollupw'); manager = new WorkerManager(kernel);
  const wd = kernel.workdir;
  (kernel as unknown as { mount: (j: string, m: string) => void }).mount(JSON.stringify(buildTree(join(PROBE, 'node_modules'))), wd + '/node_modules');
}, 120_000);

describe.skipIf(!enabled)('B7: rollup production bundle via @rollup/wasm-node parser', () => {
  it('rollup bundles a real module (convertProgram accepts the wasm AST buffer)', async () => {
    const wd = kernel.workdir;
    kernel.fs_write_file_str(`${wd}/entry.mjs`,
      "export class G { constructor(n){ this.n=n; } hi = () => `hi ${this.n}`; }\nconst g=new G('world'); export const msg=g.hi(); export const arr=[...[1,2,3]];\n");
    kernel.fs_write_file_str(`${wd}/build.mjs`,
      "import { rollup } from 'rollup';\nimport { writeFileSync } from 'fs';\nconst b = await rollup({ input: 'entry.mjs' });\nconst { output } = await b.generate({ format: 'es' });\nwriteFileSync('out.js', output[0].code);\nconsole.log('BUNDLED_LEN:' + output[0].code.length);\n");
    const proc = manager.spawn('node', ['build.mjs'], wd);
    const out = await collect(proc);
    const code = await proc.exit;
    expect(out, `no BUNDLED_LEN; output:\n${out.slice(-2500)}`).toMatch(/BUNDLED_LEN:\d+/);
    expect(out).not.toMatch(/Unknown node type/);
    expect(kernel.fs_exists(`${wd}/out.js`), 'rollup did not emit out.js').toBe(true);
    expect(code).toBe(0);
  }, 120_000);
});

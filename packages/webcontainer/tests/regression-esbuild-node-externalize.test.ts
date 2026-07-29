/**
 * Regression lock (P8c / B6): node-platform esbuild bundles must EXTERNALIZE
 * bare imports, never inline them.
 *
 * Vite bundles the user config into node_modules/.vite-temp/ and relies on
 * externalize-deps keeping node_modules packages out of that bundle. Our
 * wc-vfs plugin ran first and inlined them, so any plugin loading assets
 * relative to its __dirname resolved them against .vite-temp. Qwik's
 * optimizer was the boot-path casualty: '../bindings/qwik.wasm.cjs' ->
 * node_modules/bindings/ (nonexistent) — docs/repros/B6-qwik-boot.md.
 *
 * The lock drives the real esbuild-stub build() with a synthetic package
 * whose entry does a __dirname-relative read of a sibling asset, exactly the
 * qwik shape.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let kernel: KernelWasm; let manager: WorkerManager; let cwd: string;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wm = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (w: string) => KernelWasm; };
  await wm.default(compiled);
  kernel = new wm.Kernel('esbuild-externalize-lock');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 60_000);

async function drain(proc: { output: ReadableStream<string> }, ms: number): Promise<string> {
  let out = ''; const reader = proc.output.getReader();
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const race = await Promise.race([
      reader.read(),
      new Promise<{ t: true }>((r) => setTimeout(() => r({ t: true }), 5000)),
    ]) as { t?: true; done?: boolean; value?: string };
    if (race.t || race.done) break;
    if (race.value) out += race.value;
    if (out.includes('LOCK-END')) break;
  }
  try { reader.releaseLock(); } catch { /* */ }
  return out;
}

describe('esbuild node-platform bundles externalize bare imports (B6 class)', () => {
  it('a plugin package with __dirname-relative assets survives config bundling', async () => {
    // Synthetic package shaped like qwik's optimizer: the entry reads a
    // sibling asset relative to its own location.
    const pkg = `${cwd}/node_modules/wc-dirname-probe`;
    kernel.fs_mkdir(pkg + '/lib', true);
    kernel.fs_write_file_str(`${pkg}/package.json`,
      JSON.stringify({ name: 'wc-dirname-probe', version: '1.0.0', main: 'lib/index.js' }));
    kernel.fs_write_file_str(`${pkg}/lib/index.js`,
      "const fs = require('fs');\nconst path = require('path');\n" +
      "module.exports = { readAsset: () => fs.readFileSync(path.join(__dirname, '../asset.txt'), 'utf8') };\n");
    kernel.fs_write_file_str(`${pkg}/asset.txt`, 'ASSET-CONTENT-OK');
    // An entry file that imports the package — the vite-config shape.
    kernel.fs_write_file_str(`${cwd}/fake.config.js`,
      "const probe = require('wc-dirname-probe');\nmodule.exports = { read: () => probe.readAsset() };\n");

    const probe = [
      "(async () => {",
      "  const say = (m) => console.log('L: ' + m);",
      "  try {",
      "    const esbuild = require('esbuild');",
      "    const r = await esbuild.build({",
      "      entryPoints: [process.cwd() + '/fake.config.js'],",
      "      bundle: true, platform: 'node', write: false, format: 'cjs',",
      "    });",
      "    const code = r.outputFiles && r.outputFiles[0] ? (r.outputFiles[0].text || new TextDecoder().decode(r.outputFiles[0].contents)) : '';",
      "    say('bundled len=' + code.length);",
      "    say('inlined-probe-source=' + code.includes('ASSET') ? 'no' : 'no');",
      "    say('keeps-require=' + (code.indexOf(String.fromCharCode(39) + 'wc-dirname-probe' + String.fromCharCode(39)) >= 0));",
      "    const m = { exports: {} };",
      "    new Function('module', 'exports', 'require', '__dirname', code)(m, m.exports, require, process.cwd() + '/node_modules/.vite-temp');",
      "    say('EXEC ' + m.exports.read());",
      "  } catch (e) { say('ERR ' + String((e && e.message) || e)); }",
      "  console.log('LOCK-END');",
      "})();",
    ].join('\n');
    const proc = manager.spawn('node', ['-e', probe], cwd);
    const out = await drain(proc, 90_000);
    const lines = out.split('\n').filter((l) => l.startsWith('L: '));
    const summary = lines.join('\n');
    // The bundle must keep the bare require (externalized), and executing it
    // with a WRONG __dirname (.vite-temp — the exact B6 condition) must still
    // read the asset, because the package resolves from its real location.
    expect(summary, `probe output:\n${summary}\nraw tail: ${out.slice(-300)}`).toContain('keeps-require=true');
    expect(summary, `asset read failed under .vite-temp __dirname:\n${summary}`).toContain('EXEC ASSET-CONTENT-OK');
  }, 120_000);
});

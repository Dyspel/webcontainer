/**
 * node_modules/.bin/<name> re-targeting when the .bin entry is the
 * real binary (not a shim).
 *
 * Real-world failure mode this covers: a node_modules tree comes
 * from a pre-built snapshot — zip of a pnpm-installed tree, a
 * StackBlitz-style mount where symlinks are dereferenced, an npm
 * tarball that flattened the bin symlink. The .bin/<name> file
 * contains the binary's actual source rather than the wrapper
 * shim, so `node .bin/<name>` sees `__dirname == .bin/` and any
 * `require('./dist/foo')` blows up with "Cannot find module".
 *
 * The contract pinned here: WorkerManager re-targets the spawn to
 * the actual `node_modules/<pkg>/<bin_path>` listed in the
 * package's manifest, so __dirname is correct and the binary
 * runs as it would in a real Node environment.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

interface KernelModule {
  default: (m: { module_or_path: WebAssembly.Module }) => Promise<void>;
  Kernel: new (workdir: string) => KernelWasm;
}

let mod: KernelModule;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  mod = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as unknown as KernelModule;
  await mod.default({ module_or_path: compiled });
}, 30_000);

function setupProject(workdirName: string): { kernel: KernelWasm; manager: WorkerManager; cwd: string } {
  const kernel = new mod.Kernel(workdirName);
  const manager = new WorkerManager(kernel);
  const cwd = kernel.workdir;
  return { kernel, manager, cwd };
}

async function readAllOutput(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch { /* closed */ }
  reader.releaseLock();
  return chunks.join('');
}

describe('node node_modules/.bin/<name> resolves to package bin even when shim is dereferenced', () => {
  it('redirects to the real package file so __dirname resolves require() correctly', async () => {
    const { kernel, manager, cwd } = setupProject('bin-deref');

    // Lay out a synthetic "astro-like" package: a top-level binary
    // that does `require('./dist/cli/index.cjs')`, where ./dist/cli
    // lives next to the binary INSIDE the package — not next to
    // .bin/. This is the exact shape the Astro fixture had.
    kernel.fs_mkdir(`${cwd}/node_modules/astro-like/dist/cli`, true);
    kernel.fs_write_file_str(
      `${cwd}/node_modules/astro-like/package.json`,
      JSON.stringify({
        name: 'astro-like',
        version: '0.0.0',
        bin: { 'astro-like': 'astro-like.js' },
      })
    );
    // Real binary — non-trivial enough that the shim-detector
    // doesn't accidentally treat it as a wrapper.
    kernel.fs_write_file_str(
      `${cwd}/node_modules/astro-like/astro-like.js`,
      `#!/usr/bin/env node
'use strict';
const cli = require('./dist/cli/index.cjs');
cli.main();
`
    );
    kernel.fs_write_file_str(
      `${cwd}/node_modules/astro-like/dist/cli/index.cjs`,
      `module.exports.main = function () { process.stdout.write('REAL_CLI_OK'); };
`
    );

    // .bin/astro-like — a dereferenced copy of the real binary
    // (not a shim). Exactly the shape a zip-of-node_modules
    // produces.
    kernel.fs_mkdir(`${cwd}/node_modules/.bin`, true);
    kernel.fs_write_file_str(
      `${cwd}/node_modules/.bin/astro-like`,
      `#!/usr/bin/env node
'use strict';
const cli = require('./dist/cli/index.cjs');
cli.main();
`
    );

    const proc = manager.spawn('node', [`${cwd}/node_modules/.bin/astro-like`], cwd);
    const out = await readAllOutput(proc);
    const exit = await proc.exit;
    expect(exit, `expected clean exit, got ${exit} stdout=${out.slice(0, 400)}`).toBe(0);
    expect(out).toContain('REAL_CLI_OK');
  }, 30_000);

  it('leaves real npm wrapper shims alone (no spurious redirect)', async () => {
    const { kernel, manager, cwd } = setupProject('bin-shim');

    // Same package layout, but .bin/<name> is the proper tiny
    // wrapper — npm's stock format. Detector should leave it
    // alone; running through node executes the require() inside
    // the shim, which resolves the real binary.
    kernel.fs_mkdir(`${cwd}/node_modules/wrap-pkg`, true);
    kernel.fs_write_file_str(
      `${cwd}/node_modules/wrap-pkg/package.json`,
      JSON.stringify({ name: 'wrap-pkg', version: '0.0.0', bin: { 'wrap-pkg': 'main.js' } })
    );
    kernel.fs_write_file_str(
      `${cwd}/node_modules/wrap-pkg/main.js`,
      `process.stdout.write('SHIM_RAN');\n`
    );
    kernel.fs_mkdir(`${cwd}/node_modules/.bin`, true);
    kernel.fs_write_file_str(
      `${cwd}/node_modules/.bin/wrap-pkg`,
      `#!/usr/bin/env node\nrequire('../wrap-pkg/main.js')\n`
    );

    const proc = manager.spawn('node', [`${cwd}/node_modules/.bin/wrap-pkg`], cwd);
    const out = await readAllOutput(proc);
    const exit = await proc.exit;
    expect(exit, `stdout=${out.slice(0, 400)}`).toBe(0);
    expect(out).toContain('SHIM_RAN');
  }, 30_000);

  it('handles scoped @scope/pkg bin entries', async () => {
    const { kernel, manager, cwd } = setupProject('bin-scoped');

    kernel.fs_mkdir(`${cwd}/node_modules/@acme/cli/inner`, true);
    kernel.fs_write_file_str(
      `${cwd}/node_modules/@acme/cli/package.json`,
      JSON.stringify({
        name: '@acme/cli',
        version: '1.0.0',
        bin: { acme: 'inner/entry.js' },
      })
    );
    kernel.fs_write_file_str(
      `${cwd}/node_modules/@acme/cli/inner/entry.js`,
      `'use strict';
const helper = require('./helper');
process.stdout.write(helper());
`
    );
    kernel.fs_write_file_str(
      `${cwd}/node_modules/@acme/cli/inner/helper.js`,
      `module.exports = function () { return 'SCOPED_OK'; };\n`
    );
    kernel.fs_mkdir(`${cwd}/node_modules/.bin`, true);
    // Dereferenced copy.
    kernel.fs_write_file_str(
      `${cwd}/node_modules/.bin/acme`,
      `'use strict';
const helper = require('./helper');
process.stdout.write(helper());
`
    );

    const proc = manager.spawn('node', [`${cwd}/node_modules/.bin/acme`], cwd);
    const out = await readAllOutput(proc);
    const exit = await proc.exit;
    expect(exit, `stdout=${out.slice(0, 400)}`).toBe(0);
    expect(out).toContain('SCOPED_OK');
  }, 30_000);
});

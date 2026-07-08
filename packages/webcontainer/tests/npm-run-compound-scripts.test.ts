/**
 * Regression lock: compound `npm run` scripts (&&, ||, ;) must resolve
 * node_modules/.bin commands, not just single-command scripts.
 *
 * BUG (fixed): `npm run build` whose script is `tsc -b && vite build`
 * died with `tsc: command not found`. runScript handed the whole
 * compound string to the Rust shell, which cannot resolve JS .bin
 * shims; only single-command scripts got the `.bin -> node <bin>`
 * translation. Every framework's production build uses a compound
 * script, so this broke `npm run build` platform-wide.
 *
 * Fix: worker-manager.runScript detects a plain &&/||/; sequence of
 * simple commands and runs each part through the same per-command
 * dispatch (so .bin shims resolve), with POSIX short-circuit semantics.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('compound');
  manager = new WorkerManager(kernel);
}, 30_000);

async function collect(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) { const { done, value } = await reader.read(); if (done) break; if (value) chunks.push(value); }
  } catch { /* closed */ }
  try { reader.releaseLock(); } catch { /* released */ }
  return chunks.join('');
}

function writeProject(scripts: Record<string, string>): void {
  const wd = kernel.workdir;
  kernel.fs_mkdir(`${wd}/node_modules/.bin`, true);
  // A real node_modules/.bin JS shim (no symlink), like npm/pnpm emit.
  kernel.fs_write_file_str(
    `${wd}/node_modules/.bin/greet`,
    "#!/usr/bin/env node\nconsole.log('GREETING_OK');\n",
  );
  kernel.fs_write_file_str(
    `${wd}/package.json`,
    JSON.stringify({ name: 'compound-fixture', scripts }, null, 2),
  );
}

function sentinel(name: string): string { return `${kernel.workdir}/${name}`; }

describe('compound npm run scripts resolve .bin commands', () => {
  it('resolves a node_modules/.bin command in a `&&` script (was: command not found)', async () => {
    // `greet` prints GREETING_OK from execution only — it is NOT in the
    // script text, so seeing it proves the .bin shim resolved and ran.
    writeProject({ build: `greet && node -e "require('fs').writeFileSync('${sentinel('ranA2')}','1')"` });
    const proc = manager.spawn('npm', ['run', 'build'], kernel.workdir);
    const out = await collect(proc);
    const code = await proc.exit;
    expect(out, `output was:\n${out}`).toContain('GREETING_OK');
    expect(kernel.fs_exists(sentinel('ranA2'))).toBe(true); // chained cmd ran
    expect(code).toBe(0);
  });

  it('`&&` short-circuits: a failing first command skips the second', async () => {
    // Detect execution via a sentinel FILE, not stdout — npm echoes the
    // whole script line (markers included) before running it.
    writeProject({
      build: `node -e "process.exit(3)" && node -e "require('fs').writeFileSync('${sentinel('ranB')}','1')"`,
    });
    const proc = manager.spawn('npm', ['run', 'build'], kernel.workdir);
    await collect(proc);
    const code = await proc.exit;
    expect(kernel.fs_exists(sentinel('ranB'))).toBe(false); // second cmd skipped
    expect(code).toBe(3);
  });

  it('`||` runs the fallback only when the first command fails', async () => {
    writeProject({
      build: `node -e "process.exit(1)" || node -e "require('fs').writeFileSync('${sentinel('ranC')}','1')"`,
    });
    const proc = manager.spawn('npm', ['run', 'build'], kernel.workdir);
    await collect(proc);
    const code = await proc.exit;
    expect(kernel.fs_exists(sentinel('ranC'))).toBe(true); // fallback ran
    expect(code).toBe(0);
  });
});

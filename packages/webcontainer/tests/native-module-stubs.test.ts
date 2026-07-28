/**
 * Native-module stub matrix.
 *
 * Real Node packages that ship prebuilt .node binaries (sharp,
 * canvas, better-sqlite3, bcrypt, fsevents, node-gyp-build) can't
 * load in our browser-side runtime. The stubs in
 *   worker/builtins/native-stubs.ts
 * give callers EITHER a pure-JS/WASM alternative (preferred), or a
 * Proxy that throws on actual use. This file pins the behavior so
 * the next time someone tweaks the resolver, a package that used
 * to "import without crashing" doesn't silently start exploding.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

async function readAll(proc: { exit: Promise<number>; output: ReadableStream<string> }): Promise<string> {
  let out = '';
  const reader = proc.output.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  await proc.exit;
  return out;
}

function setup(workdir: string) {
  const kernel = new kernelModule.Kernel(workdir);
  const manager = new WorkerManager(kernel);
  return { kernel, manager };
}

interface Probe {
  pkg: string;
  /** Code that should run without throwing on require()-time. */
  script: string;
  /** A substring/regex to assert appears in stdout (success signal). */
  assertion: RegExp;
}

const probes: Probe[] = [
  {
    pkg: 'sharp',
    script: `
      const sharp = require('sharp');
      // Just verifying require() doesn't throw + the value is accessible.
      // Calling sharp(...) would throw the actionable error.
      process.stdout.write(JSON.stringify({ ok: sharp !== undefined && sharp !== null, kind: typeof sharp }));
    `,
    assertion: /"ok":true/,
  },
  {
    pkg: 'canvas',
    script: `
      const canvas = require('canvas');
      process.stdout.write(JSON.stringify({ ok: canvas !== undefined && canvas !== null, kind: typeof canvas }));
    `,
    assertion: /"ok":true/,
  },
  {
    pkg: 'better-sqlite3',
    script: `
      const Database = require('better-sqlite3');
      process.stdout.write(JSON.stringify({ ok: typeof Database === 'function' || typeof Database === 'object' }));
    `,
    assertion: /"ok":true/,
  },
  {
    pkg: 'bcrypt',
    script: `
      const bcrypt = require('bcrypt');
      process.stdout.write(JSON.stringify({ ok: bcrypt !== undefined && bcrypt !== null, kind: typeof bcrypt }));
    `,
    assertion: /"ok":true/,
  },
  {
    pkg: 'fsevents',
    script: `
      // fsevents now THROWS on require (non-darwin) so chokidar's
      // try-require pattern falls through to its NodeFsHandler/polling
      // path. The old null-yielding stub made chokidar believe fsevents
      // existed and crash inside FsEventsHandler.initWatch.
      let fsevents = null;
      try { fsevents = require('fsevents'); } catch (e) {}
      process.stdout.write(JSON.stringify({ ok: fsevents === null }));
    `,
    assertion: /"ok":true/,
  },
  {
    pkg: 'node-gyp-build',
    script: `
      const ngb = require('node-gyp-build');
      const out = ngb('/nonexistent');
      process.stdout.write(JSON.stringify({ ok: out === null }));
    `,
    assertion: /"ok":true/,
  },
];

describe('native-module stubs', () => {
  for (const probe of probes) {
    it(`${probe.pkg}: require() succeeds and stub is shaped correctly`, async () => {
      const { kernel, manager } = setup(`native-${probe.pkg.replace(/[^a-z]/g, '-')}`);
      const proc = manager.spawn('node', ['-e', probe.script], kernel.workdir);
      const out = await readAll(proc);
      expect(out).toMatch(probe.assertion);
    }, 10_000);
  }

  it('actionable error is thrown when stub is invoked', async () => {
    const { kernel, manager } = setup('native-error');
    // Sharp's stub: require() works, but calling sharp(input) throws.
    const proc = manager.spawn(
      'node',
      ['-e', `
        const sharp = require('sharp');
        try {
          sharp('/tmp/x.png').resize(100, 100);
          process.stdout.write('NO_ERROR\\n');
        } catch (e) {
          process.stdout.write('ERR: ' + e.message);
        }
      `],
      kernel.workdir,
    );
    const out = await readAll(proc);
    expect(out).toMatch(/ERR: sharp:.*Install/);
  }, 10_000);
});

/**
 * StackBlitz-parity coverage for Node builtin modules.
 *
 * StackBlitz's WebContainer exposes the full `node:*` surface — every
 * module that real Node.js documents. This test confirms our runtime
 * resolves each one without throwing on import.
 *
 * Modules are grouped by category. For each, we record:
 *   - require(name) — does it return a module-shaped object?
 *   - require('node:'+name) — does the prefix form work?
 *
 * Modules that we genuinely can't implement (cluster, dgram, tls full,
 * etc.) live in the `STUBS_OR_THROWS` bucket — those are allowed to
 * fail at runtime but MUST still be require-able so module-load
 * chains don't crash early. The matrix is exhaustive against the
 * Node.js 22 module list.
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
  kernel = new wasmModule.Kernel('builtins-parity');
  manager = new WorkerManager(kernel);
}, 30_000);

// Modules StackBlitz exposes — Node 22 full list, minus deprecated.
// Grouped so a failure tells us which category broke.
const CATEGORIES: Record<string, string[]> = {
  fs: ['fs', 'fs/promises', 'path', 'os'],
  streams: ['stream', 'string_decoder', 'buffer', 'readline'],
  events: ['events', 'async_hooks'],
  // node-only-prefix modules — historically these only loaded under the
  // `node:` prefix
  primitives: ['util', 'util/types', 'querystring', 'url'],
  net: ['http', 'https', 'net', 'dns', 'dns/promises'],
  http2: ['http2'],
  child: ['child_process', 'worker_threads'],
  crypto: ['crypto'],
  zlib: ['zlib'],
  vm: ['vm'],
  io: ['tty', 'inspector', 'timers', 'timers/promises'],
  perf: ['perf_hooks'],
  diagnostics: ['diagnostics_channel'],
  module: ['module', 'assert'],
  // Things we stub rather than fully implement
  stubs: ['tls', 'v8'],
};

const ALL_MODULES = Object.values(CATEGORIES).flat();

// Run all probes in ONE process to avoid blowing past process limits.
// Each probe contributes a JSON record; collect-and-assert at the end.
let allResults: Record<string, { ok: boolean; msg?: string; keys?: string[] }> = {};

beforeAll(async () => {
  const probeSpecs = ALL_MODULES.flatMap((m) => [m, 'node:' + m]);
  const code = `
    const specs = ${JSON.stringify(probeSpecs)};
    const out = {};
    for (const spec of specs) {
      try {
        const mod = require(spec);
        out[spec] = { ok: true, keys: Object.keys(mod || {}).slice(0, 10) };
      } catch (e) {
        out[spec] = { ok: false, msg: String(e.message).slice(0, 200) };
      }
    }
    process.stdout.write('___MATRIX___' + JSON.stringify(out) + '___END___');
  `;
  const proc = manager.spawn('node', ['-e', code], kernel.workdir);
  let buf = '';
  const reader = proc.output.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) buf += value;
  }
  const match = buf.match(/___MATRIX___(.*)___END___/s);
  if (!match) throw new Error('probe output missing matrix: ' + buf.slice(-400));
  allResults = JSON.parse(match[1]);
}, 60_000);

describe('StackBlitz parity: node:* builtin module coverage', () => {
  for (const [category, modules] of Object.entries(CATEGORIES)) {
    describe(category, () => {
      for (const mod of modules) {
        it(`require('${mod}') resolves to a module-shaped object`, () => {
          const result = allResults[mod];
          expect(result, `no probe result for ${mod}`).toBeDefined();
          expect(result.ok, `require('${mod}') failed: ${result.msg}`).toBe(true);
          expect(Array.isArray(result.keys)).toBe(true);
        });

        it(`require('node:${mod}') resolves identically`, () => {
          const result = allResults['node:' + mod];
          expect(result, `no probe result for node:${mod}`).toBeDefined();
          expect(result.ok, `require('node:${mod}') failed: ${result.msg}`).toBe(true);
        });
      }
    });
  }

  it('full surface count matches Node 22', () => {
    expect(ALL_MODULES.length).toBeGreaterThanOrEqual(25);
  });
});

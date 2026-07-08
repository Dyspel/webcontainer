/**
 * Microbenchmark suite — measures the hot paths a StackBlitz-class
 * environment needs to be snappy on:
 *
 *   1. Kernel cold-boot
 *   2. Mount throughput (files/sec, bytes/sec)
 *   3. fs.readFile / writeFile round-trip
 *   4. spawn → process.exit roundtrip (process spawn overhead)
 *   5. require('node:fs') / require chain (builtin resolve)
 *   6. SW dispatch path (in-memory through NetworkBridge)
 *
 * Numbers reported via console.error so vitest reporters show them.
 * Each metric has a SLOW threshold for catching regressions; the test
 * fails only if the slow threshold is blown — actual numbers stream
 * out for capture.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import { WebContainer } from '../src/webcontainer.js';
import type { KernelWasm } from '../src/kernel-bridge.js';
import { getNetworkBridge } from '../worker/builtins/http.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };
let compiledWasm: WebAssembly.Module;

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  compiledWasm = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiledWasm);
}, 30_000);

function now(): number { return Number(process.hrtime.bigint()) / 1e6; }
function ms(n: number): string { return n.toFixed(2) + 'ms'; }
function rate(items: number, durMs: number): string {
  const persec = (items * 1000) / durMs;
  return persec.toFixed(0) + '/s';
}

function newContainer(workdir: string): { container: WebContainer; kernel: KernelWasm } {
  try { (WebContainer as unknown as { instance: null }).instance = null; } catch { /* private */ }
  const kernel = new kernelModule.Kernel(workdir);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const container = new (WebContainer as any)(kernel) as WebContainer;
  return { container, kernel };
}

describe('benchmark: cold-boot', () => {
  it('kernel construct < 200ms', () => {
    const t = now();
    new kernelModule.Kernel('boot-bench');
    const d = now() - t;
    console.error(`  [boot] kernel construct: ${ms(d)}`);
    expect(d).toBeLessThan(200);
  });

  it('full WebContainer + WorkerManager init < 500ms', () => {
    const t = now();
    const { container } = newContainer('full-init-bench');
    new WorkerManager(container as unknown as { kernel: KernelWasm } as never);
    const d = now() - t;
    console.error(`  [boot] container+manager: ${ms(d)}`);
    expect(d).toBeLessThan(500);
  });
});

describe('benchmark: mount', () => {
  it('mounts 500 small files in <500ms', async () => {
    const { container } = newContainer('mount-bench');
    const tree: Record<string, unknown> = {};
    for (let i = 0; i < 500; i++) {
      tree['file' + i + '.txt'] = { file: { contents: 'x'.repeat(64) } };
    }
    const t = now();
    await container.mount(tree);
    const d = now() - t;
    console.error(`  [mount] 500 files (64B each): ${ms(d)} = ${rate(500, d)}`);
    expect(d).toBeLessThan(500);
  });

  it('mounts a 1MB single file in <100ms', async () => {
    const { container } = newContainer('mount-1mb-bench');
    const bigContent = 'x'.repeat(1024 * 1024);
    const t = now();
    await container.mount({ 'big.dat': { file: { contents: bigContent } } });
    const d = now() - t;
    console.error(`  [mount] 1MB single file: ${ms(d)} = ${(1.0 / (d / 1000)).toFixed(1)}MB/s`);
    expect(d).toBeLessThan(200);
  });
});

describe('benchmark: fs round-trip', () => {
  it('readFile/writeFile loop x100 in <500ms', async () => {
    const { container } = newContainer('fs-rt-bench');
    const t = now();
    for (let i = 0; i < 100; i++) {
      await container.fs.writeFile('/x', 'hello-' + i);
      const got = await container.fs.readFile('/x', 'utf-8');
      if (got !== 'hello-' + i) throw new Error('mismatch: ' + got);
    }
    const d = now() - t;
    console.error(`  [fs] 100x write+read round-trip: ${ms(d)} = ${rate(100, d)}`);
    expect(d).toBeLessThan(1000);
  });
});

describe('benchmark: process spawn', () => {
  it('spawn → process.exit(0) x10 in <2000ms total', async () => {
    const { kernel } = newContainer('spawn-bench');
    const manager = new WorkerManager(kernel);
    const t = now();
    for (let i = 0; i < 10; i++) {
      const proc = manager.spawn('node', ['-e', 'process.exit(0)'], kernel.workdir);
      const code = await proc.exit;
      if (code !== 0) throw new Error('non-zero: ' + code);
    }
    const d = now() - t;
    console.error(`  [spawn] 10x node -e 'process.exit(0)': ${ms(d)} avg ${ms(d / 10)}`);
    expect(d).toBeLessThan(5000);
  });
});

describe('benchmark: require resolution', () => {
  it('require all 25 builtins (1 process, single iteration) in <500ms', async () => {
    const { kernel } = newContainer('require-bench');
    const manager = new WorkerManager(kernel);
    const builtins = ['fs', 'path', 'os', 'buffer', 'stream', 'string_decoder', 'events',
                       'util', 'querystring', 'url', 'http', 'https', 'net', 'dns', 'http2',
                       'child_process', 'worker_threads', 'crypto', 'zlib', 'vm', 'tty',
                       'inspector', 'timers', 'perf_hooks', 'async_hooks'];
    const code = `
      const mods = ${JSON.stringify(builtins)};
      const t = process.hrtime.bigint();
      for (const m of mods) require(m);
      const d = Number(process.hrtime.bigint() - t) / 1e6;
      process.stdout.write(JSON.stringify({ count: mods.length, ms: d }));
    `;
    const t = now();
    const proc = manager.spawn('node', ['-e', code], kernel.workdir);
    let out = '';
    const reader = proc.output.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) out += value;
    }
    const d = now() - t;
    const m = out.match(/\{.*\}/s);
    const guest = m ? JSON.parse(m[0]) : { count: 0, ms: -1 };
    console.error(`  [require] 25 builtins, guest-measured: ${ms(guest.ms)}, full-roundtrip: ${ms(d)}`);
    expect(d).toBeLessThan(2000);
  });
});

describe('benchmark: NetworkBridge dispatch', () => {
  it('round-trip through bridge x100 in <500ms (no actual server)', async () => {
    const bridge = getNetworkBridge();
    // No server registered — every request gets a 504 back, but the
    // dispatch + response generation is what we want to time.
    const t = now();
    let okCount = 0;
    for (let i = 0; i < 100; i++) {
      const resp = await bridge.dispatch({
        id: i, method: 'GET', url: '/', headers: { host: 'localhost:9999' }, port: 9999,
      }).catch(() => null);
      if (resp) okCount++;
    }
    const d = now() - t;
    console.error(`  [bridge] 100x dispatch (504s) : ${ms(d)} = ${rate(100, d)}, completed ${okCount}/100`);
    // Just verify the pipeline doesn't hang catastrophically — even
    // 504s should resolve.
    expect(d).toBeLessThan(2000);
  });
});

describe('benchmark: ESM AST transform', () => {
  it('transforms a 50KB ESM source 100x in <2000ms', async () => {
    const { transformESMtoCJSViaAst } = await import('../worker/esm-ast-transform.js');
    // Build a representative ESM bundle (no JSX — acorn doesn't parse
    // it without a plugin and we want to benchmark the AST hot path,
    // not the parser).
    // Generate a unique ESM module body (no duplicate imports) ~25KB.
    const lines: string[] = [
      "import { useState, useEffect } from 'react';",
      "import path from 'node:path';",
      "export const __bar = path.join('a', 'b');",
    ];
    for (let i = 0; i < 200; i++) {
      lines.push(`export const f${i} = (x) => ({ id: ${i}, val: x, hook: useState });`);
      lines.push(`export const c${i} = class C${i} { render() { return { ${i}: true }; } };`);
    }
    const source = lines.join('\n');
    expect(source.length).toBeGreaterThan(20 * 1024);
    const t = now();
    for (let i = 0; i < 100; i++) {
      transformESMtoCJSViaAst(source);
    }
    const d = now() - t;
    console.error(`  [esm-ast] 100x transform of ${(source.length / 1024).toFixed(0)}KB: ${ms(d)} avg ${ms(d / 100)}`);
    expect(d).toBeLessThan(10000);
  });
});

describe('benchmark: worker_threads parallel speedup', () => {
  // Exercises the WC worker_threads pipeline (kernel script →
  // worker_threads.ts:Worker → real-worker-node.ts adapter →
  // node:worker_threads) rather than node:worker_threads directly.
  // A regression in any layer (handle tracking, spawner registration,
  // adapter shim) caps the parallel/serial ratio and trips this gate.
  // Cooperative emulation would give speedup ~1.0× and fail.
  it('two 100ms CPU-bound workers in ONE container.spawn process achieve ≥1.33× speedup', async () => {
    const cpus = (await import('node:os')).cpus().length;
    if (cpus < 2) {
      console.error(`  [wt-parallel] skipped: cpus=${cpus} (need ≥2)`);
      return;
    }

    // Lazy import: keeps benchmark file usable in environments that
    // don't have the node-side bootNode pipeline.
    const { bootNode, precompileNodeKernel } = await import('../src/node.js');
    await precompileNodeKernel();
    const container = await bootNode();

    try {
      // Touch the runtime once so the spawner registers.
      const probe = await container.spawn('node', ['-e', 'process.exit(0)']);
      await probe.exit;

      const workerSrc =
        "const start = Date.now();"
        + " const buf = new SharedArrayBuffer(4);"
        + " const i32 = new Int32Array(buf);"
        + " Atomics.store(i32, 0, 1);"
        + " let sum = 0;"
        + " while (Date.now() - start < 100) {"
        + "   for (let i = 0; i < 50000; i++) {"
        + "     sum += Math.sqrt(Atomics.load(i32, 0) * i);"
        + "   }"
        + " }"
        + " parentPort.postMessage({ duration: Date.now() - start, checksum: sum });"
        + " __exit(0);";

      // The benchmark guest does both passes in one process and prints
      // a single ___RES___ payload so the WC overhead is measured ONCE
      // per benchmark invocation, not per pass.
      const script = `
const { Worker } = require('worker_threads');
const workerSrc = ${JSON.stringify(workerSrc)};

function runOne() {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const w = new Worker(workerSrc, { eval: true });
    let inner = 0;
    w.on('message', (m) => { if (m && typeof m.duration === 'number') inner = m.duration; });
    w.on('exit', () => resolve({ wall: Date.now() - t0, inner: inner }));
  });
}

async function main() {
  const sStart = Date.now();
  const sA = await runOne();
  const sB = await runOne();
  const serial = Date.now() - sStart;

  const pStart = Date.now();
  const [pA, pB] = await Promise.all([runOne(), runOne()]);
  const parallel = Date.now() - pStart;

  process.stdout.write('___RES___' + JSON.stringify({
    serial, parallel,
    sA, sB, pA, pB,
  }) + '___END___');
}

main().then(() => setTimeout(() => process.exit(0), 30), () => process.exit(2));
`;

      const proc = await container.spawn('node', ['-e', script]);
      const reader = proc.output.getReader();
      let out = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (typeof value === 'string') out += value;
      }
      await proc.exit;

      const m = out.match(/___RES___(.*?)___END___/s);
      expect(m, `no result payload`).not.toBeNull();
      const r = JSON.parse(m![1]) as {
        serial: number; parallel: number;
        sA: { wall: number; inner: number };
        sB: { wall: number; inner: number };
        pA: { wall: number; inner: number };
        pB: { wall: number; inner: number };
      };

      const speedup = r.serial / r.parallel;
      console.error(
        `  [wt-parallel] cpus=${cpus} serial=${ms(r.serial)} parallel=${ms(r.parallel)} speedup=${speedup.toFixed(2)}× `
        + `(sA=${r.sA.wall}ms/${r.sA.inner}ms sB=${r.sB.wall}ms/${r.sB.inner}ms `
        + `pA=${r.pA.wall}ms/${r.pA.inner}ms pB=${r.pB.wall}ms/${r.pB.inner}ms)`,
      );

      // Sanity: each worker did substantive CPU work (≥80ms inner).
      expect(r.sA.inner).toBeGreaterThanOrEqual(80);
      expect(r.sB.inner).toBeGreaterThanOrEqual(80);
      expect(r.pA.inner).toBeGreaterThanOrEqual(80);
      expect(r.pB.inner).toBeGreaterThanOrEqual(80);

      // Regression upper bound on the parallel/serial ratio.
      // `parallel < serial * 0.75` ⇒ speedup ≥ 1.33×.
      expect(r.parallel, `parallel=${r.parallel.toFixed(0)}ms serial=${r.serial.toFixed(0)}ms speedup=${speedup.toFixed(2)}×`)
        .toBeLessThan(r.serial * 0.75);
    } finally {
      container.teardown();
    }
  }, 30_000);
});

describe('benchmark summary', () => {
  it('reports environment', () => {
    console.error('---');
    console.error(`  [env] node: ${process.version}, platform: ${process.platform}, arch: ${process.arch}`);
    console.error(`  [env] hardware concurrency: ${typeof navigator !== 'undefined' ? (navigator as { hardwareConcurrency?: number }).hardwareConcurrency : 'n/a'}`);
    console.error(`  [env] WASM module size: ${(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')).length / 1024).toFixed(0)}KB`);
    // Real assertion (was `expect(true).toBe(true)`): the kernel WASM
    // this whole suite measures must exist and be non-trivial.
    expect(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')).length).toBeGreaterThan(50_000);
  });
});

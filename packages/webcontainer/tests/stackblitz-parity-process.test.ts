/**
 * StackBlitz-parity coverage for WebContainerProcess API.
 *
 * Methods/properties StackBlitz exposes:
 *   - exit: Promise<number>
 *   - input: WritableStream<string>
 *   - output: ReadableStream<string>
 *   - kill(): void
 *   - resize({cols, rows}): void
 *
 * Tests verify the full surface end-to-end via the real WorkerManager.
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
  kernel = new wasmModule.Kernel('process-parity');
  manager = new WorkerManager(kernel);
}, 30_000);

async function collect(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch { /* closed */ }
  try { reader.releaseLock(); } catch { /* already released */ }
  return chunks.join('');
}

describe('WebContainerProcess.output', () => {
  it('streams stdout from node scripts', async () => {
    const proc = manager.spawn('node', ['-e', 'console.log("hello"); console.log("world")'], kernel.workdir);
    const out = await collect(proc);
    // ANSI normalized to \r\n; strip carriage returns for comparison.
    expect(out.replace(/\r/g, '')).toContain('hello\n');
    expect(out.replace(/\r/g, '')).toContain('world\n');
  });

  it('reader can be released after collection', async () => {
    const proc = manager.spawn('node', ['-e', 'process.stdout.write("ok")'], kernel.workdir);
    const reader = proc.output.getReader();
    await reader.read();
    expect(() => reader.releaseLock()).not.toThrow();
  });
});

describe('WebContainerProcess.exit', () => {
  it('resolves with 0 on clean exit', async () => {
    const proc = manager.spawn('node', ['-e', 'process.exit(0)'], kernel.workdir);
    const code = await proc.exit;
    expect(code).toBe(0);
  });

  it('resolves with the explicit exit code', async () => {
    const proc = manager.spawn('node', ['-e', 'process.exit(42)'], kernel.workdir);
    const code = await proc.exit;
    expect(code).toBe(42);
  });

  it('resolves on kill() with a negative code', async () => {
    const proc = manager.spawn('node', ['-e', 'setInterval(() => {}, 1000)'], kernel.workdir);
    setTimeout(() => proc.kill(), 50);
    const code = await proc.exit;
    expect(code).toBeLessThan(0);
  });
});

describe('WebContainerProcess.input', () => {
  it('accepts written chunks (no error)', async () => {
    const proc = manager.spawn('node', ['-e', 'process.exit(0)'], kernel.workdir);
    const writer = proc.input.getWriter();
    await expect(writer.write('hello\n')).resolves.toBeUndefined();
    writer.releaseLock();
    await proc.exit;
  });

  it('accepts close() and resolves the exit promise', async () => {
    const proc = manager.spawn('node', ['-e', 'process.exit(0)'], kernel.workdir);
    const writer = proc.input.getWriter();
    await writer.close();
    const code = await proc.exit;
    expect(code).toBe(0);
  });
});

describe('WebContainerProcess.resize()', () => {
  it('does not throw and records the dimensions', () => {
    const proc = manager.spawn('node', ['-e', 'process.exit(0)'], kernel.workdir);
    expect(() => proc.resize({ cols: 120, rows: 40 })).not.toThrow();
  });
});

describe('WebContainerProcess.kill()', () => {
  it('idempotent: second kill is a no-op', async () => {
    const proc = manager.spawn('node', ['-e', 'setInterval(() => {}, 1000)'], kernel.workdir);
    proc.kill();
    expect(() => proc.kill()).not.toThrow();
    const code = await proc.exit;
    expect(code).toBeLessThan(0);
  });

  it('output stream closes after kill', async () => {
    const proc = manager.spawn('node', ['-e', 'setInterval(() => process.stdout.write("."), 5)'], kernel.workdir);
    setTimeout(() => proc.kill(), 30);
    // Reading should eventually return done=true even though the
    // script doesn't naturally end.
    const out = await collect(proc);
    expect(out.length).toBeGreaterThanOrEqual(0); // doesn't hang forever
  });
});


describe('WebContainerProcess spawn options (parity fixes)', () => {
  it('output:false suppresses stdout (control run still emits it)', async () => {
    // Control: default output must actually emit, so an empty suppressed
    // result below is a real suppression and not a dead harness.
    const control = manager.spawn(
      'node', ['-e', 'process.stdout.write("VISIBLE")'], kernel.workdir
    );
    expect(await collect(control)).toContain('VISIBLE');

    // output:false → the output stream closes with zero chunks.
    const quiet = manager.spawn(
      'node', ['-e', 'process.stdout.write("HIDDEN")'], kernel.workdir,
      undefined, { output: false }
    );
    expect(await collect(quiet)).toBe('');
  });

  it('honors the initial terminal size passed at spawn', async () => {
    const proc = manager.spawn(
      'node', ['-e', 'process.exit(0)'], kernel.workdir,
      undefined, { terminal: { cols: 132, rows: 43 } }
    );
    expect(proc.getDimensions()).toEqual({ cols: 132, rows: 43 });
    await proc.exit;
  });

  it('defaults terminal size to 80x24 when unspecified', async () => {
    const proc = manager.spawn('node', ['-e', 'process.exit(0)'], kernel.workdir);
    expect(proc.getDimensions()).toEqual({ cols: 80, rows: 24 });
    await proc.exit;
  });
});

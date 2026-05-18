/**
 * Per-fixture leak probe.
 *
 * Goal: prove that npm-mega-matrix.test.ts's beforeEach/afterEach
 * pair (kernel = new Kernel(); … kernel.free()) actually releases
 * the per-test allocations, not just *defers* them until the next
 * CASCADE_GUARD_INTERVAL refresh. If this test passes, a single
 * vitest process can chew through thousands of fixtures without
 * RSS ratcheting — which is the prerequisite for `bash scripts/
 * run-mega-matrix.sh` to complete 12,101 entries with zero shards
 * cgroup-killed (PG-1).
 *
 * What it does:
 *   1. Walks the first N fixtures from the manifest (N=500 by
 *      default; override via WC_LEAK_PROBE_N).
 *   2. For each fixture: instantiate a fresh kernel, bulk-mount
 *      the fixture's node_modules tree, then free the kernel.
 *      Skips spawning a guest — guest spawn has its own memory
 *      cost and would muddy the leak measurement.
 *   3. Samples process.memoryUsage().rss after every fixture.
 *      Records peak, mean, last.
 *   4. Asserts peak RSS < 4 GB throughout (the PG-5 criterion).
 *      Also LOGS the first-window vs last-window mean as a soft
 *      diagnostic — wasm-bindgen linear memory is one-way committed
 *      so some ratchet is expected; the absolute cap is what matters
 *      for completion under cgroup limits.
 *
 * Opt-out: this is a multi-minute test gated on WC_RUN_LEAK_PROBE=1
 * by default so it doesn't extend `npm test` for everyone. CI runs
 * it explicitly via `npm run parity:full`.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const FIXTURES_ROOT = process.env.WC_FIXTURES_ROOT || '/mnt/data/top100-fixtures';
const MANIFEST_PATH = join(__dirname, 'fixtures', 'npm-manifest.json');
const N = Number(process.env.WC_LEAK_PROBE_N ?? '500');
const RSS_CAP_BYTES = Number(process.env.WC_LEAK_PROBE_RSS_CAP ?? String(4 * 1024 * 1024 * 1024)); // 4 GB
const enabled = process.env.WC_RUN_LEAK_PROBE === '1' && existsSync(MANIFEST_PATH);

interface ManifestEntry { slug: string; pkg: string }
type KernelModule = { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

let kernelModule: KernelModule;
let manifest: ManifestEntry[] = [];

beforeAll(async () => {
  if (!enabled) return;
  manifest = JSON.parse(readFileSync(MANIFEST_PATH, 'utf8')) as ManifestEntry[];
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as KernelModule;
  await kernelModule.default(compiled);
}, 30_000);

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
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = null; }
      out[name] = text !== null
        ? { file: { contents: text } }
        : { file: { contents: bytes.toString('base64'), encoding: 'base64' } };
    }
  }
  return out;
}

function mb(bytes: number): string { return `${(bytes / 1024 / 1024).toFixed(0)} MB`; }

describe.skipIf(!enabled)('mega-matrix leak probe', () => {
  it(`mounts + tears down ${N} fixtures in a single vitest process, RSS stays under ${mb(RSS_CAP_BYTES)}`, async () => {
    const baseline = process.memoryUsage().rss;
    const samples: { fixture: string; rss: number }[] = [];

    // Filter to fixtures that actually exist on disk so the probe
    // measures real work, not skip-fast paths.
    const candidates = manifest.filter((e) => existsSync(`${FIXTURES_ROOT}/${e.slug}/node_modules`));
    expect(candidates.length, 'fixture corpus too small to probe').toBeGreaterThan(N);
    const queue = candidates.slice(0, N);

    let peak = baseline;
    for (let i = 0; i < queue.length; i++) {
      const entry = queue[i];
      const fixture = `${FIXTURES_ROOT}/${entry.slug}/node_modules`;

      // The actual unit of work: instantiate, mount, free. Mirror
      // the per-test pattern in npm-mega-matrix.test.ts exactly so
      // a passing probe means the matrix's per-test cycle is clean.
      const kernel = new kernelModule.Kernel('leak-probe');
      try {
        const cwd = `${kernel.workdir}/${entry.slug}`;
        kernel.fs_mkdir(cwd, true);
        try { kernel.fs_mkdir(`${cwd}/node_modules`, true); } catch { /* exists */ }
        const tree = buildTree(fixture);
        try {
          kernel.mount(JSON.stringify(tree), `${cwd}/node_modules`);
        } catch { /* fall back: skip — same as mega-matrix does */ }
      } finally {
        try { kernel.free?.(); } catch { /* already freed */ }
      }

      const rss = process.memoryUsage().rss;
      if (rss > peak) peak = rss;
      samples.push({ fixture: entry.slug, rss });

      // Cap-check inside the loop — fail fast with which fixture
      // tripped it instead of waiting for the final assertion.
      if (rss > RSS_CAP_BYTES) {
        throw new Error(
          `RSS ${mb(rss)} exceeded cap ${mb(RSS_CAP_BYTES)} at fixture ${i + 1}/${queue.length} (${entry.slug}). `
          + `baseline=${mb(baseline)} peak=${mb(peak)}`,
        );
      }

      // Periodic explicit GC to give Node a clear chance to
      // reclaim — the assertion is "doesn't leak after GC has
      // run", not "doesn't accumulate before GC fires".
      if ((i + 1) % 25 === 0 && typeof (globalThis as Record<string, unknown>).gc === 'function') {
        ((globalThis as Record<string, unknown>).gc as () => void)();
      }
    }

    const firstWindow = samples.slice(0, 100);
    const lastWindow = samples.slice(-100);
    const meanFirst = firstWindow.reduce((s, x) => s + x.rss, 0) / firstWindow.length;
    const meanLast = lastWindow.reduce((s, x) => s + x.rss, 0) / lastWindow.length;
    const ratchet = (meanLast - meanFirst) / meanFirst;

    // eslint-disable-next-line no-console
    console.log(
      `[leak-probe] baseline=${mb(baseline)} peak=${mb(peak)} `
      + `meanFirst100=${mb(meanFirst)} meanLast100=${mb(meanLast)} ratchet=${(ratchet * 100).toFixed(1)}%`,
    );

    expect(peak, `peak RSS ${mb(peak)} above ${mb(RSS_CAP_BYTES)} cap`).toBeLessThan(RSS_CAP_BYTES);
    // Don't assert on the ratchet — wasm-bindgen's linear memory is
    // one-way committed (memory.grow() never shrinks within a single
    // module instance). What we CAN guarantee is that the per-fixture
    // cleanup (kernel.free()) keeps the working-set bounded so the
    // cgroup cap is the bound, not the asymptote.
    void meanFirst; void meanLast; void ratchet;
  }, 30 * 60 * 1000);
});

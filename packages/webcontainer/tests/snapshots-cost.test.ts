/**
 * What checkpoints cost on a real project: `npm install` of vite + react
 * from the registry, plus @vitejs/plugin-react (babel), typescript and lodash, then time and WASM memory for snapshot, small-edit
 * diff/restore, a restore that brings back all of node_modules, and fork.
 * The full-tree export (the byte copy a non-shared snapshot would be) is
 * measured alongside for scale. Prints one `SNAPSHOT-COST {json}` line.
 *
 * Needs the npm registry; skipped when it cannot be reached.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { bootNode, precompileNodeKernel } from '../src/node.js';
import type { WebContainer } from '../src/webcontainer.js';

interface CostKernel {
  memory_bytes(): number;
  get_stats(): string;
  export(path?: string): string;
}

let online = false;
let c: WebContainer;

beforeAll(async () => {
  try {
    const res = await fetch('https://registry.npmjs.org/vite', { method: 'HEAD', signal: AbortSignal.timeout(5000) });
    online = res.ok;
  } catch { online = false; }
  if (!online) return;
  await precompileNodeKernel();
  c = await bootNode();
  await c.mount({
    'package.json': { file: { contents: JSON.stringify({ name: 'cost', dependencies: { vite: '^7.0.0', react: '^19.0.0', 'react-dom': '^19.0.0', lodash: '^4.17.21' }, devDependencies: { '@vitejs/plugin-react': '^5.0.0', typescript: '^5.9.0' } }) } },
    src: { directory: { 'main.js': { file: { contents: 'console.log(1);\n' } } } },
  });
  const install = await c.spawn('npm', ['install']);
  const out: string[] = [];
  void install.output.pipeTo(new WritableStream({ write: (s) => { out.push(s); } })).catch(() => {});
  const code = await install.exit;
  if (code !== 0) throw new Error(`npm install exited ${code}: ${out.join('').slice(-2000)}`);
}, 600_000);

afterAll(() => { c?.teardown(); });

function time<T>(fn: () => T): [T, number] {
  const t = performance.now();
  const v = fn();
  return [v, performance.now() - t];
}
async function timeAsync<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t = performance.now();
  const v = await fn();
  return [v, performance.now() - t];
}

describe('checkpoint cost on an installed vite + react + typescript project', () => {
  it('snapshot, restore and fork are O(1) in time and memory', async (ctx) => {
    if (!online) ctx.skip();
    const k = (c as unknown as { kernel: CostKernel }).kernel;
    const stats = JSON.parse(k.get_stats()) as { totalFiles: number; totalDirs: number; totalSize: number; totalInodes: number };
    expect(stats.totalSize).toBeGreaterThan(5 * 1024 * 1024);
    const mem0 = k.memory_bytes();

    // Snapshot: averaged over many, each followed by a one-file edit so every
    // snapshot really holds a distinct version.
    const N = 50;
    const ids: string[] = [];
    let snapTotal = 0;
    for (let i = 0; i < N; i++) {
      const [s, ms] = await timeAsync(() => c.snapshot());
      snapTotal += ms;
      ids.push(s.id);
      await c.fs.writeFile('src/main.js', `console.log(${i});\n`);
    }
    const memAfterSnapshots = k.memory_bytes();

    const base = ids[0];
    const [smallDiff, diffSmallMs] = await timeAsync(() => c.diff(base));
    const [, restoreSmallMs] = await timeAsync(() => c.restore(base));

    // A big change: node_modules goes, then a restore brings it all back
    // (and fires one watcher event per path).
    await c.fs.rm('node_modules', { recursive: true });
    const [bigDiff, diffBigMs] = await timeAsync(() => c.diff(base));
    const [bigRestore, restoreBigMs] = await timeAsync(() => c.restore(base));
    expect(bigRestore.added).toBe(bigDiff.deleted.length);
    expect(await c.fs.readFile('node_modules/vite/package.json', 'utf8')).toContain('"name": "vite"');

    // Fork: ten of them, each writing one file.
    const memBeforeForks = k.memory_bytes();
    let forkTotal = 0;
    const forks: WebContainer[] = [];
    for (let i = 0; i < 10; i++) {
      const [f, ms] = await timeAsync(() => c.fork());
      forkTotal += ms;
      await f.fs.writeFile('src/main.js', `fork ${i}`);
      forks.push(f);
    }
    const memAfterForks = k.memory_bytes();
    expect(await forks[3].fs.readFile('node_modules/react/package.json', 'utf8')).toContain('"name": "react"');
    for (const f of forks) f.teardown();

    // For scale: what one full byte copy of the tree costs.
    const [json, exportMs] = time(() => k.export('/'));
    const memAfterExport = k.memory_bytes();

    for (const id of ids) await c.deleteSnapshot(id);

    const report = {
      files: stats.totalFiles,
      dirs: stats.totalDirs,
      inodes: stats.totalInodes,
      bytes: stats.totalSize,
      wasmMemoryBytes: mem0,
      snapshotMsAvg: +(snapTotal / N).toFixed(3),
      snapshotsTaken: N,
      memoryGrowthFor50SnapshotsBytes: memAfterSnapshots - mem0,
      diffSmallMs: +diffSmallMs.toFixed(2),
      diffSmall: { added: smallDiff.added.length, modified: smallDiff.modified.length, deleted: smallDiff.deleted.length },
      restoreSmallMs: +restoreSmallMs.toFixed(2),
      diffAllNodeModulesMs: +diffBigMs.toFixed(2),
      restoreAllNodeModulesMs: +restoreBigMs.toFixed(2),
      restoredPaths: bigRestore.added,
      forkMsAvg: +(forkTotal / 10).toFixed(3),
      memoryGrowthFor10ForksBytes: memAfterForks - memBeforeForks,
      fullExportMs: +exportMs.toFixed(1),
      fullExportJsonChars: json.length,
      memoryGrowthForOneExportBytes: memAfterExport - memAfterForks,
    };
    console.log('SNAPSHOT-COST ' + JSON.stringify(report));

    expect(smallDiff).toEqual({ added: [], modified: ['src/main.js'], deleted: [] });
    expect(report.snapshotMsAvg).toBeLessThan(5);
    expect(report.forkMsAvg).toBeLessThan(20);
    expect(report.restoreSmallMs).toBeLessThan(50);
    // 50 snapshots of a multi-megabyte tree fit in less than one file's worth
    // of linear memory: nothing was copied.
    expect(report.memoryGrowthFor50SnapshotsBytes).toBeLessThan(2 * 1024 * 1024);
    expect(report.memoryGrowthFor10ForksBytes).toBeLessThan(2 * 1024 * 1024);
  }, 120_000);
});

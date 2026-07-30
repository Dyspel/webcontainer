/**
 * P12b — can a directory walker discover nested directories through our fs?
 *
 * P10a located Remix's broken HMR precisely: Vite's chokidar has
 * `/home/project/app` in its watched set but NOT `/home/project/app/routes`,
 * so editing `app/routes/_index.jsx` produces no watcher event at all and
 * Vite's HMR pipeline is never entered. Vite's dispatch was exonerated.
 *
 * chokidar does not ask the OS for a recursive watch on Linux — it walks the
 * tree itself and adds a watch per directory, discovering children through
 * `readdir`/`stat` and the `isDirectory()` of what those return. So if a
 * nested directory is not reported AS a directory, the walker never descends
 * and never watches it. That would produce exactly the observed symptom, and
 * it would live in our fs layer rather than in Remix.
 *
 * This is the cheap version of that question — seconds, no browser, no
 * framework. It asserts the three things a walker relies on, at depth:
 *   - readdir(withFileTypes) marks nested dirs as directories
 *   - statSync / lstatSync agree
 *   - the same holds two levels down, since Remix's tree is app/routes/*
 *
 * If this passes, the walker has what it needs and the Remix defect is
 * elsewhere — which is worth knowing before spending a 15-minute browser run.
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
  kernel = new wm.Kernel('p12b-dirent');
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
    if (out.includes('WALK-END')) break;
  }
  try { reader.releaseLock(); } catch { /* */ }
  return out;
}

describe('P12b — nested directories are discoverable by a chokidar-style walk', () => {
  it('reports app/routes as a directory at every layer a walker consults', async () => {
    const probe = [
      "const fs = require('fs');",
      "const R = process.cwd();",
      // Remix's actual shape: app/routes/_index.jsx
      "fs.mkdirSync(R + '/app', { recursive: true });",
      "fs.mkdirSync(R + '/app/routes', { recursive: true });",
      "fs.mkdirSync(R + '/app/routes/nested', { recursive: true });",
      "fs.writeFileSync(R + '/app/root.jsx', 'x');",
      "fs.writeFileSync(R + '/app/routes/_index.jsx', 'y');",
      "fs.writeFileSync(R + '/app/routes/nested/deep.jsx', 'z');",
      "const out = {};",
      // What a walker does at each level.
      "const walk = (dir) => {",
      "  const ents = fs.readdirSync(dir, { withFileTypes: true });",
      "  return ents.map((e) => ({",
      "    name: e.name,",
      "    direntIsDir: e.isDirectory(),",
      "    statIsDir: (() => { try { return fs.statSync(dir + '/' + e.name).isDirectory(); } catch (x) { return 'throw:' + (x && x.code); } })(),",
      "    lstatIsDir: (() => { try { return fs.lstatSync(dir + '/' + e.name).isDirectory(); } catch (x) { return 'throw:' + (x && x.code); } })(),",
      "  }));",
      "};",
      "out.app = walk(R + '/app');",
      "out.routes = walk(R + '/app/routes');",
      // A plain readdir (no types) must list the subdir too.
      "out.appNames = fs.readdirSync(R + '/app');",
      "console.log('WALK ' + JSON.stringify(out));",
      "console.log('WALK-END');",
    ].join('\n');

    const proc = manager.spawn('node', ['-e', probe], cwd);
    const out = await drain(proc, 30_000);
    const line = out.split('\n').find((l) => l.startsWith('WALK {'));
    expect(line, `probe produced nothing; output=${out.slice(-800)}`).toBeTruthy();
    const r = JSON.parse(line!.slice(5)) as {
      app: Array<{ name: string; direntIsDir: boolean; statIsDir: unknown; lstatIsDir: unknown }>;
      routes: Array<{ name: string; direntIsDir: boolean; statIsDir: unknown; lstatIsDir: unknown }>;
      appNames: string[];
    };
    // eslint-disable-next-line no-console
    console.log('[P12b walk]', JSON.stringify(r, null, 1));

    expect(r.appNames, 'plain readdir must list the routes subdirectory').toContain('routes');

    const routesEnt = r.app.find((e) => e.name === 'routes');
    expect(routesEnt, 'app/routes must appear in readdir(withFileTypes)').toBeTruthy();
    expect(routesEnt!.direntIsDir, 'Dirent.isDirectory() — what chokidar reads first').toBe(true);
    expect(routesEnt!.statIsDir, 'statSync().isDirectory()').toBe(true);
    expect(routesEnt!.lstatIsDir, 'lstatSync().isDirectory() — chokidar uses lstat').toBe(true);

    // The file beside it must NOT look like a directory, or the walk explodes.
    const rootEnt = r.app.find((e) => e.name === 'root.jsx');
    expect(rootEnt!.direntIsDir, 'a file must not be reported as a directory').toBe(false);

    // Two levels down, matching app/routes/nested.
    const nestedEnt = r.routes.find((e) => e.name === 'nested');
    expect(nestedEnt!.direntIsDir, 'nested dirs must survive at depth 2').toBe(true);
    expect(nestedEnt!.lstatIsDir).toBe(true);
  }, 60_000);
});

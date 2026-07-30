/**
 * P12a — do our builtins throw errors with the SHAPE real Node throws?
 *
 * WHY THIS EXISTS. P11b: `next start` answered 503 on every route while the
 * production build was perfectly fine, because our kernel RPC threw a bare
 * STRING for a missing path and `readdirSync` passed it through. Next probes
 * the deprecated `<root>/static` dir and tolerates a miss with the guard every
 * Node program writes:
 *
 *     catch (err) { if (err.code !== 'ENOENT') throw err }
 *
 * `'ENOENT: ...'.code` is `undefined`, so a tolerated miss became fatal.
 * `statSync` had always been correct; `readdirSync` never was. Nothing tested
 * either. The sample size on "correct" was one, which is why this sweep
 * assumes there are more.
 *
 * The message was NOT the problem — it read exactly like a real Node error in
 * any log. Only the shape was wrong, and shape is invisible to logging. So
 * this asserts `instanceof Error`, `code`, `syscall`, `errno` type and the
 * presence of `path` — never the message text.
 *
 * METHOD. One probe source, run through `node -e` in BOTH realms:
 *   - real Node v24 (the server's own binary, in a real temp dir)
 *   - the kernel (WorkerManager.spawn, in the container workdir)
 * Identical source, identical invocation form, different runtime. Expectations
 * are therefore DERIVED from Node at runtime; nothing here is hand-written
 * from memory, which is the only way a sweep can find a defect I don't
 * already know about.
 *
 * A case where real Node does NOT throw is reported and skipped — it means the
 * provoking call was wrong, not that we match. A case where Node throws and we
 * do not is a hard failure: a missing error is worse than a misshapen one.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The probe. Every case provokes ONE documented failure. Kept as a single
 * string so the two realms cannot drift apart — a differential where the two
 * sides run different code proves nothing.
 */
const PROBE = String.raw`
const fs = require('fs');
const ROOT = process.cwd();

// Fixtures so ENOTDIR / EEXIST are provocable, not just ENOENT.
try { fs.writeFileSync(ROOT + '/exists.txt', 'x'); } catch (e) { /* best effort */ }
try { fs.mkdirSync(ROOT + '/existsdir'); } catch (e) { /* best effort */ }

const MISSING = ROOT + '/definitely-not-here';
const UNDER_MISSING = ROOT + '/definitely-not-here/child.txt';
const FILE = ROOT + '/exists.txt';
const DIR = ROOT + '/existsdir';

const shape = (e) => ({
  threw: true,
  isError: e instanceof Error,
  name: e && e.name,
  code: e && e.code,
  syscall: e && e.syscall,
  hasPath: !!(e && e.path),
  errnoType: typeof (e && e.errno),
});

const cb = (fn) => new Promise((res, rej) => fn((err, v) => err ? rej(err) : res(v)));

const cases = {
  // ---- fs, sync ----
  'fs.readdirSync ENOENT':     () => fs.readdirSync(MISSING),
  'fs.readdirSync ENOTDIR':    () => fs.readdirSync(FILE),
  'fs.statSync ENOENT':        () => fs.statSync(MISSING),
  'fs.lstatSync ENOENT':       () => fs.lstatSync(MISSING),
  'fs.readFileSync ENOENT':    () => fs.readFileSync(MISSING),
  'fs.writeFileSync ENOENT':   () => fs.writeFileSync(UNDER_MISSING, 'y'),
  'fs.appendFileSync ENOENT':  () => fs.appendFileSync(UNDER_MISSING, 'y'),
  'fs.unlinkSync ENOENT':      () => fs.unlinkSync(MISSING),
  'fs.rmdirSync ENOENT':       () => fs.rmdirSync(MISSING),
  'fs.rmSync ENOENT':          () => fs.rmSync(MISSING),
  'fs.renameSync ENOENT':      () => fs.renameSync(MISSING, ROOT + '/target'),
  'fs.copyFileSync ENOENT':    () => fs.copyFileSync(MISSING, ROOT + '/target'),
  'fs.accessSync ENOENT':      () => fs.accessSync(MISSING),
  'fs.realpathSync ENOENT':    () => fs.realpathSync(MISSING),
  'fs.openSync ENOENT':        () => fs.openSync(MISSING, 'r'),
  'fs.readlinkSync ENOENT':    () => fs.readlinkSync(MISSING),
  'fs.chmodSync ENOENT':       () => fs.chmodSync(MISSING, 420),
  'fs.truncateSync ENOENT':    () => fs.truncateSync(MISSING, 0),
  'fs.utimesSync ENOENT':      () => fs.utimesSync(MISSING, 0, 0),
  'fs.mkdirSync EEXIST':       () => fs.mkdirSync(DIR),

  // ---- fs.promises ----
  'promises.readdir ENOENT':   () => fs.promises.readdir(MISSING),
  'promises.stat ENOENT':      () => fs.promises.stat(MISSING),
  'promises.readFile ENOENT':  () => fs.promises.readFile(MISSING),
  'promises.unlink ENOENT':    () => fs.promises.unlink(MISSING),
  'promises.access ENOENT':    () => fs.promises.access(MISSING),
  'promises.mkdir EEXIST':     () => fs.promises.mkdir(DIR),
  'promises.rename ENOENT':    () => fs.promises.rename(MISSING, ROOT + '/t2'),
  'promises.copyFile ENOENT':  () => fs.promises.copyFile(MISSING, ROOT + '/t2'),
  'promises.realpath ENOENT':  () => fs.promises.realpath(MISSING),
  'promises.opendir ENOENT':   () => fs.promises.opendir(MISSING),

  // ---- fs, callback ----
  'fs.readdir(cb) ENOENT':     () => cb((d) => fs.readdir(MISSING, d)),
  'fs.stat(cb) ENOENT':        () => cb((d) => fs.stat(MISSING, d)),
  'fs.readFile(cb) ENOENT':    () => cb((d) => fs.readFile(MISSING, d)),
  'fs.unlink(cb) ENOENT':      () => cb((d) => fs.unlink(MISSING, d)),
  'fs.access(cb) ENOENT':      () => cb((d) => fs.access(MISSING, d)),

  // ---- child_process ----
  'cp.spawnSync ENOENT': () => {
    const r = require('child_process').spawnSync('definitely-not-a-real-binary-xyz', []);
    if (r && r.error) throw r.error;
    return r;
  },
  'cp.execSync fails': () => require('child_process').execSync('definitely-not-a-real-binary-xyz'),
};

(async () => {
  const out = {};
  for (const k of Object.keys(cases)) {
    try {
      await cases[k]();
      out[k] = { threw: false };
    } catch (e) {
      out[k] = shape(e);
    }
  }
  console.log('SHAPES ' + JSON.stringify(out));
  console.log('SHAPES-END');
})();
`;

interface Shape {
  threw: boolean;
  isError?: boolean;
  name?: string;
  code?: string;
  syscall?: string;
  hasPath?: boolean;
  errnoType?: string;
}

let kernel: KernelWasm; let manager: WorkerManager; let cwd: string;
let nodeShapes: Record<string, Shape>;
let kernelShapes: Record<string, Shape>;

function parseShapes(out: string, where: string): Record<string, Shape> {
  const line = out.split('\n').find((l) => l.startsWith('SHAPES {'));
  if (!line) throw new Error(`${where}: probe produced no SHAPES line; output=${out.slice(-800)}`);
  return JSON.parse(line.slice('SHAPES '.length)) as Record<string, Shape>;
}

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
    if (out.includes('SHAPES-END')) break;
  }
  try { reader.releaseLock(); } catch { /* */ }
  return out;
}

beforeAll(async () => {
  // --- real Node v24, in a real temp dir ---
  const tmp = mkdtempSync(join(tmpdir(), 'p12a-'));
  const nodeOut = execFileSync(process.execPath, ['-e', PROBE], {
    cwd: tmp, encoding: 'utf8', timeout: 60_000,
  });
  nodeShapes = parseShapes(nodeOut, 'real-node');

  // --- the kernel ---
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  const wm = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (w: string) => KernelWasm; };
  await wm.default(compiled);
  kernel = new wm.Kernel('p12a-error-shape');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
  const proc = manager.spawn('node', ['-e', PROBE], cwd);
  kernelShapes = parseShapes(await drain(proc, 90_000), 'kernel');
}, 180_000);

describe('P12a — error shape vs real Node (differential)', () => {
  it('reports coverage: which cases real Node could actually provoke', () => {
    const all = Object.keys(nodeShapes);
    const provoked = all.filter((k) => nodeShapes[k].threw);
    const notProvoked = all.filter((k) => !nodeShapes[k].threw);
    // eslint-disable-next-line no-console
    console.log(
      `[P12a] cases=${all.length} provoked-in-real-node=${provoked.length}` +
      (notProvoked.length ? ` NOT-PROVOKED=${JSON.stringify(notProvoked)}` : ''),
    );
    // A sweep that provokes nothing proves nothing. Guard against the probe
    // silently degrading into a no-op.
    expect(provoked.length, 'the probe must actually provoke failures in real Node').toBeGreaterThan(25);
  });

  it('every failure real Node raises, the kernel also raises', () => {
    const missing: string[] = [];
    for (const [k, n] of Object.entries(nodeShapes)) {
      if (!n.threw) continue;
      if (!kernelShapes[k]?.threw) missing.push(k);
    }
    // eslint-disable-next-line no-console
    if (missing.length) console.log('[P12a] kernel did NOT throw for:', JSON.stringify(missing, null, 1));
    expect(missing, 'a missing error is worse than a misshapen one').toEqual([]);
  });

  it('every raised error is a real Error instance', () => {
    const bad: Array<{ case: string; kernel: Shape }> = [];
    for (const [k, n] of Object.entries(nodeShapes)) {
      if (!n.threw || !kernelShapes[k]?.threw) continue;
      if (kernelShapes[k].isError !== true) bad.push({ case: k, kernel: kernelShapes[k] });
    }
    // eslint-disable-next-line no-console
    if (bad.length) console.log('[P12a] NOT an Error instance:', JSON.stringify(bad, null, 1));
    expect(bad, 'a non-Error throw defeats every `err.code` guard in the ecosystem').toEqual([]);
  });

  it('err.code matches real Node exactly', () => {
    const mismatches: Array<{ case: string; node?: string; kernel?: string }> = [];
    for (const [k, n] of Object.entries(nodeShapes)) {
      if (!n.threw || !kernelShapes[k]?.threw) continue;
      if (kernelShapes[k].code !== n.code) {
        mismatches.push({ case: k, node: n.code, kernel: kernelShapes[k].code });
      }
    }
    // eslint-disable-next-line no-console
    if (mismatches.length) console.log('[P12a] code mismatches:', JSON.stringify(mismatches, null, 1));
    expect(mismatches, 'err.code is what every catch block branches on').toEqual([]);
  });

  it('err.syscall matches real Node exactly', () => {
    const mismatches: Array<{ case: string; node?: string; kernel?: string }> = [];
    for (const [k, n] of Object.entries(nodeShapes)) {
      if (!n.threw || !kernelShapes[k]?.threw) continue;
      if (n.syscall === undefined) continue; // Node itself does not set one
      if (kernelShapes[k].syscall !== n.syscall) {
        mismatches.push({ case: k, node: n.syscall, kernel: kernelShapes[k].syscall });
      }
    }
    // eslint-disable-next-line no-console
    if (mismatches.length) console.log('[P12a] syscall mismatches:', JSON.stringify(mismatches, null, 1));
    expect(mismatches).toEqual([]);
  });

  it('errno is a number and path is populated wherever Node populates them', () => {
    const bad: Array<{ case: string; field: string; node: unknown; kernel: unknown }> = [];
    for (const [k, n] of Object.entries(nodeShapes)) {
      if (!n.threw || !kernelShapes[k]?.threw) continue;
      if (n.errnoType === 'number' && kernelShapes[k].errnoType !== 'number') {
        bad.push({ case: k, field: 'errno', node: n.errnoType, kernel: kernelShapes[k].errnoType });
      }
      if (n.hasPath && !kernelShapes[k].hasPath) {
        bad.push({ case: k, field: 'path', node: n.hasPath, kernel: kernelShapes[k].hasPath });
      }
    }
    // eslint-disable-next-line no-console
    if (bad.length) console.log('[P12a] errno/path gaps:', JSON.stringify(bad, null, 1));
    expect(bad).toEqual([]);
  });
});

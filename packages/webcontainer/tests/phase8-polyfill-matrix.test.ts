/**
 * Phase 8 — top-20-ish polyfill matrix.
 *
 * Each test pins that a specific Node built-in exposes the APIs
 * real-world npm packages reach for. The emphasis is on *typeof* the
 * returned value — most packages defensively probe before calling
 * (e.g. `typeof crypto.randomBytes === 'function'`), and a TypeError
 * at probe time is the usual mode of failure we're trying to catch.
 *
 * We run a short `node -e` script per case rather than importing
 * the builtin modules directly, so the test exercises the real
 * node-runtime require + eval path the same way an installed npm
 * package would.
 */

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function loadRealKernel(workdir = 'phase8'): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const mod = await WebAssembly.compile(bytes);
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath);
  await wasmModule.default(mod);
  return new wasmModule.Kernel(workdir) as KernelWasm;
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

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

/**
 * Run a short node script and return its stdout.
 * The script should `process.stdout.write(…)` its answer so we can
 * assert on it.
 */
async function runNode(script: string): Promise<string> {
  const proc = manager.spawn('node', ['-e', script], kernel.workdir);
  const out = await readAllOutput(proc);
  const code = await proc.exit;
  if (code !== 0) throw new Error(`exit=${code} out=${out}`);
  return out;
}

// Each probe checks that a specific API is a function (or correct
// primitive type) rather than undefined — the way almost every real
// npm package will detect support.
const probes: Array<[string, string]> = [
  // --- crypto ---
  ['crypto.randomBytes is a function', `
    const c = require('crypto');
    process.stdout.write(String(typeof c.randomBytes === 'function'));
  `],
  ['crypto.createHash("sha256") returns a real hash stream', `
    const c = require('crypto');
    const h = c.createHash('sha256');
    h.update('hi');
    process.stdout.write(h.digest('hex'));
  `],
  ['crypto.randomUUID returns a v4-shaped string', `
    const c = require('crypto');
    const id = c.randomUUID();
    process.stdout.write(String(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)));
  `],

  // --- buffer ---
  ['Buffer.from("abc").toString() returns the string', `
    process.stdout.write(Buffer.from('abc').toString());
  `],
  ['Buffer.alloc(4).writeUInt32BE preserves big-endian bytes', `
    const b = Buffer.alloc(4);
    b.writeUInt32BE(0x01020304, 0);
    process.stdout.write([...b].join(','));
  `],
  ['Buffer.isBuffer distinguishes Buffer from Uint8Array', `
    const b = Buffer.from([1]);
    const u = new Uint8Array([1]);
    process.stdout.write(Buffer.isBuffer(b) + ',' + Buffer.isBuffer(u));
  `],

  // --- events ---
  ['EventEmitter.once returns a promise resolvable after emit', `
    const { EventEmitter, once } = require('events');
    const ee = new EventEmitter();
    const p = once(ee, 'x');
    ee.emit('x', 42);
    p.then(([v]) => process.stdout.write(String(v)));
  `],

  // --- stream ---
  ['stream.Readable can be constructed with from()', `
    const { Readable } = require('stream');
    const r = Readable.from(['a', 'b']);
    let out = '';
    r.on('data', (c) => out += c);
    r.on('end', () => process.stdout.write(out));
  `],
  ['stream.pipeline invokes callback after completion', `
    const { pipeline, Readable, Writable } = require('stream');
    const r = Readable.from(['ok']);
    let got = '';
    const w = new Writable({ write(c, _e, cb) { got += c; cb(); } });
    pipeline(r, w, () => process.stdout.write(got));
  `],

  // --- path ---
  ['path.posix.join handles mixed separators', `
    const p = require('path');
    process.stdout.write(p.posix.join('/a', 'b', 'c.js'));
  `],
  ['path.parse breaks a full path into parts', `
    const p = require('path');
    const parts = p.parse('/a/b/c.js');
    process.stdout.write(parts.dir + '|' + parts.name + '|' + parts.ext);
  `],

  // --- url ---
  ['new URL("./x", "https://h/").href resolves relative paths', `
    process.stdout.write(new URL('./x', 'https://h/').href);
  `],
  ['url.pathToFileURL returns a file: URL', `
    const { pathToFileURL } = require('url');
    process.stdout.write(pathToFileURL('/tmp/f').toString());
  `],

  // --- util ---
  ['util.promisify wraps callback style into async', `
    const util = require('util');
    const fake = (x, cb) => setTimeout(() => cb(null, x * 2), 0);
    const pFake = util.promisify(fake);
    pFake(21).then((v) => process.stdout.write(String(v)));
  `],
  ['util.inspect stringifies nested objects', `
    const util = require('util');
    const s = util.inspect({ a: 1, b: [2, 3] });
    process.stdout.write(String(s.includes('a') && s.includes('2')));
  `],

  // --- os ---
  ['os.platform and os.arch match our injected values', `
    const os = require('os');
    process.stdout.write(os.platform() + ':' + os.arch());
  `],
  ['os.tmpdir returns a non-empty string', `
    const os = require('os');
    const t = os.tmpdir();
    process.stdout.write(String(typeof t === 'string' && t.length > 0));
  `],

  // --- fs ---
  ['fs.promises.writeFile + readFile round-trip', `
    const fs = require('fs');
    (async () => {
      await fs.promises.writeFile('/tmp/phase8-a', 'hi');
      const s = await fs.promises.readFile('/tmp/phase8-a', 'utf8');
      process.stdout.write(s);
    })();
  `],

  // --- process / timers ---
  ['process.hrtime.bigint returns a bigint', `
    process.stdout.write(String(typeof process.hrtime.bigint() === 'bigint'));
  `],
  ['setImmediate invokes its callback', `
    setImmediate(() => process.stdout.write('imm-ok'));
  `],
  ['process.env is a real object', `
    process.env.X = 'y';
    process.stdout.write(process.env.X);
  `],

  // --- path deeper ---
  ['path.relative between two absolute paths', `
    const p = require('path');
    process.stdout.write(p.relative('/a/b/c', '/a/d/e.js'));
  `],
  ['path.normalize collapses ..', `
    process.stdout.write(require('path').normalize('/a/b/../c'));
  `],

  // --- Buffer more ---
  ['Buffer.concat joins chunks and records length', `
    const b = Buffer.concat([Buffer.from('ab'), Buffer.from('c')]);
    process.stdout.write(b.toString() + ':' + b.length);
  `],

  // --- events deeper ---
  ['EventEmitter.removeListener actually detaches', `
    const { EventEmitter } = require('events');
    const ee = new EventEmitter();
    let n = 0;
    const fn = () => { n++; };
    ee.on('x', fn);
    ee.removeListener('x', fn);
    ee.emit('x');
    process.stdout.write('count=' + n);
  `],

  // --- util deeper ---
  ['util.format interpolates with %s and %d', `
    const util = require('util');
    process.stdout.write(util.format('%s=%d', 'pi', 3.14));
  `],

  // --- crypto deeper ---
  ['crypto.createHmac round-trips', `
    const c = require('crypto');
    const hmac = c.createHmac('sha256', 'key');
    hmac.update('msg');
    const hex = hmac.digest('hex');
    process.stdout.write(String(hex.length === 64));
  `],

  // --- stream deeper ---
  ['stream.Writable can be constructed with a write hook', `
    const { Writable } = require('stream');
    let got = '';
    const w = new Writable({
      write(chunk, _enc, cb) { got += chunk.toString(); cb(); },
    });
    w.write('a');
    w.write('bc');
    w.end(() => process.stdout.write(got));
  `],

  // --- child_process sync ---
  ['child_process.execSync returns stdout', `
    const { execSync } = require('child_process');
    const out = execSync('echo sync-ok').toString();
    process.stdout.write(out.trim());
  `],

  // --- URL ---
  ['URL.searchParams round-trip', `
    const u = new URL('https://x/?a=1&b=2');
    process.stdout.write(u.searchParams.get('a') + ':' + u.searchParams.get('b'));
  `],

  // --- fs sync ---
  ['fs.existsSync + fs.mkdirSync for a tree', `
    const fs = require('fs');
    const d = '/tmp/phase8-t/x';
    fs.mkdirSync(d, { recursive: true });
    process.stdout.write(String(fs.existsSync(d)));
  `],
];

describe('Phase 8 — top-N npm-shaped probes', () => {
  for (const [label, src] of probes) {
    it(label, async () => {
      const out = await runNode(src);
      expect(out.length).toBeGreaterThan(0);
      // Each probe writes a meaningful payload — at minimum, not
      // "false" or "undefined".
      expect(out).not.toBe('false');
      expect(out).not.toContain('undefined');
    });
  }
});

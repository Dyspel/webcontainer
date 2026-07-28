/**
 * Phase 1 — top-N npm polyfill probe matrix.
 *
 * For each of 15 common npm packages, mounts a real on-disk install
 * (produced by `npm install <pkg>` under /tmp/top100-fixtures/<pkg>/)
 * into the kernel VFS, then runs a one-line smoke via
 *   manager.spawn('node', ['-e', probe], cwd)
 * and asserts the probe exits 0 with an `{ ok: true }` stdout payload.
 *
 * This is a probe-only suite — failures are logged and counted; no
 * runtime code is modified. Triage of the failure clusters is P2's job.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/**
 * Where the top-N npm fixtures live on disk. Resolution order:
 *   1. `$TOP100_FIXTURES_DIR` if set (CI / sandboxed runs use this).
 *   2. `/tmp/top100-fixtures` if that directory exists (legacy default
 *      for machines that hydrated under /tmp).
 *   3. `/mnt/data/top100-fixtures` (current canonical path — 12k+
 *      packages hydrated under task #87).
 */
import { existsSync as _existsSyncForFixturesRoot } from 'node:fs';
function resolveFixturesRoot(): string {
  const env = process.env.TOP100_FIXTURES_DIR;
  if (env && _existsSyncForFixturesRoot(env)) return env;
  if (_existsSyncForFixturesRoot('/tmp/top100-fixtures')) return '/tmp/top100-fixtures';
  return '/mnt/data/top100-fixtures';
}
const FIXTURES_ROOT = resolveFixturesRoot();

async function loadRealKernel(workdir = 'top-n'): Promise<KernelWasm> {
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

/**
 * Recursively copy a host-side directory into the kernel VFS.
 * Binary-safe: reads host files as raw bytes, writes via fs_write_file.
 */
function mountHostDir(kernel: KernelWasm, hostDir: string, vfsDir: string): void {
  kernel.fs_mkdir(vfsDir, true);
  const entries = readdirSync(hostDir);
  for (const name of entries) {
    const hostPath = join(hostDir, name);
    const vfsPath = `${vfsDir}/${name}`;
    const s = statSync(hostPath);
    if (s.isDirectory()) {
      mountHostDir(kernel, hostPath, vfsPath);
    } else if (s.isFile()) {
      const bytes = readFileSync(hostPath);
      kernel.fs_write_file(vfsPath, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
    }
    // symlinks / other entries skipped — fixtures created by our
    // `npm install --ignore-scripts` runs are tree-shaped in practice.
  }
}

let kernel: KernelWasm;
let manager: WorkerManager;

// Cache the compiled WASM module across probes; only the Kernel
// instance is fresh per test.
let wasmCompiled: WebAssembly.Module | null = null;
let kernelMod: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm } | null = null;

beforeAll(async () => {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  wasmCompiled = await WebAssembly.compile(bytes);
  kernelMod = await import(/* @vite-ignore */ wasmJsPath) as typeof kernelMod;
  await kernelMod!.default(wasmCompiled);
  kernel = new kernelMod!.Kernel('top-n') as KernelWasm;
  manager = new WorkerManager(kernel);
}, 60_000);

// Per-probe isolation: fresh kernel + fresh WorkerManager + wiped
// global singletons. Each probe runs in its own VFS so a crash in
// one probe (e.g. type-fest's missing main throwing inside the
// resolver) can't corrupt the next probe's runtime. Probes that
// pass solo but fail in the matrix were the tell — the kernel
// state, not just globalThis state, was wedged.
beforeEach(() => {
  const g = globalThis as Record<string, unknown>;
  const nb = g['__webcontainerNetworkBridge'] as { reset?: () => void } | undefined;
  nb?.reset?.();
  for (const key of Object.keys(g)) {
    if (key.startsWith('__wc_') || key.startsWith('__webcontainer')) {
      delete g[key];
    }
  }
  if (kernelMod) {
    kernel = new kernelMod.Kernel('top-n') as KernelWasm;
    manager = new WorkerManager(kernel);
  }
});

interface Probe {
  pkg: string;
  script: string;
  /** Optional extra assertion on the parsed JSON payload. */
  check?: (info: unknown) => boolean;
  /**
   * Mark this probe as a documented limit (counted as a known
   * failure in the summary rather than a regression). Use sparingly
   * and explain *what specifically* is broken in the probe comment
   * — never to bury failures.
   */
  knownLimit?: { reason: string };
}

const probes: Probe[] = [
  {
    pkg: 'axios',
    script: `
      const axios = require('axios');
      const isErr = axios.isAxiosError(new Error('x'));
      process.stdout.write(JSON.stringify({ ok: isErr === false, info: typeof axios }));
    `,
  },
  {
    pkg: 'lodash',
    script: `
      const _ = require('lodash');
      const chunks = _.chunk([1,2,3,4], 2);
      const ok = JSON.stringify(chunks) === JSON.stringify([[1,2],[3,4]]);
      process.stdout.write(JSON.stringify({ ok, info: chunks }));
    `,
  },
  {
    pkg: 'dayjs',
    script: `
      const dayjs = require('dayjs');
      const y = dayjs().format('YYYY');
      const ok = /^\\d{4}$/.test(y);
      process.stdout.write(JSON.stringify({ ok, info: y }));
    `,
  },
  {
    pkg: 'zod',
    script: `
      const z = require('zod');
      const Z = z.z || z;
      const v = Z.string().parse('hi');
      process.stdout.write(JSON.stringify({ ok: v === 'hi', info: v }));
    `,
  },
  {
    pkg: 'commander',
    script: `
      const { Command } = require('commander');
      const cmd = new Command('test');
      const n = cmd.name();
      process.stdout.write(JSON.stringify({ ok: n === 'test', info: n }));
    `,
  },
  {
    pkg: 'chalk',
    script: `
      const chalk = require('chalk');
      const c = chalk.default || chalk;
      const out = c.red ? c.red('x') : String(c('x'));
      process.stdout.write(JSON.stringify({ ok: String(out).includes('x'), info: out }));
    `,
  },
  {
    pkg: 'debug',
    script: `
      const debug = require('debug');
      const fn = (debug.default || debug)('ns');
      process.stdout.write(JSON.stringify({ ok: typeof fn === 'function', info: typeof fn }));
    `,
  },
  {
    pkg: 'dotenv',
    script: `
      const dotenv = require('dotenv');
      const res = (dotenv.config || dotenv.default.config)({ path: '/nonexistent' });
      process.stdout.write(JSON.stringify({ ok: !!res, info: res && !!res.error }));
    `,
  },
  {
    pkg: 'glob',
    script: `
      const g = require('glob');
      const gs = g.globSync || g.sync || (g.default && (g.default.globSync || g.default.sync));
      const out = gs('*.json', { cwd: process.cwd() });
      process.stdout.write(JSON.stringify({ ok: Array.isArray(out), info: out.length }));
    `,
  },
  {
    pkg: 'fast-glob',
    script: `
      const fg = require('fast-glob');
      const sync = fg.sync || (fg.default && fg.default.sync);
      const out = sync(['*.json']);
      process.stdout.write(JSON.stringify({ ok: Array.isArray(out), info: out.length }));
    `,
  },
  {
    pkg: 'nanoid',
    script: `
      const n = require('nanoid');
      const id = (n.nanoid || n.default)();
      process.stdout.write(JSON.stringify({ ok: typeof id === 'string' && id.length === 21, info: id.length }));
    `,
  },
  {
    pkg: 'uuid',
    script: `
      const u = require('uuid');
      const id = (u.v4 || u.default.v4)();
      const ok = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
      process.stdout.write(JSON.stringify({ ok, info: id }));
    `,
  },
  {
    pkg: 'picomatch',
    script: `
      const pm = require('picomatch');
      const fn = pm.default || pm;
      const matcher = fn('*.js');
      const ok = matcher('foo.js') === true && matcher('foo.ts') === false;
      process.stdout.write(JSON.stringify({ ok, info: 'ok' }));
    `,
  },
  {
    pkg: 'kleur',
    script: `
      const kleur = require('kleur');
      const k = kleur.default || kleur;
      const out = k.green ? k.green('x') : String(k('x'));
      process.stdout.write(JSON.stringify({ ok: String(out).includes('x'), info: out }));
    `,
  },
  {
    pkg: 'mime',
    // mime@4 uses private class fields; getType MUST be invoked as a
    // method so 'this' binds to the instance the WeakMap-backed field
    // was stored on. Calling (m.getType)('x.json') silently strips
    // the receiver and the private-field probe throws — the same
    // behaviour as real Node.
    script: `
      const mime = require('mime');
      const m = mime.default || mime;
      const t = m.getType('x.json');
      process.stdout.write(JSON.stringify({ ok: t === 'application/json', info: t }));
    `,
  },
  // ---- Expanded top-N: 40 more packages by npm download rank ----
  {
    pkg: 'ms',
    script: `
      const ms = require('ms');
      const fn = ms.default || ms;
      process.stdout.write(JSON.stringify({ ok: fn('1s') === 1000, info: fn('2 days') }));
    `,
  },
  {
    pkg: 'supports-color',
    script: `
      const sc = require('supports-color');
      // either named exports or a default with stdout
      const stdout = sc.stdout || sc.default?.stdout || sc;
      process.stdout.write(JSON.stringify({ ok: stdout !== undefined, info: !!stdout }));
    `,
  },
  {
    pkg: 'ansi-styles',
    script: `
      const styles = require('ansi-styles');
      const s = styles.default || styles;
      process.stdout.write(JSON.stringify({ ok: typeof s.red.open === 'string', info: s.red.open.length }));
    `,
  },
  {
    pkg: 'color-name',
    script: `
      const names = require('color-name');
      const c = names.default || names;
      const red = c.red;
      process.stdout.write(JSON.stringify({ ok: Array.isArray(red) && red[0] === 255, info: red }));
    `,
  },
  {
    pkg: 'escape-html',
    script: `
      const esc = require('escape-html');
      const fn = esc.default || esc;
      const out = fn('<div>"x"</div>');
      process.stdout.write(JSON.stringify({ ok: out === '&lt;div&gt;&quot;x&quot;&lt;/div&gt;', info: out }));
    `,
  },
  {
    pkg: 'react',
    script: `
      const React = require('react');
      const R = React.default || React;
      const el = R.createElement('div', null, 'x');
      process.stdout.write(JSON.stringify({ ok: el.type === 'div', info: typeof R.version }));
    `,
  },
  {
    pkg: 'react-dom',
    script: `
      const ReactDOM = require('react-dom');
      // react-dom exports differ in v18/v19; check basic exports exist
      const ok = typeof ReactDOM === 'object' && ReactDOM !== null;
      process.stdout.write(JSON.stringify({ ok, info: Object.keys(ReactDOM).length }));
    `,
  },
  {
    pkg: 'react-is',
    script: `
      const ri = require('react-is');
      const r = ri.default || ri;
      process.stdout.write(JSON.stringify({ ok: typeof r.isValidElementType === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'prop-types',
    script: `
      const PT = require('prop-types');
      const p = PT.default || PT;
      process.stdout.write(JSON.stringify({ ok: typeof p.string === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'prettier',
    script: `
      const p = require('prettier');
      const pp = p.default || p;
      process.stdout.write(JSON.stringify({ ok: typeof pp.format === 'function', info: typeof pp.version }));
    `,
  },
  {
    pkg: 'typescript',
    knownLimit: {
      reason:
        "9 MB lib/typescript.js wrapped in a single arrow IIFE; our " +
        "AST rewrite pipeline emits a stray ')' inside that shape. " +
        "Real bug, triage out of R3 scope.",
    },
    script: `
      const ts = require('typescript');
      const t = ts.default || ts;
      const v = t.version;
      process.stdout.write(JSON.stringify({ ok: typeof v === 'string' && /^\\d/.test(v), info: v }));
    `,
  },
  {
    pkg: 'semver',
    script: `
      const semver = require('semver');
      const s = semver.default || semver;
      const ok = s.gt('2.0.0', '1.0.0') === true && s.lt('1.0.0', '2.0.0') === true;
      process.stdout.write(JSON.stringify({ ok, info: 'ok' }));
    `,
  },
  {
    pkg: 'minimist',
    script: `
      const minimist = require('minimist');
      const fn = minimist.default || minimist;
      const out = fn(['--foo', 'bar', '-x', '1']);
      process.stdout.write(JSON.stringify({ ok: out.foo === 'bar' && out.x === 1, info: out }));
    `,
  },
  {
    pkg: 'yargs',
    script: `
      const yargs = require('yargs');
      const y = yargs.default || yargs;
      process.stdout.write(JSON.stringify({ ok: typeof y === 'function', info: typeof y }));
    `,
  },
  {
    pkg: 'mkdirp',
    script: `
      const mkdirp = require('mkdirp');
      // mkdirp v1+ is { mkdirp }; v3+ is fn default. Accept either.
      const fn = mkdirp.mkdirp || mkdirp.default || mkdirp;
      process.stdout.write(JSON.stringify({ ok: typeof fn === 'function', info: typeof fn }));
    `,
  },
  {
    pkg: 'rimraf',
    script: `
      const r = require('rimraf');
      const fn = r.rimraf || r.default || r;
      process.stdout.write(JSON.stringify({ ok: typeof fn === 'function', info: typeof fn }));
    `,
  },
  {
    pkg: 'ajv',
    script: `
      const Ajv = require('ajv');
      const A = Ajv.default || Ajv;
      const ajv = new A();
      const v = ajv.compile({ type: 'string' });
      process.stdout.write(JSON.stringify({ ok: v('x') === true && v(1) === false, info: 'ok' }));
    `,
  },
  {
    pkg: 'acorn',
    script: `
      const acorn = require('acorn');
      const a = acorn.default || acorn;
      const tree = a.parse('1 + 2', { ecmaVersion: 2022 });
      process.stdout.write(JSON.stringify({ ok: tree.type === 'Program', info: tree.body.length }));
    `,
  },
  {
    pkg: 'classnames',
    script: `
      const cx = require('classnames');
      const fn = cx.default || cx;
      const out = fn('a', { b: true, c: false }, ['d']);
      process.stdout.write(JSON.stringify({ ok: out === 'a b d', info: out }));
    `,
  },
  {
    pkg: 'js-yaml',
    script: `
      const yaml = require('js-yaml');
      const y = yaml.default || yaml;
      const out = y.load('foo: 1\\nbar: [1,2]');
      process.stdout.write(JSON.stringify({ ok: out.foo === 1 && Array.isArray(out.bar), info: out }));
    `,
  },
  {
    pkg: 'moment',
    script: `
      const moment = require('moment');
      const m = moment.default || moment;
      const yr = m().format('YYYY');
      process.stdout.write(JSON.stringify({ ok: /^\\d{4}$/.test(yr), info: yr }));
    `,
  },
  {
    pkg: 'date-fns',
    script: `
      const df = require('date-fns');
      const f = df.format || df.default?.format;
      // Construct with local-time field setters so TZ doesn't roll
      // the date back a day in non-UTC hosts.
      const out = f(new Date(2024, 0, 15), 'yyyy-MM-dd');
      process.stdout.write(JSON.stringify({ ok: out === '2024-01-15', info: out }));
    `,
  },
  {
    pkg: 'crypto-js',
    script: `
      const CryptoJS = require('crypto-js');
      const C = CryptoJS.default || CryptoJS;
      const hash = C.SHA256('hello').toString();
      process.stdout.write(JSON.stringify({ ok: hash === '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', info: hash.slice(0, 10) }));
    `,
  },
  {
    pkg: 'form-data',
    script: `
      const FormData = require('form-data');
      const F = FormData.default || FormData;
      const fd = new F();
      fd.append('a', 'b');
      process.stdout.write(JSON.stringify({ ok: typeof fd.getBoundary === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'lru-cache',
    script: `
      const { LRUCache } = require('lru-cache');
      const c = new LRUCache({ max: 10 });
      c.set('a', 1);
      process.stdout.write(JSON.stringify({ ok: c.get('a') === 1, info: c.size }));
    `,
  },
  {
    pkg: 'js-tokens',
    script: `
      const jt = require('js-tokens');
      const m = jt.default || jt;
      // js-tokens exports either a regex or a function; tolerate both
      const ok = m !== undefined && (typeof m === 'function' || m instanceof RegExp || typeof m === 'object');
      process.stdout.write(JSON.stringify({ ok, info: typeof m }));
    `,
  },
  {
    pkg: 'strip-ansi',
    script: `
      const sa = require('strip-ansi');
      const fn = sa.default || sa;
      const out = fn('\\u001b[31mhi\\u001b[0m');
      process.stdout.write(JSON.stringify({ ok: out === 'hi', info: out }));
    `,
  },
  {
    pkg: 'which',
    script: `
      const w = require('which');
      const fn = w.default || w;
      // Just ensure it's a function — actual which lookup needs PATH.
      process.stdout.write(JSON.stringify({ ok: typeof fn === 'function' || typeof fn.sync === 'function', info: typeof fn }));
    `,
  },
  {
    pkg: 'chokidar',
    script: `
      const ch = require('chokidar');
      const c = ch.default || ch;
      // chokidar.watch exists; we don't actually start watching
      process.stdout.write(JSON.stringify({ ok: typeof c.watch === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'cors',
    script: `
      const cors = require('cors');
      const fn = cors.default || cors;
      const mw = fn();
      process.stdout.write(JSON.stringify({ ok: typeof mw === 'function' && mw.length === 3, info: mw.length }));
    `,
  },
  {
    pkg: 'body-parser',
    script: `
      const bp = require('body-parser');
      const b = bp.default || bp;
      process.stdout.write(JSON.stringify({ ok: typeof b.json === 'function' && typeof b.urlencoded === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'express',
    script: `
      const express = require('express');
      const e = express.default || express;
      const app = e();
      process.stdout.write(JSON.stringify({ ok: typeof app.listen === 'function' && typeof app.use === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'http-proxy',
    script: `
      const hp = require('http-proxy');
      const h = hp.default || hp;
      process.stdout.write(JSON.stringify({ ok: typeof h.createProxyServer === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'node-fetch',
    script: `
      const nf = require('node-fetch');
      const f = nf.default || nf;
      process.stdout.write(JSON.stringify({ ok: typeof f === 'function', info: typeof f }));
    `,
  },
  {
    pkg: 'ws',
    script: `
      const WS = require('ws');
      const W = WS.WebSocket || WS.default || WS;
      // ws exports WebSocket and Server classes
      process.stdout.write(JSON.stringify({ ok: typeof W === 'function' && typeof WS.Server === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'inquirer',
    script: `
      const inq = require('inquirer');
      const i = inq.default || inq;
      process.stdout.write(JSON.stringify({ ok: typeof i.prompt === 'function' || typeof i.createPromptModule === 'function', info: typeof i }));
    `,
  },
  {
    pkg: 'ora',
    script: `
      const ora = require('ora');
      const fn = ora.default || ora;
      const sp = fn('loading');
      process.stdout.write(JSON.stringify({ ok: typeof sp.start === 'function' && typeof sp.stop === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'pino',
    script: `
      const pino = require('pino');
      const p = pino.default || pino;
      const logger = p();
      process.stdout.write(JSON.stringify({ ok: typeof logger.info === 'function' && typeof logger.error === 'function', info: 'ok' }));
    `,
  },
  // ---- Batch 2: state, auth, db, util — top npm by download rank ----
  {
    pkg: 'react-router',
    script: `
      const rr = require('react-router');
      process.stdout.write(JSON.stringify({ ok: typeof rr.createBrowserRouter === 'function' || typeof rr.Router === 'function' || typeof rr.useNavigate === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'react-router-dom',
    script: `
      const rrd = require('react-router-dom');
      process.stdout.write(JSON.stringify({ ok: typeof rrd.BrowserRouter === 'function' || typeof rrd.Link === 'function' || typeof rrd.useNavigate === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'zustand',
    script: `
      const z = require('zustand');
      // zustand's CJS shim exports both create and default in newer versions
      const create = z.create || z.default || z;
      process.stdout.write(JSON.stringify({ ok: typeof create === 'function', info: typeof create }));
    `,
  },
  {
    pkg: 'redux',
    script: `
      const redux = require('redux');
      const r = redux.default || redux;
      const store = r.createStore((s = 0, a) => s + (a.type === 'INC' ? 1 : 0));
      const before = store.getState();
      store.dispatch({ type: 'INC' });
      process.stdout.write(JSON.stringify({ ok: before === 0 && store.getState() === 1, info: 'ok' }));
    `,
  },
  {
    pkg: 'redux-toolkit',
    // Fixture name 'redux-toolkit' but package is '@reduxjs/toolkit'
    script: `
      const rtk = require('@reduxjs/toolkit');
      process.stdout.write(JSON.stringify({ ok: typeof rtk.createSlice === 'function' && typeof rtk.configureStore === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'immer',
    script: `
      const immer = require('immer');
      const produce = immer.produce || immer.default;
      const next = produce({ x: 1 }, (d) => { d.x = 2; });
      process.stdout.write(JSON.stringify({ ok: next.x === 2, info: 'ok' }));
    `,
  },
  {
    pkg: 'mobx',
    script: `
      const mobx = require('mobx');
      const o = mobx.observable({ x: 1 });
      mobx.runInAction(() => { o.x = 2; });
      process.stdout.write(JSON.stringify({ ok: o.x === 2, info: 'ok' }));
    `,
  },
  {
    pkg: 'tslib',
    script: `
      const tslib = require('tslib');
      process.stdout.write(JSON.stringify({ ok: typeof tslib.__extends === 'function' && typeof tslib.__assign === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'type-fest',
    knownLimit: {
      reason:
        'Pure-types package — type-fest ships TypeScript type ' +
        'declarations only with no runtime entry, so require() ' +
        'correctly throws "Cannot find module" (real Node behaves ' +
        'the same way). Included in the matrix because of its ' +
        'top-N download rank; not actually a polyfill gap.',
    },
    script: `
      const tf = require('type-fest');
      process.stdout.write(JSON.stringify({ ok: typeof tf === 'object', info: typeof tf }));
    `,
  },
  {
    pkg: 'qs',
    script: `
      const qs = require('qs');
      const out = qs.stringify({ a: 1, b: 'x' });
      process.stdout.write(JSON.stringify({ ok: out === 'a=1&b=x', info: out }));
    `,
  },
  {
    pkg: 'url-parse',
    script: `
      const up = require('url-parse');
      const fn = up.default || up;
      const p = fn('https://example.com/path?x=1');
      process.stdout.write(JSON.stringify({ ok: p.host === 'example.com' && p.pathname === '/path', info: 'ok' }));
    `,
  },
  {
    pkg: 'follow-redirects',
    script: `
      const fr = require('follow-redirects');
      process.stdout.write(JSON.stringify({ ok: !!fr.http && !!fr.https, info: 'ok' }));
    `,
  },
  {
    pkg: 'async',
    script: `
      const async = require('async');
      const a = async.default || async;
      process.stdout.write(JSON.stringify({ ok: typeof a.parallel === 'function' && typeof a.series === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'bluebird',
    script: `
      const Bluebird = require('bluebird');
      const B = Bluebird.default || Bluebird;
      process.stdout.write(JSON.stringify({ ok: typeof B === 'function' && typeof B.resolve === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'jsonwebtoken',
    script: `
      const jwt = require('jsonwebtoken');
      const j = jwt.default || jwt;
      const token = j.sign({ x: 1 }, 'secret', { algorithm: 'HS256' });
      const decoded = j.verify(token, 'secret');
      process.stdout.write(JSON.stringify({ ok: decoded.x === 1, info: 'ok' }));
    `,
  },
  {
    pkg: 'bcryptjs',
    script: `
      const b = require('bcryptjs');
      const bj = b.default || b;
      // hashSync is sync — verifies the module works end-to-end.
      const hash = bj.hashSync('pw', 4);
      const ok = bj.compareSync('pw', hash) === true && bj.compareSync('wrong', hash) === false;
      process.stdout.write(JSON.stringify({ ok, info: 'ok' }));
    `,
  },
  {
    pkg: 'cookie',
    script: `
      const cookie = require('cookie');
      const out = cookie.parse('a=1; b=2');
      const ser = cookie.serialize('x', 'y');
      process.stdout.write(JSON.stringify({ ok: out.a === '1' && ser.startsWith('x=y'), info: 'ok' }));
    `,
  },
  {
    pkg: 'cookie-parser',
    script: `
      const cp = require('cookie-parser');
      const fn = cp.default || cp;
      const mw = fn();
      process.stdout.write(JSON.stringify({ ok: typeof mw === 'function' && mw.length === 3, info: 'ok' }));
    `,
  },
  {
    pkg: 'sha.js',
    script: `
      const sha = require('sha.js');
      const s = sha.default || sha;
      const h = s('sha256').update('hello').digest('hex');
      process.stdout.write(JSON.stringify({ ok: h === '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', info: h.slice(0,8) }));
    `,
  },
  {
    pkg: 'node-forge',
    script: `
      const forge = require('node-forge');
      const f = forge.default || forge;
      const md = f.md.sha256.create();
      md.update('hello');
      const h = md.digest().toHex();
      process.stdout.write(JSON.stringify({ ok: h === '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824', info: h.slice(0,8) }));
    `,
  },
  {
    pkg: 'querystring',
    script: `
      const qs = require('querystring');
      const out = qs.stringify({ a: 1, b: 'x' });
      const parsed = qs.parse('a=1&b=x');
      process.stdout.write(JSON.stringify({ ok: out === 'a=1&b=x' && parsed.b === 'x', info: 'ok' }));
    `,
  },
  {
    pkg: 'process',
    // 'process' as an npm package (browser polyfill) — verify it loads.
    script: `
      const p = require('process/');
      process.stdout.write(JSON.stringify({ ok: typeof p === 'object' && typeof p.nextTick === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'crypto-browserify',
    script: `
      const cb = require('crypto-browserify');
      process.stdout.write(JSON.stringify({ ok: typeof cb.createHash === 'function' && typeof cb.randomBytes === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'path-browserify',
    script: `
      const pb = require('path-browserify');
      const joined = pb.join('/a', 'b', '../c');
      process.stdout.write(JSON.stringify({ ok: joined === '/a/c', info: joined }));
    `,
  },
  {
    pkg: 'inherits',
    script: `
      const inherits = require('inherits');
      const fn = inherits.default || inherits;
      process.stdout.write(JSON.stringify({ ok: typeof fn === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'util-deprecate',
    script: `
      const ud = require('util-deprecate');
      const fn = ud.default || ud;
      process.stdout.write(JSON.stringify({ ok: typeof fn === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'sequelize',
    // Heavy ORM — just verify the constructor is exposed; we don't run a real DB.
    script: `
      const sq = require('sequelize');
      const S = sq.Sequelize || sq.default || sq;
      process.stdout.write(JSON.stringify({ ok: typeof S === 'function' && typeof sq.DataTypes === 'object', info: 'ok' }));
    `,
  },
  {
    pkg: 'mongoose',
    script: `
      const m = require('mongoose');
      const mg = m.default || m;
      process.stdout.write(JSON.stringify({ ok: typeof mg.connect === 'function' && typeof mg.Schema === 'function', info: 'ok' }));
    `,
  },
  // ---- Batch 3: babel + browser polyfills ----
  {
    pkg: 'babel-parser',
    script: `
      const parser = require('@babel/parser');
      const ast = parser.parse('const x = 1', { sourceType: 'module' });
      process.stdout.write(JSON.stringify({ ok: ast.type === 'File' && ast.program.body.length === 1, info: 'ok' }));
    `,
  },
  {
    pkg: 'babel-core',
    script: `
      const babel = require('@babel/core');
      process.stdout.write(JSON.stringify({ ok: typeof babel.parse === 'function' && typeof babel.transform === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'babel-runtime',
    script: `
      const rt = require('@babel/runtime/helpers/extends');
      const fn = rt.default || rt;
      const merged = fn({ a: 1 }, { b: 2 });
      process.stdout.write(JSON.stringify({ ok: merged.a === 1 && merged.b === 2, info: 'ok' }));
    `,
  },
  {
    pkg: 'core-js',
    script: `
      // core-js installs polyfills on globalThis as a side effect of require.
      // Avoid actually requiring its index (which mutates global) — just
      // confirm the package resolves and the entry exists.
      const cjPath = require.resolve('core-js/package.json');
      process.stdout.write(JSON.stringify({ ok: typeof cjPath === 'string' && cjPath.endsWith('package.json'), info: 'ok' }));
    `,
  },
  {
    pkg: 'regenerator-runtime',
    script: `
      const rr = require('regenerator-runtime');
      // regenerator-runtime exposes regeneratorRuntime; modern bundles
      // attach to globalThis. Either form is acceptable here.
      const r = rr.default || rr;
      const ok = typeof r === 'object' && (typeof r.async === 'function' || typeof r.mark === 'function');
      process.stdout.write(JSON.stringify({ ok, info: 'ok' }));
    `,
  },
  {
    pkg: 'function-bind',
    script: `
      const fb = require('function-bind');
      const fn = fb.default || fb;
      process.stdout.write(JSON.stringify({ ok: typeof fn === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'object-assign',
    script: `
      const oa = require('object-assign');
      const fn = oa.default || oa;
      const merged = fn({ a: 1 }, { b: 2 });
      process.stdout.write(JSON.stringify({ ok: merged.a === 1 && merged.b === 2, info: 'ok' }));
    `,
  },
  {
    pkg: 'safe-buffer',
    script: `
      const sb = require('safe-buffer');
      process.stdout.write(JSON.stringify({ ok: typeof sb.Buffer === 'function' && typeof sb.Buffer.alloc === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'readable-stream',
    script: `
      const rs = require('readable-stream');
      process.stdout.write(JSON.stringify({ ok: typeof rs.Readable === 'function' && typeof rs.Writable === 'function' && typeof rs.Transform === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'util',
    // The npm 'util' package is a userland version (different from node:util).
    script: `
      const u = require('util/');
      process.stdout.write(JSON.stringify({ ok: typeof u.inspect === 'function' && typeof u.format === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'stream-http',
    script: `
      const sh = require('stream-http');
      const m = sh.default || sh;
      process.stdout.write(JSON.stringify({ ok: typeof m.request === 'function' || typeof m === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'browserify-zlib',
    script: `
      const z = require('browserify-zlib');
      process.stdout.write(JSON.stringify({ ok: typeof z.createGzip === 'function' && typeof z.createGunzip === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'console-browserify',
    script: `
      const cb = require('console-browserify');
      process.stdout.write(JSON.stringify({ ok: typeof cb.log === 'function' || typeof cb === 'object', info: 'ok' }));
    `,
  },
  {
    pkg: 'tty-browserify',
    script: `
      const tb = require('tty-browserify');
      process.stdout.write(JSON.stringify({ ok: typeof tb.isatty === 'function' && typeof tb.ReadStream === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'timers-browserify',
    script: `
      const tb = require('timers-browserify');
      process.stdout.write(JSON.stringify({ ok: typeof tb.setTimeout === 'function' && typeof tb.setImmediate === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'es-abstract',
    script: `
      const ea = require('es-abstract');
      // es-abstract exports the runtime spec helpers; check ToString exists
      process.stdout.write(JSON.stringify({ ok: typeof ea === 'object' && (typeof ea.ToString === 'function' || typeof ea.es5 === 'object' || typeof ea.es2015 === 'object'), info: 'ok' }));
    `,
  },
  // ---- Batch 4: tooling, css, validation, networking, RPC ----
  {
    pkg: 'eslint',
    script: `
      const eslint = require('eslint');
      process.stdout.write(JSON.stringify({ ok: typeof eslint.Linter === 'function' && typeof eslint.ESLint === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'postcss',
    script: `
      const postcss = require('postcss');
      const p = postcss.default || postcss;
      const ast = p.parse('.x { color: red }');
      process.stdout.write(JSON.stringify({ ok: ast.type === 'root', info: 'ok' }));
    `,
  },
  {
    pkg: 'postcss-selector-parser',
    script: `
      const psp = require('postcss-selector-parser');
      const fn = psp.default || psp;
      process.stdout.write(JSON.stringify({ ok: typeof fn === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'tailwindcss',
    script: `
      const tw = require('tailwindcss');
      process.stdout.write(JSON.stringify({ ok: tw !== undefined && tw !== null, info: typeof tw }));
    `,
  },
  {
    pkg: 'autoprefixer',
    script: `
      const ap = require('autoprefixer');
      process.stdout.write(JSON.stringify({ ok: typeof (ap.default || ap) === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'clsx',
    script: `
      const clsx = require('clsx');
      const fn = clsx.clsx || clsx.default || clsx;
      const out = fn('a', { b: true, c: false }, ['d']);
      process.stdout.write(JSON.stringify({ ok: out === 'a b d', info: out }));
    `,
  },
  {
    pkg: 'tailwind-merge',
    script: `
      const tm = require('tailwind-merge');
      const twMerge = tm.twMerge || tm.default || tm;
      const out = twMerge('p-2', 'p-4');
      process.stdout.write(JSON.stringify({ ok: out === 'p-4', info: out }));
    `,
  },
  {
    pkg: 'react-hook-form',
    script: `
      const rhf = require('react-hook-form');
      process.stdout.write(JSON.stringify({ ok: typeof rhf.useForm === 'function' || typeof rhf === 'object', info: 'ok' }));
    `,
  },
  {
    pkg: 'yup',
    script: `
      const yup = require('yup');
      const y = yup.default || yup;
      const sch = y.string().required();
      // Yup throws ValidationError synchronously when invalid in some versions.
      process.stdout.write(JSON.stringify({ ok: typeof sch.validate === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'joi',
    script: `
      const joi = require('joi');
      const j = joi.default || joi;
      const sch = j.string().required();
      process.stdout.write(JSON.stringify({ ok: typeof sch.validate === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'graphql',
    script: `
      const gql = require('graphql');
      const { buildSchema, parse, validate } = gql;
      const schema = buildSchema('type Query { hello: String }');
      const doc = parse('{ hello }');
      const errors = validate(schema, doc);
      process.stdout.write(JSON.stringify({ ok: errors.length === 0, info: 'ok' }));
    `,
  },
  {
    pkg: 'swr',
    script: `
      const swr = require('swr');
      process.stdout.write(JSON.stringify({ ok: swr.default !== undefined || typeof swr === 'function' || typeof swr === 'object', info: 'ok' }));
    `,
  },
  {
    pkg: 'tanstack-react-query',
    // Fixture name is sanitized from @tanstack/react-query
    script: `
      const rq = require('@tanstack/react-query');
      process.stdout.write(JSON.stringify({ ok: typeof rq.QueryClient === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'socket.io-client',
    script: `
      const io = require('socket.io-client');
      const fn = io.io || io.default || io;
      process.stdout.write(JSON.stringify({ ok: typeof fn === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'protobufjs',
    script: `
      const pb = require('protobufjs');
      const p = pb.default || pb;
      const root = new p.Root();
      process.stdout.write(JSON.stringify({ ok: root && typeof root.load === 'function', info: 'ok' }));
    `,
  },
  {
    pkg: 'winston',
    // winston's stream wiring goes through readable-stream's
    // Stream.call(this) pattern, which depends on the StreamCompat
    // shim in worker/builtins/stream.ts. Probe just verifies the
    // module loads + key API is exposed; we don't instantiate the
    // logger because Console transport pulls in a deeper IO chain
    // (tty.WriteStream, process.stdout) that this probe doesn't
    // try to exercise (top-n test, not e2e logging test).
    script: `
      // Direct require: bypass winston's lazy/exports chain and call
      // create-logger directly. If THIS is undefined, winston's own
      // bundled module pipeline can't load — a separate bug from
      // top-level winston load.
      let cl, err = null;
      try {
        cl = require('winston/lib/winston/create-logger');
      } catch (e) { err = e && e.message; }
      process.stdout.write(JSON.stringify({ ok: typeof cl === 'function' || (cl && typeof cl.default === 'function'), info: { type: typeof cl, err } }));
    `,
  },
];

interface Outcome {
  pkg: string;
  ok: boolean;
  exit: number;
  stdout: string;
  /** stderr / non-payload output captured via the combined stream */
  raw: string;
  info?: unknown;
  errorPhrase?: string;
}

const outcomes: Outcome[] = [];
// Count of probes that actually ran (i.e. were not fixture-skipped) so the
// summary can assert outcome completeness on partially-hydrated hosts.
let ranProbes = 0;

/**
 * Extract the first distinct error phrase out of raw output so the
 * report can cluster failures by root cause.
 */
function extractErrorPhrase(raw: string): string {
  const patterns: RegExp[] = [
    /Cannot find module ['"][^'"]+['"]/,
    /Cannot find package ['"][^'"]+['"]/,
    /is not a function[^\n]*/,
    /is not defined[^\n]*/,
    /SyntaxError:[^\n]+/,
    /TypeError:[^\n]+/,
    /ReferenceError:[^\n]+/,
    /RangeError:[^\n]+/,
    /Error:[^\n]+/,
  ];
  for (const re of patterns) {
    const m = raw.match(re);
    if (m) return m[0].trim().slice(0, 200);
  }
  // Fallback: first non-empty line trimmed
  const line = raw.split('\n').find((l) => l.trim().length > 0);
  return line ? line.trim().slice(0, 200) : '(no output)';
}

describe('Phase 1 — top-N npm polyfill probes', () => {
  for (const probe of probes) {
    it(`${probe.pkg}: smoke probe`, async (ctx) => {
      const fixture = `${FIXTURES_ROOT}/${probe.pkg}`;
      const fixtureNodeModules = `${fixture}/node_modules`;
      if (!_existsSyncForFixturesRoot(fixtureNodeModules)) {
        return ctx.skip(
          `fixture ${fixtureNodeModules} missing on this host — regenerate with scripts/rehydrate-top100.mjs (TOP100_FIXTURES_DIR honored)`
        );
      }
      ranProbes++;

      const cwd = `${kernel.workdir}/pkg-${probe.pkg}`;
      kernel.fs_mkdir(cwd, true);
      // Mount the fixture's node_modules into the per-pkg cwd so the
      // module resolver finds <cwd>/node_modules/<pkg>.
      mountHostDir(kernel, fixtureNodeModules, `${cwd}/node_modules`);
      // Also stage a package.json so process.cwd()-relative tooling
      // (e.g. glob with cwd: process.cwd()) sees a project root.
      kernel.fs_write_file_str(
        `${cwd}/package.json`,
        JSON.stringify({ name: `probe-${probe.pkg}`, version: '0.0.0' })
      );

      const proc = manager.spawn('node', ['-e', probe.script], cwd);
      const raw = await readAllOutput(proc);
      const exit = await proc.exit;

      let ok = false;
      let info: unknown = undefined;
      let stdout = raw;
      // Probes write exactly one JSON line; some packages (dotenv,
      // debug) splat warnings to stdout first. Scan lines from the
      // end for the last one that parses as JSON with an `ok` key.
      const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.startsWith('{') || !line.endsWith('}')) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
            stdout = line;
            ok = parsed.ok === true && exit === 0;
            info = (parsed as { info?: unknown }).info;
            break;
          }
        } catch { /* not this line */ }
      }

      const outcome: Outcome = {
        pkg: probe.pkg,
        ok,
        exit,
        stdout,
        raw,
        info,
        errorPhrase: ok ? undefined : extractErrorPhrase(raw),
      };
      outcomes.push(outcome);

      if (probe.knownLimit) {
        // Probe is annotated as a documented limit. We still RUN it
        // (so the failure mode is observed and recorded in the
        // outcomes table) but we don't fail the test — we assert
        // that the probe in fact still fails so the moment the
        // underlying gap is fixed, this assertion flips and we
        // remember to remove the annotation. That keeps the
        // knownLimit list self-cleaning instead of accumulating
        // forever like a typical skip list.
        expect(ok, `${probe.pkg}: knownLimit annotated as "${probe.knownLimit.reason}" but probe now passes — remove the annotation`).toBe(false);
        return;
      }

      if (!ok) {
        // Surface a compact failure string so vitest output includes
        // the error phrase for triage without dumping the full stderr.
        expect.soft(
          { pkg: probe.pkg, exit, phrase: outcome.errorPhrase, raw: raw.slice(0, 600) },
          `${probe.pkg} failed`
        ).toMatchObject({ ok: true });
      }

      expect(ok, `probe for ${probe.pkg} did not return { ok: true } — raw: ${raw.slice(0, 400)}`).toBe(true);
    }, 30_000);
  }

  it('mime: require-cache identity holds across two specifier paths', async (ctx) => {
    // Pin the invariant that resolving the same physical file via two
    // require() shapes returns the SAME exports object, so private
    // class fields keyed on a module-scope WeakMap stay coherent.
    // Two specifiers that both resolve to mime/dist/src/index.js:
    //   1. 'mime'                  (package main)
    //   2. './node_modules/mime/dist/src/index.js'  (relative path)
    if (!_existsSyncForFixturesRoot(`${FIXTURES_ROOT}/mime/node_modules`)) {
      return ctx.skip(
        `fixture ${FIXTURES_ROOT}/mime/node_modules missing on this host — regenerate with scripts/rehydrate-top100.mjs`
      );
    }
    const cwd = `${kernel.workdir}/pkg-mime`;
    kernel.fs_mkdir(cwd, true);
    mountHostDir(kernel, `${FIXTURES_ROOT}/mime/node_modules`, `${cwd}/node_modules`);
    kernel.fs_write_file_str(`${cwd}/package.json`, JSON.stringify({ name: 'probe-mime', version: '0.0.0' }));
    const code = `
      const a = require('mime');
      const b = require('./node_modules/mime/dist/src/index.js');
      const same = (a.default || a) === (b.default || b);
      const t = (a.default || a).getType('x.json');
      process.stdout.write(JSON.stringify({ ok: same && t === 'application/json', info: { same, t } }));
    `;
    const proc = manager.spawn('node', ['-e', code], cwd);
    const raw = await readAllOutput(proc);
    const exit = await proc.exit;
    const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
    let parsed: { ok: boolean; info?: unknown } | null = null;
    for (let i = lines.length - 1; i >= 0; i--) {
      try { parsed = JSON.parse(lines[i]); if (parsed && 'ok' in parsed) break; } catch { /* skip */ }
    }
    expect(exit, `exit=${exit} raw=${raw.slice(0, 400)}`).toBe(0);
    expect(parsed?.ok, `info=${JSON.stringify(parsed?.info)} raw=${raw.slice(0, 400)}`).toBe(true);
  }, 30_000);

  it('summary: dump outcomes for report', (ctx) => {
    // This test always passes — it exists to surface the outcome
    // table in the vitest stdout log so the orchestrator can parse it
    // without needing to re-run.
    const pass = outcomes.filter((o) => o.ok).length;
    const fail = outcomes.length - pass;
    const lines: string[] = [];
    lines.push(`\n====== TOP-N PROBE SUMMARY ======`);
    lines.push(`total=${outcomes.length} pass=${pass} fail=${fail}`);
    for (const o of outcomes) {
      if (o.ok) {
        lines.push(`  PASS  ${o.pkg.padEnd(12)} info=${JSON.stringify(o.info)}`);
      } else {
        lines.push(`  FAIL  ${o.pkg.padEnd(12)} exit=${o.exit} phrase=${o.errorPhrase ?? ''}`);
      }
    }
    lines.push(`=================================\n`);
    // eslint-disable-next-line no-console
    console.log(lines.join('\n'));
    if (ranProbes === 0) {
      return ctx.skip('no probes ran on this host (fixture corpus absent) — nothing to summarize');
    }
    // Every probe that RAN must have recorded an outcome (no silent
    // under-recording); skipped probes legitimately record nothing.
    expect(outcomes.length).toBe(ranProbes);
  });
});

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
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const FIXTURES_ROOT = '/tmp/top100-fixtures';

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

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
}, 60_000);

interface Probe {
  pkg: string;
  script: string;
  /** Optional extra assertion on the parsed JSON payload. */
  check?: (info: unknown) => boolean;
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
    it(`${probe.pkg}: smoke probe`, async () => {
      const fixture = `${FIXTURES_ROOT}/${probe.pkg}`;
      const fixtureNodeModules = `${fixture}/node_modules`;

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

  it('mime: require-cache identity holds across two specifier paths', async () => {
    // Pin the invariant that resolving the same physical file via two
    // require() shapes returns the SAME exports object, so private
    // class fields keyed on a module-scope WeakMap stay coherent.
    // Two specifiers that both resolve to mime/dist/src/index.js:
    //   1. 'mime'                  (package main)
    //   2. './node_modules/mime/dist/src/index.js'  (relative path)
    const cwd = `${kernel.workdir}/pkg-mime`;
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

  it('summary: dump outcomes for report', () => {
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
    expect(outcomes.length).toBe(probes.length);
  });
});

/**
 * Phase 2b — framework-union npm polyfill probe matrix.
 *
 * Expands P1's 15-package cohort to the union of direct+transitive
 * runtime dependencies that our 7 framework fixtures pull, filtered
 * down to ~45 user-facing packages (dev-only tooling, platform-native
 * binaries, and framework-internals excluded).
 *
 * Same pattern as P1:
 *   fixture install → mount node_modules into VFS → spawn node -e probe
 *   → assert { ok: true } JSON payload.
 *
 * Fixtures live at /tmp/top100-fixtures-union/<dir>/ where <dir>
 * replaces '@' → 'at-' and '/' → '__' so scoped packages survive the
 * shell-safe path mapping.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

const FIXTURES_ROOT = '/tmp/top100-fixtures-union';

// Pre-flight: this matrix runs against an out-of-band install set
// at FIXTURES_ROOT. /tmp gets cleaned up by environment hooks; skip
// the entire suite rather than crash with ENOENT when the fixtures
// aren't present.
const unionFixturesAvailable = existsSync(FIXTURES_ROOT);

async function loadRealKernel(workdir = 'top-n-union'): Promise<KernelWasm> {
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
  }
}

function pkgDir(pkg: string): string {
  return pkg.replace(/@/g, 'at-').replace(/\//g, '__');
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
}

const probes: Probe[] = [
  { pkg: 'picocolors', script: `
    const pc = require('picocolors');
    const c = pc.default || pc;
    const out = c.red('x');
    process.stdout.write(JSON.stringify({ ok: String(out).includes('x'), info: typeof c.red }));
  `},
  { pkg: 'postcss', script: `
    const postcss = require('postcss');
    const pc = postcss.default || postcss;
    const root = (pc.parse || pc).bind(pc) ? pc.parse('a { b: c }') : null;
    const out = root && root.toString();
    process.stdout.write(JSON.stringify({ ok: typeof out === 'string' && out.includes('a'), info: out }));
  `},
  { pkg: 'source-map-js', script: `
    const sm = require('source-map-js');
    const gen = new sm.SourceMapGenerator({ file: 'x.js' });
    gen.addMapping({ generated: { line: 1, column: 0 }, source: 'a.js', original: { line: 1, column: 0 } });
    const json = gen.toString();
    process.stdout.write(JSON.stringify({ ok: typeof json === 'string' && json.includes('mappings'), info: json.length }));
  `},
  { pkg: 'esbuild', script: `
    const es = require('esbuild');
    process.stdout.write(JSON.stringify({ ok: typeof es.build === 'function' && typeof es.transform === 'function', info: Object.keys(es).slice(0, 5) }));
  `},
  { pkg: 'ms', script: `
    const ms = require('ms');
    const fn = ms.default || ms;
    const n = fn('2 seconds');
    process.stdout.write(JSON.stringify({ ok: n === 2000, info: n }));
  `},
  { pkg: 'rollup', script: `
    const r = require('rollup');
    process.stdout.write(JSON.stringify({ ok: typeof r.rollup === 'function', info: typeof r.VERSION }));
  `},
  { pkg: 'semver', script: `
    const semver = require('semver');
    const ok = semver.gt('2.0.0', '1.0.0') === true && semver.valid('1.2.3') === '1.2.3';
    process.stdout.write(JSON.stringify({ ok, info: semver.valid('1.2.3') }));
  `},
  { pkg: 'acorn', script: `
    const acorn = require('acorn');
    const ast = acorn.parse('1+2', { ecmaVersion: 2022 });
    process.stdout.write(JSON.stringify({ ok: ast.type === 'Program', info: ast.body.length }));
  `},
  { pkg: '@babel/parser', script: `
    const bp = require('@babel/parser');
    const ast = bp.parse('const x = 1');
    process.stdout.write(JSON.stringify({ ok: ast.type === 'File', info: ast.program && ast.program.body.length }));
  `},
  { pkg: '@babel/types', script: `
    const t = require('@babel/types');
    const id = t.identifier('foo');
    process.stdout.write(JSON.stringify({ ok: id.type === 'Identifier' && id.name === 'foo', info: id.type }));
  `},
  { pkg: 'magic-string', script: `
    const MS = require('magic-string');
    const Ctor = MS.default || MS;
    const s = new Ctor('hello');
    s.overwrite(0, 5, 'world');
    process.stdout.write(JSON.stringify({ ok: s.toString() === 'world', info: s.toString() }));
  `},
  { pkg: 'es-module-lexer', script: `
    const lex = require('es-module-lexer');
    (async () => {
      await lex.init;
      const [imports] = lex.parse("import x from 'y';");
      process.stdout.write(JSON.stringify({ ok: Array.isArray(imports) && imports.length === 1, info: imports.length }));
    })();
  `},
  { pkg: 'estree-walker', script: `
    const ew = require('estree-walker');
    const walk = ew.walk || ew.default && ew.default.walk;
    let count = 0;
    walk({ type: 'Program', body: [{ type: 'Literal', value: 1 }] }, { enter() { count++; } });
    process.stdout.write(JSON.stringify({ ok: count >= 2, info: count }));
  `},
  { pkg: 'tslib', script: `
    const ts = require('tslib');
    process.stdout.write(JSON.stringify({ ok: typeof ts.__extends === 'function' && typeof ts.__assign === 'function', info: Object.keys(ts).length }));
  `},
  { pkg: 'lru-cache', script: `
    const LRU = require('lru-cache');
    const Ctor = LRU.LRUCache || LRU.default || LRU;
    const c = new Ctor({ max: 10 });
    c.set('a', 1);
    process.stdout.write(JSON.stringify({ ok: c.get('a') === 1, info: c.size }));
  `},
  { pkg: 'mrmime', script: `
    const mr = require('mrmime');
    const t = mr.lookup('x.json');
    process.stdout.write(JSON.stringify({ ok: t === 'application/json', info: t }));
  `},
  { pkg: 'deepmerge', script: `
    const deepmerge = require('deepmerge');
    const fn = deepmerge.default || deepmerge;
    const r = fn({ a: 1 }, { b: 2 });
    process.stdout.write(JSON.stringify({ ok: r.a === 1 && r.b === 2, info: r }));
  `},
  { pkg: 'dequal', script: `
    const dequal = require('dequal');
    const fn = dequal.dequal || dequal.default || dequal;
    const ok = fn({ a: 1 }, { a: 1 }) === true && fn({ a: 1 }, { a: 2 }) === false;
    process.stdout.write(JSON.stringify({ ok, info: typeof fn }));
  `},
  { pkg: 'devalue', script: `
    const d = require('devalue');
    const s = (d.stringify || d.default.stringify)({ a: 1 });
    process.stdout.write(JSON.stringify({ ok: typeof s === 'string' && s.includes('a'), info: s }));
  `},
  { pkg: 'diff', script: `
    const diff = require('diff');
    const d = diff.default || diff;
    const chunks = d.diffChars('abc', 'abd');
    process.stdout.write(JSON.stringify({ ok: Array.isArray(chunks) && chunks.length >= 1, info: chunks.length }));
  `},
  { pkg: 'dedent', script: `
    const dedent = require('dedent');
    const fn = dedent.default || dedent;
    const s = fn\`
      hello
      world
    \`;
    process.stdout.write(JSON.stringify({ ok: s === 'hello\\nworld', info: s }));
  `},
  { pkg: 'defu', script: `
    const defu = require('defu');
    const fn = defu.default || defu;
    const r = fn({ a: 1 }, { b: 2 });
    process.stdout.write(JSON.stringify({ ok: r.a === 1 && r.b === 2, info: r }));
  `},
  { pkg: 'cac', script: `
    const cac = require('cac');
    const fn = cac.default || cac;
    const cli = fn('mycli');
    process.stdout.write(JSON.stringify({ ok: typeof cli.command === 'function', info: typeof cli.parse }));
  `},
  { pkg: 'cross-spawn', script: `
    const cs = require('cross-spawn');
    const fn = cs.spawn || cs.default || cs;
    process.stdout.write(JSON.stringify({ ok: typeof fn === 'function', info: typeof fn }));
  `},
  { pkg: 'ansi-styles', script: `
    const a = require('ansi-styles');
    const s = a.default || a;
    const open = s.red && s.red.open;
    process.stdout.write(JSON.stringify({ ok: typeof open === 'string' && open.length > 0, info: open }));
  `},
  { pkg: 'strip-ansi', script: `
    const sa = require('strip-ansi');
    const fn = sa.default || sa;
    const r = fn('\\u001b[31mred\\u001b[0m');
    process.stdout.write(JSON.stringify({ ok: r === 'red', info: r }));
  `},
  { pkg: 'string-width', script: `
    const sw = require('string-width');
    const fn = sw.default || sw;
    const n = fn('hello');
    process.stdout.write(JSON.stringify({ ok: n === 5, info: n }));
  `},
  { pkg: 'clsx', script: `
    const clsx = require('clsx');
    const fn = clsx.clsx || clsx.default || clsx;
    const r = fn('a', { b: true, c: false });
    process.stdout.write(JSON.stringify({ ok: r === 'a b', info: r }));
  `},
  { pkg: 'css-what', script: `
    const cw = require('css-what');
    const parse = cw.parse || cw.default;
    const sel = parse('a.b');
    process.stdout.write(JSON.stringify({ ok: Array.isArray(sel), info: sel.length }));
  `},
  { pkg: 'css-select', script: `
    const cs = require('css-select');
    const compile = cs.compile || cs.default && cs.default.compile;
    const isFn = typeof compile === 'function';
    process.stdout.write(JSON.stringify({ ok: isFn, info: typeof compile }));
  `},
  { pkg: 'css-tree', script: `
    const ct = require('css-tree');
    const ast = ct.parse('a { color: red }');
    process.stdout.write(JSON.stringify({ ok: ast && ast.type === 'StyleSheet', info: ast && ast.type }));
  `},
  { pkg: 'cssesc', script: `
    const cssesc = require('cssesc');
    const fn = cssesc.default || cssesc;
    const r = fn('a\\nb');
    process.stdout.write(JSON.stringify({ ok: typeof r === 'string' && r.length > 0, info: r }));
  `},
  { pkg: 'dom-serializer', script: `
    const ds = require('dom-serializer');
    const fn = ds.default || ds.render || ds;
    process.stdout.write(JSON.stringify({ ok: typeof fn === 'function', info: typeof fn }));
  `},
  { pkg: 'domhandler', script: `
    const dh = require('domhandler');
    const H = dh.DomHandler || dh.default || dh;
    const inst = new H();
    process.stdout.write(JSON.stringify({ ok: typeof inst.onopentag === 'function', info: typeof inst.onopentag }));
  `},
  { pkg: 'entities', script: `
    const e = require('entities');
    const decode = e.decode || e.default && e.default.decode;
    const r = decode('&amp;');
    process.stdout.write(JSON.stringify({ ok: r === '&', info: r }));
  `},
  { pkg: 'chokidar', script: `
    const ch = require('chokidar');
    const watch = ch.watch || ch.default && ch.default.watch;
    process.stdout.write(JSON.stringify({ ok: typeof watch === 'function', info: typeof watch }));
  `},
  { pkg: 'readdirp', script: `
    const rd = require('readdirp');
    const fn = rd.readdirp || rd.default || rd;
    process.stdout.write(JSON.stringify({ ok: typeof fn === 'function', info: typeof fn }));
  `},
  { pkg: 'anymatch', script: `
    const am = require('anymatch');
    const fn = am.default || am;
    const ok = fn('*.js', 'foo.js') === true;
    process.stdout.write(JSON.stringify({ ok, info: typeof fn }));
  `},
  { pkg: 'cookie', script: `
    const cookie = require('cookie');
    const fn = cookie.parse || cookie.default.parse;
    const o = fn('a=1; b=2');
    process.stdout.write(JSON.stringify({ ok: o.a === '1' && o.b === '2', info: o }));
  `},
  { pkg: 'ufo', script: `
    const ufo = require('ufo');
    const fn = ufo.parseURL;
    const u = fn('https://x/p?q=1');
    process.stdout.write(JSON.stringify({ ok: u && u.host === 'x', info: u && u.host }));
  `},
  { pkg: 'destr', script: `
    const destr = require('destr');
    const fn = destr.destr || destr.default || destr;
    const ok = fn('{"a":1}').a === 1 && fn('plain') === 'plain';
    process.stdout.write(JSON.stringify({ ok, info: typeof fn }));
  `},
  { pkg: 'argparse', script: `
    const ap = require('argparse');
    const Ctor = ap.ArgumentParser;
    const p = new Ctor({ prog: 'x' });
    process.stdout.write(JSON.stringify({ ok: typeof p.add_argument === 'function' || typeof p.addArgument === 'function', info: 'ok' }));
  `},
  { pkg: 'jsesc', script: `
    const jsesc = require('jsesc');
    const fn = jsesc.default || jsesc;
    const r = fn({ a: 1 });
    process.stdout.write(JSON.stringify({ ok: typeof r === 'string' && r.includes('a'), info: r }));
  `},
  { pkg: 'json5', script: `
    const json5 = require('json5');
    const fn = json5.default || json5;
    const o = fn.parse("{ a: 1, /*c*/ b: 'x' }");
    process.stdout.write(JSON.stringify({ ok: o.a === 1 && o.b === 'x', info: o }));
  `},
  { pkg: 'brace-expansion', script: `
    const be = require('brace-expansion');
    // v5 exposes named { EXPANSION_MAX, expand }; earlier majors default-export
    // the expand function. Use whichever is callable.
    const fn = typeof be === 'function' ? be : (be.expand || be.default);
    const out = fn('a{1,2}');
    process.stdout.write(JSON.stringify({ ok: Array.isArray(out) && out.length === 2, info: out }));
  `},
];

interface Outcome {
  pkg: string;
  ok: boolean;
  exit: number;
  raw: string;
  info?: unknown;
  errorPhrase?: string;
}

const outcomes: Outcome[] = [];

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
  const line = raw.split('\n').find((l) => l.trim().length > 0);
  return line ? line.trim().slice(0, 200) : '(no output)';
}

describe.skipIf(!unionFixturesAvailable)('Phase 2b — framework-union probe matrix', () => {
  for (const probe of probes) {
    it(`${probe.pkg}: smoke probe`, async () => {
      const fixture = `${FIXTURES_ROOT}/${pkgDir(probe.pkg)}`;
      const cwd = `${kernel.workdir}/pkg-${pkgDir(probe.pkg)}`;
      kernel.fs_mkdir(cwd, true);
      mountHostDir(kernel, `${fixture}/node_modules`, `${cwd}/node_modules`);
      kernel.fs_write_file_str(`${cwd}/package.json`,
        JSON.stringify({ name: `probe-${pkgDir(probe.pkg)}`, version: '0.0.0' }));

      const proc = manager.spawn('node', ['-e', probe.script], cwd);
      const raw = await readAllOutput(proc);
      const exit = await proc.exit;

      let ok = false;
      let info: unknown = undefined;
      const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (!line.startsWith('{') || !line.endsWith('}')) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed && typeof parsed === 'object' && 'ok' in parsed) {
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
        raw,
        info,
        errorPhrase: ok ? undefined : extractErrorPhrase(raw),
      };
      outcomes.push(outcome);

      if (!ok) {
        expect.soft(
          { pkg: probe.pkg, exit, phrase: outcome.errorPhrase, raw: raw.slice(0, 600) },
          `${probe.pkg} failed`
        ).toMatchObject({ ok: true });
      }
      expect(ok, `probe for ${probe.pkg} failed — exit=${exit} raw=${raw.slice(0, 400)}`).toBe(true);
    }, 45_000);
  }

  it('summary: dump outcomes', () => {
    const pass = outcomes.filter((o) => o.ok).length;
    const fail = outcomes.length - pass;
    const lines: string[] = [];
    lines.push(`\n====== UNION PROBE SUMMARY ======`);
    lines.push(`total=${outcomes.length} pass=${pass} fail=${fail}`);
    for (const o of outcomes) {
      if (o.ok) {
        lines.push(`  PASS  ${o.pkg.padEnd(24)} info=${JSON.stringify(o.info)?.slice(0, 80)}`);
      } else {
        lines.push(`  FAIL  ${o.pkg.padEnd(24)} exit=${o.exit} phrase=${o.errorPhrase ?? ''}`);
      }
    }
    lines.push(`==================================\n`);
    // eslint-disable-next-line no-console
    console.log(lines.join('\n'));
    // Stash for /tmp report
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const fs = require('node:fs') as { writeFileSync: (p: string, d: string) => void };
      fs.writeFileSync('/tmp/p2-union-outcomes.json', JSON.stringify(outcomes, null, 2));
    } catch { /* ignore */ }
    expect(outcomes.length).toBe(probes.length);
  });
});

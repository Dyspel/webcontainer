/**
 * Regression locks for defects found by the 2026-12-13 stratified corpus
 * sample (docs/repros/P34-scale-sample.md): packages real Node loads from the
 * same fixture directory and this runtime did not. Each row is the minimal
 * shape of the failing package, written straight into the VFS — no fixture
 * directory, so these run in the default suite everywhere.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

let kernel: KernelWasm;
let manager: WorkerManager;
let cwd: string;

beforeAll(async () => {
  const compiled = await WebAssembly.compile(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  kernel = new wasmModule.Kernel('regression-scale-sample');
  manager = new WorkerManager(kernel);
  cwd = kernel.workdir;
}, 30_000);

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

/** Write `files` under node_modules/<name>/ and run `body` with `out` in scope. */
async function probe(files: Record<string, string>, body: string): Promise<Record<string, unknown>> {
  for (const [rel, src] of Object.entries(files)) {
    const full = `${cwd}/${rel}`;
    kernel.fs_mkdir(full.slice(0, full.lastIndexOf('/')), true);
    kernel.fs_write_file_str(full, src);
  }
  const code = [
    'const out = {};',
    '(async () => {',
    '  try { ' + body + ' } catch (e) { out.__err = String((e && e.message) || e); }',
    "  process.stdout.write('@@WCRES@@' + JSON.stringify(out) + '@@WCEND@@');",
    '  process.exit(0);',
    '})();',
  ].join('\n');
  const raw = await readAllOutput(manager.spawn('node', ['-e', code], cwd));
  const matches = [...raw.matchAll(/@@WCRES@@([\s\S]*?)@@WCEND@@/g)];
  if (!matches.length) throw new Error('no framed result; raw=' + raw.slice(0, 400));
  return JSON.parse(matches[matches.length - 1][1]) as Record<string, unknown>;
}

describe('top-level `this` in a CommonJS module is module.exports (2stools-daq shape)', () => {
  it('`this.x = …` exports, and reads it back at module-init', async () => {
    const out = await probe({
      'node_modules/this-exports/index.js':
        "exports.mapping = { a: 1, b: 2 };\nexports.mappingKeys = Object.getOwnPropertyNames(this.mapping);\nthis.viaThis = 'yes';\n",
    }, "const m = require('this-exports'); out.keys = m.mappingKeys; out.viaThis = m.viaThis; out.leaked = typeof globalThis.viaThis;");
    expect(out.__err).toBeUndefined();
    expect(out.keys).toEqual(['a', 'b']);
    expect(out.viaThis).toBe('yes');
    expect(out.leaked).toBe('undefined'); // must not land on the global object
  });

  it('a UMD wrapper passed `this` as root attaches to exports, not the global', async () => {
    const out = await probe({
      'node_modules/umd-root/index.js':
        "(function (root) { root.UmdThing = { ok: true }; })(this);\n",
    }, "const m = require('umd-root'); out.ok = m.UmdThing && m.UmdThing.ok; out.leaked = typeof globalThis.UmdThing;");
    expect(out.__err).toBeUndefined();
    expect(out.ok).toBe(true);
    expect(out.leaked).toBe('undefined');
  });

  it('`this === module.exports` and survives `module.exports` not being reassigned', async () => {
    const out = await probe({
      'node_modules/this-identity/index.js': "exports.same = (this === module.exports) && (this === exports);\n",
    }, "out.same = require('this-identity').same;");
    expect(out.same).toBe(true);
  });
});

describe('os.constants / legacy `constants` tables (tmp@0.0.x shape: mlnck-mern-cli)', () => {
  it('tmp@0.0.x module-init expression evaluates', async () => {
    const out = await probe({
      'node_modules/tmp-shape/index.js': [
        "const fs = require('fs'), os = require('os');",
        "const _c = fs.constants && os.constants ? { fs: fs.constants, os: os.constants } : process.binding('constants');",
        'exports.CREATE_FLAGS = (_c.O_CREAT || _c.fs.O_CREAT) | (_c.O_EXCL || _c.fs.O_EXCL) | (_c.O_RDWR || _c.fs.O_RDWR);',
        'exports.EBADF = _c.EBADF || _c.os.errno.EBADF;',
        'exports.ENOENT = _c.ENOENT || _c.os.errno.ENOENT;',
      ].join('\n'),
    }, "const m = require('tmp-shape'); out.EBADF = m.EBADF; out.ENOENT = m.ENOENT; out.flags = m.CREATE_FLAGS;");
    expect(out.__err).toBeUndefined();
    expect(out.EBADF).toBe(9);
    expect(out.ENOENT).toBe(2);
    expect(out.flags).toBe(0o100 | 0o200 | 0o2); // O_CREAT | O_EXCL | O_RDWR on Linux
  });

  it('os.constants carries the full Linux errno and signal tables', async () => {
    const out = await probe({}, [
      "const c = require('os').constants;",
      'out.errnoCount = Object.keys(c.errno).length; out.signalCount = Object.keys(c.signals).length;',
      'out.EAGAIN = c.errno.EAGAIN; out.EPIPE = c.errno.EPIPE; out.SIGTERM = c.signals.SIGTERM; out.SIGWINCH = c.signals.SIGWINCH;',
      'out.RTLD_NOW = c.dlopen.RTLD_NOW; out.udp = c.UV_UDP_REUSEADDR;',
    ].join(' '));
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ errnoCount: 79, signalCount: 33, EAGAIN: 11, EPIPE: 32, SIGTERM: 15, SIGWINCH: 28, RTLD_NOW: 2, udp: 4 });
  });

  it("the legacy `constants` module is FLAT, like Node's", async () => {
    const out = await probe({}, [
      "const k = require('constants');",
      'out.EBADF = k.EBADF; out.SIGINT = k.SIGINT; out.O_RDONLY = k.O_RDONLY; out.O_WRONLY = k.O_WRONLY;',
      "out.nestedOs = typeof k.os; out.hasOwn = Object.prototype.hasOwnProperty.call(k, 'O_CREAT');",
    ].join(' '));
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ EBADF: 9, SIGINT: 2, O_RDONLY: 0, O_WRONLY: 1, nestedOs: 'undefined', hasOwn: true });
  });

  it("process.binding('constants') is NESTED per subsystem, with real tables", async () => {
    const out = await probe({}, [
      "const b = process.binding('constants');",
      'out.EBADF = b.os.errno.EBADF; out.SIGKILL = b.os.signals.SIGKILL; out.O_EXCL = b.fs.O_EXCL; out.cryptoType = typeof b.crypto;',
    ].join(' '));
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ EBADF: 9, SIGKILL: 9, O_EXCL: 0o200, cryptoType: 'object' });
  });
});

describe('an optional native addon that is not installed is MODULE_NOT_FOUND (bunyan / mongodb shape)', () => {
  // Both packages are optional accelerators. Every consumer wraps the require
  // in try/catch and takes its JS path when it throws. A stub that "loads"
  // and fails on first use sends them down the native path instead.
  it('dtrace-provider: bunyan-style guard takes the JS path', async () => {
    const out = await probe({
      'node_modules/uses-dtrace/index.js': [
        "var dtrace; try { dtrace = require('dtrace-provider' + ''); } catch (e) { dtrace = null; }",
        "module.exports = { hasDtrace: !!dtrace, create: function () { return dtrace ? dtrace.createDTraceProvider('x') : 'js-path'; } };",
      ].join('\n'),
    }, "const m = require('uses-dtrace'); out.hasDtrace = m.hasDtrace; out.created = m.create(); try { require('dtrace-provider'); out.direct = 'loaded'; } catch (e) { out.direct = e.code; }");
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ hasDtrace: false, created: 'js-path', direct: 'MODULE_NOT_FOUND' });
  });

  it('bson-ext: mongodb-style override keeps the JS serializer', async () => {
    const out = await probe({
      'node_modules/uses-bson/index.js': [
        "var BSON = { kind: 'js', serialize: function () { return 'js-bytes'; } };",
        "try { BSON = require('bson-ext'); } catch (err) { /* optional */ }",
        'module.exports = { kind: BSON.kind, bytes: BSON.serialize({ a: 1 }) };',
      ].join('\n'),
    }, "const m = require('uses-bson'); out.kind = m.kind; out.bytes = m.bytes;");
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ kind: 'js', bytes: 'js-bytes' });
  });
});

describe("a module's own declarations win over the injected `process` (string-dedent shape)", () => {
  it('a top-level `function process` is still that function when called', async () => {
    const out = await probe({
      'node_modules/fn-process/index.js': [
        'function run(x) { return process(x); }',
        'function process(x) { return x * 2; }',
        'module.exports = { doubled: run(21), kind: typeof process, name: process.name };',
      ].join('\n'),
    }, "const m = require('fn-process'); out.doubled = m.doubled; out.kind = m.kind; out.name = m.name; out.globalIntact = typeof process.cwd;");
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ doubled: 42, kind: 'function', name: 'process', globalIntact: 'function' });
  });
});

describe('module.paths is searched for bare specifiers (mls-cli shape)', () => {
  it('directories added by assignment or push are consulted, as Node does', async () => {
    const out = await probe({
      'node_modules/paths-user/index.js': [
        "module.paths = module.paths.concat([__dirname + '/actions']);",
        "const viaAssign = require('thing.js');",
        "module.exports = { viaAssign, viaPush: require('./pusher.js') };",
      ].join('\n'),
      'node_modules/paths-user/pusher.js': "module.paths.push(__dirname + '/extras');\nmodule.exports = require('other');",
      'node_modules/paths-user/actions/thing.js': "module.exports = 'found-via-module-paths';",
      'node_modules/paths-user/extras/other/index.js': "module.exports = 'found-a-directory-module';",
    }, "const m = require('paths-user'); out.viaAssign = m.viaAssign; out.viaPush = m.viaPush; try { require('paths-user/nope-not-here'); } catch (e) { out.code = e.code; }");
    expect(out.__err).toBeUndefined();
    expect(out).toMatchObject({ viaAssign: 'found-via-module-paths', viaPush: 'found-a-directory-module', code: 'MODULE_NOT_FOUND' });
  });
});

/**
 * Expected values are real Node v24.13.1's, recorded 2026-12-13:
 *   node -e CODE a -x b            argv.slice(1) = [a,-x,b]      execArgv = [-e, CODE]
 *   node --no-warnings --eval CODE q             = [q]                    = [--no-warnings, --eval, CODE]
 *   node --eval CODE -- -x b                     = [-x,b]                 = [--eval, CODE]
 *   node /abs/s.cjs -e x                         = [/abs/s.cjs,-e,x]      = []
 *   node --max-old-space-size=100 s.cjs z        = [/abs/s.cjs,z]         = [--max-old-space-size=100]
 *   node -p EXPR a b               prints the value and a newline; argv.slice(1) = [a,b]
 */
describe('`node -e` / `-p` / script argv is what Node gives (mj-cli shape: a CLI that reads argv when required)', () => {
  // The frame markers are assembled at run time: execArgv echoes this source
  // back, and a literal end marker inside it would close the frame early.
  const SRC = "process.stdout.write('@@WC' + 'RES@@' + JSON.stringify({ argv: process.argv.slice(1), execArgv: process.execArgv }) + '@@WC' + 'END@@')";
  async function run(args: string[]): Promise<{ argv: string[]; execArgv: string[] }> {
    const raw = await readAllOutput(manager.spawn('node', args, cwd));
    const m = /@@WCRES@@([\s\S]*?)@@WCEND@@/.exec(raw);
    if (!m) throw new Error('no framed result; raw=' + raw.slice(0, 400));
    return JSON.parse(m[1]) as { argv: string[]; execArgv: string[] };
  }

  it('-e: the script text is in execArgv, not in process.argv', async () => {
    expect(await run(['-e', SRC, 'a', '-x', 'b'])).toEqual({ argv: ['a', '-x', 'b'], execArgv: ['-e', SRC] });
  });

  it('--eval after another node flag; `--` ends node options', async () => {
    expect(await run(['--no-warnings', '--eval', SRC, 'q'])).toEqual({ argv: ['q'], execArgv: ['--no-warnings', '--eval', SRC] });
    expect(await run(['--eval', SRC, '--', '-x', 'b'])).toEqual({ argv: ['-x', 'b'], execArgv: ['--eval', SRC] });
  });

  it('a script: argv[1] is its absolute path, and `-e` AFTER the script is the script\'s argument', async () => {
    kernel.fs_write_file_str(`${cwd}/argv-probe.cjs`, SRC + ';\n');
    expect(await run(['argv-probe.cjs', '-e', 'x'])).toEqual({ argv: [`${cwd}/argv-probe.cjs`, '-e', 'x'], execArgv: [] });
  });

  it('node flags before a script are execArgv, not "bad option"', async () => {
    kernel.fs_write_file_str(`${cwd}/argv-probe.cjs`, SRC + ';\n');
    expect(await run(['--max-old-space-size=100', 'argv-probe.cjs', 'z']))
      .toEqual({ argv: [`${cwd}/argv-probe.cjs`, 'z'], execArgv: ['--max-old-space-size=100'] });
  });

  it('node options whose effect is not implemented are refused, not accepted and dropped', async () => {
    kernel.fs_write_file_str(`${cwd}/argv-probe.cjs`, SRC + ';\n');
    // Running `node -r dotenv/config app.js` WITHOUT the preload would look like
    // success and behave wrongly. Until these are implemented they must fail loudly.
    for (const args of [
      ['-r', './argv-probe.cjs', 'argv-probe.cjs'], ['--require=./argv-probe.cjs', '-e', SRC],
      ['--import', 'tsx', 'argv-probe.cjs'], ['--loader', 'ts-node/esm', 'argv-probe.cjs'],
      ['--env-file=.env', 'argv-probe.cjs'], ['--conditions', 'development', 'argv-probe.cjs'],
      ['--watch', 'argv-probe.cjs'], ['--test'],
    ]) {
      const raw = await readAllOutput(manager.spawn('node', args, cwd));
      expect(raw, args.join(' ')).toMatch(/^node: bad option: /);
      expect(raw, args.join(' ')).not.toContain('@@WCRES@@');
    }
  });

  it('-p prints the value and a newline; argv holds only what follows', async () => {
    const raw = await readAllOutput(manager.spawn('node', ['-p', 'JSON.stringify(process.argv.slice(1))', 'a', 'b'], cwd));
    expect(raw.replace(/\r/g, '')).toBe('["a","b"]\n');
  });

  it('a CLI module that rejects an unknown argv[2] loads under `node -e`', async () => {
    const out = await probe({
      'node_modules/argv-cli/index.js':
        "const cmd = process.argv[2];\nif (cmd !== undefined && cmd !== 'build') throw new Error('no such command: ' + cmd);\nmodule.exports = { cmd: cmd === undefined ? 'none' : cmd };\n",
    }, "out.cmd = require('argv-cli').cmd;");
    expect(out.__err).toBeUndefined();
    expect(out.cmd).toBe('none');
  });
});

describe('crypto.getCurves() exists and tells the truth (ssh2 shape: called at module scope)', () => {
  it('is callable at load and lists no curve this runtime cannot do ECDH on', async () => {
    const out = await probe({
      'node_modules/curve-detect/index.js':
        "const { getCurves } = require('crypto');\nconst curves = getCurves();\n"
        + "module.exports = { isArray: Array.isArray(curves), nist: ['prime256v1', 'secp384r1', 'secp521r1'].filter((c) => curves.includes(c)), curves };\n",
    }, "const m = require('curve-detect'); const crypto = require('crypto'); out.isArray = m.isArray; out.nist = m.nist;"
      + " out.unusable = m.curves.filter((c) => { try { crypto.createECDH(c).generateKeys(); return false; } catch { return true; } });");
    expect(out.__err).toBeUndefined();
    expect(out.isArray).toBe(true);
    // Every curve advertised must actually work; today that means none are advertised.
    expect(out.unusable).toEqual([]);
  });
});

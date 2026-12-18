/**
 * Behaviour differential: each expression below is evaluated on real Node
 * (a clean child process of the test runner's own binary) and inside the
 * runtime, and the two JSON results must be identical.
 *
 * The surface census (builtin-surface-census.test.ts) only says a member
 * EXISTS. This file is what says it does the same thing — every member
 * added to close a census gap gets at least one row here, so "present" can
 * never quietly mean "a stub with the right name".
 *
 * Each case is the body of a function `(require, out)`; it may be async.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const HOST_NODE = process.execPath;
const HOST_MAJOR = Number(process.versions.node.split('.')[0]);
const HOST_VERSION = process.versions.node;
// Read now: the cooperative runtime shares this realm, so once a guest has
// run, \`process\` here is the guest's.
const DUMP = process.env.WC_DIFF_DUMP;
const HOST_ENV = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp' };

const CASES: Record<string, string> = {
  // ── events ───────────────────────────────────────────────────────────
  'events: `this` inside a listener is the emitter (on / once / prepend / newListener)': `
    const EE = require('events'); const e = new EE(); const seen = [];
    e.on('newListener', function (name) { if (name === 'x') seen.push(['newListener', this === e]); });
    e.on('x', function (a) { seen.push(['on', this === e, a]); });
    e.once('x', function () { seen.push(['once', this === e]); });
    e.prependListener('x', function () { seen.push(['prepend', this === e]); });
    e.prependOnceListener('x', function () { seen.push(['prependOnce', this === e]); });
    e.emit('x', 1); e.emit('x', 2); out.seen = seen;`,
  'events: static helpers': `
    const EE = require('events'); const e = new EE(); const f = () => {}; e.on('a', f); e.on('a', () => {});
    out.count = EE.listenerCount(e, 'a'); out.same = EE.getEventListeners(e, 'a')[0] === f;
    out.defMax = EE.defaultMaxListeners; out.max = EE.getMaxListeners(e); e.setMaxListeners(3); out.max3 = EE.getMaxListeners(e);
    out.monitor = typeof EE.errorMonitor; out.rej = EE.captureRejectionSymbol === Symbol.for('nodejs.rejection');
    out.capture = EE.captureRejections; out.domains = EE.usingDomains;
    try { EE.getEventListeners({}, 'q'); } catch (e) { out.badArg = e.code; }`,
  // Not compared: EE.getEventListeners(eventTarget). Node reads the target's
  // listeners from internals; here it throws ERR_FEATURE_UNAVAILABLE_ON_PLATFORM
  // rather than answer [] (see events.ts).
  'events: errorMonitor sees the error without handling it': `
    const EE = require('events'); const e = new EE(); const log = [];
    e.on(EE.errorMonitor, (err) => log.push('monitor:' + err.message));
    try { e.emit('error', new Error('boom')); } catch (err) { log.push('threw:' + err.message); }
    e.on('error', (err) => log.push('handler:' + err.message)); e.emit('error', new Error('two')); out.log = log;`,
  'events: defaultMaxListeners is the live default': `
    const EE = require('events'); const before = EE.defaultMaxListeners; EE.defaultMaxListeners = 4;
    out.inherited = new EE().getMaxListeners(); EE.defaultMaxListeners = before; out.restored = new EE().getMaxListeners();`,
  // ── assert ───────────────────────────────────────────────────────────
  'assert: failures are AssertionError with code/actual/expected/operator': `
    const assert = require('assert'); const got = {};
    try { assert.strictEqual(1, 2); } catch (e) { got.strictEqual = [e instanceof assert.AssertionError, e.name, e.code, e.actual, e.expected, e.operator, e instanceof Error]; }
    try { assert.ok(false, 'custom'); } catch (e) { got.ok = [e.name, e.code, e.message, e.operator]; }
    try { assert.deepStrictEqual({ a: 1 }, { a: 2 }); } catch (e) { got.deep = [e.name, e.code, e.operator]; }
    try { assert.fail('nope'); } catch (e) { got.fail = [e.name, e.code, e.message]; }
    const custom = new assert.AssertionError({ message: 'm', actual: 1, expected: 2, operator: 'op' });
    got.ctor = [custom.message, custom.actual, custom.expected, custom.operator, custom.code, custom.name];
    out.got = got;`,
  'assert: ifError, and assert/strict is the strict module': `
    const assert = require('assert'); const r = [];
    assert.ifError(null); assert.ifError(undefined); r.push('nullish-ok');
    try { assert.ifError(new Error('real')); } catch (e) { r.push(e.message); }
    try { assert.ifError('str'); } catch (e) { r.push(e.name, e.code); }
    const strict = require('assert/strict'); r.push(typeof strict, typeof strict.strictEqual, strict === assert.strict);
    try { strict.equal(1, '1'); r.push('loose'); } catch (e) { r.push('strict'); }
    out.r = r;`,
  // ── util ─────────────────────────────────────────────────────────────
  'util: _extend, isArray, toUSVString, getSystemErrorName': `
    const util = require('util'); const t = { a: 1 };
    out.ext = util._extend(t, { b: 2 }); out.same = util._extend(t, null) === t; out.prim = util._extend(t, 5) === t;
    out.arr = [util.isArray([]), util.isArray({ length: 0 })];
    out.usv = util.toUSVString('a\\ud800b').charCodeAt(1);
    out.names = [util.getSystemErrorName(-2), util.getSystemErrorName(-13), util.getSystemErrorName(-11), util.getSystemErrorName(-98), util.getSystemErrorName(-32)];
    try { util.getSystemErrorName(2); } catch (e) { out.range = e.code; }`,
  'util: parseEnv': `
    const util = require('util');
    out.env = util.parseEnv(['# comment', 'A=1', 'export B = two words ', 'C="line\\\\nbreak"', "D='raw\\\\n'", 'E=val # trailing', 'F=', 'G="multi', 'line"', 'H=\`back tick\`', '', 'not a pair', 'I=a=b'].join('\\n'));`,
  'util.types: the predicates the runtime lacked': `
    const t = require('util').types; const r = {};
    const samples = { args: (function () { return arguments; })(), big64: new BigInt64Array(1), bigU64: new BigUint64Array(1), f32: new Float32Array(1), f64: new Float64Array(1),
      i8: new Int8Array(1), i16: new Int16Array(1), i32: new Int32Array(1), u8c: new Uint8ClampedArray(1), u16: new Uint16Array(1), u32: new Uint32Array(1), u8: new Uint8Array(1),
      boolObj: new Boolean(false), numObj: new Number(1), strObj: new String('s'), symObj: Object(Symbol('s')), bigObj: Object(1n),
      gen: (function* () {})(), mapIt: new Map().entries(), setIt: new Set().values(), wm: new WeakMap(), ws: new WeakSet(), plain: {}, arr: [], str: 's', num: 1, nul: null, map: new Map(), fake: { [Symbol.toStringTag]: 'Int8Array' } };
    for (const fn of ['isArgumentsObject', 'isBigInt64Array', 'isBigUint64Array', 'isFloat32Array', 'isFloat64Array', 'isInt8Array', 'isInt16Array', 'isInt32Array', 'isUint8ClampedArray', 'isUint16Array', 'isUint32Array',
      'isBooleanObject', 'isNumberObject', 'isStringObject', 'isSymbolObject', 'isBigIntObject', 'isGeneratorObject', 'isMapIterator', 'isSetIterator', 'isWeakMap', 'isWeakSet', 'isExternal', 'isModuleNamespaceObject', 'isBoxedPrimitive']) {
      r[fn] = Object.keys(samples).filter((k) => t[fn](samples[k]));
    }
    out.r = r; out.viaModule = require('util/types').isWeakMap(new WeakMap());`,
  'buffer: a byte order mark is kept': `
    const { StringDecoder } = require('string_decoder'); const b = Buffer.from('\\uFEFFa');
    out.text = [b.toString(), b.toString('utf8'), b.toString('utf16le', 0, 2), new StringDecoder('utf8').write(b)].map((t) => [...t].map((ch) => ch.codePointAt(0)));`,
  // ── os / path ────────────────────────────────────────────────────────
  'os: availableParallelism / machine / priority shapes': `
    const os = require('os');
    out.par = [typeof os.availableParallelism(), os.availableParallelism() >= 1, os.availableParallelism() === os.cpus().length];
    out.machine = typeof os.machine() === 'string' && os.machine().length > 0;
    out.prio = typeof os.getPriority(); os.setPriority(0, os.getPriority()); out.set = true;`,
  'path: matchesGlob': `
    const path = require('path'); const cases = [
      ['/foo/bar', '/foo/*'], ['/foo/bar/baz', '/foo/*'], ['/foo/bar/baz', '/foo/**'], ['/foo/bar/baz.js', '/foo/**/*.js'], ['/foo/baz.js', '/foo/**/*.js'],
      ['a.ts', '*.{js,ts}'], ['a.css', '*.{js,ts}'], ['src/a/b/c.test.ts', 'src/**/*.test.ts'], ['src/.hidden/c.ts', 'src/**/*.ts'], ['.env', '*'], ['.env', '.*'],
      ['file1.txt', 'file?.txt'], ['file10.txt', 'file?.txt'], ['a.b', 'a[.]b'], ['abc', 'a[a-c]c'], ['adc', 'a[!a-c]c'], ['foo/bar', 'foo/bar'], ['foo/bar', 'FOO/bar'],
      ['a/b', '**'], ['a', '**'], ['a/b/c', 'a/**/c'], ['a/c', 'a/**/c'], ['dir/', 'dir/*'], ['x.min.js', '*.js'], ['a+b(c).js', 'a+b(c).js'],
    ];
    out.r = cases.map(([p, g]) => path.matchesGlob(p, g)); out.posix = path.posix.matchesGlob('a/b.js', '**/*.js');
    out.long = path._makeLong('/a/b') === path.toNamespacedPath('/a/b'); out.self = [path.posix.posix === path.posix, typeof path.posix.win32.sep];`,
  'util.format: specifiers, surplus arguments, non-string first argument': `
    const util = require('util');
    out.r = [util.format('a', 'b', 3), util.format('%s:%s', 'x'), util.format('%s', 'x', 'y'), util.format(1, 2, 'c'), util.format('%d %i %f', '42.5', '42.5', '42.5'),
      util.format('%j', { a: 1 }), util.format('100%'), util.format('%% %s', 'p'), util.format('%s', null), util.format('%s', undefined), util.format('%s', 5n), util.format('%d', '0x10'),
      util.format('%c styled', 'color: red'), util.format('%s', Symbol('q')), util.format(), util.format(''), util.format('%s %s', 'only'), util.format('%x', 1), util.format('a%'),
      util.format('%s', -0), util.format('%d', -0), util.format('%i', 'abc'), util.format('%s and', 'str', 'tail', 7), util.format('%d', 5n), util.format('%s', true), util.format('%%'),
      util.format('%s', () => 1), util.format('%j', 'str'), util.format('no specifiers', 1, null, undefined, true), util.format(null, 'x'), util.format('%s%s%s', 1, 2), util.format('%5d', 3)];
    const circular = {}; circular.self = circular; out.circ = util.format('%j', circular);
    class Named { toString() { return 'custom!'; } } out.custom = util.format('%s', new Named());
    out.fwo = util.formatWithOptions({ colors: false }, '%s=%d', 'n', 3, 'tail');`,
  'console: the global console applies format specifiers (compared on stdout)': `
    console.log('@@C1 %s is %d years@@', 'Bob', 42); console.log('@@C2@@', 'plain', 'args', 3); console.info('@@C3 %j@@', { a: [1, 2] });
    console.debug('@@C4 100%% %s@@', 'done'); console.log('@@C5 %s@@'); console.log('@@C6 %i|%f@@', '12.9px', '1.50'); console.log('@@C7@@ %s', 'after', 'extra');
    console.group('@@C8 group %s@@', 'label'); console.log('@@C9 inner@@'); console.group(); console.info('@@C10 deeper\\n@@C11 second line@@'); console.groupEnd(); console.groupEnd(); console.log('@@C12 back@@');
    require('console').log('@@C13 via require %d@@', 1);
    out.ran = true;`,
  // ── module ───────────────────────────────────────────────────────────
  'module: require("module") is the Module constructor, with the resolver internals': `
    const Module = require('module');
    out.kind = [typeof Module, Module.Module === Module, typeof Module.createRequire, Array.isArray(Module.builtinModules)];
    out.paths = Module._nodeModulePaths('/a/b/node_modules/c/lib');
    out.rootPaths = Module._nodeModulePaths('/');
    const m = new Module('/virtual/x.js', null); out.inst = [m.id, m instanceof Module, Array.isArray(m.children), m.loaded, typeof m.exports];
    out.self = [Array.isArray(module.paths), module.paths.every((p) => p.endsWith('/node_modules')), typeof module.path, module.constructor === Module, module instanceof Module];
    const before = module.paths.length; module.paths = module.paths.concat(['/extra']); out.assignable = module.paths.length === before + 1;
    out.loaded = Module._load('path', module) === require('path');
    out.lookup = Array.isArray(Module._resolveLookupPaths('x', module));
    out.cc = [typeof Module.constants.compileCacheStatus.ENABLED, Module.getCompileCacheDir() === undefined];
    out.isBuiltin = [Module.isBuiltin('fs'), Module.isBuiltin('node:fs'), Module.isBuiltin('nope'), Module.builtinModules.includes('module'), Module.builtinModules.includes('fs')];
    out.wrap = [Module.wrap('x'), Module.wrapper.length]; out.cache = Module._cache === require.cache;`,
  'module: require.main is the entry script only; parent/children link the graph': `
    const fs = require('fs'); fs.mkdirSync('mm', { recursive: true });
    fs.writeFileSync('mm/leaf.js', 'module.exports = { isMain: require.main === module, parent: module.parent && module.parent.filename.split("/").pop(), mainIsGrandparent: require.main === module.parent.parent, wouldRunCli: !module.parent };');
    fs.writeFileSync('mm/mid.js', 'const leaf = require("./leaf.js"); module.exports = { leaf, isMain: require.main === module, kids: module.children.map((c) => c.filename.split("/").pop()), mode: require.main === module ? "ran-cli" : "library", sameMain: require.main === module.parent };');
    const mid = require('./mm/mid.js'); out.mid = mid;
    out.entry = [require.main === module, module.parent == null, module.children.some((c) => c.filename.endsWith('mid.js')), process.mainModule === require.main, module.loaded];
    out.again = require('./mm/mid.js') === mid; fs.rmSync('mm', { recursive: true });`,
  // ── process ──────────────────────────────────────────────────────────
  'process: ids, binding("natives"), misc shapes': `
    out.ids = ['getuid', 'geteuid', 'getgid', 'getegid'].map((k) => typeof process[k]()); out.groups = Array.isArray(process.getgroups());
    out.uidEq = process.getuid() === require('os').userInfo().uid;
    const natives = process.binding('natives'); out.natives = ['fs', 'path', 'util', 'events', 'child_process'].map((k) => k in natives);
    out.shapes = [typeof process.abort, typeof process.reallyExit, typeof process.availableMemory(), typeof process.constrainedMemory(), typeof process.resourceUsage().maxRSS,
      typeof process.config.variables, process.allowedNodeEnvironmentFlags instanceof Set, Array.isArray(process._getActiveHandles()), Array.isArray(process.getActiveResourcesInfo()),
      typeof process.debugPort, typeof process._rawDebug, typeof process.loadEnvFile, process._exiting];
    out.home = typeof process.env.HOME === 'string' && process.env.HOME.length > 0; out.path = typeof process.env.PATH === 'string';`,
  'process.loadEnvFile sets only what is not already set': `
    const fs = require('fs'); fs.writeFileSync('.env.diff', 'WC_DIFF_A=from-file\\nWC_DIFF_B="b b"\\n');
    process.env.WC_DIFF_A = 'already'; process.loadEnvFile('.env.diff'); out.a = process.env.WC_DIFF_A; out.b = process.env.WC_DIFF_B;
    try { process.loadEnvFile('.env.missing'); } catch (e) { out.code = e.code; } fs.unlinkSync('.env.diff');`,
  // ── fs ───────────────────────────────────────────────────────────────
  'fs: readFileSync honours every string encoding': `
    const fs = require('fs'); fs.writeFileSync('enc.bin', Buffer.from([0x68, 0x69, 0xc3, 0xa9, 0xff, 0x00, 0x7f]));
    out.r = ['ascii', 'latin1', 'binary', 'hex', 'base64', 'base64url', 'utf8', 'utf-8', 'utf16le', 'ucs2'].map((e) => { const v = fs.readFileSync('enc.bin', e); return [e, typeof v, Buffer.from(v, e === 'utf8' || e === 'utf-8' ? 'utf8' : e).toString('hex')]; });
    out.opt = typeof fs.readFileSync('enc.bin', { encoding: 'latin1' }); out.buf = Buffer.isBuffer(fs.readFileSync('enc.bin')); out.nullEnc = Buffer.isBuffer(fs.readFileSync('enc.bin', { encoding: null }));
    out.split = fs.readFileSync('enc.bin', 'ascii').split('i').length; fs.unlinkSync('enc.bin');`,
  'fs: Stats and the stream classes are constructors': `
    const fs = require('fs'); fs.writeFileSync('st.txt', 'abc');
    const st = fs.statSync('st.txt'); out.stat = [st instanceof fs.Stats, st.isFile(), st.isDirectory(), st.size, fs.lstatSync('st.txt') instanceof fs.Stats, fs.statSync('.') instanceof fs.Stats];
    const fd = fs.openSync('st.txt', 'r'); out.fstat = fs.fstatSync(fd) instanceof fs.Stats; fs.closeSync(fd);
    out.async = (await fs.promises.stat('st.txt')) instanceof fs.Stats;
    const blank = new fs.Stats(); out.blank = [typeof blank.isFile, blank instanceof fs.Stats, typeof fs.Stats.prototype.isSymbolicLink];
    const r = fs.createReadStream('st.txt'); out.rs = [r instanceof fs.ReadStream, r instanceof require('stream').Readable, typeof fs.ReadStream.prototype, fs.FileReadStream === fs.ReadStream];
    const text = await new Promise((res, rej) => { let s = ''; r.on('data', (c) => { s += c; }); r.on('end', () => res(s)); r.on('error', rej); }); out.text = text;
    const viaNew = new fs.ReadStream('st.txt'); out.viaNew = viaNew instanceof fs.ReadStream; viaNew.destroy();
    const w = fs.createWriteStream('st-out.txt'); out.ws = [w instanceof fs.WriteStream, w instanceof require('stream').Writable, fs.FileWriteStream === fs.WriteStream];
    await new Promise((res) => w.end('written', res)); out.written = fs.readFileSync('st-out.txt', 'utf8');
    out.lchmod = ['lchmod' in fs, 'lchmodSync' in fs]; out.pconst = fs.promises.constants === fs.constants;
    fs.unlinkSync('st.txt'); fs.unlinkSync('st-out.txt');`,
  // ── console / timers / stream / readline ─────────────────────────────
  'fs.Stats is a plain constructor: calling it without new does not throw': `
    const fs = require('fs');
    out.r = [typeof fs.Stats(1, 2), typeof fs.Stats.prototype.isFile, new fs.Stats(1, 0o100644).isFile(), new fs.Stats(1, 0o040755).isDirectory(), new fs.Stats(7, 0o100644, 2).nlink, new fs.Stats(7).dev];`,
  'http: METHODS and STATUS_CODES are the full tables': `
    const http = require('http'); out.methods = http.METHODS; out.codes = http.STATUS_CODES;
    out.express = ['copy', 'propfind', 'm-search', 'purge', 'report'].map((m) => http.METHODS.includes(m.toUpperCase()));`,
  'console.Console writes to the streams it is given': `
    const { Writable } = require('stream'); const chunks = { out: '', err: '' };
    const sink = (k) => new Writable({ write(c, _e, cb) { chunks[k] += c.toString(); cb(); } });
    const { Console } = require('console'); const c = new Console({ stdout: sink('out'), stderr: sink('err') });
    c.log('hello %s', 'world'); c.info('info', 1, true); c.error('bad %d', 7); c.warn('careful'); c.debug('dbg');
    const c2 = new Console(sink('out')); c2.log('positional'); c2.error('falls back to stdout');
    out.chunks = chunks; out.same = console.Console === Console; out.inst = c instanceof Console;`,
  'timers.promises / stream.promises / readline.promises are the promise modules': `
    const timers = require('timers'); const stream = require('stream');
    out.same = [timers.promises === require('timers/promises'), stream.promises === require('stream/promises'), require('readline').promises === require('readline/promises')];
    out.value = await timers.promises.setTimeout(1, 'payload'); out.imm = await timers.promises.setImmediate('now');
    const ac = new AbortController(); const p = timers.promises.setTimeout(10000, 'never', { signal: ac.signal }); ac.abort();
    try { await p; } catch (e) { out.abort = [e.name, e.code]; }`,
  'stream: state predicates and addAbortSignal': `
    const stream = require('stream'); const r = new stream.Readable({ read() {} }); const w = new stream.Writable({ write(c, e, cb) { cb(); } });
    out.before = [stream.isReadable(r), stream.isWritable(w), stream.isErrored(r), stream.isDestroyed(r), stream.isDisturbed(r)];
    r.destroy(); w.end(); await new Promise((res) => setTimeout(res, 5));
    out.after = [stream.isReadable(r), stream.isDestroyed(r), stream.isWritable(w)];
    const ac = new AbortController(); const r2 = stream.addAbortSignal(ac.signal, new stream.Readable({ read() {} }));
    const err = await new Promise((res) => { r2.on('error', res); ac.abort(); }); out.abort = [err.name, r2.destroyed];
    out.hwm = [typeof stream.getDefaultHighWaterMark(false), typeof stream.getDefaultHighWaterMark(true)];`,
  // ── buffer / url / querystring ───────────────────────────────────────
  'buffer: isUtf8 / isAscii / atob / btoa / transcode': `
    const b = require('buffer');
    out.utf8 = [b.isUtf8(Buffer.from('héllo')), b.isUtf8(Buffer.from([0xff, 0xfe])), b.isUtf8(new Uint8Array([0xe2, 0x82, 0xac])), b.isUtf8(Buffer.from([0xc0, 0x80])), b.isUtf8(Buffer.from([0xed, 0xa0, 0x80])), b.isUtf8(Buffer.alloc(0))];
    out.ascii = [b.isAscii(Buffer.from('plain')), b.isAscii(Buffer.from('é')), b.isAscii(new Uint8Array([0x7f])), b.isAscii(new Uint8Array([0x80]))];
    out.b64 = [b.btoa('hi there'), b.atob('aGkgdGhlcmU='), b.INSPECT_MAX_BYTES];
    out.trans = [b.transcode(Buffer.from('€'), 'utf8', 'ascii').toString('hex'), b.transcode(Buffer.from('hé'), 'utf8', 'latin1').toString('hex'), b.transcode(Buffer.from('hé'), 'utf8', 'utf16le').toString('hex'), b.transcode(Buffer.from('6800e900', 'hex'), 'ucs2', 'utf8').toString()];`,
  'url: domainToASCII / domainToUnicode / urlToHttpOptions / legacy Url': `
    const url = require('url');
    out.ascii = [url.domainToASCII('español.com'), url.domainToASCII('中文.com'), url.domainToASCII('xn--iñvalid.com'), url.domainToASCII('EXAMPLE.com')];
    out.uni = [url.domainToUnicode('xn--espaol-zwa.com'), url.domainToUnicode('xn--fiq228c.com'), url.domainToUnicode('plain.org'), url.domainToUnicode('xn--iñvalid.com')];
    out.opts = url.urlToHttpOptions(new URL('https://us%20er:pa%3Ass@example.org:8443/p/a?q=1#h'));
    out.v6 = url.urlToHttpOptions(new URL('http://[::1]:3000/x')).hostname;
    const legacy = url.resolveObject('http://a.com/b/c', '../d?x=1'); out.legacy = [legacy.href, legacy.pathname, legacy.query, legacy instanceof url.Url, new url.Url().href];`,
  'querystring.unescapeBuffer': `
    const qs = require('querystring'); out.r = [qs.unescapeBuffer('a%20b%zz%41').toString(), qs.unescapeBuffer('plus+stays', true).toString(), qs.unescapeBuffer('%E2%82%AC').toString('hex')];`,
  // ── zlib / crypto ────────────────────────────────────────────────────
  'zlib: crc32, codes, unzip auto-detects gzip and deflate': `
    const zlib = require('zlib');
    out.crc = [zlib.crc32('hello'), zlib.crc32(Buffer.from('hello')), zlib.crc32('world', zlib.crc32('hello ')), zlib.crc32('')];
    out.codes = [zlib.codes.Z_OK, zlib.codes.Z_BUF_ERROR, zlib.codes['0'], zlib.codes['-5'], zlib.codes.Z_DATA_ERROR];
    const gz = zlib.gzipSync('gzipped text'); const df = zlib.deflateSync('deflated text');
    out.unzip = await Promise.all([gz, df].map((b) => new Promise((res, rej) => zlib.unzip(b, (e, r) => e ? rej(e) : res(r.toString())))));`,
  'crypto: hkdf, getFips, secureHeapUsed, full constants table': `
    const crypto = require('crypto');
    out.hkdf = Buffer.from(crypto.hkdfSync('sha256', 'key material', 'salt', 'info', 42)).toString('hex');
    out.hkdfEmpty = Buffer.from(crypto.hkdfSync('sha512', Buffer.from('k'), Buffer.alloc(0), Buffer.alloc(0), 16)).toString('hex');
    out.hkdfAsync = await new Promise((res, rej) => crypto.hkdf('sha256', 'key material', 'salt', 'info', 42, (e, k) => e ? rej(e) : res(Buffer.from(k).toString('hex'))));
    try { crypto.hkdfSync('sha256', 'k', 's', 'i', 255 * 32 + 1); } catch (e) { out.tooLong = e.code; }
    out.fips = crypto.getFips(); out.heap = Object.keys(crypto.secureHeapUsed()).sort();
    out.constants = ['RSA_PKCS1_PADDING', 'RSA_PKCS1_OAEP_PADDING', 'RSA_PKCS1_PSS_PADDING', 'RSA_NO_PADDING', 'RSA_PSS_SALTLEN_DIGEST', 'RSA_PSS_SALTLEN_MAX_SIGN', 'RSA_PSS_SALTLEN_AUTO', 'SSL_OP_NO_TLSv1', 'SSL_OP_NO_TLSv1_3', 'SSL_OP_ALL', 'ENGINE_METHOD_ALL', 'POINT_CONVERSION_COMPRESSED', 'DH_CHECK_P_NOT_PRIME', 'TLS1_3_VERSION', 'defaultCoreCipherList'].map((k) => crypto.constants[k]);
    out.flat = require('constants').RSA_PKCS1_PADDING === crypto.constants.RSA_PKCS1_PADDING;`,
  'crypto: the SHA-2 family beyond sha256 — every padding boundary, streamed updates': `
    const crypto = require('crypto'); const r = {};
    const data = Buffer.alloc(1000); for (let i = 0; i < data.length; i++) data[i] = (i * 31 + 7) & 0xff;
    for (const alg of ['sha224', 'sha384', 'sha512', 'sha512-224', 'sha512-256', 'SHA512', 'sha256', 'sha1', 'md5']) {
      r[alg] = [0, 1, 55, 56, 63, 64, 65, 111, 112, 119, 120, 127, 128, 129, 255, 256, 1000].map((n) => crypto.createHash(alg).update(data.subarray(0, n)).digest('hex').slice(0, 24));
      const h = crypto.createHash(alg); for (let i = 0; i < 1000; i += 37) h.update(data.subarray(i, Math.min(1000, i + 37))); r[alg + ':chunks'] = h.digest('base64');
    }
    r.text = crypto.createHash('sha512').update('héllo wörld').digest('hex');
    r.lens = ['sha224', 'sha384', 'sha512', 'sha512-256'].map((a) => crypto.createHash(a).digest().length);
    try { crypto.createHash('sha999'); } catch (e) { r.unknown = e instanceof Error; }
    out.r = r;`,
  'crypto: HMAC with 128-byte-block digests; pbkdf2 over sha512': `
    const crypto = require('crypto'); const r = {};
    for (const alg of ['sha224', 'sha384', 'sha512', 'sha256']) {
      r[alg] = [1, 63, 64, 65, 127, 128, 129, 200].map((n) => crypto.createHmac(alg, Buffer.alloc(n, 0x6b)).update('message ' + n).digest('hex').slice(0, 24));
    }
    r.rfc4231 = crypto.createHmac('sha512', Buffer.alloc(20, 0x0b)).update('Hi There').digest('hex');
    r.pbkdf2 = crypto.pbkdf2Sync('password', 'salt', 25, 40, 'sha512').toString('hex');
    r.pbkdf2_384 = crypto.pbkdf2Sync('password', 'salt', 3, 20, 'sha384').toString('hex');
    r.hashes = ['sha224', 'sha384', 'sha512', 'sha256', 'sha1', 'md5'].map((a) => crypto.getHashes().includes(a));
    out.r = r;`,
  'crypto: byte results are Buffers; digest honours every encoding': `
    const crypto = require('crypto'); const r = {};
    const cb = (fn, ...a) => new Promise((res, rej) => crypto[fn](...a, (e, v) => e ? rej(e) : res(v)));
    r.isBuffer = {
      randomBytes: Buffer.isBuffer(crypto.randomBytes(8)), hash: Buffer.isBuffer(crypto.createHash('sha256').update('x').digest()),
      hmac: Buffer.isBuffer(crypto.createHmac('sha256', 'k').update('x').digest()), pbkdf2Sync: Buffer.isBuffer(crypto.pbkdf2Sync('p', 's', 2, 16, 'sha256')),
      pbkdf2: Buffer.isBuffer(await cb('pbkdf2', 'p', 's', 2, 16, 'sha256')), scryptSync: Buffer.isBuffer(crypto.scryptSync('p', 's', 16, { N: 16 })),
      scrypt: Buffer.isBuffer(await cb('scrypt', 'p', 's', 16, { N: 16 })), randomBytesCb: Buffer.isBuffer(await cb('randomBytes', 4)),
    };
    r.hex = [crypto.pbkdf2Sync('p', 's', 2, 16, 'sha256').toString('hex'), crypto.scryptSync('p', 's', 16, { N: 16 }).toString('base64'), (await cb('pbkdf2', 'p', 's', 2, 8, 'sha1')).toString('hex')];
    r.enc = ['hex', 'base64', 'base64url', 'latin1', 'binary'].map((e) => { const v = crypto.createHash('sha1').update('abc').digest(e); return [typeof v, Buffer.from(v, e).toString('hex')]; });
    r.hmacEnc = ['hex', 'base64', 'base64url', 'latin1'].map((e) => Buffer.from(crypto.createHmac('md5', 'k').update('abc').digest(e), e).toString('hex'));
    r.updateEnc = [crypto.createHash('sha256').update('616263', 'hex').digest('hex') === crypto.createHash('sha256').update('abc').digest('hex'), crypto.createHash('sha256').update('YWJj', 'base64').digest('hex').slice(0, 8)];
    r.chain = crypto.createHash('sha256').update('a').update(Buffer.from('b')).update(new Uint8Array([99])).digest('hex').slice(0, 16);
    r.hashFn = [crypto.hash('sha1', 'abc'), Buffer.isBuffer(crypto.hash('sha1', 'abc', 'buffer')), crypto.hash('md5', Buffer.from('abc'), 'base64')];
    r.odd = [Buffer.isBuffer(crypto.createHash('md5').update('a').digest('buffer')), crypto.createHash('md5').update('a').digest('utf8').length > 0];
    out.r = r;`,
  'crypto: RIPEMD-160 (bitcoin address hashing — bitcore-lib, create-hash)': `
    const c = require('crypto'); const h = (a, d) => c.createHash(a).update(d).digest('hex');
    out.vectors = ['', 'abc', 'message digest', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(63), 'a'.repeat(64), 'a'.repeat(119), 'a'.repeat(1000)].map((d) => h('ripemd160', d));
    out.alias = [h('rmd160', 'abc'), h('RIPEMD160', 'abc')];
    out.chunked = c.createHash('ripemd160').update('ab').update(Buffer.from('c')).digest('hex');
    out.raw = c.createHash('ripemd160').update('abc').digest().length;
    out.hmac = c.createHmac('ripemd160', 'key').update('data').digest('hex');
    out.hash160 = c.createHash('ripemd160').update(c.createHash('sha256').update('pubkey').digest()).digest('hex');
    out.listed = c.getHashes().includes('ripemd160');`,
  'zlib: brotli decompression (sync, callback, stream) of bytes Node encoded': `
    const zlib = require('zlib');
    const br = Buffer.from('G9oE+C0TuHPPKGAsgm3i0gVfgoy5NeAkJacmcnrl1UVvcsNKTDxByOi6LI3tTQ6iiYXlwjk6fw59Sv7LcAkB', 'base64');
    const text = zlib.brotliDecompressSync(br).toString(); out.sync = [text.length, text.slice(0, 30), text.slice(-3)];
    out.cb = await new Promise((r) => zlib.brotliDecompress(br, (e, b) => r(e ? e.code : b.length)));
    out.stream = await new Promise((r) => { const parts = []; const d = zlib.createBrotliDecompress(); d.on('data', (c) => parts.push(c)); d.on('end', () => r(Buffer.concat(parts).length)); d.end(br); });
    try { zlib.brotliDecompressSync(br.subarray(0, br.length - 4)); } catch (e) { out.cut = [e.message, e.code, e.errno]; }`,
  'net/http: listen(0) and listen() bind distinct ephemeral ports': `
    const http = require('http'); const net = require('net');
    const up = (s, ...a) => new Promise((r, j) => { s.once('error', j); s.listen(...a, () => r(s.address().port)); });
    const ss = [http.createServer(), http.createServer(), net.createServer()];
    const ports = [await up(ss[0], 0), await up(ss[1]), await up(ss[2], 0)];
    out.ok = [ports.every((p) => p >= 1024 && p <= 65535), new Set(ports).size];
    for (const s of ss) s.close();`,
  'net: socket data arrives as Buffers; a server can listen on a socket path': `
    const net = require('net'); const path = require('path'); const os = require('os');
    const sock = path.join(os.tmpdir(), 'wc-diff-' + process.pid + '.sock');
    const srv = net.createServer((s) => s.on('data', (c) => s.end('echo:' + String(c) + '|' + Buffer.isBuffer(c))));
    await new Promise((r) => srv.listen(sock, r));
    out.address = srv.address() === sock;
    out.echo = await new Promise((r) => { let got = ''; const c = net.createConnection(sock); c.on('data', (d) => got += d); c.on('end', () => r(got)); c.write('hi'); });
    out.missing = await new Promise((r) => { const c = net.createConnection(sock + '.none'); c.on('error', (e) => r([e.code, e.syscall])); });
    await new Promise((r) => srv.close(r));`,
  'perf_hooks: createHistogram, monitorEventLoopDelay, eventLoopUtilization, timerify': `
    const pf = require('perf_hooks');
    const e = pf.createHistogram();
    out.empty = [e.min, e.max, e.count, e.exceeds, Number.isNaN(e.mean), Number.isNaN(e.stddev)];
    const h = pf.createHistogram(); h.record(5); h.record(15); h.record(10n);
    out.h = [h.min, h.max, h.mean, h.count, h.percentile(50), h.percentile(100), [...h.percentiles], typeof h.minBigInt];
    try { h.record(0); } catch (err) { out.recordZero = err.code; }
    try { h.percentile(0); } catch (err) { out.p0 = err.code; }
    const d = pf.monitorEventLoopDelay({ resolution: 20 });
    out.eld = [d.enable(), d.enable(), d.disable(), d.disable(), typeof d.percentile];
    out.elu = Object.keys(pf.eventLoopUtilization()).sort();
    out.timerify = pf.timerify === pf.performance.timerify;`,
  'console: createTask, context and the inspector no-ops': `
    out.types = ['createTask', 'context', 'profile', 'profileEnd', 'timeStamp'].map((k) => typeof console[k]);
    out.run = console.createTask('t').run(() => 7);
    out.ctxLog = typeof console.context('x').log;
    try { console.createTask(1); } catch (err) { out.badName = [err.name, err.message]; }`,
  'util: getCallSites and setTraceSigInt': `
    const util = require('util');
    const sites = (function probe() { return util.getCallSites(2); })();
    out.sites = [Array.isArray(sites), sites.length, Object.keys(sites[0]).sort(), sites[0].functionName, typeof sites[0].lineNumber];
    out.trace = util.setTraceSigInt(false);
    try { util.setTraceSigInt('x'); } catch (err) { out.badTrace = err.code; }
    try { util.getCallSites(0); } catch (err) { out.badCount = err.code; }`,
  'url, worker_threads: URLPattern, threadName, locks': `
    const url = require('url'); const wt = require('worker_threads');
    out.pattern = url.URLPattern === globalThis.URLPattern && new url.URLPattern({ pathname: '/a/:id' }).exec('http://x/a/5').pathname.groups.id;
    out.threadName = wt.threadName;
    out.locks = typeof wt.locks === 'object' && wt.locks === globalThis.navigator.locks;`,
  'dns: lookupService on loopback; every record type is a function': `
    const dns = require('dns');
    out.svc = await new Promise((r) => dns.lookupService('127.0.0.1', 22, (e, h, s) => r([e && e.code, h, s])));
    out.psvc = await dns.promises.lookupService('127.0.0.1', 443);
    out.types = ['resolveAny', 'resolveCaa', 'resolveCname', 'resolveNaptr', 'resolvePtr', 'resolveSoa', 'resolveTlsa'].map((k) => typeof dns[k] + '/' + typeof dns.promises[k]);
    out.servers = [typeof dns.promises.getServers, typeof dns.promises.setServers, Array.isArray(dns.promises.getServers())];`,
  'fs: statfs, statfsSync, promises.statfs and promises.lchmod': `
    const fs = require('fs');
    const s = fs.statfsSync('.');
    out.sync = [s.constructor.name, Object.keys(s).sort(), typeof s.bsize, s.bavail <= s.blocks];
    out.big = typeof fs.statfsSync('.', { bigint: true }).blocks;
    try { fs.statfsSync('./nope'); } catch (err) { out.missing = err.code; }
    out.cb = await new Promise((r) => fs.statfs('.', (e, st) => r([e, st && st.constructor.name])));
    out.p = (await fs.promises.statfs('.')).constructor.name;
    out.lchmod = await fs.promises.lchmod('.', 0o755).then(() => 'ok', (err) => err.code);`,
  'stream: duplexPair round trip; setDefaultHighWaterMark': `
    const stream = require('stream');
    const [a, b] = stream.duplexPair();
    const got = new Promise((r) => { let s = ''; b.on('data', (c) => s += c); b.on('end', () => r(s)); });
    a.write('hello '); a.end('pair');
    out.pair = await got;
    stream.setDefaultHighWaterMark(false, 1000);
    out.hwm = [stream.getDefaultHighWaterMark(false), new stream.Readable().readableHighWaterMark];
    stream.setDefaultHighWaterMark(false, 16384);
    try { stream.setDefaultHighWaterMark(false, -1); } catch (err) { out.badHwm = err.code; }`,
  'crypto: Hash and Hmac constructors, primes, getCipherInfo': `
    const c = require('crypto');
    out.hash = [new c.Hash('sha256').update('a').digest('hex'), c.createHash('sha256') instanceof c.Hash, new c.Hmac('sha256', 'k').update('a').digest('hex')];
    out.check = [c.checkPrimeSync(7n), c.checkPrimeSync(Buffer.from([8])), c.checkPrimeSync(2147483647n), c.checkPrimeSync(561n)];
    const p = c.generatePrimeSync(32, { bigint: true });
    out.gen = [typeof p, p.toString(2).length, c.checkPrimeSync(p), c.generatePrimeSync(16) instanceof ArrayBuffer];
    out.cb = await new Promise((r) => c.checkPrime(13n, (e, ok) => r([e, ok])));
    out.info = [c.getCipherInfo('aes-256-cbc'), c.getCipherInfo(904), c.getCipherInfo('nope'), c.getCipherInfo('aes-128-cbc', { keyLength: 32 })];`,
  'module: source-map support switches, _pathCache, findPackageJSON': `
    const m = require('module'); const fs = require('fs'); const path = require('path');
    out.sms = [m.getSourceMapsSupport()];
    m.setSourceMapsSupport(true, { nodeModules: true }); out.sms.push(m.getSourceMapsSupport());
    m.setSourceMapsSupport(false); out.sms.push(m.getSourceMapsSupport());
    out.cache = typeof m._pathCache;
    fs.mkdirSync('fpj/sub', { recursive: true }); fs.writeFileSync('fpj/package.json', '{}'); fs.writeFileSync('fpj/sub/x.js', '');
    out.found = m.findPackageJSON('./sub/x.js', path.resolve('fpj/index.js')) === path.resolve('fpj/package.json');
    try { m.findPackageJSON('./sub/nope.js', path.resolve('fpj/index.js')); } catch (err) { out.missing = err.code; }`,
  'process: identity setters, threadCpuUsage, finalization, sourceMapsEnabled': `
    out.same = process.setuid(process.getuid());
    try { process.setuid(process.getuid() + 12345); } catch (err) { out.setuid = [err.code, err.syscall, err.message]; }
    try { process.setgroups([12345]); } catch (err) { out.setgroups = err.code; }
    const t = process.threadCpuUsage();
    out.cpu = [Object.keys(t).sort(), typeof t.user];
    out.sme = process.sourceMapsEnabled;
    out.fin = Object.keys(process.finalization).sort();
    process.finalization.register({}, () => {}); process.finalization.unregister({});
    out.openStdin = typeof process.openStdin;`,
  'fs: glob, globSync and promises.glob': `
    const fs = require('fs');
    fs.mkdirSync('g/sub/deep', { recursive: true });
    for (const f of ['g/a.js', 'g/b.ts', 'g/sub/c.js', 'g/sub/deep/d.js', 'g/sub/e.md']) fs.writeFileSync(f, '');
    out.deep = fs.globSync('g/**/*.js').sort();
    out.cwd = fs.globSync('*.js', { cwd: 'g' }).sort();
    out.multi = fs.globSync(['g/*.ts', 'g/sub/*.md']).sort();
    out.exclude = fs.globSync('g/**/*.js', { exclude: ['g/sub/deep/**'] }).sort();
    out.cb = await new Promise((r) => fs.glob('g/sub/*', (e, m) => r([e, m.sort()])));
    const got = []; for await (const m of fs.promises.glob('g/*.{js,ts}')) got.push(m);
    out.p = got.sort();`,
  'fs/promises.watch: yields the change, aborts with AbortError': `
    const fs = require('fs');
    fs.mkdirSync('wdir', { recursive: true });
    const ac = new AbortController();
    const it = fs.promises.watch('wdir', { signal: ac.signal });
    setTimeout(() => fs.writeFileSync('wdir/w.txt', 'x'), 50);
    const first = await it.next();
    out.first = [first.done, first.value.filename];
    ac.abort();
    try { await it.next(); out.after = 'no throw'; } catch (err) { out.after = err.name; }`,
  'readline/promises: Readline buffers cursor control until commit': `
    const { Readline } = require('readline/promises');
    let written = '';
    const sink = new (require('stream').Writable)({ write(c, e, cb) { written += c; cb(); } });
    const rl = new Readline(sink);
    rl.cursorTo(1, 2).moveCursor(-1, 1).clearLine(0).clearScreenDown().cursorTo(3);
    out.before = written;
    await rl.commit();
    out.after = JSON.stringify(written);
    rl.clearLine(1).rollback(); await rl.commit();
    out.rolledBack = JSON.stringify(written);`,
  'util: MIMEType and MIMEParams': `
    const { MIMEType, MIMEParams } = require('util');
    const m = new MIMEType('Text/JavaScript ; Charset="utf-8" ; x=1;empty=;y="a b"');
    out.m = [m.type, m.subtype, m.essence, m.params.get('charset'), m.params.get('x'), m.params.has('empty'), m.params.get('y'), String(m), [...m.params.keys()]];
    m.params.set('q', 'with space'); m.subtype = 'Plain';
    out.edited = String(m);
    try { new MIMEType('nope'); } catch (err) { out.bad = err.code; }
    try { m.params.set('bad name', 'v'); } catch (err) { out.badParam = err.code; }
    out.params = typeof MIMEParams === 'function' && m.params instanceof MIMEParams;`,
  'crypto, util/types: Cipheriv/Decipheriv/Sign/Verify constructors and isKeyObject': `
    const c = require('crypto'); const types = require('util/types');
    const key = Buffer.alloc(16, 1), iv = Buffer.alloc(16, 2);
    const viaNew = new c.Cipheriv('aes-128-cbc', key, iv); const enc = Buffer.concat([viaNew.update('hello'), viaNew.final()]).toString('hex');
    const viaFn = c.createCipheriv('aes-128-cbc', key, iv); const enc2 = Buffer.concat([viaFn.update('hello'), viaFn.final()]).toString('hex');
    const dec = new c.Decipheriv('aes-128-cbc', key, iv); const plain = Buffer.concat([dec.update(Buffer.from(enc, 'hex')), dec.final()]).toString();
    out.cipher = [enc === enc2, plain, c.createCipheriv('aes-128-cbc', key, iv) instanceof c.Cipheriv];
    out.sign = [typeof c.Sign, typeof c.Verify, c.createSign('sha256') instanceof c.Sign];
    out.key = [types.isKeyObject(c.createSecretKey(Buffer.from('k'))), types.isKeyObject({}), types.isKeyObject(key)];`,
  'http: ClientRequest is the class of every client request': `
    const http = require('http');
    const req = http.request({ host: '127.0.0.1', port: 9, path: '/' });
    req.on('error', () => {});
    out.inst = [typeof http.ClientRequest, req instanceof http.ClientRequest];
    req.destroy();`,
  'zlib: streams carry a _handle whose constructor is the binding class (ssh2 shape)': `
    const zlib = require('zlib'); const h = zlib.createInflate()._handle;
    out.shape = [typeof h, typeof h.constructor, h.constructor.name, zlib.createGzip()._handle.constructor === h.constructor, new zlib.Inflate()._handle.constructor === h.constructor];
    out.methods = ['write', 'writeSync', 'close', 'init', 'params', 'reset'].map((m) => typeof h[m]);
    // ssh2/lib/protocol/zlib.js, at module scope:
    const ZlibHandle = zlib.createInflate()._handle.constructor; out.ssh2 = typeof ZlibHandle;`,
  'zlib: callback APIs hand back Buffers': `
    const zlib = require('zlib'); const run = (fn, input) => new Promise((res, rej) => zlib[fn](input, (e, b) => e ? rej(e) : res(b)));
    const gz = await run('gzip', 'round trip'); const df = await run('deflate', 'round trip'); const raw = await run('deflateRaw', 'round trip');
    out.isBuffer = [Buffer.isBuffer(gz), Buffer.isBuffer(df), Buffer.isBuffer(await run('gunzip', gz)), Buffer.isBuffer(await run('inflate', df)), Buffer.isBuffer(await run('inflateRaw', raw))];
    out.text = [(await run('gunzip', gz)).toString(), (await run('inflate', df)).toString('utf8'), (await run('inflateRaw', raw)).toString(), (await run('unzip', gz)).toString()];`,
  'fs: a file that is not valid UTF-8 still reads as utf8 (U+FFFD), and keeps its BOM': `
    const fs = require('fs'); fs.writeFileSync('latin.txt', Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0xff, 0xfe]));
    const text = fs.readFileSync('latin.txt', 'utf8'); out.codes = [...text].map((c) => c.codePointAt(0)); out.viaOpt = fs.readFileSync('latin.txt', { encoding: 'utf-8' }).length;
    out.async = (await fs.promises.readFile('latin.txt', 'utf8')).length;
    fs.writeFileSync('bom.txt', Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x69])); out.bom = fs.readFileSync('bom.txt', 'utf8').charCodeAt(0);
    try { fs.readFileSync('.', 'utf8'); } catch (e) { out.dir = e.code; }
    fs.unlinkSync('latin.txt'); fs.unlinkSync('bom.txt');`,
  'async_hooks: AsyncLocalStorage can be subclassed (dd-trace shape)': `
    const { AsyncLocalStorage } = require('async_hooks');
    class Tagged extends AsyncLocalStorage {
      tag() { return 'tagged:' + super.getStore(); }
      getStore() { const v = super.getStore(); return v === undefined ? 'none' : 'store:' + v; }
    }
    const t = new Tagged();
    out.inst = [t instanceof Tagged, t instanceof AsyncLocalStorage, typeof t.tag, Object.getPrototypeOf(Tagged.prototype) === AsyncLocalStorage.prototype, new AsyncLocalStorage() instanceof AsyncLocalStorage];
    out.outside = t.getStore(); out.inside = t.run('x', () => [t.getStore(), t.tag()]);
    out.nested = t.run('a', () => [t.getStore(), t.run('b', () => t.getStore()), t.getStore()]);
    out.other = new AsyncLocalStorage().run(7, () => typeof new AsyncLocalStorage().getStore());
    out.then = await t.run('p', () => Promise.resolve().then(() => t.getStore()));`,
  'async_hooks: the store survives native awaits, timers and nextTick in a module': `
    const fs = require('fs'); const path = require('path');
    const file = path.join(process.cwd(), 'als-diff-case.js');
    fs.writeFileSync(file, \`
      const { AsyncLocalStorage } = require('async_hooks'); const als = new AsyncLocalStorage();
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      async function handle() { const s = [als.getStore()]; await null; s.push(als.getStore()); await sleep(2); s.push(als.getStore()); return s; }
      module.exports = async () => ({
        requests: await Promise.all([als.run('a', handle), als.run('b', handle)]),
        timer: await als.run('t', () => new Promise((r) => setTimeout(() => r(als.getStore()), 1))),
        immediate: await als.run('m', () => new Promise((r) => setImmediate(() => r(als.getStore())))),
        nextTick: await als.run('n', () => new Promise((r) => process.nextTick(() => r(als.getStore())))),
        after: String(als.getStore()),
      });
    \`);
    try { Object.assign(out, await require(file)()); } finally { fs.unlinkSync(file); }`,
  'async_hooks: the store survives a native await inside run()': `
    const { AsyncLocalStorage } = require('async_hooks'); const als = new AsyncLocalStorage();
    out.afterAwait = await als.run('ctx', async () => { await null; return als.getStore(); });
    out.afterTimer = await als.run('ctx', () => new Promise((res) => setTimeout(() => res(als.getStore()), 1)));`,
  // ── members added from the built-in surface census (node-surface.ts) ──
  'child_process: execFileSync passes arguments as separate words, spawnSync too': `
    const cp = require('child_process');
    out.s = cp.execFileSync('echo', ['a  b', "it's", '$HOME'], { encoding: 'utf8' });
    out.sync = cp.spawnSync('echo', ['x  y'], { encoding: 'utf8' }).stdout;
    try { cp.execFileSync('ls', ['/definitely-missing-wc']); out.threw = false; }
    catch (e) { out.threw = [typeof e.status, e.status !== 0, e.message.startsWith('Command failed: ls /definitely-missing-wc')]; }`,
  'events: EventEmitter.init and EventEmitterAsyncResource': `
    const EE = require('events'); const { AsyncResource } = require('async_hooks');
    function Old() { EE.init.call(this); } Object.setPrototypeOf(Old.prototype, EE.prototype);
    const o = new Old(); let n = 0; o.on('x', (v) => { n += v; }); o.emit('x', 2); o.emit('x', 3);
    out.init = [n, o.listenerCount('x'), typeof o._events];
    class X extends EE.EventEmitterAsyncResource {} const x = new X({ name: 'X' }); let got;
    x.on('e', (v) => { got = v; }); out.ret = x.emit('e', 5);
    out.res = [got, x instanceof EE, x.asyncResource instanceof AsyncResource, typeof x.asyncId, x.asyncResource.eventEmitter === x, typeof x.emitDestroy];`,
  'process: domain is null, ref/unref call the object\'s own': `
    out.domain = process.domain; let r = 0;
    process.ref({ ref() { r += 1; } }); process.unref({ unref() { r += 10; } }); process.ref(null); process.unref({});
    out.r = r;`,
  'stream: destroy() and the Uint8Array helpers': `
    const s = require('stream'); const p = new s.PassThrough(); const errs = [];
    p.on('error', (e) => errs.push([e.name, e.code])); s.destroy(p); s.destroy(null);
    await new Promise((r) => setTimeout(r, 5)); out.destroyed = [p.destroyed, errs];
    out.v = [s._isArrayBufferView(new DataView(new ArrayBuffer(1))), s._isArrayBufferView([]), s._isUint8Array(Buffer.alloc(1)), s._isUint8Array([]),
      Buffer.isBuffer(s._uint8ArrayToBuffer(new Uint8Array([1, 2]))), s._uint8ArrayToBuffer(new Uint8Array([1, 2])).toString('hex')];`,
  'http2: settings codec and sensitiveHeaders': `
    const h = require('http2');
    out.def = h.getDefaultSettings(); out.sym = String(h.sensitiveHeaders); out.isSym = typeof h.sensitiveHeaders;
    out.packed = h.getPackedSettings({ enablePush: false, initialWindowSize: 1 }).toString('hex');
    out.unpacked = h.getUnpackedSettings(h.getPackedSettings({ headerTableSize: 100, maxFrameSize: 20000, enableConnectProtocol: true }));
    try { h.getUnpackedSettings(Buffer.alloc(5)); } catch (e) { out.bad = e.code; }`,
  'constants: the UV_DIRENT and UV_FS values': `
    const c = require('constants'); const f = require('fs').constants;
    out.c = ['UV_DIRENT_UNKNOWN', 'UV_DIRENT_DIR', 'UV_DIRENT_BLOCK', 'UV_FS_O_FILEMAP', 'UV_FS_SYMLINK_DIR', 'UV_FS_SYMLINK_JUNCTION'].map((k) => [c[k], f[k]]);`,
  'util: system error messages, uv exceptions, transferable abort': `
    const u = require('util');
    out.msg = [u.getSystemErrorMessage(-2), u.getSystemErrorMessage(-111)]; out.map = u.getSystemErrorMap().get(-13);
    const e = u._errnoException(-2, 'open', 'x'); out.e = [e.message, e.code, e.errno, e.syscall, Object.keys(e)];
    const h = u._exceptionWithHostPort(-111, 'connect', '127.0.0.1', 80, 'lh');
    out.h = [h.message, h.code, h.address, h.port, Object.keys(h)];
    const ac = u.transferableAbortController(); out.t = [ac instanceof AbortController, u.transferableAbortSignal(ac.signal) === ac.signal];
    try { u.transferableAbortSignal({}); } catch (err) { out.tbad = err.code; }
    const key = await globalThis.crypto.subtle.generateKey({ name: 'HMAC', hash: 'SHA-256' }, true, ['sign']);
    out.ck = [u.types.isCryptoKey(key), u.types.isCryptoKey({}), require('util/types').isCryptoKey(key)];`,
  'fs: openAsBlob, mkdtempDisposable, _toUnixTimestamp': `
    const fs = require('fs'); fs.writeFileSync('blob.txt', 'hey');
    const b = await fs.openAsBlob('blob.txt', { type: 'text/plain' }); out.blob = [b.size, b.type, await b.text()]; fs.unlinkSync('blob.txt');
    const d = fs.mkdtempDisposableSync('dtmp-'); out.d = [typeof d.path, fs.existsSync(d.path), Object.keys(d), typeof d[Symbol.dispose]];
    d.remove(); out.after = fs.existsSync(d.path);
    const d2 = await fs.promises.mkdtempDisposable('dtmp2-'); out.d2 = [fs.existsSync(d2.path), typeof d2[Symbol.asyncDispose]];
    await d2.remove(); out.d2after = fs.existsSync(d2.path);
    out.ts = [fs._toUnixTimestamp('12'), fs._toUnixTimestamp(new Date(5000)), fs._toUnixTimestamp(7)];`,
  'url: fileURLToPath decodes the path and drops query and hash': `
    const { fileURLToPath } = require('url');
    out.p = [fileURLToPath('file:///a/b%20c/%C3%A9.txt?q=1#h'), fileURLToPath(new URL('file:///x/y%23z')), fileURLToPath('file://localhost/etc/hosts')];
    for (const bad of ['file://example.com/x', 'file:///a%2Fb']) { try { fileURLToPath(bad); } catch (e) { (out.bad ??= []).push(e.code); } }`,
  'vm.createScript, url.fileURLToPathBuffer, dns.Resolver': `
    out.vm = require('vm').createScript('1 + 2').runInThisContext();
    const pb = require('url').fileURLToPathBuffer('file:///a/b%20c'); out.url = [Buffer.isBuffer(pb), pb.toString()];
    const dns = require('dns'); const r = new dns.Resolver(); r.setServers(['1.1.1.1']);
    out.dns = [r.getServers(), typeof r.resolve4, typeof r.reverse, typeof r.resolveTxt, r instanceof dns.Resolver, r.cancel() === undefined,
      typeof new dns.promises.Resolver().resolve6, dns.promises.Resolver === dns.Resolver];`,
  // ── diagnostics_channel / perf_hooks / worker_threads / http / net / dns / vm ──
  'diagnostics_channel is a working publish/subscribe bus': `
    const dc = require('diagnostics_channel'); const log = [];
    const ch = dc.channel('wc:test'); out.sameChannel = dc.channel('wc:test') === ch; out.before = [ch.hasSubscribers, dc.hasSubscribers('wc:test')];
    const onMsg = (m, name) => log.push([name, m.n]); dc.subscribe('wc:test', onMsg); const direct = (m) => log.push(['direct', m.n]); ch.subscribe(direct);
    out.during = [ch.hasSubscribers, dc.hasSubscribers('wc:test')]; ch.publish({ n: 1 });
    out.unsub = [dc.unsubscribe('wc:test', onMsg), dc.unsubscribe('wc:test', onMsg), ch.unsubscribe(direct)]; ch.publish({ n: 2 });
    out.after = ch.hasSubscribers; out.log = log; out.name = ch.name; out.isChannel = ch instanceof dc.Channel;`,
  'perf_hooks exports the real performance classes': `
    const ph = require('perf_hooks');
    out.same = [ph.PerformanceObserver === globalThis.PerformanceObserver, ph.PerformanceEntry === globalThis.PerformanceEntry, ph.PerformanceMark === globalThis.PerformanceMark, ph.PerformanceMeasure === globalThis.PerformanceMeasure, ph.performance === globalThis.performance];
    out.constants = [ph.constants.NODE_PERFORMANCE_GC_MAJOR, ph.constants.NODE_PERFORMANCE_GC_MINOR, ph.constants.NODE_PERFORMANCE_GC_INCREMENTAL, ph.constants.NODE_PERFORMANCE_GC_WEAKCB];
    const fn = ph.performance.timerify(function add(a, b) { return a + b; }); out.timerify = [fn(2, 3), fn.name, fn.length];`,
  'worker_threads: untransferable marking, BroadcastChannel export': `
    const wt = require('worker_threads'); const buf = new ArrayBuffer(8);
    out.before = wt.isMarkedAsUntransferable(buf); wt.markAsUntransferable(buf); out.after = wt.isMarkedAsUntransferable(buf);
    out.prim = wt.isMarkedAsUntransferable(1); out.bc = wt.BroadcastChannel === globalThis.BroadcastChannel; out.internal = wt.isInternalThread; out.limits = typeof wt.resourceLimits;`,
  'http: header validation and limits': `
    const http = require('http'); const r = [];
    for (const [fn, args] of [['validateHeaderName', ['x-ok']], ['validateHeaderName', ['bad name']], ['validateHeaderName', ['']], ['validateHeaderName', [5]], ['validateHeaderValue', ['x', 'fine']], ['validateHeaderValue', ['x', undefined]], ['validateHeaderValue', ['x', 'line\\nbreak']], ['validateHeaderValue', ['x', 'caf\\u00e9']], ['validateHeaderValue', ['x', '\\u4e2d']]]) {
      try { http[fn](...args); r.push('ok'); } catch (e) { r.push(e.code); }
    }
    out.r = r; out.max = http.maxHeaderSize; out.ws = [http.WebSocket === globalThis.WebSocket, http.MessageEvent === globalThis.MessageEvent, http.CloseEvent === globalThis.CloseEvent]; http.setMaxIdleHTTPParsers(10);`,
  'net: SocketAddress, BlockList, auto-select-family settings, Stream alias': `
    const net = require('net');
    const a = new net.SocketAddress({ address: '10.1.2.3', port: 8080 }); out.addr = [a.address, a.port, a.family, a.flowlabel];
    const d = new net.SocketAddress(); out.def = [d.address, d.port, d.family]; const v6 = new net.SocketAddress({ address: '::1', family: 'ipv6' }); out.v6 = [v6.address, v6.family];
    try { new net.SocketAddress({ address: 'nope' }); } catch (e) { out.bad = e.code; }
    const bl = new net.BlockList(); bl.addAddress('123.123.123.123'); bl.addRange('10.0.0.1', '10.0.0.10'); bl.addSubnet('8592:757c:efae:4e45::', 64, 'ipv6'); bl.addSubnet('192.168.0.0', 16);
    out.check = [bl.check('123.123.123.123'), bl.check('10.0.0.3'), bl.check('10.0.0.11'), bl.check('222.111.111.222'), bl.check('192.168.44.1'), bl.check('192.169.0.1'), bl.check('8592:757c:efae:4e45:1::', 'ipv6'), bl.check('8592:757c:efae:4f45::', 'ipv6'), bl.check('::ffff:7b7b:7b7b', 'ipv6'), bl.check('::ffff:123.123.123.123', 'ipv6')];
    out.rules = bl.rules; out.isBl = net.BlockList.isBlockList(bl);
    out.stream = net.Stream === net.Socket; const before = net.getDefaultAutoSelectFamily(); net.setDefaultAutoSelectFamily(!before); out.auto = net.getDefaultAutoSelectFamily() === !before; net.setDefaultAutoSelectFamily(before);
    out.timeout = typeof net.getDefaultAutoSelectFamilyAttemptTimeout(); net.setDefaultAutoSelectFamilyAttemptTimeout(5); out.clamped = net.getDefaultAutoSelectFamilyAttemptTimeout();`,
  'dns: error-code constants and result order': `
    const dns = require('dns'); const keys = ['NODATA', 'FORMERR', 'SERVFAIL', 'NOTFOUND', 'NOTIMP', 'REFUSED', 'BADQUERY', 'BADNAME', 'BADFAMILY', 'BADRESP', 'CONNREFUSED', 'TIMEOUT', 'EOF', 'FILE', 'NOMEM', 'DESTRUCTION', 'BADSTR', 'BADFLAGS', 'NONAME', 'BADHINTS', 'NOTINITIALIZED', 'LOADIPHLPAPI', 'ADDRGETNETWORKPARAMS', 'CANCELLED'];
    out.codes = keys.map((k) => dns[k]); out.promises = keys.every((k) => dns.promises[k] === dns[k]) && keys.every((k) => require('dns/promises')[k] === dns[k]);
    out.all = dns.ALL; const before = dns.getDefaultResultOrder(); dns.setDefaultResultOrder('ipv4first'); out.order = [dns.getDefaultResultOrder(), dns.promises.getDefaultResultOrder()]; dns.setDefaultResultOrder(before);
    try { dns.setDefaultResultOrder('sideways'); } catch (e) { out.bad = e.code; }`,
  'vm.compileFunction': `
    const vm = require('vm');
    const add = vm.compileFunction('return a + b + (typeof extra === "undefined" ? 0 : extra)', ['a', 'b']); out.add = [add(2, 3), typeof add, add.length];
    const ctx = vm.createContext({ extra: 10 }); const inCtx = vm.compileFunction('return a + extra', ['a'], { parsingContext: ctx }); out.ctx = inCtx(1);
    const withExt = vm.compileFunction('return a * scale', ['a'], { contextExtensions: [{ scale: 4 }] }); out.ext = withExt(5);
    try { vm.compileFunction('return (', []); } catch (e) { out.syntax = e.name; }
    out.constants = typeof vm.constants.USE_MAIN_CONTEXT_DEFAULT_LOADER;`,
  'stream/web re-exports the platform stream classes': `
    const sw = require('stream/web'); out.same = ['CompressionStream', 'DecompressionStream', 'TextEncoderStream', 'TextDecoderStream', 'ReadableByteStreamController'].map((k) => sw[k] === globalThis[k] && typeof sw[k] === 'function');`,
  'tls: renegotiation constants and convertALPNProtocols': `
    const tls = require('tls'); out.c = [tls.CLIENT_RENEG_LIMIT, tls.CLIENT_RENEG_WINDOW];
    const o = {}; tls.convertALPNProtocols(['h2', 'http/1.1'], o); out.alpn = Buffer.from(o.ALPNProtocols).toString('hex');
    const o2 = {}; tls.convertALPNProtocols(Buffer.from('026832', 'hex'), o2); out.buf = Buffer.from(o2.ALPNProtocols).toString('hex');`,
};

/** Cases that need an API newer than the host's Node are skipped with the reason. */
const MIN_NODE: Record<string, number> = {
  'path: matchesGlob': 22,
  'zlib: crc32, codes, unzip auto-detects gzip and deflate': 22,
  'process.loadEnvFile sets only what is not already set': 22,
  'util: parseEnv': 22,
  'net: SocketAddress, BlockList, auto-select-family settings, Stream alias': 23,
};

/**
 * Rows where this runtime is KNOWN to differ from Node, with why. They still
 * run: the row asserts the difference is there, so the day it is fixed the
 * test fails and the entry has to come out — a gap cannot be listed here and
 * quietly forgotten, and a fixed one cannot stay hidden.
 */
const KNOWN_GAPS: Record<string, string> = {
  'fs/promises.watch: yields the change, aborts with AbortError':
    'fs.watch on a directory also reports the directory itself (filename "wdir") when a file in it changes, '
    + 'because writing the file touches the directory; Node reports only the file ("w.txt"). fs/promises.watch '
    + 'yields what fs.watch reports. Vite\'s HMR watches directories through the same path, so the dispatch was '
    + 'not changed as part of the built-in surface work.',
  'async_hooks: the store survives a native await inside run()':
    'This harness compiles each case with the AsyncFunction constructor. Code compiled at run time (Function, '
    + 'AsyncFunction, eval) is not instrumented, so its awaits drop the store, and its global setTimeout is the '
    + 'realm\'s rather than the module wrapper\'s. Code loaded from files is: see the "in a module" row.',
};

const RUNNER = `(async () => {
  const cases = JSON.parse(process.env.WC_DIFF_CASES || 'null') || globalThis.__WC_DIFF_CASES;
  const results = {};
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  for (const name of Object.keys(cases)) {
    const out = {};
    try { await new AsyncFunction('require', 'module', 'out', cases[name])(require, module, out); }
    catch (e) { out.__threw = String((e && e.name) + ': ' + (e && e.message)); }
    results[name] = out;
  }
  process.stdout.write('@@WCRES@@' + JSON.stringify(results) + '@@WCEND@@');
  process.exit(0);
})();`;

function parse(raw: string): Record<string, Record<string, unknown>> {
  const m = [...raw.matchAll(/@@WCRES@@([\s\S]*?)@@WCEND@@/g)];
  if (!m.length) throw new Error('no framed result; raw=' + raw.slice(0, 600));
  return JSON.parse(m[m.length - 1][1]) as Record<string, Record<string, unknown>>;
}

let host: Record<string, Record<string, unknown>>;
let guest: Record<string, Record<string, unknown>>;
let hostRaw = '';
let guestRaw = '';
/** Lines the cases printed through the global console, marked @@C<n> … */
// The container's process output is a terminal stream (LF → CRLF); that is the
// stream's doing, not the console's, so the CR is not part of the comparison.
const consoleLines = (raw: string): string[] => raw.split('\n').map((l) => l.replace(/\r$/, '')).filter((l) => /^\s*@@C\d/.test(l));

beforeAll(async () => {
  const script = `globalThis.__WC_DIFF_CASES = ${JSON.stringify(CASES)};\n${RUNNER}`;
  // Real Node, in a scratch directory, with nothing inherited but PATH/HOME.
  // Run from a file (not -e) so \`module\` is an ordinary module on both sides.
  const scratch = mkdtempSync(join(tmpdir(), 'wc-diff-'));
  writeFileSync(join(scratch, 'diff-runner.js'), script);
  try {
    hostRaw = execFileSync(HOST_NODE, ['diff-runner.js'], {
      cwd: scratch, encoding: 'utf8', env: HOST_ENV, maxBuffer: 16 * 1024 * 1024,
    });
    host = parse(hostRaw);
  } finally { rmSync(scratch, { recursive: true, force: true }); }

  const compiled = await WebAssembly.compile(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
  const wasmModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as {
    default: (m: WebAssembly.Module) => Promise<void>;
    Kernel: new (workdir: string) => KernelWasm;
  };
  await wasmModule.default(compiled);
  const kernel = new wasmModule.Kernel('behaviour-diff');
  const manager = new WorkerManager(kernel);
  kernel.fs_write_file_str(`${kernel.workdir}/diff-runner.js`, script);
  const proc = manager.spawn('node', ['diff-runner.js'], kernel.workdir);
  const reader = (proc.output as ReadableStream<string>).getReader();
  let raw = '';
  for (;;) { const { done, value } = await reader.read(); if (done) break; if (value) raw += value; }
  guestRaw = raw;
  guest = parse(raw);
  // WC_DIFF_DUMP=<file>: write both sides out, for working on a failing row.
  if (DUMP) writeFileSync(DUMP, JSON.stringify({ host, guest }, null, 1));
}, 120_000);

describe('built-in behaviour matches real Node', () => {
  it('global console output is byte-identical to Node for the marked lines', () => {
    expect(consoleLines(hostRaw).length).toBeGreaterThan(0);
    expect(consoleLines(guestRaw)).toEqual(consoleLines(hostRaw));
  });

  for (const name of Object.keys(CASES)) {
    it(name, (ctx) => {
      const need = MIN_NODE[name];
      if (need && HOST_MAJOR < need) {
        ctx.skip(`host Node ${HOST_VERSION} predates this API (needs ${need}+) — nothing to compare against`);
        return;
      }
      // The reference must itself have run cleanly, or the row proves nothing.
      expect(host[name].__threw, 'the case throws on real Node — fix the case').toBeUndefined();
      const gap = KNOWN_GAPS[name];
      if (gap) {
        expect(guest[name], `listed in KNOWN_GAPS (${gap}) but now matches Node — remove the entry`).not.toEqual(host[name]);
        return;
      }
      expect(guest[name]).toEqual(host[name]);
    });
  }
});

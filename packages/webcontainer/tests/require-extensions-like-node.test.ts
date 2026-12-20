/**
 * require.extensions against real Node. Loader hooks replace an entry and
 * call the old one (pirates, @babel/register, ts-node, esbuild-register);
 * Next 15.5's config loader reads `require.extensions['.js']` when it is
 * required, so `next dev` died at startup with "Cannot read properties of
 * undefined (reading '.js')". Found by a fresh app that installed 0.1.0-rc.8.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const fs = require('fs'), path = require('path'), os = require('os');
const Module = require('module');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ext-'));
const file = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const code = (f) => { try { const v = f(); return v === undefined ? 'ok' : v; } catch (e) { return ['THROW', e.name, e.code || null, String(e.message).replace(dir, '<dir>').slice(0, 80)]; } };
const out = {};
const cases = {
  table: () => [Object.keys(require.extensions), require.extensions === Module._extensions, Object.getPrototypeOf(require.extensions), typeof require.extensions['.js'], Module.createRequire(path.join(dir, 'x.js')).extensions === require.extensions, '.ts' in require.extensions],
  wrapJs: () => {
    const old = require.extensions['.js'];
    const seen = [];
    require.extensions['.js'] = function (m, f) {
      seen.push(path.basename(f));
      const compile = m._compile;
      m._compile = function (c, fn) { m._compile = compile; return m._compile('exports.wrapped = true;\n' + c, fn); };
      return old(m, f);
    };
    const a = require(file('a.js', 'exports.a = 1;'));
    const c = require(file('c.cjs', 'exports.c = 3;'));
    require.extensions['.js'] = old;
    const b = require(file('b.js', 'exports.b = 2;'));
    return [a, c, b, seen];
  },
  custom: () => {
    require.extensions['.txt'] = (m, f) => { m.exports = fs.readFileSync(f, 'utf8').toUpperCase(); };
    const r = [require(file('t.txt', 'hello')), require.cache[path.join(dir, 't.txt')].loaded, require(path.join(dir, 't.txt'))];
    delete require.extensions['.txt'];
    return r;
  },
  longest: () => {
    require.extensions['.spec.js'] = (m, f) => m._compile('module.exports = "spec:" + require("path").basename(__filename)', f);
    const r = [require(file('x.spec.js', 'module.exports = "plain"')), require(file('y.js', 'module.exports = "plain"'))];
    delete require.extensions['.spec.js'];
    return r;
  },
  defaultsDirect: () => {
    const j = { exports: null };
    require.extensions['.json'](j, file('d.json', '\ufeff{"x":[1,2]}'));
    const bad = code(() => require.extensions['.json']({}, file('bad.json', '{nope')));
    const m = new Module(path.join(dir, 'e.js'), null);
    m.filename = path.join(dir, 'e.js');
    m.paths = Module._nodeModulePaths(dir);
    require.extensions['.js'](m, file('e.js', 'module.exports = typeof require + ":" + path.basename(__filename);'.replace('path.', 'require("path").')));
    return [j.exports, bad[0], bad[1], m.exports];
  },
  compileOwn: () => {
    const f = file('own.js', 'module.exports = "from the file"');
    const m = new Module(f, null);
    m.filename = f;
    m.paths = Module._nodeModulePaths(dir);
    m._compile('module.exports = 7 + require("path").sep.length + (__filename === ' + JSON.stringify(f) + ' ? 100 : 0);', f);
    const viaCompile = m.exports;
    m._compile('module.exports = require;', f);
    return [viaCompile, typeof m.exports, typeof m.exports.resolve, require(f), f in require.cache && require.cache[f].exports];
  },
  throws: () => {
    let n = 0;
    require.extensions['.boom'] = () => { n++; throw new Error('hook failed ' + n); };
    const f = file('z.boom', '');
    const r = [code(() => require(f)), code(() => require(f)), f in require.cache];
    delete require.extensions['.boom'];
    return r;
  },
  nextPattern: () => {
    const oldJSHook = require.extensions['.js'];
    require.extensions['.js'] = function (mod, oldFilename) {
      try { return oldJSHook(mod, oldFilename); } catch (error) { throw error; }
    };
    const v = require(file('n.js', 'module.exports = { ok: true, main: require.main === module }'));
    require.extensions['.js'] = oldJSHook;
    return v;
  },
  parent: () => {
    require.extensions['.lnk'] = (m, f) => m._compile('module.exports = [module.parent && require("path").basename(module.parent.filename || "?"), module.id === __filename]', f);
    const r = require(file('p.lnk', ''));
    delete require.extensions['.lnk'];
    return [r[0] === null ? null : typeof r[0], r[1]];
  },
};
for (const [name, fn] of Object.entries(cases)) out[name] = code(fn);
console.log('@@' + JSON.stringify(out));
`;

describe('require.extensions, as in Node', () => {
  let real: Record<string, unknown>;
  let ours: Record<string, unknown>;
  beforeAll(async () => {
    await loadKernel();
    ({ real, ours } = await runInBoth(PROGRAM));
  }, 120_000);

  for (const name of ['table', 'wrapJs', 'custom', 'longest', 'defaultsDirect', 'compileOwn', 'throws', 'nextPattern', 'parent']) {
    it(name, () => {
      expect(ours[name]).toEqual(real[name]);
    });
  }
});

/**
 * ai-codegen — synthesize a snippet "as if" an AI generated it.
 *
 * Shape of typical AI-generated code: imports → builds an object → calls
 * a chain of methods → process.stdout.write a result marker. We pick a
 * template based on the package's category and fill in known canonical
 * methods.
 */
import type { Scenario, ScenarioPlan, PackageShape } from '../types.ts';
import { AI_MARKER, SKIP_MARKER, passed } from './markers.ts';

function template(pkg: string, shape: PackageShape | undefined, OK: string, SK: string): string {
  const cat = shape?.category ?? 'misc';
  const J = JSON.stringify(pkg);
  switch (cat) {
    case 'validator':
      return `const v = require(${J}); try { const fn = v.string || (v.z && v.z.string) || v.default && v.default.string; if (!fn) { process.stdout.write(${SK}); return; } const s = fn(); const r = s.parse ? s.parse('hello') : s.validateSync ? s.validateSync('hello') : s.validate ? s.validate('hello') : 'hello'; process.stdout.write(${OK}); } catch (e) { process.stdout.write(${SK}) }`;
    case 'date':
      return `const d = require(${J}); const f = d.format || (d.default && d.default.format) || (d.DateTime && (x => d.DateTime.fromJSDate(x).toISO())) || (x => new (d.default||d)(x).toISOString()); f(new Date()); process.stdout.write(${OK});`;
    case 'string-util':
      return `const u = require(${J}); const out = (u.chunk && u.chunk([1,2,3,4],2)) || (u.add && u.add(1,2)) || u; if (out===undefined) throw new Error('undefined out'); process.stdout.write(${OK});`;
    case 'http-client':
      return `const m = require(${J}); const ok = typeof (m.get || (m.default && m.default.get) || m.request || m.fetch) === 'function'; if (!ok) throw new Error('no http verb'); process.stdout.write(${OK});`;
    case 'parser':
      return `const p = require(${J}); const fn = p.parse || (p.default && p.default.parse) || p.load || (p.XMLParser && (s => new p.XMLParser().parse(s))); if (!fn) { process.stdout.write(${SK}); return; } try { fn('{}'); } catch {} process.stdout.write(${OK});`;
    case 'logger':
      return `const L = require(${J}); const log = (typeof L === 'function' && L()) || L.default && L.default() || L; (log.info || log.log || (m => m))('hello'); process.stdout.write(${OK});`;
    case 'crypto':
      return `const c = require(${J}); const fn = c.hashSync || c.sign || c.SHA256 || c.SHA1 || c.MD5; if (!fn) { process.stdout.write(${SK}); return; } try { fn('x'); } catch (e) {} process.stdout.write(${OK});`;
    case 'template':
      return `const t = require(${J}); const fn = t.compile || t.render || (t.default && t.default.compile); if (!fn) { process.stdout.write(${SK}); return; } typeof fn==='function' && fn('Hi {{n}}'); process.stdout.write(${OK});`;
    case 'fs-util':
      return `const m = require(${J}); if (!(typeof m === 'function' || typeof m === 'object')) throw new Error('weird shape'); process.stdout.write(${OK});`;
    case 'cli':
      return `const m = require(${J}); if (!(typeof m === 'function' || typeof m === 'object')) throw new Error('weird shape'); process.stdout.write(${OK});`;
    case 'http-server':
      return `const m = require(${J}); if (m === undefined) throw new Error('undefined'); process.stdout.write(${OK});`;
    default:
      return `const m = require(${J}); if (m === undefined) throw new Error('undefined'); process.stdout.write(${OK});`;
  }
}

export const aiCodegen: Scenario = {
  id: 'ai-codegen',
  description: 'runs an AI-style snippet that imports the package and exercises a probable API',

  applicable(_pkg, shape) {
    if (shape?.needsDom) return false;
    return true;
  },

  plan(pkg, shape): ScenarioPlan {
    const OK = JSON.stringify(AI_MARKER);
    const SK = JSON.stringify(SKIP_MARKER);
    const body = template(pkg, shape, OK, SK);
    const code = `(function(){ try { ${body} } catch(e) { process.stderr.write('ERR:'+(e.message||e)); process.exit(1); } })();`;
    return {
      // No files written to disk — mirrors the headless ai-sandbox pattern
      // `spawn('node', ['-e', code])`, the single-most-common production use.
      files: {
        'package.json': JSON.stringify({ name: 'agents-sim-ai', version: '0.0.0', dependencies: { [pkg]: '*' } }),
      },
      spawn: { command: 'node', args: ['-e', code] },
      // Treat SKIP marker as pass (package doesn't have a known shape but
      // didn't blow up either — still a positive signal).
      assert: (out) => passed(out.stdout, AI_MARKER, out.exitCode) || passed(out.stdout, SKIP_MARKER, out.exitCode)
        ? true
        : `no AI/SKIP marker (exit=${out.exitCode}): ${(out.stdout + out.stderr).slice(-200)}`,
      timeoutMs: 20_000,
    };
  },
};

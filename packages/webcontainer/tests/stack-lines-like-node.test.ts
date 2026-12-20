/**
 * Line numbers in stack traces, and a module's 'use strict' directive,
 * against real Node. The CommonJS wrapper put a newline after its header and
 * another after its process binding, so every frame pointed two lines below
 * the real one (container.exec()'s parsed errors were two lines off). The
 * process binding also came before a module's 'use strict', which was then
 * no directive: strict modules ran sloppy.
 *
 * Known difference: the wrapper's header shares line 1, so a frame on a
 * file's first line reports its column plus the header's length. Node
 * compiles the wrapper without source text (compileFunction); a browser
 * has no such API. 'firstLine' compares the line only.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const fs = require('fs'), path = require('path'), os = require('os');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wc-lines-'));
const write = (name, text) => { const f = path.join(dir, name); fs.writeFileSync(f, text); return f; };
const frame = (fn, name) => { try { fn(); } catch (e) { const m = new RegExp(name.replace('.', '\\.') + ':(\\d+):(\\d+)').exec(e.stack); return m ? [Number(m[1]), Number(m[2])] : 'no frame: ' + e.stack.split('\n').slice(0, 3).join(' | '); } return 'no throw'; };
const out = {};
out.plain = frame(() => require(write('plain.js', '// one\n\nfunction f() {\n  throw new Error("x");\n}\nmodule.exports = f;\n'))(), 'plain.js');
out.firstLine = (() => { const f = frame(() => require(write('first.js', 'throw new Error("first");\n')), 'first.js'); return Array.isArray(f) ? f[0] : f; })();
out.shebang = frame(() => require(write('bang.js', '#!/usr/bin/env node\nconst a = 1;\nthrow new Error("bang");\n')), 'bang.js');
out.strict = require(write('strict.js', "'use strict';\nmodule.exports = (function () { return this === undefined; })();\n"));
out.sloppy = require(write('sloppy.js', "module.exports = (function () { return this === undefined; })();\n"));
out.strictAssign = (() => { try { require(write('strict2.js', '"use strict";\nundeclaredName = 1;\n')); return 'no throw'; } catch (e) { return e.name; } })();
fs.rmSync(dir, { recursive: true, force: true });
console.log('@@' + JSON.stringify(out));
`;

describe('stack trace lines and use strict, as in Node', () => {
  let real: Record<string, unknown>;
  let ours: Record<string, unknown>;
  beforeAll(async () => {
    await loadKernel();
    ({ real, ours } = await runInBoth(PROGRAM));
  }, 120_000);

  for (const name of ['plain', 'firstLine', 'shebang', 'strict', 'sloppy', 'strictAssign']) {
    it(name, () => {
      expect(ours[name]).toEqual(real[name]);
    });
  }
});

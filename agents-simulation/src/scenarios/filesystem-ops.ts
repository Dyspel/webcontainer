/**
 * filesystem-ops — read/write/glob through the package's API.
 *
 * Targets fs-util packages (fs-extra, fast-glob, globby, chokidar, graceful-fs).
 * For others we still write a small file and read it back via plain `fs` to
 * make sure the kernel's VFS round-trips bytes for the package's working
 * directory layout.
 */
import type { Scenario, ScenarioPlan } from '../types.ts';
import { FS_MARKER, passed } from './markers.ts';

export const filesystemOps: Scenario = {
  id: 'filesystem-ops',
  description: 'creates a small tree of files and exercises read/write via the package',

  applicable(_pkg, shape) {
    if (!shape) return true;
    return ['fs-util', 'parser', 'string-util', 'date', 'logger', 'misc']
      .includes(shape.category);
  },

  plan(pkg): ScenarioPlan {
    const M = JSON.stringify(FS_MARKER);
    const isFsExtra  = pkg === 'fs-extra';
    const isFastGlob = pkg === 'fast-glob' || pkg === 'globby';

    let body: string;
    if (isFsExtra) {
      body = `
        const fse = require('fs-extra');
        await fse.ensureDir('./out/inner');
        await fse.writeFile('./out/inner/a.txt', 'hello');
        const txt = await fse.readFile('./out/inner/a.txt', 'utf8');
        if (txt !== 'hello') throw new Error('roundtrip failed: '+txt);
        process.stdout.write(${M});
      `;
    } else if (isFastGlob) {
      body = `
        const fs = require('fs');
        fs.mkdirSync('./out/x', {recursive: true});
        fs.writeFileSync('./out/x/a.txt', '1');
        fs.writeFileSync('./out/x/b.txt', '2');
        const g = require(${JSON.stringify(pkg)});
        const files = await (g.sync ? Promise.resolve(g.sync('./out/x/*.txt')) : (typeof g === 'function' ? g('./out/x/*.txt') : g.default('./out/x/*.txt')));
        if (!files || files.length < 2) throw new Error('glob found '+JSON.stringify(files));
        process.stdout.write(${M});
      `;
    } else {
      body = `
        const fs = require('fs');
        fs.mkdirSync('./out', {recursive: true});
        fs.writeFileSync('./out/payload.txt', 'hello');
        const r = fs.readFileSync('./out/payload.txt', 'utf8');
        if (r !== 'hello') throw new Error('roundtrip failed: '+r);
        require(${JSON.stringify(pkg)});
        process.stdout.write(${M});
      `;
    }
    const code = `(async()=>{ try { ${body} } catch(e){ process.stderr.write('ERR:'+(e.message||e)); process.exit(1) } })();`;
    return {
      files: {
        'index.js': code,
        'package.json': JSON.stringify({ name: 'agents-sim-fs', version: '0.0.0', dependencies: { [pkg]: '*' } }),
      },
      spawn: { command: 'node', args: ['index.js'] },
      assert: (out) => passed(out.stdout, FS_MARKER, out.exitCode)
        ? true
        : `no FS marker (exit=${out.exitCode}): ${(out.stdout + out.stderr).slice(-200)}`,
      timeoutMs: 25_000,
    };
  },
};

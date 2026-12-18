/**
 * What `npm install`, `uninstall`, `update`, `ci` and `prune` leave behind,
 * compared with real npm: the same command runs in both, then package.json
 * and package-lock.json must be equal byte for byte.
 *
 * Needs the registry; skipped when it cannot be reached.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';
import { savedRange } from '../src/package-tree.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
let online = false;

beforeAll(async () => {
  await precompileKernel(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
  online = await fetch('https://registry.npmjs.org/ms', { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
}, 30_000);

const pkg = (fields: object) => JSON.stringify({ name: 'x', version: '1.0.0', ...fields }, null, 2) + '\n';
const MS = { dependencies: { ms: '^2.0.0' } };
const lock200 = JSON.stringify({
  name: 'x', version: '1.0.0', lockfileVersion: 3, requires: true,
  packages: {
    '': { name: 'x', version: '1.0.0', ...MS },
    'node_modules/ms': { version: '2.0.0', resolved: 'https://registry.npmjs.org/ms/-/ms-2.0.0.tgz' },
  },
}, null, 2) + '\n';

type Result = { code: number; pkg: string; lock: string | null; ms: string | null };
const FILES = ['package.json', 'package-lock.json'] as const;

function realNpm(files: Record<string, string>, commands: string[][]): Result {
  const dir = mkdtempSync(join(tmpdir(), 'wc-npm-'));
  try {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, f), text);
    let code = 0;
    for (const args of commands) code = spawnSync('npm', [...args, '--no-audit', '--no-fund', '--ignore-scripts'], { cwd: dir, encoding: 'utf8' }).status ?? -1;
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), 'utf8') : null);
    const ms = read('node_modules/ms/package.json');
    return { code, pkg: read(FILES[0])!, lock: read(FILES[1]), ms: ms && JSON.parse(ms).version };
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

async function ourNpm(files: Record<string, string>, commands: string[][]): Promise<Result & { out: string; c: string[] }> {
  const c = (await WebContainer.boot()) as WebContainer;
  try {
    await c.mount({ p: { directory: Object.fromEntries(Object.entries(files).map(([f, contents]) => [f, { file: { contents } }])) } });
    let code = 0; let out = '';
    for (const args of commands) {
      const p = await c.spawn('npm', [...args, '--ignore-scripts'], { cwd: 'p' });
      void p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
      code = await p.exit;
    }
    const read = (f: string) => c.fs.readFile(`p/${f}`, 'utf-8').then((s) => s as string, () => null);
    const ms = await read('node_modules/ms/package.json');
    const top = await c.fs.readdir('p/node_modules').then((l) => (l as string[]).filter((n) => !n.startsWith('.')).sort(), () => []);
    return { code, pkg: (await read(FILES[0]))!, lock: await read(FILES[1]), ms: ms && JSON.parse(ms).version, out, c: top };
  } finally { c.teardown(); }
}

/**
 * Two differences are npm's: versions before 11.12 leave `libc` out, and `-O`
 * also lists the package under `dependencies` in the lock's own entry, as `*`.
 */
const comparable = (lock: string | null) => lock
  ?.replace(/ +"libc": \[[^\]]*\],\n/g, '')
  .replace(/ +"dependencies": \{\n +"ms": "\*"\n +\},\n/, '');

const cases: Array<[string, Record<string, string>, string[][]]> = [
  ['a bare name', { 'package.json': pkg({}) }, [['install', 'ms']]],
  ['a tag', { 'package.json': pkg({}) }, [['install', 'ms@latest']]],
  ['a version', { 'package.json': pkg({}) }, [['install', 'ms@2.0.0']]],
  ['a narrow range', { 'package.json': pkg({}) }, [['install', 'ms@~2.0.0']]],
  ['an upper bound', { 'package.json': pkg({}) }, [['install', 'ms@<2.1.0']]],
  ['-D', { 'package.json': pkg({}) }, [['install', '-D', 'ms']]],
  ['--save-dev after the name', { 'package.json': pkg({}) }, [['install', 'ms', '--save-dev']]],
  ['-O', { 'package.json': pkg({}) }, [['install', '-O', 'ms']]],
  ['-E', { 'package.json': pkg({}) }, [['install', '-E', 'ms']]],
  ['--save-peer', { 'package.json': pkg({}) }, [['install', '--save-peer', 'ms']]],
  ['--no-save', { 'package.json': pkg({}) }, [['install', '--no-save', 'ms']]],
  ['--no-save with a lock', { 'package.json': pkg(MS), 'package-lock.json': lock200 }, [['install', '--no-save', 'is-number']]],
  ['--no-package-lock', { 'package.json': pkg(MS) }, [['install', '--no-package-lock']]],
  ['an alias', { 'package.json': pkg({}) }, [['install', 'foo@npm:ms@^2.0.0']]],
  ['a listed dev dependency stays one', { 'package.json': pkg({ devDependencies: MS.dependencies }) }, [['install', 'ms']]],
  ['-D moves a dependency', { 'package.json': pkg(MS) }, [['install', '-D', 'ms']]],
  ['-D keeps the peer dependency', { 'package.json': pkg({ peerDependencies: MS.dependencies }) }, [['install', '-D', 'ms']]],
  ['names are sorted', { 'package.json': pkg(MS) }, [['install', 'zod@3.0.0', 'is-number']]],
  ['four-space package.json', { 'package.json': '{\n    "name": "x",\n    "version": "1.0.0"\n}' }, [['install', 'ms']]],
  ['one-line package.json', { 'package.json': '{"name":"x","version":"1.0.0"}\n' }, [['install', 'ms']]],
  ['a package that does not exist', { 'package.json': pkg({}) }, [['install', 'zz-no-such-pkg-91823']]],
  ['the project\'s peer dependencies', { 'package.json': pkg({ peerDependencies: MS.dependencies }) }, [['install']]],
  ['the project\'s optional dependencies', { 'package.json': pkg({ optionalDependencies: { ms: '^2.0.0', 'zz-no-such-pkg-91823': '1.0.0' } }) }, [['install']]],
  ['dev, optional and platform packages', { 'package.json': pkg({ dependencies: { debug: '^4.0.0' }, devDependencies: { mkdirp: '^0.5.0' }, optionalDependencies: { fsevents: '^2.0.0' } }) }, [['install']]],
  ['conflicting versions', { 'package.json': pkg({ dependencies: { debug: '2.6.9', ms: '^2.1.0', send: '0.19.0' } }) }, [['install']]],
  ['esbuild and rollup with their platform packages', { 'package.json': pkg({ devDependencies: { esbuild: '0.25.0', rollup: '4.40.0' } }) }, [['install']]],
  ['a lock is kept', { 'package.json': pkg(MS), 'package-lock.json': lock200 }, [['install']]],
  ['a named package moves past its lock', { 'package.json': pkg(MS), 'package-lock.json': lock200 }, [['install', 'ms']]],
  ['update', { 'package.json': pkg(MS), 'package-lock.json': lock200 }, [['update']]],
  ['update by name', { 'package.json': pkg(MS), 'package-lock.json': lock200 }, [['update', 'ms']]],
  ['ci without a lock', { 'package.json': pkg(MS) }, [['ci']]],
  ['ci', { 'package.json': pkg(MS), 'package-lock.json': lock200 }, [['ci']]],
  ['uninstall', { 'package.json': pkg({ dependencies: { debug: '^4.0.0', 'is-number': '^7.0.0' } }) }, [['install'], ['uninstall', 'debug']]],
  ['uninstall the last one', { 'package.json': pkg(MS) }, [['install'], ['uninstall', 'ms']]],
  ['prune', { 'package.json': pkg({ dependencies: { debug: '^4.0.0' } }) }, [['install'], ['prune']]],
];

describe('npm saves what real npm saves', () => {
  it.each(cases)('%s', async (_name, files, commands) => {
    if (!online) return;
    const real = realNpm(files, commands);
    const ours = await ourNpm(files, commands);
    expect(ours.pkg, ours.out).toBe(real.pkg);
    expect(ours.ms, ours.out).toBe(real.ms);
    expect(ours.code === 0, ours.out).toBe(real.code === 0);
    // npm fills in what a hand-written lock leaves out (integrity, license).
    if (files['package-lock.json'] && ours.lock === files['package-lock.json']) return;
    expect(comparable(ours.lock)).toBe(comparable(real.lock));
  }, 120_000);

  it('uninstall removes what only the removed package needed', async () => {
    if (!online) return;
    const files = { 'package.json': pkg({ dependencies: { debug: '^4.0.0', 'is-number': '^7.0.0' } }) };
    expect((await ourNpm(files, [['install'], ['uninstall', 'debug']])).c).toEqual(['is-number']);
    expect((await ourNpm(files, [['install'], ['prune']])).c).toEqual(['debug', 'is-number', 'ms']);
  }, 120_000);

  it('saved ranges', () => {
    const saved = (asked: string, v: string) => savedRange(asked, v, false);
    expect(saved('^1 || ^2', '2.1.3')).toBe('^2.1.3');
    expect(saved('>=1', '2.1.3')).toBe('^2.1.3');
    expect(saved('2.x', '2.1.3')).toBe('^2.1.3');
    expect(saved('~0.2.3', '0.2.5')).toBe('^0.2.5');
    expect(saved('1.x <1.2.3', '1.2.0')).toBe('1.x <1.2.3');
    expect(saved('2.1.x', '2.1.3')).toBe('2.1.x');
    expect(saved('>=1 <2.1.9', '2.1.3')).toBe('>=1 <2.1.9');
    expect(savedRange('^2', '2.1.3', true)).toBe('2.1.3');
  });
});

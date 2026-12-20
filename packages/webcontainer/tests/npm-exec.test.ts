/**
 * `npx` with a package the project does not have, `npm exec`, and
 * `npm create` / `npm init <initializer>`. Before, npx only ran binaries
 * already in node_modules/.bin and `npm create vite@latest` (how Vite's own
 * docs start a project) was "unknown command". Found by a fresh app that
 * installed 0.1.0-rc.8 from npm.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';
import { execCacheKey, initArgsToExec, initializerPackage, npmSyncQuery, parseExecArgs, pickBin, scriptArgs, shellQuote } from '../src/npm-exec.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('npm exec arguments', () => {
  it('maps initializers to create packages as npm does', () => {
    expect(initializerPackage('vite')).toBe('create-vite');
    expect(initializerPackage('vite@latest')).toBe('create-vite@latest');
    expect(initializerPackage('vite@5.2.0')).toBe('create-vite@5.2.0');
    expect(initializerPackage('@scope')).toBe('@scope/create');
    expect(initializerPackage('@scope/app')).toBe('@scope/create-app');
    expect(initializerPackage('@scope/app@2')).toBe('@scope/create-app@2');
  });

  it('passes everything after the initializer on, dropping the first --', () => {
    expect(initArgsToExec(['vite@latest', 'my-app', '--', '--template', 'react-ts'])).toEqual(['--yes', 'create-vite@latest', 'my-app', '--template', 'react-ts']);
    expect(initArgsToExec(['-y'])).toBeNull();
    expect(initArgsToExec([])).toBeNull();
  });

  it('parses npx options before the command', () => {
    expect(parseExecArgs(['-y', 'cowsay@1', 'hi', '-f', 'x'])).toEqual({ packages: ['cowsay@1'], command: null, args: ['hi', '-f', 'x'], yes: true, noInstall: false });
    expect(parseExecArgs(['-p', 'typescript@5', 'tsc', '--version'])).toEqual({ packages: ['typescript@5'], command: 'tsc', args: ['--version'], yes: false, noInstall: false });
    expect(parseExecArgs(['--package=a', '--package', 'b', '--', 'run-me', '--yes'])).toEqual({ packages: ['a', 'b'], command: 'run-me', args: ['--yes'], yes: false, noInstall: false });
    expect(parseExecArgs(['--no', 'x'])).toMatchObject({ packages: ['x'], noInstall: true });
  });

  it('picks the binary npm would run', () => {
    expect(pickBin({ name: 'create-vite', bin: { 'create-vite': 'index.js', cva: 'index.js' } }, null)).toBe('create-vite');
    expect(pickBin({ name: '@scope/tool', bin: 'cli.js' }, null)).toBe('tool');
    expect(pickBin({ name: 'typescript', bin: { tsc: 'bin/tsc', tsserver: 'bin/tsserver' } }, 'tsc')).toBe('tsc');
    expect(pickBin({ name: 'semver', bin: { semver: 'bin/semver.js' } }, null)).toBe('semver');
    expect(pickBin({ name: 'two', bin: { a: 'a', b: 'b' } }, null)).toBeNull();
    expect(pickBin({ name: 'none' }, null)).toBeNull();
  });

  it('passes script arguments on as npm run does', () => {
    expect(scriptArgs(['--', '--port', '5175'])).toEqual(['--port', '5175']);
    expect(scriptArgs(['x', 'y'])).toEqual(['x', 'y']);
    expect(scriptArgs(['--silent', '--', 'z'])).toEqual(['z']);
    expect(scriptArgs(['--port', '1'])).toEqual(['1']);
    expect(['--port', 'a b', "it's", ''].map(shellQuote)).toEqual(['--port', "'a b'", "'it'\\''s'", "''"]);
  });

  it('answers read-only npm queries as npm 10 prints them', () => {
    const ctx = { cwd: '/home/project/app/src', home: '/home/project', version: '10.9.0', hasPackageJson: (d: string) => d === '/home/project/app' };
    expect(npmSyncQuery('npm config get registry --no-workspaces', ctx)).toBe('https://registry.npmjs.org/\n');
    expect(npmSyncQuery('npm get registry', ctx)).toBe('https://registry.npmjs.org/\n');
    expect(npmSyncQuery('npm config get registry cache', ctx)).toBe('registry=https://registry.npmjs.org/\ncache=/home/project/.npm\n');
    expect(npmSyncQuery('npm config get nonexistent-key', ctx)).toBe('undefined\n');
    expect(npmSyncQuery('npm config get registry', { ...ctx, env: { npm_config_registry: 'https://r.example/' } })).toBe('https://r.example/\n');
    expect(npmSyncQuery('npm -v', ctx)).toBe('10.9.0\n');
    expect(npmSyncQuery('npm prefix', ctx)).toBe('/home/project/app\n');
    expect(npmSyncQuery('npm root', ctx)).toBe('/home/project/app/node_modules\n');
    expect(npmSyncQuery('npm install', ctx)).toBeNull();
    expect(npmSyncQuery('npm config get registry && echo x', ctx)).toBeNull();
    expect(npmSyncQuery('ls', ctx)).toBeNull();
  });

  it('keys the cache by the set of packages', () => {
    expect(execCacheKey(['a', 'b'])).toBe(execCacheKey(['b', 'a']));
    expect(execCacheKey(['a@1'])).not.toBe(execCacheKey(['a@2']));
  });
});

describe('npm exec in a container', () => {
  let online = false;
  let c: WebContainer;
  beforeAll(async () => {
    await precompileKernel(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
    online = await fetch('https://registry.npmjs.org/semver', { signal: AbortSignal.timeout(5_000) }).then((r) => r.ok, () => false);
    c = (await WebContainer.boot()) as WebContainer;
  }, 30_000);

  const run = async (cmd: string, args: string[], cwd?: string) => {
    const p = await c.spawn(cmd, args, cwd ? { cwd } : undefined);
    let out = '';
    const drained = p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
    const code = await p.exit;
    await drained;
    return { code, out };
  };

  it('npx installs a package the project does not have and runs it', async (t) => {
    if (!online) return t.skip();
    const r = await run('npx', ['-y', 'semver@7.6.3', '1.2.3', '2.0.0', '-r', '^1']);
    expect(r).toMatchObject({ code: 0 });
    expect(r.out.trim().split('\n').pop()).toBe('1.2.3');
    // installed beside the project, not in it
    expect(await c.fs.readdir('.')).not.toContain('node_modules');
  }, 120_000);

  it('npm exec and npx -p run a named binary', async (t) => {
    if (!online) return t.skip();
    const a = await run('npm', ['exec', '--', 'semver@7.6.3', '3.0.0', '-i', 'minor']);
    expect(a.code).toBe(0);
    expect(a.out.trim().split('\n').pop()).toBe('3.1.0');
    const b = await run('npx', ['-p', 'semver@7.6.3', 'semver', '--help']);
    expect(b.code).toBe(0);
    expect(b.out).toContain('Usage');
  }, 120_000);

  it('npm create vite@latest scaffolds a project in the current directory', async (t) => {
    if (!online) return t.skip();
    const r = await run('npm', ['create', 'vite@latest', 'made', '--', '--template', 'vanilla-ts', '--no-interactive']);
    expect(r.code, r.out.slice(-1500)).toBe(0);
    const pkg = JSON.parse(await c.fs.readFile('made/package.json', 'utf-8'));
    expect(pkg.name).toBe('made');
    expect(pkg.devDependencies).toHaveProperty('vite');
    expect(await c.fs.readdir('made/src')).toContain('main.ts');
  }, 180_000);

  it('npm init <initializer> is npm create', async (t) => {
    if (!online) return t.skip();
    const r = await run('npm', ['init', 'vite@latest', 'made2', '--', '--template', 'vanilla', '--no-interactive']);
    expect(r.code, r.out.slice(-1500)).toBe(0);
    expect(await c.fs.readdir('made2')).toContain('index.html');
  }, 180_000);

  it('npm run passes arguments to the script, as npm does', async () => {
    await c.fs.mkdir('runargs', { recursive: true });
    await c.mount({
      'package.json': { file: { contents: JSON.stringify({ name: 'r', version: '1.0.0', scripts: { show: 'node args.js', start: 'node args.js' } }) } },
      'args.js': { file: { contents: 'console.log("ARGV" + JSON.stringify(process.argv.slice(2)))' } },
    }, { mountPoint: 'runargs' });
    const argv = async (args: string[]) => {
      const r = await run('npm', args, 'runargs');
      return JSON.parse(r.out.split('ARGV').pop()!.trim().split('\n')[0]);
    };
    // What npm 10 prints for each (checked with real npm, 2026-12-20).
    expect(await argv(['run', 'show', '--', '--port', '5175', 'a b', "it's"])).toEqual(['--port', '5175', 'a b', "it's"]);
    expect(await argv(['run', 'show', 'x', 'y'])).toEqual(['x', 'y']);
    expect(await argv(['run', '--silent', 'show', '--', 'z'])).toEqual(['z']);
    expect(await argv(['start', '--', '--flag', 'v'])).toEqual(['--flag', 'v']);
    expect(await argv(['run', 'show', '--port', '1'])).toEqual(['1']);
  }, 60_000);

  it('execSync answers npm config get registry, which Next asks before downloading swc', async () => {
    await c.mount({ 'q.js': { file: { contents: 'const cp = require("child_process"); console.log("Q" + JSON.stringify([cp.execSync("npm config get registry --no-workspaces").toString().trim(), cp.execSync("npm -v", { encoding: "utf8" }).trim()]))' } } });
    const r = await run('node', ['q.js']);
    expect(JSON.parse(r.out.split('Q').pop()!.trim())).toEqual(['https://registry.npmjs.org/', '10.9.0']);
    const s = await run('npm', ['config', 'get', 'registry']);
    expect([s.code, s.out.trim()]).toEqual([0, 'https://registry.npmjs.org/']);
  }, 60_000);

  it('npx --no fails for a package that is not installed', async () => {
    const r = await run('npx', ['--no', 'surely-not-installed-pkg-x']);
    expect(r.code).toBe(1);
    expect(r.out).toContain('npx canceled');
  }, 60_000);
});

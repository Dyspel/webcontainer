#!/usr/bin/env node
/**
 * Install a packed @dyspel/webcontainer tarball into an empty project and
 * use it the way a consumer does.
 *
 *   cd packages/webcontainer && npm pack
 *   node ../../scripts/smoke-tarball.mjs dyspel-webcontainer-<version>.tgz
 *
 * Everything in the repo consumes the package through a directory link,
 * where the dev install hides anything the manifest forgets to declare.
 * This is the one check that sees the package as it is published:
 *
 *   1. the tarball's contents (docs present, no maps, no tests);
 *   2. a clean `npm install` of nothing but the tarball;
 *   3. every Node-loadable entry point imports;
 *   4. `bootNode()` boots the real kernel and runs a guest script;
 *   5. every README sample marked for it runs with plain `node`;
 *   6. the host's own globals survive a guest;
 *   7. every file in examples/ runs with plain `node`;
 *   8. the `webcontainer` command: help, the examples list, a piped script.
 *
 * Exit code 0 only if all of them hold. The browser side (bundlers, the
 * service worker, the sandboxed boot) is not covered here.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';

const arg = process.argv[2];
if (!arg || !existsSync(arg)) {
  console.error('usage: node scripts/smoke-tarball.mjs <tarball.tgz>');
  process.exit(2);
}
const tarball = resolve(arg);
const failures = [];
const check = (ok, what, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ` — ${detail}` : ''}`);
  if (!ok) failures.push(what);
};

// ── 1. tarball contents ────────────────────────────────────────────────
const files = execFileSync('tar', ['-tzf', tarball], { encoding: 'utf8', maxBuffer: 64 << 20 })
  .split('\n').filter(Boolean).map((f) => f.replace(/^package\//, ''));
const has = (f) => files.includes(f);
check(has('README.md'), 'tarball has README.md');
check(has('LICENSE'), 'tarball has LICENSE');
check(has('wasm/webcontainer_kernel_bg.wasm') && has('wasm/webcontainer_kernel.js'), 'tarball has the kernel and its glue');
check(has('dist/src/index.js') && has('dist/src/index.d.ts'), 'tarball has the main entry and its types');
check(has('dist/sw/service-worker.js'), 'tarball has the service worker');
const maps = files.filter((f) => f.endsWith('.map'));
check(maps.length === 0, 'tarball has no source maps', maps.length ? `${maps.length} found` : '');
const shippedExamples = files.filter((f) => /^examples\/\d\d-.*\.mjs$/.test(f)).sort();
check(shippedExamples.length >= 8, 'tarball has the runnable examples', `${shippedExamples.length} found`);
check(has('bin/webcontainer.mjs'), 'tarball has the webcontainer command');
const shippedDocs = ['docs/API.md', 'docs/CAPABILITY-MATRIX.md', 'docs/isolation.md', 'docs/MIGRATION.md', 'docs/NODE.md'];
check(shippedDocs.every(has), 'tarball has the docs', shippedDocs.filter((f) => !has(f)).join(', '));
const tests = files.filter((f) => /(^|\/)__tests__\/|\.(spec|test)\.[cm]?[jt]s$/.test(f));
check(tests.length === 0, 'tarball has no test files', tests.slice(0, 3).join(', '));

// ── 2. clean install ───────────────────────────────────────────────────
const project = mkdtempSync(join(tmpdir(), 'wc-tarball-smoke-'));
// A node_modules directory in any ancestor would satisfy imports the
// package fails to declare, which is the very thing under test.
for (let dir = dirname(project); ; dir = dirname(dir)) {
  if (existsSync(join(dir, 'node_modules'))) {
    console.error(`FAIL ${join(dir, 'node_modules')} exists above the temp project and would hide undeclared dependencies; set TMPDIR to a clean location`);
    process.exit(1);
  }
  if (dir === dirname(dir)) break;
}
writeFileSync(join(project, 'package.json'), JSON.stringify({ name: 'tarball-smoke', private: true, type: 'module' }));
const install = spawnSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', tarball], {
  cwd: project, encoding: 'utf8',
});
check(install.status === 0, 'npm install <tarball> into an empty project', install.status === 0 ? '' : install.stderr.slice(-400));

// ── 3 + 4. use it from Node ────────────────────────────────────────────
// The result goes to a file so that stdout carries nothing but what a check
// below asks for.
writeFileSync(join(project, 'consumer.mjs'), `
import { writeFileSync } from 'node:fs';
const out = { imports: {}, boot: null };
for (const entry of ['@dyspel/webcontainer', '@dyspel/webcontainer/node', '@dyspel/webcontainer/utils',
                     '@dyspel/webcontainer/connect', '@dyspel/webcontainer/persistence',
                     '@dyspel/webcontainer/remote-client']) {
  try { const m = await import(entry); out.imports[entry] = Object.keys(m).length; }
  catch (e) { out.imports[entry] = 'ERROR ' + (e.code || '') + ' ' + String(e.message).split('\\n')[0]; }
}
try {
  const { bootNode } = await import('@dyspel/webcontainer/node');
  const container = await bootNode();
  await container.mount({
    'index.js': { file: { contents: "const os = require('os'); console.log('guest', 6 * 7, typeof os.platform(), process.versions.webcontainer ? 'wc' : 'no-wc');" } },
  });
  const proc = await container.spawn('node', ['index.js']);
  let text = '';
  proc.output.pipeTo(new WritableStream({ write(chunk) { text += chunk; } })).catch(() => {});
  const code = await proc.exit;
  await new Promise((r) => setTimeout(r, 50));
  out.boot = { code, text: text.trim() };
} catch (e) {
  out.boot = { error: String(e && e.stack || e).split('\\n').slice(0, 4).join(' | ') };
}
writeFileSync('result.json', JSON.stringify(out));
process.exit(0);
`);
const run = spawnSync(process.execPath, ['consumer.mjs'], { cwd: project, encoding: 'utf8', timeout: 120_000 });
const resultFile = join(project, 'result.json');
if (!existsSync(resultFile)) {
  check(false, 'consumer script ran', `status=${run.status} ${String(run.stderr || run.stdout).slice(-600)}`);
} else {
  const { imports, boot } = JSON.parse(readFileSync(resultFile, 'utf8'));
  for (const [entry, result] of Object.entries(imports)) {
    check(typeof result === 'number' && result > 0, `import ${entry}`, typeof result === 'number' ? `${result} exports` : result);
  }
  check(!!boot && boot.code === 0 && boot.text === 'guest 42 string wc',
    'bootNode() runs a guest script on the real kernel',
    boot?.error ?? `exit=${boot?.code} output=${JSON.stringify(boot?.text)}`);
}

// ── 5. the README's Node samples, as a user would run them ─────────────
// Every code block preceded by `<!-- smoke: node expect "<text>" -->` in the
// package README is written to its own index.js (the package is "type":
// "module") and run with plain `node`. It must finish by itself, print the
// expected line on stdout and write nothing to stderr: no warnings, no
// internal log lines.
const readme = readFileSync(join(project, 'node_modules/@dyspel/webcontainer/README.md'), 'utf8');
const samples = [...readme.matchAll(/<!-- smoke: node expect "([^"]+)" -->\s*```(?:js|ts|javascript)\n([\s\S]*?)```/g)];
check(samples.length > 0, 'the README has Node samples marked for this smoke');
samples.forEach(([, expected, code], i) => {
  const file = `sample-${i + 1}.js`;
  writeFileSync(join(project, file), code);
  const r = spawnSync(process.execPath, [file], { cwd: project, encoding: 'utf8', timeout: 90_000 });
  const lines = r.stdout.split(/\r?\n/).map((l) => l.trim());
  const first = code.split('\n').find((l) => l.trim() && !l.startsWith('import')) ?? '';
  check(r.status === 0 && r.signal === null && lines.includes(expected) && r.stderr === '',
    `README sample ${i + 1} runs with plain node (${first.trim().slice(0, 50)})`,
    r.status === 0 && r.signal === null && lines.includes(expected) && r.stderr === '' ? '' :
      `status=${r.status} signal=${r.signal} expected ${JSON.stringify(expected)}; stdout=${JSON.stringify(r.stdout.slice(-300))} stderr=${JSON.stringify(r.stderr.slice(-300))}`);
});

// ── 6. the host's globals are its own after a guest has run ─────────────
writeFileSync(join(project, 'host-globals.js'), `
import { WebContainer } from '@dyspel/webcontainer';
const pid = process.pid;
const log = console.log;
const container = await WebContainer.boot();
const proc = await container.spawn('node', ['-e', 'console.log(process.pid)']);
proc.output.pipeTo(new WritableStream({ write() {} }));
await proc.exit;
console.log(JSON.stringify({
  pid: process.pid === pid,
  log: console.log === log || String(console.log).includes('native code'),
  buffer: Buffer.from('x') instanceof Uint8Array && Buffer.isBuffer(Buffer.from('x')),
}));
`);
{
  const r = spawnSync(process.execPath, ['host-globals.js'], { cwd: project, encoding: 'utf8', timeout: 90_000 });
  let seen = null;
  try { seen = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { /* reported below */ }
  check(r.status === 0 && seen?.pid === true && seen?.log === true && seen?.buffer === true,
    "after a guest has run, the host's console, process and Buffer are its own",
    `status=${r.status} saw=${JSON.stringify(seen)} stdout=${JSON.stringify(r.stdout.slice(-200))} stderr=${JSON.stringify(r.stderr.slice(-200))}`);
}

// ── 7. the shipped examples, run where a user finds them ────────────────
// Each must finish by itself with exit code 0 and nothing on stderr.
for (const file of shippedExamples) {
  const r = spawnSync(process.execPath, [join('node_modules/@dyspel/webcontainer', file)], { cwd: project, encoding: 'utf8', timeout: 120_000 });
  check(r.status === 0 && r.stderr === '' && r.stdout.trim() !== '', `node node_modules/@dyspel/webcontainer/${file}`,
    r.status === 0 && r.stderr === '' ? r.stdout.trim().split('\n').pop().slice(0, 60) : `status=${r.status} signal=${r.signal} stderr=${JSON.stringify(r.stderr.slice(-300))} stdout=${JSON.stringify(r.stdout.slice(-200))}`);
}

// ── 8. the webcontainer command, through the bin link npm made ──────────
{
  const bin = join(project, 'node_modules/.bin/webcontainer');
  const version = JSON.parse(readFileSync(join(project, 'node_modules/@dyspel/webcontainer/package.json'), 'utf8')).version;
  const v = spawnSync(bin, ['--version'], { cwd: project, encoding: 'utf8', timeout: 30_000 });
  check(v.status === 0 && v.stdout.trim() === version, 'webcontainer --version', JSON.stringify(v.stdout.trim() || v.stderr.slice(-200)));
  const list = spawnSync(bin, ['examples'], { cwd: project, encoding: 'utf8', timeout: 30_000 });
  const listed = (list.stdout.match(/^\s+\d+\s+\S+/gm) ?? []).length;
  check(list.status === 0 && listed === shippedExamples.length, 'webcontainer examples lists every example', `${listed} listed`);
  const ex = spawnSync(bin, ['example', '1'], { cwd: project, encoding: 'utf8', timeout: 120_000 });
  check(ex.status === 0 && ex.stdout.includes('Hello from WebContainer!'), 'webcontainer example 1', JSON.stringify(ex.stdout.slice(-120) || ex.stderr.slice(-200)));
  const script = 'X=5\necho x=$X\ncd /tmp && pwd\nnode -e "console.log(6*7)" | cat\nexit 3\necho never\n';
  const sh = spawnSync(bin, [], { cwd: project, input: script, encoding: 'utf8', timeout: 120_000 });
  check(sh.status === 3 && sh.stdout === 'x=5\n/tmp\n42\n' && sh.stderr === '', 'a script piped into webcontainer runs in the container',
    `status=${sh.status} stdout=${JSON.stringify(sh.stdout)} stderr=${JSON.stringify(sh.stderr.slice(-200))}`);
}

rmSync(project, { recursive: true, force: true });
if (failures.length) {
  console.error(`\n${failures.length} check(s) failed`);
  process.exit(1);
}
console.log('\ntarball smoke passed');

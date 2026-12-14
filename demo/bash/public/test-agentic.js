#!/usr/bin/env node
/**
 * End-to-end agentic feature test inside WebContainer.
 *
 * Exercises the file, search, shell and process operations a coding agent
 * performs, through the same code paths as real agentic workflows.
 *
 * Run: node test-agentic.mjs
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { execSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';

const results = [];
const CWD = process.cwd();

async function runTest(name, fn) {
  const start = Date.now();
  try {
    await fn();
    const ms = Date.now() - start;
    console.log(`\x1b[32m✓\x1b[0m ${name} \x1b[90m(${ms}ms)\x1b[0m`);
    results.push({ name, pass: true });
  } catch (err) {
    const ms = Date.now() - start;
    console.log(`\x1b[31m✗\x1b[0m ${name}: ${err.message} \x1b[90m(${ms}ms)\x1b[0m`);
    results.push({ name, pass: false, error: err.message });
  }
}

function assert(cond, msg) { if (!cond) throw new Error(msg || 'assertion failed'); }
function assertEqual(a, b, msg) { if (a !== b) throw new Error(msg || `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`); }

// ──────────────────────────────────────────────────────────────
//  1. WRITE TOOL — Create files
// ──────────────────────────────────────────────────────────────

await runTest('Write: create new file', async () => {
  fs.writeFileSync(path.join(CWD, 'hello.txt'), 'Hello, World!\n');
  assert(fs.existsSync(path.join(CWD, 'hello.txt')));
  assertEqual(fs.readFileSync(path.join(CWD, 'hello.txt'), 'utf-8'), 'Hello, World!\n');
});

await runTest('Write: create nested file', async () => {
  fs.mkdirSync(path.join(CWD, 'src'), { recursive: true });
  fs.writeFileSync(path.join(CWD, 'src/app.js'), 'console.log("app");\n');
  assert(fs.existsSync(path.join(CWD, 'src/app.js')));
});

await runTest('Write: create JSON file', async () => {
  const pkg = { name: 'test-project', version: '1.0.0', private: true };
  fs.writeFileSync(path.join(CWD, 'package.json'), JSON.stringify(pkg, null, 2));
  const read = JSON.parse(fs.readFileSync(path.join(CWD, 'package.json'), 'utf-8'));
  assertEqual(read.name, 'test-project');
});

// ──────────────────────────────────────────────────────────────
//  2. READ TOOL — Read files
// ──────────────────────────────────────────────────────────────

await runTest('Read: read text file', async () => {
  const content = fs.readFileSync(path.join(CWD, 'hello.txt'), 'utf-8');
  assert(content.includes('Hello'));
});

await runTest('Read: read with offset (async)', async () => {
  const content = await fsp.readFile(path.join(CWD, 'hello.txt'), 'utf-8');
  assertEqual(content.trim(), 'Hello, World!');
});

// ──────────────────────────────────────────────────────────────
//  3. EDIT TOOL — Read-modify-write
// ──────────────────────────────────────────────────────────────

await runTest('Edit: modify existing file', async () => {
  let content = fs.readFileSync(path.join(CWD, 'src/app.js'), 'utf-8');
  content = content.replace('console.log("app")', 'console.log("edited app")');
  fs.writeFileSync(path.join(CWD, 'src/app.js'), content);
  const result = fs.readFileSync(path.join(CWD, 'src/app.js'), 'utf-8');
  assert(result.includes('edited app'));
});

// ──────────────────────────────────────────────────────────────
//  4. GLOB TOOL — File pattern matching
// ──────────────────────────────────────────────────────────────

await runTest('Glob: find JS files', async () => {
  fs.writeFileSync(path.join(CWD, 'src/utils.js'), 'e' + 'xport const x = 1;\n');
  fs.writeFileSync(path.join(CWD, 'src/styles.css'), 'body { color: red; }\n');
  const entries = fs.readdirSync(path.join(CWD, 'src'));
  const jsFiles = entries.filter(f => f.endsWith('.js'));
  assertEqual(jsFiles.length, 2, `expected 2 JS files, got ${jsFiles.length}: ${jsFiles}`);
});

await runTest('Glob: recursive readdir', async () => {
  const allFiles = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir)) {
      const full = path.join(dir, entry);
      try {
        const st = fs.statSync(full);
        if (st.isDirectory()) walk(full);
        else allFiles.push(path.relative(CWD, full));
      } catch {}
    }
  }
  walk(CWD);
  assert(allFiles.length >= 4, `expected >=4 files, got ${allFiles.length}`);
  assert(allFiles.some(f => f.includes('src/')), 'should find files in src/');
});

// ──────────────────────────────────────────────────────────────
//  5. GREP TOOL — Content search
// ──────────────────────────────────────────────────────────────

await runTest('Grep: search file content', async () => {
  const content = fs.readFileSync(path.join(CWD, 'src/app.js'), 'utf-8');
  const matches = content.split('\n').filter(l => /edited/.test(l));
  assert(matches.length > 0, 'should find "edited" in app.js');
});

await runTest('Grep: search across files', async () => {
  const files = fs.readdirSync(path.join(CWD, 'src'));
  let found = false;
  for (const f of files) {
    const content = fs.readFileSync(path.join(CWD, 'src', f), 'utf-8');
    if (content.includes('e' + 'xport')) { found = true; break; }
  }
  assert(found, 'should find export keyword in at least one src file');
});

// ──────────────────────────────────────────────────────────────
//  6. BASH TOOL — Shell command execution
// ──────────────────────────────────────────────────────────────

await runTest('Bash: echo command', async () => {
  const out = execSync('echo hello world').toString().trim();
  assertEqual(out, 'hello world');
});

await runTest('Bash: ls command', async () => {
  const out = execSync('ls').toString().trim();
  assert(out.includes('hello.txt'), `ls should list hello.txt, got: ${out}`);
  assert(out.includes('src'), `ls should list src/, got: ${out}`);
});

await runTest('Bash: pwd command', async () => {
  const out = execSync('pwd').toString().trim();
  assert(out.length > 0, 'pwd should return a path');
});

await runTest('Bash: cat file', async () => {
  const out = execSync('cat hello.txt').toString().trim();
  assertEqual(out, 'Hello, World!');
});

await runTest('Bash: spawn with stdout', () => {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('spawn timeout')), 5000);
    const child = spawn('echo', ['spawn works']);
    let out = '';
    child.stdout.on('data', d => { out += d; });
    child.on('close', code => {
      clearTimeout(timeout);
      if (code !== 0) reject(new Error(`exit ${code}`));
      else if (out.trim() !== 'spawn works') reject(new Error(`got: ${out.trim()}`));
      else resolve();
    });
  });
});

await runTest('Bash: node -e execution', async () => {
  const out = execSync('node -e "console.log(1+2)"').toString().trim();
  assertEqual(out, '3');
});

// ──────────────────────────────────────────────────────────────
//  7. GIT — Version control
// ──────────────────────────────────────────────────────────────

await runTest('Git: init', async () => {
  // Already initialized at boot, verify .git exists
  assert(fs.existsSync(path.join(CWD, '.git')), '.git directory should exist');
});

await runTest('Git: status shows untracked', async () => {
  const child = spawn('git', ['status']);
  const out = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('timeout')), 5000);
    let data = '';
    child.stdout.on('data', d => { data += d; });
    child.on('close', () => { clearTimeout(timeout); resolve(data); });
  });
  assert(out.includes('??'), `status should show untracked files: ${out}`);
});

await runTest('Git: add and commit', async () => {
  const addChild = spawn('git', ['add', '.']);
  await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('add timeout')), 5000);
    addChild.on('close', code => { clearTimeout(t); code === 0 ? resolve() : reject(new Error(`add exit ${code}`)); });
  });

  const commitChild = spawn('git', ['commit', '-m', 'initial commit']);
  const commitOut = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('commit timeout')), 5000);
    let data = '';
    commitChild.stdout.on('data', d => { data += d; });
    commitChild.on('close', code => { clearTimeout(t); code === 0 ? resolve(data) : reject(new Error(`commit exit ${code}: ${data}`)); });
  });
  assert(commitOut.includes('initial commit') || commitOut.includes('main'), `commit should succeed: ${commitOut}`);
});

await runTest('Git: log shows commit', async () => {
  const child = spawn('git', ['log', '--oneline']);
  const out = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), 5000);
    let data = '';
    child.stdout.on('data', d => { data += d; });
    child.on('close', () => { clearTimeout(t); resolve(data); });
  });
  assert(out.includes('initial commit'), `log should show commit: ${out}`);
});

await runTest('Git: status clean after commit', async () => {
  const child = spawn('git', ['status']);
  const out = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), 5000);
    let data = '';
    child.stdout.on('data', d => { data += d; });
    child.on('close', () => { clearTimeout(t); resolve(data); });
  });
  // The files we added should not show as modified (M)
  const modified = out.split('\n').filter(l => l.startsWith(' M') || l.startsWith('M '));
  assertEqual(modified.length, 0, `committed files should not be modified: ${modified}`);
});

await runTest('Git: detect modified file', async () => {
  fs.writeFileSync(path.join(CWD, 'hello.txt'), 'Modified content\n');
  const child = spawn('git', ['status']);
  const out = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), 5000);
    let data = '';
    child.stdout.on('data', d => { data += d; });
    child.on('close', () => { clearTimeout(t); resolve(data); });
  });
  assert(out.includes('M') || out.includes('hello.txt'), `should detect modification: ${out}`);
});

await runTest('Git: rev-parse HEAD', async () => {
  const child = spawn('git', ['rev-parse', 'HEAD']);
  const out = await new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), 5000);
    let data = '';
    child.stdout.on('data', d => { data += d; });
    child.on('close', () => { clearTimeout(t); resolve(data.trim()); });
  });
  assert(out.length >= 7, `HEAD should be a hash: ${out}`);
});

// ──────────────────────────────────────────────────────────────
//  8. FS/PROMISES — Async file operations
// ──────────────────────────────────────────────────────────────

await runTest('fs/promises: mkdir + writeFile + readFile', async () => {
  await fsp.mkdir(path.join(CWD, 'data'), { recursive: true });
  await fsp.writeFile(path.join(CWD, 'data/config.json'), '{"key":"value"}');
  const content = await fsp.readFile(path.join(CWD, 'data/config.json'), 'utf-8');
  assertEqual(JSON.parse(content).key, 'value');
});

await runTest('fs/promises: rename', async () => {
  await fsp.rename(path.join(CWD, 'data/config.json'), path.join(CWD, 'data/settings.json'));
  assert(!fs.existsSync(path.join(CWD, 'data/config.json')));
  assert(fs.existsSync(path.join(CWD, 'data/settings.json')));
});

await runTest('fs/promises: unlink', async () => {
  await fsp.writeFile(path.join(CWD, 'data/tmp.txt'), 'temp');
  await fsp.unlink(path.join(CWD, 'data/tmp.txt'));
  assert(!fs.existsSync(path.join(CWD, 'data/tmp.txt')));
});

await runTest('fs/promises: stat', async () => {
  const st = await fsp.stat(path.join(CWD, 'data'));
  assert(st.isDirectory(), 'data should be a directory');
});

// ──────────────────────────────────────────────────────────────
//  9. PROCESS — Environment
// ──────────────────────────────────────────────────────────────

await runTest('Process: cwd, platform, arch', async () => {
  assert(process.cwd().length > 0, 'cwd should be set');
  assertEqual(process.platform, 'linux');
  assert(process.arch === 'x64' || process.arch === 'wasm32');
});

await runTest('Process: env access', async () => {
  process.env.TEST_VAR = 'hello';
  assertEqual(process.env.TEST_VAR, 'hello');
});

// ──────────────────────────────────────────────────────────────
//  10. CRYPTO — Hashing
// ──────────────────────────────────────────────────────────────

await runTest('Crypto: sha256 hash', async () => {
  const hash = crypto.createHash('sha256').update('test').digest('hex');
  assertEqual(hash, '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08');
});

// ──────────────────────────────────────────────────────────────
//  11. PATH — Path operations
// ──────────────────────────────────────────────────────────────

await runTest('Path: join, dirname, basename, resolve', async () => {
  assertEqual(path.join('/home', 'user', 'file.txt'), '/home/user/file.txt');
  assertEqual(path.dirname('/home/user/file.txt'), '/home/user');
  assertEqual(path.basename('/home/user/file.txt'), 'file.txt');
  assert(path.resolve('foo').startsWith('/'), 'resolve should return absolute path');
  assertEqual(path.sep, '/');
});

// ──────────────────────────────────────────────────────────────
//  12. MULTI-FILE WORKFLOW — Agentic code generation
// ──────────────────────────────────────────────────────────────

await runTest('Workflow: scaffold project structure', async () => {
  // Simulate what an agent does when building a project
  const files = {
    'lib/index.js': 'e' + 'xport { add, subtract } from "./math.js";\n',
    'lib/math.js': 'e' + 'xport function add(a, b) { return a + b; }\ne' + 'xport function subtract(a, b) { return a - b; }\n',
    'lib/math.test.js': `import { add, subtract } from './math.js';
console.log('add(2,3):', add(2,3));
console.log('subtract(5,2):', subtract(5,2));
console.log('PASS');
`,
  };
  for (const [filepath, content] of Object.entries(files)) {
    const dir = path.dirname(path.join(CWD, filepath));
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(CWD, filepath), content);
  }
  // Verify all files exist
  for (const filepath of Object.keys(files)) {
    assert(fs.existsSync(path.join(CWD, filepath)), `${filepath} should exist`);
  }
});

await runTest('Workflow: execute generated code', async () => {
  const out = execSync('node lib/math.test.js').toString();
  assert(out.includes('add(2,3): 5'), `should compute add: ${out}`);
  assert(out.includes('subtract(5,2): 3'), `should compute subtract: ${out}`);
  assert(out.includes('PASS'));
});

await runTest('Workflow: git commit the scaffold', async () => {
  const addChild = spawn('git', ['add', '.']);
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('timeout')), 5000);
    addChild.on('close', c => { clearTimeout(t); c === 0 ? res() : rej(new Error(`exit ${c}`)); });
  });
  const commitChild = spawn('git', ['commit', '-m', 'add math library']);
  const out = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('timeout')), 5000);
    let d = '';
    commitChild.stdout.on('data', c => { d += c; });
    commitChild.on('close', c => { clearTimeout(t); c === 0 ? res(d) : rej(new Error(`exit ${c}: ${d}`)); });
  });
  assert(out.includes('math library'), `commit message: ${out}`);
});

await runTest('Workflow: git log shows both commits', async () => {
  const child = spawn('git', ['log', '--oneline']);
  const out = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('timeout')), 5000);
    let d = '';
    child.stdout.on('data', c => { d += c; });
    child.on('close', () => { clearTimeout(t); res(d); });
  });
  const lines = out.trim().split('\n').filter(Boolean);
  assert(lines.length >= 2, `should have 2+ commits: ${out}`);
});

// ──────────────────────────────────────────────────────────────
//  SUMMARY
// ──────────────────────────────────────────────────────────────

console.log('\n' + '─'.repeat(50));
const passed = results.filter(r => r.pass).length;
const total = results.length;
const color = passed === total ? '\x1b[32m' : '\x1b[31m';
console.log(`${color}${passed}/${total} tests passed\x1b[0m`);
if (passed < total) {
  console.log('\nFailed:');
  for (const r of results.filter(r => !r.pass)) {
    console.log(`  \x1b[31m✗\x1b[0m ${r.name}: ${r.error}`);
  }
}
// Don't call process.exit() — in WebContainer's blob URL ESM loader,
// it throws ProcessExitError which surfaces as an import failure.
// Just let the module complete naturally.

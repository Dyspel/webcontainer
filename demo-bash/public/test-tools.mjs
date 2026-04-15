import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execSync, exec, spawn } from 'node:child_process';
import process from 'node:process';
import vm from 'node:vm';
import { EventEmitter, once, on } from 'node:events';
import crypto from 'node:crypto';
const results = [];

async function runTest(name, fn) {
  const start = Date.now();
  try {
    await fn();
    const ms = Date.now() - start;
    console.log(`\u2713 ${name} (${ms}ms)`);
    results.push({ name, pass: true });
  } catch (err) {
    const ms = Date.now() - start;
    console.log(`\u2717 ${name}: ${err.message}`);
    results.push({ name, pass: false, error: err.message });
  }
}
function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'assertion failed');
}
function assertEqual(a, b, msg) {
  if (a !== b) throw new Error(msg || `expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`);
}

// --- Tests ---
async function testExecSync() {
  const out = execSync('echo hello').toString().trim();
  assertEqual(out, 'hello', `execSync echo: ${out}`);
}

async function testSpawnLs() {
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('spawn ls timed out')), 5000);
    const proc = spawn('ls', ['/home/project']);
    let stdout = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.on('error', (e) => { clearTimeout(timeout); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timeout);
      if (code !== 0) return reject(new Error(`ls exited with code ${code}`));
      assert(typeof stdout === 'string', 'stdout should be a string');
      resolve();
    });
  });
}

async function testReadFileSync() {
  const tmpPath = '/tmp/test-read-sync.txt';
  fs.writeFileSync(tmpPath, 'sync-read-content');
  const content = fs.readFileSync(tmpPath, 'utf8');
  assertEqual(content, 'sync-read-content');
  fs.unlinkSync(tmpPath);
}

async function testReadFileAsync() {
  const tmpPath = '/tmp/test-read-async.txt';
  await fsp.writeFile(tmpPath, 'async-read-content');
  const content = await fsp.readFile(tmpPath, 'utf8');
  assertEqual(content, 'async-read-content');
  await fsp.unlink(tmpPath);
}

async function testWriteFileSync() {
  const tmpPath = '/tmp/test-write-sync.txt';
  fs.writeFileSync(tmpPath, 'written-sync');
  const content = fs.readFileSync(tmpPath, 'utf8');
  assertEqual(content, 'written-sync');
  fs.unlinkSync(tmpPath);
}

async function testWriteFileAsync() {
  const tmpPath = '/tmp/test-write-async.txt';
  await fsp.writeFile(tmpPath, 'written-async');
  const content = await fsp.readFile(tmpPath, 'utf8');
  assertEqual(content, 'written-async');
  await fsp.unlink(tmpPath);
}

async function testEditFile() {
  const tmpPath = '/tmp/test-edit.txt';
  fs.writeFileSync(tmpPath, 'line1\nline2\nline3\n');
  let content = fs.readFileSync(tmpPath, 'utf8');
  content = content.replace('line2', 'EDITED');
  fs.writeFileSync(tmpPath, content);
  const result = fs.readFileSync(tmpPath, 'utf8');
  assert(result.includes('EDITED'), 'edited content missing');
  assert(!result.includes('line2'), 'old content still present');
  fs.unlinkSync(tmpPath);
}

async function testGlobReaddir() {
  const dir = '/tmp/test-glob-dir';
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'a.txt'), 'a');
  await fsp.writeFile(path.join(dir, 'b.js'), 'b');
  await fsp.writeFile(path.join(dir, 'c.txt'), 'c');
  const entries = await fsp.readdir(dir);
  const txtFiles = entries.filter((e) => e.endsWith('.txt'));
  assertEqual(txtFiles.length, 2, `expected 2 .txt files, got ${txtFiles.length}`);
  // cleanup
  for (const e of entries) await fsp.unlink(path.join(dir, e));
  await fsp.rmdir(dir);
}

async function testGrepContent() {
  const dir = '/tmp/test-grep-dir';
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'haystack.txt'), 'foo\nbar\nneedle here\nbaz\n');
  const content = await fsp.readFile(path.join(dir, 'haystack.txt'), 'utf8');
  const matches = content.split('\n').filter((line) => /needle/.test(line));
  assertEqual(matches.length, 1, `expected 1 match, got ${matches.length}`);
  assert(matches[0].includes('needle here'), 'match content wrong');
  await fsp.unlink(path.join(dir, 'haystack.txt'));
  await fsp.rmdir(dir);
}

async function testFsPromisesMkdirStat() {
  const dir = '/tmp/test-fsp-mkdir';
  await fsp.mkdir(dir, { recursive: true });
  const stat = await fsp.stat(dir);
  assert(stat.isDirectory(), 'should be a directory');
  await fsp.rmdir(dir);
}

async function testFsPromisesRename() {
  const a = '/tmp/test-rename-a.txt';
  const b = '/tmp/test-rename-b.txt';
  await fsp.writeFile(a, 'rename-me');
  await fsp.rename(a, b);
  const content = await fsp.readFile(b, 'utf8');
  assertEqual(content, 'rename-me');
  // original should not exist
  let threw = false;
  try { await fsp.stat(a); } catch { threw = true; }
  assert(threw, 'original file should not exist after rename');
  await fsp.unlink(b);
}

async function testFsPromisesRealpath() {
  const rp = await fsp.realpath('/tmp');
  assert(typeof rp === 'string' && rp.length > 0, 'realpath should return a string');
}

async function testPathOperations() {
  assertEqual(path.join('/a', 'b', 'c'), '/a/b/c');
  assertEqual(path.resolve('foo'), path.join(process.cwd(), 'foo'));
  assertEqual(path.dirname('/a/b/c'), '/a/b');
  assertEqual(path.basename('/a/b/c.txt'), 'c.txt');
  assertEqual(path.sep, '/');
  assertEqual(path.posix.sep, '/');
  assertEqual(path.win32.sep, '\\');
}

async function testUrlConversions() {
  const filePath = '/tmp/test-url.txt';
  const url = pathToFileURL(filePath);
  assert(url.href.startsWith('file:///'), `url should start with file:/// got ${url.href}`);
  const back = fileURLToPath(url);
  assertEqual(back, filePath);
}

async function testExecCallback() {
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('exec timed out')), 5000);
    exec('echo callback-test', (err, stdout, stderr) => {
      clearTimeout(timeout);
      if (err) return reject(err);
      assertEqual(stdout.trim(), 'callback-test');
      resolve();
    });
  });
}

async function testSpawnStdoutStreaming() {
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('spawn streaming timed out')), 5000);
    const proc = spawn('echo', ['stream-data']);
    let data = '';
    proc.stdout.on('data', (chunk) => { data += chunk.toString(); });
    proc.on('error', (e) => { clearTimeout(timeout); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timeout);
      assertEqual(code, 0, `exit code ${code}`);
      assert(data.trim().includes('stream-data'), `stdout: ${data}`);
      resolve();
    });
  });
}

async function testProcessGlobals() {
  assert(typeof process.cwd() === 'string', 'cwd should be string');
  assert(typeof process.env === 'object', 'env should be object');
  assert(Array.isArray(process.argv), 'argv should be array');
  assert(typeof process.platform === 'string', 'platform should be string');
  assert(typeof process.arch === 'string', 'arch should be string');
}

async function testVmRunInThisContext() {
  const result = vm.runInThisContext('2 + 3');
  assertEqual(result, 5);
}

async function testVmCreateAndRunInContext() {
  const ctx = vm.createContext({ x: 10 });
  const result = vm.runInContext('x * 2', ctx);
  assertEqual(result, 20);
}

async function testEventEmitter() {
  const ee = new EventEmitter();
  let received = null;
  ee.on('test', (val) => { received = val; });
  ee.emit('test', 42);
  assertEqual(received, 42);
}

async function testEventsOnce() {
  const ee = new EventEmitter();
  const promise = once(ee, 'ping');
  ee.emit('ping', 'pong');
  const [val] = await promise;
  assertEqual(val, 'pong');
}

async function testEventsOnAsyncIterator() {
  const ee = new EventEmitter();
  const iter = on(ee, 'data');
  ee.emit('data', 'first');
  ee.emit('data', 'second');
  // Read the two events we emitted
  const { value: v1 } = await iter.next();
  assertEqual(v1[0], 'first');
  const { value: v2 } = await iter.next();
  assertEqual(v2[0], 'second');
}

async function testNodeRepl() {
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('node REPL timed out')), 5000);
    const proc = spawn('node', ['--input-type=module', '-e', 'console.log(1+1)']);
    let stdout = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    proc.on('error', (e) => { clearTimeout(timeout); reject(e); });
    proc.on('close', (code) => {
      clearTimeout(timeout);
      assert(stdout.includes('2'), `expected 2 in output, got: ${stdout}`);
      resolve();
    });
  });
}

async function testCryptoHash() {
  const hash = crypto.createHash('sha256').update('test').digest('hex');
  assertEqual(hash, '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', `unexpected hash: ${hash}`);
}

// --- Runner ---
const tests = [
  ['execSync echo', testExecSync],
  ['spawn ls', testSpawnLs],
  ['readFileSync', testReadFileSync],
  ['readFile async', testReadFileAsync],
  ['writeFileSync', testWriteFileSync],
  ['writeFile async', testWriteFileAsync],
  ['edit file (read+modify+write)', testEditFile],
  ['glob via readdir', testGlobReaddir],
  ['grep content search', testGrepContent],
  ['fs/promises mkdir+stat', testFsPromisesMkdirStat],
  ['fs/promises rename', testFsPromisesRename],
  ['fs/promises realpath', testFsPromisesRealpath],
  ['path operations', testPathOperations],
  ['url conversions', testUrlConversions],
  ['exec callback', testExecCallback],
  ['spawn stdout streaming', testSpawnStdoutStreaming],
  ['process globals', testProcessGlobals],
  ['vm.runInThisContext', testVmRunInThisContext],
  ['vm.createContext + runInContext', testVmCreateAndRunInContext],
  ['EventEmitter', testEventEmitter],
  ['events.once', testEventsOnce],
  ['events.on async iterator', testEventsOnAsyncIterator],
  ['node REPL', testNodeRepl],
  ['crypto sha256', testCryptoHash],
];
(async () => {
  console.log(`\nRunning ${tests.length} WebContainer tool tests...\n`);
  for (const [name, fn] of tests) {
    await runTest(name, fn);
  }
  const passed = results.filter((r) => r.pass).length;
  console.log(`\n${passed}/${results.length} tests passed\n`);
  process.exit(passed === results.length ? 0 : 1);
})();

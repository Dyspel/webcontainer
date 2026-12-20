/**
 * container.exec(): a command's result as data — exit code or signal,
 * stdout and stderr apart, duration, the files it changed, the ports it
 * opened and the errors in its output. Same-realm container (the isolated
 * proxy forwards to this same code in the guest).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';
import type { ExecResult } from '../src/types.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('container.exec', () => {
  let c: WebContainer;
  beforeAll(async () => {
    await precompileKernel(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
    c = (await WebContainer.boot()) as WebContainer;
  }, 30_000);
  afterAll(() => c?.teardown());

  it('reports the exit code, stdout and stderr apart, and the duration', async () => {
    const r = await c.exec('node', ['-e', 'console.log("to out"); console.error("to err"); process.exitCode = 3']);
    expect(r).toMatchObject({ exitCode: 3, signal: null, timedOut: false, running: false });
    expect(r.stdout).toBe('to out\n');
    expect(r.stderr).toBe('to err\n');
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    expect(r.truncated).toEqual({ stdout: false, stderr: false });
    expect(JSON.parse(JSON.stringify(r))).toEqual(r);
  }, 30_000);

  it('runs a command line through the shell when no args are given', async () => {
    const r = await c.exec('echo one && echo two');
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('one\ntwo\n');
    const node = await c.exec('node -e "console.log(40 + 2)"');
    expect(node.stdout).toBe('42\n');
    const missing = await c.exec('definitely-not-a-command');
    expect(missing.exitCode).toBe(127);
  }, 30_000);

  it('reports the files created, modified and deleted, workdir-relative', async () => {
    await c.mount({
      'keep.txt': { file: { contents: 'keep' } },
      'edit.txt': { file: { contents: 'before' } },
      'same.txt': { file: { contents: 'same' } },
      'gone.txt': { file: { contents: 'gone' } },
      node_modules: { directory: { dep: { directory: { 'index.js': { file: { contents: '' } } } } } },
    });
    const script = [
      'const fs = require("fs");',
      'fs.mkdirSync("out/deep", { recursive: true });',
      'fs.writeFileSync("out/deep/new.js", "1");',
      'fs.writeFileSync("edit.txt", "after");',
      'fs.writeFileSync("same.txt", "same");',
      'fs.unlinkSync("gone.txt");',
      'fs.writeFileSync("node_modules/dep/extra.js", "x");',
      'try { fs.writeFileSync("/tmp/outside.txt", "x"); } catch {}',
    ].join('\n');
    const r = await c.exec('node', ['-e', script]);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.files).toEqual({ created: ['out/deep/new.js'], modified: ['edit.txt'], deleted: ['gone.txt'] });

    const withModules = await c.exec('node', ['-e', 'require("fs").writeFileSync("node_modules/dep/more.js", "y")'], { includeNodeModules: true });
    expect(withModules.files.created).toEqual(['node_modules/dep/more.js']);
  }, 30_000);

  it('sees files the shell writes itself', async () => {
    const r = await c.exec('echo hello > shell-made.txt');
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.files.created).toContain('shell-made.txt');
    expect(await c.fs.readFile('shell-made.txt', 'utf-8')).toBe('hello\n');
  }, 30_000);

  it('parses an uncaught error and points at the script', async () => {
    await c.fs.writeFile('boom.js', 'const a = 1;\nfunction go() {\n  throw new TypeError("boom here");\n}\ngo();\n');
    const r = await c.exec('node', ['boom.js']);
    expect(r.exitCode).toBe(1);
    expect(r.stderr).toContain('boom here');
    const e = r.errors.find((x) => x.message.includes('boom here'));
    // The line is the one the runtime's stack trace gives (see exec-errors).
    const frame = /at go \(wc:\/\/\/home\/project\/boom\.js:(\d+):(\d+)\)/.exec(r.stderr);
    expect(e, JSON.stringify(r.errors) + '\n' + r.stderr).toMatchObject({ message: 'TypeError: boom here', kind: 'node', file: 'boom.js' });
    if (frame) expect([e!.line, e!.column]).toEqual([+frame[1], +frame[2]]);
  }, 30_000);

  it('parses tool errors printed to stdout, relative to the cwd', async () => {
    await c.fs.mkdir('pkg', { recursive: true });
    const tscOut = "src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.";
    const r = await c.exec('node', ['-e', `console.log(${JSON.stringify(tscOut)}); process.exitCode = 2`], { cwd: 'pkg' });
    expect(r.exitCode).toBe(2);
    expect(r.errors).toEqual([
      { file: 'pkg/src/a.ts', line: 3, column: 7, message: "Type 'string' is not assignable to type 'number'.", kind: 'typescript', code: 'TS2322' },
    ]);
  }, 30_000);

  it('runs in cwd with env, and closes stdin after the input given', async () => {
    await c.fs.mkdir('sub', { recursive: true });
    const r = await c.exec('node', ['-e', 'console.log(process.cwd(), process.env.WHO)'], { cwd: 'sub', env: { WHO: 'me' } });
    expect(r.stdout).toBe(`${c.workdir}/sub me\n`);
    const echo = await c.exec('node', ['-e', 'let s = ""; process.stdin.on("data", (d) => s += d); process.stdin.on("end", () => console.log(s.toUpperCase()))'], { stdin: 'abc', timeout: 10_000 });
    expect(echo).toMatchObject({ exitCode: 0, timedOut: false, stdout: 'ABC\n' });
  }, 30_000);

  it('kills on timeout and says so', async () => {
    const r = await c.exec('node', ['-e', 'console.log("started"); setInterval(() => {}, 1000)'], { timeout: 500 });
    expect(r).toMatchObject({ exitCode: null, signal: 'SIGTERM', timedOut: true, running: false });
    expect(r.stdout).toBe('started\n');
  }, 30_000);

  it('kills when the AbortSignal aborts', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 300);
    const r = await c.exec('node', ['-e', 'setInterval(() => {}, 1000)'], { signal: ac.signal });
    expect(r).toMatchObject({ exitCode: null, signal: 'SIGTERM', timedOut: false });
  }, 30_000);

  it('keeps the end of the output within maxOutput', async () => {
    const r = await c.exec('node', ['-e', 'process.stdout.write("a".repeat(5000) + "END")'], { maxOutput: 100 });
    expect(r.stdout).toHaveLength(100);
    expect(r.stdout.endsWith('END')).toBe(true);
    expect(r.truncated).toEqual({ stdout: true, stderr: false });
  }, 30_000);

  it('removes colour codes unless asked to keep them', async () => {
    const code = 'console.log("\\x1b[31mred\\x1b[0m")';
    expect((await c.exec('node', ['-e', code])).stdout).toBe('red\n');
    expect((await c.exec('node', ['-e', code], { color: true })).stdout).toBe('\x1b[31mred\x1b[0m\n');
  }, 30_000);

  it('waitForPort returns when the server listens, leaving it running', async () => {
    const server = 'require("http").createServer((q, s) => s.end("ok")).listen(4317, () => console.log("listening"))';
    let readyUrl = '';
    const off = c.on('server-ready', (port, url) => { if (port === 4317) readyUrl = url; });
    const r = await c.exec('node', ['-e', server], { waitForPort: 4317, timeout: 20_000 });
    off();
    expect(r).toMatchObject({ running: true, exitCode: null, signal: null, timedOut: false });
    expect(r.ports).toEqual([{ port: 4317, url: readyUrl, open: true }]);
    expect(r.process).toBeDefined();
    expect(Object.keys(r)).not.toContain('process');
    expect(JSON.parse(JSON.stringify(r))).not.toHaveProperty('process');

    r.process!.kill();
    const final: ExecResult = await r.process!.result;
    expect(final).toMatchObject({ running: false, exitCode: null, signal: 'SIGTERM', timedOut: false });
    expect(final.stdout).toContain('listening');
    expect(final.ports.map((p) => p.port)).toEqual([4317]);
  }, 30_000);

  it('waitForPort sees a port a script file opens while it starts', async () => {
    await c.fs.writeFile('/listen-early.js', 'require("http").createServer((q, s) => s.end("ok")).listen(4318, () => console.log("up"));\n');
    for (const [cmd, args] of [['node', ['listen-early.js']], ['node listen-early.js', undefined]] as const) {
      const r = args ? await c.exec(cmd, [...args], { waitForPort: 4318, timeout: 10_000 }) : await c.exec(cmd, { waitForPort: true, timeout: 10_000 });
      expect(r).toMatchObject({ running: true, exitCode: null, timedOut: false });
      expect(r.ports.map((p) => p.port)).toEqual([4318]);
      r.process!.kill();
      await r.process!.result;
    }
  }, 30_000);

  it('waitForPort gives the ordinary result when the process exits first', async () => {
    const r = await c.exec('node', ['-e', 'console.log("no server")'], { waitForPort: true, timeout: 20_000 });
    expect(r).toMatchObject({ running: false, exitCode: 0, stdout: 'no server\n', ports: [] });
    expect(r.process).toBeUndefined();
  }, 30_000);

  it('leaves spawn as it was: stderr still in output', async () => {
    const p = await c.spawn('node', ['-e', 'console.log("o"); console.error("e")']);
    let out = '';
    const drained = p.output.pipeTo(new WritableStream({ write(s) { out += s; } }));
    await p.exit;
    await drained;
    expect(out).toContain('o');
    expect(out).toContain('e');
  }, 30_000);
});

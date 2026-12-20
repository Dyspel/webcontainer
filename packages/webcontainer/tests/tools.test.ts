/**
 * createContainerTools(): the tool definitions and the dispatcher, run
 * against a same-realm container (the isolated proxy has the same methods
 * and forwards them to this code in the guest).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebContainer } from '../src/webcontainer.js';
import { precompileKernel } from '../src/kernel-bridge.js';
import { createContainerTools, type ContainerToolset, type ToolContainer, type ToolResult } from '../src/tools/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const text = (r: ToolResult) => r.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('\n');
const data = (r: ToolResult) => r.structuredContent as Record<string, any>;
const errorOf = (r: ToolResult) => (r.structuredContent as { error: { code: string; message: string; hint?: string } }).error;

// A 1x1 PNG.
const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));

describe('createContainerTools', () => {
  let c: WebContainer;
  let t: ContainerToolset;
  beforeAll(async () => {
    await precompileKernel(readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm')));
    c = (await WebContainer.boot()) as WebContainer;
    await c.mount({
      'package.json': { file: { contents: '{ "name": "app", "version": "1.0.0" }\n' } },
      src: {
        directory: {
          'index.js': { file: { contents: 'const greet = (n) => `hello ${n}`;\nconsole.log(greet("world"));\n' } },
          'util.ts': { file: { contents: 'export function add(a: number, b: number) {\n  return a + b;\n}\n' } },
          'logo.png': { file: { contents: PNG } },
          'blob.bin': { file: { contents: new Uint8Array([0, 1, 2, 3, 0, 255]) } },
        },
      },
      node_modules: { directory: { dep: { directory: { 'index.js': { file: { contents: 'module.exports = "greet";\n' } } } } } },
      'big.txt': { file: { contents: Array.from({ length: 5000 }, (_, i) => `line ${i + 1}`).join('\n') + '\n' } },
    });
    t = createContainerTools(c);
  }, 30_000);
  afterAll(async () => {
    await t?.dispose();
    c?.teardown();
  });

  it('defines the tools with object schemas and model-facing descriptions', () => {
    const names = t.tools.map((d) => d.name);
    expect(names).toEqual([
      'exec', 'stop_process', 'read_file', 'write_file', 'apply_patch', 'list_files', 'search',
      'fetch_preview', 'preview_logs', 'preview_dom', 'screenshot_preview',
      'snapshot', 'restore', 'diff', 'list_snapshots', 'delete_snapshot', 'fork', 'discard_fork',
    ]);
    for (const d of t.tools) {
      expect(d.name).toMatch(/^[a-z_]{1,64}$/);
      expect(d.inputSchema.type).toBe('object');
      expect(d.inputSchema.additionalProperties).toBe(false);
      expect(d.description.length).toBeGreaterThan(60);
      expect(JSON.parse(JSON.stringify(d))).toEqual(d);
    }
    // Every tool but the process and fork bookkeeping can target a fork.
    expect(t.tools.find((d) => d.name === 'read_file')!.inputSchema.properties!.container).toBeDefined();
    expect(t.tools.find((d) => d.name === 'stop_process')!.inputSchema.properties!.container).toBeUndefined();
  });

  it('exec returns the exit code, the output apart and the files changed', async () => {
    const r = await t.call('exec', { command: 'node -e "require(\'fs\').writeFileSync(\'out.txt\', \'x\'); console.log(1); console.error(2); process.exit(3)"' });
    expect(r.isError).toBe(false);
    expect(data(r)).toMatchObject({ exitCode: 3, stdout: '1\n', stderr: '2\n', timedOut: false, running: false });
    expect(data(r).files.created).toEqual(['out.txt']);
    expect(text(r)).toMatch(/"exitCode": 3[\s\S]*--- stdout ---\n1\n[\s\S]*--- stderr ---\n2\n/);
  }, 30_000);

  it('exec runs a program with args and a cwd, and parses errors out of the output', async () => {
    const r = await t.call('exec', { command: 'node', args: ['-e', 'null.x'], cwd: 'src' });
    expect(data(r).exitCode).toBe(1);
    expect(data(r).errors[0].message).toMatch(/TypeError/);
    const pwd = await t.call('exec', { command: 'pwd', cwd: '/src' });
    expect(data(pwd).stdout.trim()).toBe(`${c.workdir}/src`);
  }, 30_000);

  it('exec reports a timeout', async () => {
    const r = await t.call('exec', { command: 'node -e "setInterval(() => {}, 1000)"', timeoutMs: 500 });
    expect(data(r)).toMatchObject({ timedOut: true, exitCode: null });
    expect(data(r).note).toMatch(/waitForPort/);
  }, 30_000);

  it('exec with waitForPort leaves a server running for fetch_preview, then stop_process stops it', async () => {
    await c.fs.writeFile('/server.js',
      'require("http").createServer((q, s) => { console.log("req", q.url); s.setHeader("content-type", "application/json"); s.end(JSON.stringify({ path: q.url })); }).listen(4321, () => console.log("listening"));\n');
    const start = await t.call('exec', { command: 'node server.js', waitForPort: 4321, timeoutMs: 20_000 });
    expect(start.isError).toBe(false);
    expect(data(start)).toMatchObject({ running: true, exitCode: null, process: 'proc-1' });
    expect(data(start).ports[0].port).toBe(4321);

    const page = await t.call('fetch_preview', { port: 4321, path: '/api/x?y=1' });
    expect(page.isError).toBe(false);
    expect(data(page)).toMatchObject({ status: 200, body: '{"path":"/api/x?y=1"}' });
    expect(text(page)).toMatch(/--- body ---\n\{"path":"\/api\/x\?y=1"\}/);

    const stopped = await t.call('stop_process', { process: 'proc-1' });
    expect(stopped.isError).toBe(false);
    expect(data(stopped)).toMatchObject({ running: false, stopped: true, signal: 'SIGTERM' });
    expect(data(stopped).stdout).toMatch(/listening\nreq \/api\/x\?y=1/);

    const again = await t.call('stop_process', { process: 'proc-1' });
    expect(errorOf(again).code).toBe('ENOENT');
    const none = await t.call('fetch_preview', { port: 4999 });
    expect(none.isError).toBe(true);
    expect(errorOf(none)).toMatchObject({ code: 'ERR_PREVIEW_NO_SERVER' });
    expect(errorOf(none).hint).toMatch(/waitForPort/);
  }, 60_000);

  it('read_file returns lines, ranges and a pointer to the rest', async () => {
    const r = await t.call('read_file', { path: 'src/util.ts' });
    expect(text(r)).toBe('[src/util.ts: lines 1-3 of 3]\nexport function add(a: number, b: number) {\n  return a + b;\n}');
    expect(data(r)).toMatchObject({ path: 'src/util.ts', totalLines: 3, startLine: 1, endLine: 3 });

    const abs = await t.call('read_file', { path: `${c.workdir}/src/util.ts`, startLine: 2, lineCount: 1, lineNumbers: true });
    expect(data(abs).content).toBe('2\t  return a + b;');

    const big = await t.call('read_file', { path: '/big.txt' });
    expect(data(big)).toMatchObject({ totalLines: 5000, endLine: 2000, nextStartLine: 2001 });
    expect(text(big).split('\n')[0]).toMatch(/more: read_file with startLine 2001/);

    const past = await t.call('read_file', { path: 'big.txt', startLine: 9999 });
    expect(errorOf(past).message).toMatch(/5000 lines/);
  }, 30_000);

  it('read_file returns images as images and describes other binary files', async () => {
    const img = await t.call('read_file', { path: 'src/logo.png' });
    expect(img.content[1]).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect((img.content[1] as { data: string }).data).toBe(btoa(String.fromCharCode(...PNG)));
    const bin = await t.call('read_file', { path: 'src/blob.bin' });
    expect(data(bin)).toMatchObject({ binary: true, bytes: 6 });
  }, 30_000);

  it('read_file explains a missing file, a directory and a path outside the project', async () => {
    const missing = await t.call('read_file', { path: 'nope.txt' });
    expect(missing.isError).toBe(true);
    expect(errorOf(missing).code).toBe('ENOENT');
    expect(errorOf(missing).hint).toMatch(/list_files/);
    const dir = await t.call('read_file', { path: 'src' });
    expect(dir.isError).toBe(true);
    const outside = await t.call('read_file', { path: '../../etc/passwd' });
    expect(errorOf(outside)).toMatchObject({ code: 'EINVAL' });
    expect(errorOf(outside).message).toMatch(/outside the project/);
  }, 30_000);

  it('write_file creates files and their directories', async () => {
    const r = await t.call('write_file', { path: 'new/deep/a.txt', content: 'héllo\n' });
    expect(data(r)).toEqual({ path: 'new/deep/a.txt', bytes: 7, created: true });
    expect(await c.fs.readFile('/new/deep/a.txt', 'utf8')).toBe('héllo\n');
    const again = await t.call('write_file', { path: 'new/deep/a.txt', content: 'x' });
    expect(data(again).created).toBe(false);
    const b64 = await t.call('write_file', { path: 'new/img.png', content: btoa(String.fromCharCode(...PNG)), encoding: 'base64' });
    expect(data(b64).bytes).toBe(PNG.length);
    expect(await c.fs.readFile('/new/img.png')).toEqual(PNG);
  }, 30_000);

  it('apply_patch edits, creates, renames and deletes files in one call', async () => {
    await c.fs.mkdir('/p', { recursive: true });
    await c.fs.writeFile('/p/a.ts', 'export const a = 1;\nexport const b = 2;\nexport const c = 3;\n');
    await c.fs.writeFile('/p/old.ts', 'old\n');
    await c.fs.writeFile('/p/gone.ts', 'bye\n');
    const patch = [
      'diff --git a/p/a.ts b/p/a.ts', '--- a/p/a.ts', '+++ b/p/a.ts', '@@ -1,3 +1,3 @@', ' export const a = 1;', '-export const b = 2;', '+export const b = 20;', ' export const c = 3;',
      'diff --git a/p/new.ts b/p/new.ts', 'new file mode 100644', '--- /dev/null', '+++ b/p/new.ts', '@@ -0,0 +1 @@', '+new',
      'diff --git a/p/old.ts b/p/renamed.ts', 'rename from p/old.ts', 'rename to p/renamed.ts',
      'diff --git a/p/gone.ts b/p/gone.ts', 'deleted file mode 100644', '--- a/p/gone.ts', '+++ /dev/null', '@@ -1 +0,0 @@', '-bye',
    ].join('\n') + '\n';
    const r = await t.call('apply_patch', { patch });
    expect(r.isError, text(r)).toBe(false);
    expect(data(r).files).toEqual([
      { path: 'p/a.ts', action: 'modified', hunks: 1 },
      { path: 'p/new.ts', action: 'created', hunks: 1 },
      { path: 'p/renamed.ts', action: 'renamed', from: 'p/old.ts' },
      { path: 'p/gone.ts', action: 'deleted', hunks: 1 },
    ]);
    expect(await c.fs.readFile('/p/a.ts', 'utf8')).toBe('export const a = 1;\nexport const b = 20;\nexport const c = 3;\n');
    expect(await c.fs.readFile('/p/new.ts', 'utf8')).toBe('new\n');
    expect(await c.fs.readFile('/p/renamed.ts', 'utf8')).toBe('old\n');
    await expect(c.fs.readFile('/p/old.ts')).rejects.toThrow();
    await expect(c.fs.readFile('/p/gone.ts')).rejects.toThrow();
  }, 30_000);

  it('apply_patch changes nothing when a hunk fails, and says where', async () => {
    await c.fs.writeFile('/q.ts', 'one\ntwo\nthree\n');
    await c.fs.writeFile('/r.ts', 'r\n');
    const patch = '--- a/r.ts\n+++ b/r.ts\n@@ -1 +1 @@\n-r\n+R\n--- a/q.ts\n+++ b/q.ts\n@@ -1,3 +1,3 @@\n one\n-TWO\n+2\n three\n';
    const r = await t.call('apply_patch', { patch });
    expect(r.isError).toBe(true);
    const err = errorOf(r) as any;
    expect(err.code).toBe('PATCH_FAILED');
    expect(err.message).toMatch(/nothing was changed/);
    expect(err.problems[0]).toMatch(/q\.ts: hunk 1/);
    const q = err.files.find((f: any) => f.path === 'q.ts');
    expect(q.failedHunks[0]).toMatchObject({ hunk: 1, expected: ['one', 'TWO', 'three'], closest: { line: 1, actual: ['one', 'two', 'three'] } });
    expect(await c.fs.readFile('/r.ts', 'utf8')).toBe('r\n');

    const dry = await t.call('apply_patch', { patch: '--- a/r.ts\n+++ b/r.ts\n@@ -1 +1 @@\n-r\n+R\n', dryRun: true });
    expect(data(dry)).toMatchObject({ applied: false, dryRun: true });
    expect(await c.fs.readFile('/r.ts', 'utf8')).toBe('r\n');

    const bin = await t.call('apply_patch', { patch: '--- a/src/blob.bin\n+++ b/src/blob.bin\n@@ -1 +1 @@\n-a\n+b\n' });
    expect(JSON.stringify(errorOf(bin))).toMatch(/binary file/);
  }, 30_000);

  it('list_files lists recursively, sorted, and does not go into node_modules', async () => {
    const r = await t.call('list_files', { path: 'src' });
    expect(data(r).entries).toEqual(['blob.bin', 'index.js', 'logo.png', 'util.ts']);
    const root = await t.call('list_files', {});
    expect(data(root).entries).toContain('node_modules/ (not listed)');
    expect(data(root).entries).toContain('src/util.ts');
    expect(data(root).entries.some((e: string) => e.startsWith('node_modules/dep'))).toBe(false);
    const ts = await t.call('list_files', { include: ['*.ts'], exclude: ['p'] });
    expect(data(ts).entries).toEqual(['q.ts', 'r.ts', 'src/util.ts']);
    const deps = await t.call('list_files', { path: 'node_modules', includeIgnored: true });
    expect(data(deps).entries).toEqual(['dep/', 'dep/index.js']);
    const shallow = await t.call('list_files', { maxDepth: 1, limit: 3 });
    expect(data(shallow)).toMatchObject({ truncated: true });
    expect(data(shallow).entries).toHaveLength(3);
    const notDir = await t.call('list_files', { path: 'package.json' });
    expect(notDir.isError).toBe(true);
  }, 30_000);

  it('search finds literal text and regexes with file:line:column', async () => {
    const r = await t.call('search', { query: 'greet' });
    expect(data(r).matches).toEqual([
      { file: 'src/index.js', line: 1, column: 7, text: 'const greet = (n) => `hello ${n}`;' },
      { file: 'src/index.js', line: 2, column: 13, text: 'console.log(greet("world"));' },
    ]);
    expect(text(r)).toMatch(/^\[2 matches in \d+ files searched\]\nsrc\/index\.js:1:7: const greet/);
    const re = await t.call('search', { query: 'a \\+ b|export function', regex: true, include: ['*.ts'] });
    expect(data(re).matches.map((m: any) => `${m.file}:${m.line}`)).toEqual(['src/util.ts:1', 'src/util.ts:2']);
    const ci = await t.call('search', { query: 'HELLO', ignoreCase: true, path: 'src/index.js' });
    expect(data(ci).matches).toHaveLength(1);
    const deps = await t.call('search', { query: 'greet', includeIgnored: true, include: ['node_modules/**'] });
    expect(data(deps).matches[0].file).toBe('node_modules/dep/index.js');
    const capped = await t.call('search', { query: 'line', path: 'big.txt', maxResults: 5 });
    expect(data(capped)).toMatchObject({ truncated: true });
    expect(data(capped).matches).toHaveLength(5);
    const bad = await t.call('search', { query: '(', regex: true });
    expect(errorOf(bad).message).toMatch(/regular expression/);
  }, 30_000);

  it('snapshot, diff, restore, list_snapshots and delete_snapshot', async () => {
    const snap = await t.call('snapshot', { label: 'before' });
    const id = data(snap).id as string;
    expect(id).toMatch(/^snap-\d+$/);
    await t.call('write_file', { path: 'src/added.ts', content: 'x\n' });
    await t.call('exec', { command: 'rm src/index.js' });
    const d = await t.call('diff', { id, path: 'src' });
    expect(data(d)).toMatchObject({ added: ['src/added.ts'], deleted: ['src/index.js'], modified: [] });
    const restored = await t.call('restore', { id });
    expect(restored.isError).toBe(false);
    expect(await c.fs.readFile('/src/index.js', 'utf8')).toMatch(/greet/);
    const list = await t.call('list_snapshots', {});
    expect(data(list).snapshots.map((s: any) => s.id)).toContain(id);
    expect(data(await t.call('delete_snapshot', { id }))).toEqual({ id, deleted: true });
    const gone = await t.call('restore', { id });
    expect(errorOf(gone).code).toBe('ENOENT');
  }, 30_000);

  it('fork gives an id other tools take as `container`, and discard_fork removes it', async () => {
    const f = await t.call('fork', {});
    const id = data(f).container as string;
    expect(id).toBe('fork-1');
    await t.call('write_file', { container: id, path: 'only-in-fork.txt', content: 'fork\n' });
    const inFork = await t.call('read_file', { container: id, path: 'only-in-fork.txt' });
    expect(data(inFork).content).toBe('fork');
    const inMain = await t.call('read_file', { path: 'only-in-fork.txt' });
    expect(errorOf(inMain).code).toBe('ENOENT');
    const ran = await t.call('exec', { container: id, command: 'cat only-in-fork.txt' });
    expect(data(ran).stdout).toBe('fork\n');
    expect(t.getContainer(id)).toBeDefined();
    expect(data(await t.call('discard_fork', { container: id }))).toEqual({ container: id, discarded: true });
    const after = await t.call('read_file', { container: id, path: 'only-in-fork.txt' });
    expect(errorOf(after).code).toBe('ENOENT');
    expect(errorOf(after).message).toMatch(/no container "fork-1"/);
  }, 30_000);

  it('validates arguments and names unknown tools', async () => {
    const bad = await t.call('read_file', { file: 'x' });
    expect(bad.isError).toBe(true);
    expect(errorOf(bad).code).toBe('INVALID_ARGUMENTS');
    expect(errorOf(bad).message).toMatch(/args\.path is required; args\.file is not a known argument/);
    const type = await t.call('exec', { command: 'ls', timeoutMs: '100' });
    expect(errorOf(type).message).toMatch(/args\.timeoutMs expected integer, got string/);
    const unknown = await t.call('rm_rf', {});
    expect(errorOf(unknown)).toMatchObject({ code: 'UNKNOWN_TOOL' });
    expect(errorOf(unknown).hint).toMatch(/exec, stop_process, read_file/);
  });

  it('cuts big output in the middle with a marker', async () => {
    const small = createContainerTools(c, { maxOutputChars: 2000 });
    const r = await small.call('exec', { command: 'node -e "for (let i = 0; i < 2000; i++) console.log(\'row \' + i)"' });
    expect(data(r).stdout).toMatch(/^row 0\n[\s\S]*\[\.\.\. \d+ characters omitted \.\.\.\][\s\S]*row 1999\n$/);
    expect(data(r).truncated).toEqual({ stdout: true, stderr: false });
    expect(text(r).length).toBeLessThan(6000);
  }, 30_000);

  it('selects tools with tools / exclude / readOnly', () => {
    expect(createContainerTools(c, { tools: ['read_file', 'search'] }).tools.map((d) => d.name)).toEqual(['read_file', 'search']);
    expect(createContainerTools(c, { exclude: ['exec'] }).tools.map((d) => d.name)).not.toContain('exec');
    const ro = createContainerTools(c, { readOnly: true }).tools.map((d) => d.name);
    expect(ro).toEqual(['read_file', 'list_files', 'search', 'fetch_preview', 'preview_logs', 'preview_dom', 'screenshot_preview', 'snapshot', 'diff', 'list_snapshots']);
    expect(createContainerTools(c, { maxForks: 0 }).tools.map((d) => d.name)).not.toContain('fork');
  });

  it('preview_dom answers with the page, or says there is no browser', async () => {
    await c.fs.writeFile('/page.js', 'require("http").createServer((q, s) => { s.setHeader("content-type", "text/html"); s.end("<h1>Hi</h1>"); }).listen(4322);\n');
    const start = await t.call('exec', { command: 'node page.js', waitForPort: 4322, timeoutMs: 20_000 });
    const r = await t.call('preview_dom', { port: 4322, text: true });
    if (r.isError) {
      expect(errorOf(r).code).toBe('ERR_PREVIEW_UNAVAILABLE');
      expect(errorOf(r).hint).toMatch(/fetch_preview/);
    } else {
      expect(data(r).content).toMatch(/Hi/);
    }
    await t.call('stop_process', { process: data(start).process });
  }, 60_000);
});

describe('createContainerTools with a duck-typed container', () => {
  const fake = (extra: Partial<ToolContainer> = {}): ToolContainer => ({
    workdir: '/w',
    fs: {
      readFile: async () => { throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); },
      writeFile: async () => {},
      readdir: async () => [],
      mkdir: async () => undefined,
      rm: async () => {},
      rename: async () => {},
    },
    exec: async () => { throw new Error('not here'); },
    ...extra,
  });

  it('leaves out tools whose methods the container lacks', () => {
    expect(createContainerTools(fake()).tools.map((d) => d.name)).toEqual([
      'exec', 'stop_process', 'read_file', 'write_file', 'apply_patch', 'list_files', 'search',
    ]);
    expect(() => createContainerTools({} as ToolContainer)).toThrow(TypeError);
  });

  it('returns a screenshot as an image block next to its metadata', async () => {
    const t = createContainerTools(fake({
      screenshotPreview: async (port, path) => ({ port, url: `http://x/${path ?? ''}`, title: 'T', mimeType: 'image/png', data: 'AAAA', width: 10, height: 10, renderer: 'dom-svg', fidelity: 'approximate', notes: [] }),
    }));
    const r = await t.call('screenshot_preview', { port: 5173, path: '/a' });
    expect(r.isError).toBe(false);
    expect(r.content[1]).toEqual({ type: 'image', data: 'AAAA', mimeType: 'image/png' });
    expect(JSON.parse((r.content[0] as { text: string }).text)).toMatchObject({ port: 5173, fidelity: 'approximate', width: 10 });
    expect(r.structuredContent).not.toHaveProperty('data');
  });

  it('turns a thrown error into a result with its code', async () => {
    const t = createContainerTools(fake());
    const r = await t.call('exec', { command: 'x' });
    expect(r.isError).toBe(true);
    expect(errorOf(r)).toEqual({ code: 'ERROR', message: 'not here' });
  });

  it('reports a cancelled call', async () => {
    const t = createContainerTools(fake());
    const ac = new AbortController();
    ac.abort();
    const r = await t.call('read_file', { path: 'a' }, { signal: ac.signal });
    expect(errorOf(r).code).toBe('ABORTED');
  });
});

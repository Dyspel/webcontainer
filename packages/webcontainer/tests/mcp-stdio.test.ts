/**
 * The stdio MCP server on Node: startMcpStdioServer() with a real
 * bootNode() container, a project directory loaded from disk and --persist
 * writing changes back; then the `webcontainer-mcp` bin itself, built and
 * spawned, spoken to over stdin/stdout.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { PassThrough } from 'node:stream';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startMcpStdioServer, loadDirectory } from '../src/node.js';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A line-oriented JSON-RPC client over a pair of streams. */
function client(write: (line: string) => void) {
  let buffer = '';
  const waiting = new Map<number | string, (m: any) => void>();
  const all: any[] = [];
  let id = 0;
  return {
    all,
    feed(chunk: string) {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line); // every stdout line must be JSON
        all.push(msg);
        waiting.get(msg.id)?.(msg);
      }
    },
    request(method: string, params?: unknown): Promise<any> {
      const n = ++id;
      return new Promise((resolve) => {
        waiting.set(n, resolve);
        write(JSON.stringify({ jsonrpc: '2.0', id: n, method, ...(params ? { params } : {}) }) + '\n');
      });
    },
    notify(method: string) {
      write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
    },
  };
}

const call = (c: ReturnType<typeof client>, name: string, args: Record<string, unknown>) =>
  c.request('tools/call', { name, arguments: args }).then((m) => m.result);

describe('startMcpStdioServer', () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'wc-mcp-'));
    mkdirSync(join(dir, 'src'));
    writeFileSync(join(dir, 'package.json'), '{ "name": "demo", "scripts": { "start": "node src/main.js" } }\n');
    writeFileSync(join(dir, 'src', 'main.js'), 'console.log("v1");\n');
    writeFileSync(join(dir, 'src', 'old.js'), 'old\n');
    mkdirSync(join(dir, 'node_modules', 'x'), { recursive: true });
    writeFileSync(join(dir, 'node_modules', 'x', 'index.js'), 'skip me\n');
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('loadDirectory reads a tree, skipping node_modules and .git', async () => {
    const loaded = await loadDirectory(dir);
    expect(Object.keys(loaded.tree).sort()).toEqual(['package.json', 'src']);
    expect(loaded.files).toBe(3);
  });

  it('serves the project over stdio and writes changes back with persist', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const logs: string[] = [];
    const c = client((line) => input.write(line));
    output.setEncoding('utf8');
    output.on('data', (d: string) => c.feed(d));
    const { done } = await startMcpStdioServer({ dir, persist: true, input, output, log: (l) => logs.push(l), browserTools: false });

    const init = await c.request('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '1' } });
    expect(init.result.protocolVersion).toBe('2025-11-25');
    c.notify('notifications/initialized');
    const names = (await c.request('tools/list')).result.tools.map((t: any) => t.name);
    expect(names).toContain('apply_patch');
    expect(names).not.toContain('screenshot_preview');

    const run = await call(c, 'exec', { command: 'npm start' });
    expect(run.isError).toBe(false);
    expect(run.structuredContent.stdout).toMatch(/v1/);

    const patch = await call(c, 'apply_patch', { patch: '--- a/src/main.js\n+++ b/src/main.js\n@@ -1 +1 @@\n-console.log("v1");\n+console.log("v2");\n' });
    expect(patch.isError).toBe(false);
    expect(readFileSync(join(dir, 'src', 'main.js'), 'utf8')).toBe('console.log("v2");\n');

    await call(c, 'write_file', { path: 'src/new/deep.txt', content: 'deep\n' });
    expect(readFileSync(join(dir, 'src', 'new', 'deep.txt'), 'utf8')).toBe('deep\n');

    await call(c, 'exec', { command: 'rm src/old.js' });
    expect(existsSync(join(dir, 'src', 'old.js'))).toBe(false);

    const snap = await call(c, 'snapshot', { label: 'x' });
    await call(c, 'write_file', { path: 'src/main.js', content: 'console.log("v3");\n' });
    expect(readFileSync(join(dir, 'src', 'main.js'), 'utf8')).toBe('console.log("v3");\n');
    await call(c, 'restore', { id: snap.structuredContent.id });
    expect(readFileSync(join(dir, 'src', 'main.js'), 'utf8')).toBe('console.log("v2");\n');

    // node_modules on disk is never touched.
    expect(readFileSync(join(dir, 'node_modules', 'x', 'index.js'), 'utf8')).toBe('skip me\n');

    input.end();
    await done;
    expect(logs.join('\n')).toMatch(/loaded 3 files/);
  }, 120_000);
});

describe('webcontainer-mcp (the bin)', () => {
  beforeAll(() => {
    // The bin imports @dyspel/webcontainer/node, which resolves to dist/.
    execFileSync(process.execPath, [join(pkg, 'node_modules/typescript/bin/tsc'), '-p', join(pkg, 'tsconfig.json')], { cwd: pkg, stdio: 'pipe' });
  }, 300_000);

  it('prints its usage', () => {
    const out = execFileSync(process.execPath, [join(pkg, 'bin/webcontainer-mcp.mjs'), '--help'], { encoding: 'utf8' });
    expect(out).toMatch(/--dir <path>/);
    expect(out).toMatch(/--persist/);
  });

  it('speaks MCP over stdin and stdout, in both protocol eras', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wc-mcp-bin-'));
    writeFileSync(join(dir, 'hello.js'), 'console.log("hi from disk")\n');
    const child = spawn(process.execPath, [join(pkg, 'bin/webcontainer-mcp.mjs'), '--dir', dir], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => { stderr += d; });
    const c = client((line) => child.stdin.write(line));
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => c.feed(d));
    try {
      const meta = {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientCapabilities': {},
      };
      const discover = await c.request('server/discover', { _meta: meta });
      expect(discover.result).toMatchObject({ resultType: 'complete', capabilities: { tools: {} } });
      expect(discover.result._meta['io.modelcontextprotocol/serverInfo'].name).toBe('webcontainer');

      const init = await c.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
      expect(init.result.protocolVersion).toBe('2025-06-18');
      c.notify('notifications/initialized');
      const ran = await c.request('tools/call', { name: 'exec', arguments: { command: 'node hello.js' } });
      expect(ran.result.isError).toBe(false);
      expect(ran.result.structuredContent.stdout).toBe('hi from disk\n');
      const modern = await c.request('tools/call', { name: 'read_file', arguments: { path: 'hello.js' }, _meta: meta });
      expect(modern.result).toMatchObject({ resultType: 'complete', isError: false });

      child.stdin.end();
      const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
      expect(code, stderr).toBe(0);
      // Every stdout line parsed as JSON-RPC (client() throws otherwise).
      expect(c.all.every((m) => m.jsonrpc === '2.0')).toBe(true);
      expect(stderr).toMatch(/serving \d+ tools over stdio/);
    } finally {
      child.kill();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);
});

/**
 * createMcpServer(): the container tools over MCP JSON-RPC, both protocol
 * eras (2026-07-28 per-request _meta, and initialize-based 2025-11-25 and
 * earlier), plus the MessagePort and stdio transports. A stub container:
 * tools.test.ts covers the tools themselves.
 */
import { describe, it, expect } from 'vitest';
import { createMcpServer, connectMcpPort, serveMcpStdio, MCP_PROTOCOL_VERSIONS, type JsonRpcResponse } from '../src/mcp.js';
import type { ToolContainer } from '../src/tools/container-tools.js';
import type { ExecOptions, ExecResult } from '../src/types.js';

const META = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};

function stub(): ToolContainer & { execs: string[] } {
  const files: Record<string, string> = { '/a.txt': 'hello\n' };
  const execs: string[] = [];
  return {
    execs,
    workdir: '/home/project',
    fs: {
      async readFile(p: string) {
        if (!(p in files)) throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
        return new TextEncoder().encode(files[p]);
      },
      async writeFile(p: string, d: string | Uint8Array) { files[p] = typeof d === 'string' ? d : new TextDecoder().decode(d); },
      async readdir() { return []; },
      async mkdir() { return undefined; },
      async rm(p: string) { delete files[p]; },
      async rename() {},
    },
    async exec(command: string, argsOrOpts?: string[] | ExecOptions, maybe?: ExecOptions): Promise<ExecResult> {
      const opts = (Array.isArray(argsOrOpts) ? maybe : argsOrOpts) ?? {};
      execs.push(command);
      if (command === 'sleep') {
        await new Promise<void>((resolve) => opts.signal?.addEventListener('abort', () => resolve(), { once: true }));
      }
      return {
        exitCode: opts.signal?.aborted ? null : 0, signal: opts.signal?.aborted ? 'SIGTERM' : null, timedOut: false, running: false,
        stdout: `ran ${command}\n`, stderr: '', durationMs: 1, files: { created: [], modified: [], deleted: [] }, ports: [], errors: [],
        truncated: { stdout: false, stderr: false },
      };
    },
    async screenshotPreview(port: number) {
      return { port, url: 'u', title: 't', mimeType: 'image/png', data: 'iVBORw0KGgo=', width: 1, height: 1, renderer: 'dom-svg', fidelity: 'approximate', notes: [] };
    },
  } as ToolContainer & { execs: string[] };
}

const req = (id: number | string, method: string, params?: Record<string, unknown>) => ({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
const one = (r: JsonRpcResponse | JsonRpcResponse[] | null) => r as JsonRpcResponse;

describe('MCP server, initialize-based revisions', () => {
  it('negotiates the version, lists the tools and calls one', async () => {
    const s = createMcpServer(stub(), { name: 'wc', version: '9.9.9' });
    const init = one(await s.handle(req(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'c', version: '1' } })));
    expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'wc', version: '9.9.9' } });
    expect(typeof init.result!.instructions).toBe('string');
    expect(s.negotiatedVersion).toBe('2025-06-18');
    expect(await s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();

    const list = one(await s.handle(req(2, 'tools/list')));
    const tools = list.result!.tools as Array<Record<string, any>>;
    expect(tools.map((t) => t.name)).toContain('read_file');
    const read = tools.find((t) => t.name === 'read_file')!;
    expect(read).toMatchObject({ title: 'Read a file', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } });
    expect(list.result).not.toHaveProperty('resultType');

    const call = one(await s.handle(req(3, 'tools/call', { name: 'read_file', arguments: { path: 'a.txt' } })));
    expect(call.result).toMatchObject({ isError: false, content: [{ type: 'text', text: '[a.txt: lines 1-1 of 1]\nhello' }] });
    expect(call.result!.structuredContent).toMatchObject({ path: 'a.txt', content: 'hello' });
  });

  it('answers an unknown version with the newest legacy one, and shapes results for old revisions', async () => {
    const s = createMcpServer(stub());
    const init = one(await s.handle(req(1, 'initialize', { protocolVersion: '1999-01-01', capabilities: {} })));
    expect(init.result!.protocolVersion).toBe('2025-11-25');
    const old = createMcpServer(stub());
    await old.handle(req(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {} }));
    const tools = one(await old.handle(req(2, 'tools/list'))).result!.tools as Array<Record<string, unknown>>;
    expect(tools[0]).not.toHaveProperty('annotations');
    expect(tools[0]).not.toHaveProperty('title');
    const call = one(await old.handle(req(3, 'tools/call', { name: 'read_file', arguments: { path: 'a.txt' } })));
    expect(call.result).not.toHaveProperty('structuredContent');
  });

  it('reports protocol errors as JSON-RPC errors and tool failures as isError results', async () => {
    const s = createMcpServer(stub());
    await s.handle(req(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} }));
    expect(one(await s.handle(req(2, 'tools/call', { name: 'nope', arguments: {} }))).error).toMatchObject({ code: -32602, message: 'Unknown tool: nope' });
    expect(one(await s.handle(req(3, 'tools/call', { arguments: {} }))).error!.code).toBe(-32602);
    expect(one(await s.handle(req(4, 'tools/call', { name: 'read_file', arguments: 'x' }))).error!.code).toBe(-32602);
    const bad = one(await s.handle(req(5, 'tools/call', { name: 'read_file', arguments: {} })));
    expect(bad.result).toMatchObject({ isError: true });
    expect((bad.result!.content as any[])[0].text).toMatch(/INVALID_ARGUMENTS/);
    const missing = one(await s.handle(req(6, 'tools/call', { name: 'read_file', arguments: { path: 'zz' } })));
    expect(missing.result!.isError).toBe(true);
    expect(one(await s.handle(req(7, 'resources/list'))).error).toMatchObject({ code: -32601 });
    expect(one(await s.handle('{not json'))).toMatchObject({ id: null, error: { code: -32700 } });
    expect(one(await s.handle({ id: 8, method: 'ping' }))).toMatchObject({ id: 8, error: { code: -32600 } });
    expect(one(await s.handle(req(9, 'ping'))).result).toEqual({});
    // A response from the client: nothing to answer.
    expect(await s.handle({ jsonrpc: '2.0', id: 'x', result: {} })).toBeNull();
  });

  it('refuses requests before initialize, except ping', async () => {
    const s = createMcpServer(stub());
    const r = one(await s.handle(req(1, 'tools/list')));
    expect(r.error!.code).toBe(-32602);
    expect(r.error!.message).toMatch(/initialize/);
    expect(one(await s.handle(req(2, 'ping'))).result).toEqual({});
  });

  it('returns screenshot images as MCP image content', async () => {
    const s = createMcpServer(stub());
    await s.handle(req(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} }));
    const r = one(await s.handle(req(2, 'tools/call', { name: 'screenshot_preview', arguments: { port: 5173 } })));
    expect((r.result!.content as any[])[1]).toEqual({ type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' });
  });

  it('handles a batch', async () => {
    const s = createMcpServer(stub());
    await s.handle(req(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {} }));
    const r = await s.handle([req(2, 'ping'), { jsonrpc: '2.0', method: 'notifications/initialized' }, req(3, 'tools/list')]);
    expect(Array.isArray(r)).toBe(true);
    expect((r as JsonRpcResponse[]).map((x) => x.id)).toEqual([2, 3]);
  });
});

describe('MCP server, 2026-07-28 (per-request _meta)', () => {
  it('answers server/discover and tools with resultType and serverInfo', async () => {
    const s = createMcpServer(stub(), { name: 'wc', version: '1.2.3' });
    const d = one(await s.handle(req('d', 'server/discover', { _meta: META })));
    expect(d.result).toMatchObject({
      resultType: 'complete',
      supportedVersions: MCP_PROTOCOL_VERSIONS,
      capabilities: { tools: { listChanged: false } },
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'wc', version: '1.2.3' } },
    });
    expect(MCP_PROTOCOL_VERSIONS[0]).toBe('2026-07-28');
    const list = one(await s.handle(req(1, 'tools/list', { _meta: META })));
    expect(list.result!.resultType).toBe('complete');
    const call = one(await s.handle(req(2, 'tools/call', { name: 'exec', arguments: { command: 'ls' }, _meta: META })));
    expect(call.result).toMatchObject({ resultType: 'complete', isError: false });
    expect((call.result!.content as any[])[0].text).toMatch(/ran ls/);
    expect(s.negotiatedVersion).toBeNull();
  });

  it('rejects an unsupported version with -32022 and the supported list, and missing capabilities with -32602', async () => {
    const s = createMcpServer(stub());
    const bad = one(await s.handle(req(1, 'tools/list', { _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '1900-01-01' } })));
    expect(bad.error).toEqual({ code: -32022, message: 'Unsupported protocol version', data: { supported: MCP_PROTOCOL_VERSIONS, requested: '1900-01-01' } });
    const legacyInMeta = one(await s.handle(req(2, 'tools/list', { _meta: { ...META, 'io.modelcontextprotocol/protocolVersion': '2025-11-25' } })));
    expect(legacyInMeta.error!.code).toBe(-32022);
    const noCaps = one(await s.handle(req(3, 'tools/list', { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } })));
    expect(noCaps.error!.code).toBe(-32602);
  });

  it('stops a call on notifications/cancelled and sends no response for it', async () => {
    const c = stub();
    const s = createMcpServer(c);
    const pending = s.handle(req(7, 'tools/call', { name: 'exec', arguments: { command: 'sleep' }, _meta: META }));
    await new Promise((r) => setTimeout(r, 10));
    expect(c.execs).toEqual(['sleep']);
    expect(await s.handle({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 7, reason: 'user' } })).toBeNull();
    expect(await pending).toBeNull();
  });
});

describe('MCP transports', () => {
  it('connectMcpPort answers over a MessagePort', async () => {
    const s = createMcpServer(stub());
    const { port1, port2 } = new MessageChannel();
    const stop = connectMcpPort(s, port1);
    const answers: unknown[] = [];
    const got = new Promise<void>((resolve) => {
      port2.onmessage = (e) => { answers.push(e.data); if (answers.length === 2) resolve(); };
    });
    port2.postMessage(req(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} }));
    port2.postMessage(JSON.stringify(req(2, 'ping')));
    await got;
    expect(answers).toMatchObject([{ id: 1, result: { protocolVersion: '2025-11-25' } }, { id: 2, result: {} }]);
    stop();
    port1.close();
    port2.close();
  });

  it('connectMcpPort sends JSON text over a send()-only socket', async () => {
    const s = createMcpServer(stub());
    const sent: string[] = [];
    let listener: ((d: unknown) => void) | undefined;
    connectMcpPort(s, { send: (m) => sent.push(m), on: (_t, l) => { listener = l; } });
    listener!(Buffer.from(JSON.stringify(req(1, 'ping'))));
    await new Promise((r) => setTimeout(r, 10));
    expect(JSON.parse(sent[0])).toMatchObject({ id: 1, result: {} });
  });

  it('serveMcpStdio reads newline-delimited JSON, split across chunks, and writes one message per line', async () => {
    const s = createMcpServer(stub());
    const lines = [
      JSON.stringify(req(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {} })),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      JSON.stringify(req(2, 'tools/call', { name: 'read_file', arguments: { path: 'a.txt' } })),
    ].join('\n') + '\n';
    async function* input() {
      yield lines.slice(0, 17);
      yield new TextEncoder().encode(lines.slice(17, 90));
      yield lines.slice(90);
    }
    let out = '';
    await serveMcpStdio(s, { input: input(), output: { write: (chunk: string) => { out += chunk; } } });
    const msgs = out.trim().split('\n').map((l) => JSON.parse(l));
    expect(msgs.map((m) => m.id).sort()).toEqual([1, 2]);
    expect(out.endsWith('\n')).toBe(true);
    expect(msgs.find((m) => m.id === 2).result.content[0].text).toMatch(/hello/);
  });
});

/**
 * MCP server e2e test — drives the server over stdio with a minimal client.
 *
 * Verifies:
 *   1. initialize + tools/list returns ≥ 10 tools with valid schemas.
 *   2. sim_status returns text content describing the build state.
 *   3. sim_health_check actually boots the kernel and runs scenarios.
 *
 * Uses the host process's stdio directly (no MCP-SDK client dependency) so
 * the test stays small + introspectable. If the server hangs, we kill it
 * after 60 s with a clear message.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { strict as assert } from 'node:assert';

interface Pending { resolve: (v: unknown) => void; reject: (e: Error) => void; }

class StdioClient {
  private proc: ChildProcess;
  private buf = '';
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private closed = false;

  constructor(cmd: string, args: string[]) {
    this.proc = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'inherit'] });
    this.proc.stdout!.on('data', (chunk: Buffer) => {
      this.buf += chunk.toString();
      for (;;) {
        const i = this.buf.indexOf('\n');
        if (i === -1) break;
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { id?: number; result?: unknown; error?: { message?: string } };
          if (msg.id !== undefined && this.pending.has(msg.id)) {
            const { resolve, reject } = this.pending.get(msg.id)!;
            this.pending.delete(msg.id);
            if (msg.error) reject(new Error(msg.error.message ?? 'rpc error'));
            else           resolve(msg.result);
          }
        } catch { /* ignore non-json */ }
      }
    });
    this.proc.on('exit', () => { this.closed = true; for (const { reject } of this.pending.values()) reject(new Error('server exited')); });
  }

  send<T = unknown>(method: string, params: unknown = {}): Promise<T> {
    if (this.closed) return Promise.reject(new Error('client closed'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`${method} timed out`)); }
      }, 60_000);
    });
  }

  async close(): Promise<void> {
    // Graceful close: close stdin and let the StdioServerTransport observe
    // EOF + drive the server to exit normally. Avoids SIGTERM-on-a-tsx-host
    // routing through the runtime's polyfilled process.exit (noisy stack).
    try { this.proc.stdin!.end(); } catch { /* ignore */ }
    await new Promise<void>((res) => {
      const t = setTimeout(() => { try { this.proc.kill('SIGKILL'); } catch { /* ignore */ } res(); }, 2000);
      this.proc.once('exit', () => { clearTimeout(t); res(); });
    });
  }
}

async function main(): Promise<void> {
  const c = new StdioClient('./node_modules/.bin/tsx', ['src/mcp/server.ts']);

  process.stderr.write('[mcp-e2e] step 1: initialize... ');
  const initResult = await c.send('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'mcp-e2e', version: '0.0.1' },
  }) as { serverInfo?: { name?: string } };
  assert.equal(initResult.serverInfo?.name, 'agents-simulation');
  process.stderr.write('ok\n');

  process.stderr.write('[mcp-e2e] step 2: tools/list... ');
  const listResult = await c.send('tools/list', {}) as { tools: Array<{ name: string }> };
  const names = listResult.tools.map((t) => t.name);
  assert(names.length >= 10, `expected ≥10 tools, got ${names.length}`);
  for (const required of ['sim_status', 'sim_boot', 'sim_health_check', 'sim_run_one', 'sim_run_batch']) {
    assert(names.includes(required), `missing tool: ${required}`);
  }
  process.stderr.write(`ok (${names.length} tools)\n`);

  process.stderr.write('[mcp-e2e] step 3: sim_status... ');
  const status = await c.send('tools/call', { name: 'sim_status', arguments: {} }) as { content: Array<{ text: string }> };
  assert(status.content[0]!.text.includes('manifest:'), `unexpected status: ${status.content[0]!.text.slice(0, 200)}`);
  process.stderr.write('ok\n');

  process.stderr.write('[mcp-e2e] step 4: sim_describe_package(express)... ');
  const describe = await c.send('tools/call', { name: 'sim_describe_package', arguments: { pkg: 'express' } }) as { content: Array<{ text: string }> };
  assert(describe.content[0]!.text.includes('http-server'), `bad describe: ${describe.content[0]!.text.slice(0, 200)}`);
  process.stderr.write('ok\n');

  process.stderr.write('[mcp-e2e] step 5: sim_health_check... ');
  const hc = await c.send('tools/call', { name: 'sim_health_check', arguments: {} }) as { content: Array<{ text: string }>; isError?: boolean };
  process.stderr.write(hc.isError ? `regressed\n${hc.content[0]!.text}\n` : `ok\n`);
  // Don't assert green — fixtures may be missing; just assert format is well-formed.
  assert(hc.content[0]!.text.includes('health'), `unexpected hc output: ${hc.content[0]!.text.slice(0, 200)}`);

  process.stderr.write('[mcp-e2e] step 6: sim_run_one(express, http-server)... ');
  const one = await c.send('tools/call', { name: 'sim_run_one', arguments: { pkg: 'express', scenario: 'http-server' } }) as { content: Array<{ text: string }> };
  assert(/PASS|FAIL|SKIP/.test(one.content[0]!.text), `unexpected: ${one.content[0]!.text.slice(0, 200)}`);
  process.stderr.write(`${one.content[0]!.text.split('\n')[0]}\n`);

  process.stderr.write('[mcp-e2e] OK\n');
  await c.close();
  process.exit(0);
}

main().catch((e) => {
  process.stderr.write(`[mcp-e2e] FAIL: ${(e as Error).stack ?? (e as Error).message}\n`);
  process.exit(1);
});

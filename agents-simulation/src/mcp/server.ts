/**
 * MCP server — exposes the agents-simulation harness over stdio.
 *
 * Wire into a Claude Code session by registering this entry in `.mcp.json`
 * (see `.mcp.json` at the repo root). Each registered tool dispatches to
 * a handler in `./tools.ts`.
 *
 * Lifecycle:
 *   1. Stdio transport opens.
 *   2. Client (Claude) lists tools.
 *   3. Client calls tools as needed.
 *   4. The first tool that needs a kernel calls `bootKernelModule()` once;
 *      subsequent tools reuse the warm kernel module.
 *
 * Logging: keep all server-side logs on stderr — stdout is the MCP wire
 * protocol and ANY noise on it corrupts the JSON-RPC stream and bricks
 * the client connection. The HOST_PROCESS reference in env.ts already
 * captures the real stderr; use it before the runtime polyfills anything.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { tools, HOST_PROCESS } from './tools.ts';

const VERSION = '0.1.0';

function logServer(line: string): void {
  // stderr only — see lifecycle comment above.
  HOST_PROCESS.stderr.write(`[agents-sim-mcp] ${line}\n`);
}

async function main(): Promise<void> {
  const server = new McpServer(
    { name: 'agents-simulation', version: VERSION },
    {
      capabilities: { tools: {}, logging: {} },
      instructions:
        'Drive the @dyspel/webcontainer runtime as if you were a real user. ' +
        'Start with sim_status to confirm the runtime is built; sim_health_check ' +
        'as a fast (<3 s) regression smoke after a rebuild; sim_run_one for ' +
        'targeted "does this work?" probes; sim_run_batch for sweep coverage; ' +
        'sim_explain_failure when sim_run_one says fail and you need triage detail. ' +
        'Use sim_recent_runs + sim_diff to compare before/after a change.',
    },
  );

  for (const [name, def] of Object.entries(tools)) {
    server.registerTool(
      name,
      {
        description: def.description,
        inputSchema: def.inputSchema as Record<string, unknown>,
      },
      // The SDK validates input against the zod shape before calling the handler.
      async (args) => {
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          return await (def.handler as any)(args ?? {});
        } catch (e) {
          const msg = (e as Error).stack ?? (e as Error).message ?? String(e);
          logServer(`tool ${name} threw: ${msg}`);
          return {
            content: [{ type: 'text', text: `tool error: ${(e as Error).message}` }],
            isError: true,
          };
        }
      },
    );
  }

  // Trap kill signals + bypass the runtime's hijacked process.exit. After
  // the kernel boots, `globalThis.process.exit` throws ProcessExitError
  // (the runtime's guard against guest code halting the host); on a real
  // SIGTERM that error would crash with a noisy stack. HOST_PROCESS.exit
  // is the un-trampled host method and exits cleanly.
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    HOST_PROCESS.on(sig, () => {
      logServer(`received ${sig}; closing`);
      HOST_PROCESS.exit(0);
    });
  }

  logServer(`v${VERSION} registered ${Object.keys(tools).length} tools`);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  logServer('connected; awaiting requests');
}

main().catch((e) => {
  HOST_PROCESS.stderr.write(`[agents-sim-mcp] fatal: ${(e as Error).stack ?? e}\n`);
  HOST_PROCESS.exit(1);
});

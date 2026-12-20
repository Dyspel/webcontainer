/**
 * @dyspel/webcontainer/mcp: the container tools over the Model Context
 * Protocol.
 *
 * `createMcpServer(container)` answers MCP JSON-RPC messages and knows no
 * transport: hand it each message from a MessagePort, a WebSocket, a
 * worker or stdio, and send back what it returns. `connectMcpPort` wires it
 * to anything with postMessage/send and message events; `serveMcpStdio`
 * to newline-delimited JSON streams (what `webcontainer-mcp` uses).
 *
 * Both protocol eras are served (a "dual-era" server):
 *  - 2026-07-28: no handshake; every request names its version in
 *    `params._meta["io.modelcontextprotocol/protocolVersion"]`;
 *    `server/discover` lists the versions and capabilities.
 *  - 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05: `initialize` first,
 *    with the version negotiated there for the rest of the connection.
 *
 * Implemented: server/discover, initialize, notifications/initialized,
 * ping, tools/list, tools/call (text and image content, isError,
 * structuredContent), notifications/cancelled. Not implemented:
 * resources, prompts, completion, logging, subscriptions, tasks,
 * elicitation, and the HTTP transport (wire `handle` to one yourself).
 *
 * Browser-safe: no Node imports.
 */
import {
  createContainerTools,
  type ContainerToolset,
  type ContainerToolsOptions,
  type ToolContainer,
  type ToolDefinition,
  type ToolResult,
} from './tools/container-tools.js';

/** The revision without a handshake (per-request `_meta`). */
export const MCP_MODERN_VERSIONS = ['2026-07-28'] as const;
/** Revisions that start with `initialize`, newest first. */
export const MCP_LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const MCP_PROTOCOL_VERSIONS: readonly string[] = [...MCP_MODERN_VERSIONS, ...MCP_LEGACY_VERSIONS];

const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPS = 'io.modelcontextprotocol/clientCapabilities';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';

export type JsonRpcId = string | number;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId | null;
  result?: Record<string, unknown>;
  error?: { code: number; message: string; data?: unknown };
}

export interface McpServerOptions extends ContainerToolsOptions {
  /** `serverInfo.name`. Default "webcontainer". */
  name?: string;
  /** `serverInfo.version`. Default the package version given by the caller, or "0.0.0". */
  version?: string;
  /** Guidance for the model, sent as `instructions`. A default describing the container is used when omitted. */
  instructions?: string;
  /** Use this toolset instead of making one (its options win). */
  toolset?: ContainerToolset;
  /** Called after every tools/call, e.g. to sync files to disk. */
  afterToolCall?(name: string, result: ToolResult): void | Promise<void>;
}

export interface McpServer {
  /**
   * Handle one message (a parsed object, or its JSON text). Resolves with
   * the response to send (an array for a JSON-RPC batch), or null when
   * there is nothing to send (a notification, a client's response, or a
   * cancelled request).
   */
  handle(message: unknown): Promise<JsonRpcResponse | JsonRpcResponse[] | null>;
  readonly toolset: ContainerToolset;
  /** The legacy protocol version negotiated by `initialize`, if any. */
  readonly negotiatedVersion: string | null;
  /** Cancel what is running and dispose of the toolset (kills processes the tools left, tears down forks). */
  close(): Promise<void>;
}

const DEFAULT_INSTRUCTIONS =
  'These tools drive a WebContainer: a Node.js environment (node, npm, npx, git, a POSIX shell) running in WebAssembly, ' +
  'with its own filesystem. Paths are relative to the project root. Typical loop: list_files / search / read_file to look, ' +
  'apply_patch or write_file to change, exec to install, build and test; for a web app, exec the dev server with waitForPort, ' +
  'then fetch_preview, preview_logs, preview_dom and screenshot_preview to check it. snapshot before risky changes and restore to undo; ' +
  'fork to try an alternative in a copy.';

const rpcError = (id: JsonRpcId | null, code: number, message: string, data?: unknown): JsonRpcResponse =>
  ({ jsonrpc: '2.0', id, error: data === undefined ? { code, message } : { code, message, data } });

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const atLeast = (version: string, min: string) => version >= min; // YYYY-MM-DD compares as text

function toMcpTool(def: ToolDefinition, version: string): Record<string, unknown> {
  const tool: Record<string, unknown> = { name: def.name, description: def.description, inputSchema: def.inputSchema };
  if (atLeast(version, '2025-06-18') && def.title) tool.title = def.title;
  if (atLeast(version, '2025-03-26') && def.annotations) {
    tool.annotations = { ...(def.title ? { title: def.title } : {}), ...def.annotations };
  }
  return tool;
}

function toMcpResult(result: ToolResult, version: string): Record<string, unknown> {
  const out: Record<string, unknown> = { content: result.content, isError: result.isError };
  if (atLeast(version, '2025-06-18') && result.structuredContent) out.structuredContent = result.structuredContent;
  return out;
}

/** An MCP server for `container`'s tools. One per connection when legacy clients use it. */
export function createMcpServer(container: ToolContainer, options: McpServerOptions = {}): McpServer {
  const toolset = options.toolset ?? createContainerTools(container, options);
  const serverInfo = { name: options.name ?? 'webcontainer', version: options.version ?? '0.0.0' };
  const instructions = options.instructions ?? DEFAULT_INSTRUCTIONS;
  const capabilities = { tools: { listChanged: false } };
  const inFlight = new Map<JsonRpcId, AbortController>();
  let negotiated: string | null = null;

  const complete = (version: string, result: Record<string, unknown>, modern: boolean): Record<string, unknown> =>
    modern ? { resultType: 'complete', ...result, _meta: { ...(result._meta as object | undefined), [META_SERVER]: serverInfo } } : result;

  async function handleOne(msg: unknown): Promise<JsonRpcResponse | null> {
    if (!isObject(msg) || msg.jsonrpc !== '2.0') {
      const id = isObject(msg) && (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : null;
      return rpcError(id, -32600, 'Invalid Request: expected a JSON-RPC 2.0 object');
    }
    if (typeof msg.method !== 'string') {
      // A response from the client: this server sends no requests.
      return null;
    }
    const method = msg.method;
    const params = isObject(msg.params) ? msg.params : {};
    const hasId = 'id' in msg && msg.id !== undefined;

    if (!hasId) {
      if (method === 'notifications/cancelled') {
        const target = params.requestId;
        if (typeof target === 'string' || typeof target === 'number') inFlight.get(target)?.abort(params.reason);
      }
      // notifications/initialized and any other notification: nothing to send.
      return null;
    }
    const id = msg.id as JsonRpcId | null;
    if (id === null || (typeof id !== 'string' && typeof id !== 'number')) {
      return rpcError(null, -32600, 'Invalid Request: id must be a string or a number');
    }

    if (method === 'initialize') {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      negotiated = (MCP_LEGACY_VERSIONS as readonly string[]).includes(requested) ? requested : MCP_LEGACY_VERSIONS[0];
      return {
        jsonrpc: '2.0', id,
        result: { protocolVersion: negotiated, capabilities, serverInfo, instructions },
      };
    }

    // Which revision this request speaks.
    const meta = isObject(params._meta) ? params._meta : undefined;
    let version: string;
    let modern = false;
    if (meta && META_VERSION in meta) {
      const v = meta[META_VERSION];
      if (typeof v !== 'string' || !(MCP_MODERN_VERSIONS as readonly string[]).includes(v)) {
        return rpcError(id, -32022, 'Unsupported protocol version', { supported: MCP_PROTOCOL_VERSIONS, requested: v });
      }
      if (!isObject(meta[META_CAPS])) {
        return rpcError(id, -32602, `Invalid params: _meta["${META_CAPS}"] is required`);
      }
      version = v;
      modern = true;
    } else if (negotiated) {
      version = negotiated;
    } else if (method === 'ping') {
      version = MCP_LEGACY_VERSIONS[0];
    } else {
      return rpcError(id, -32602,
        `Invalid params: no protocol version. Send initialize first (protocol ${MCP_LEGACY_VERSIONS.join(', ')}), ` +
        `or put "${META_VERSION}" (${MCP_MODERN_VERSIONS.join(', ')}) and "${META_CAPS}" in params._meta.`,
        { supported: MCP_PROTOCOL_VERSIONS });
    }

    switch (method) {
      case 'server/discover':
        return {
          jsonrpc: '2.0', id,
          result: complete(version, { supportedVersions: MCP_PROTOCOL_VERSIONS, capabilities, instructions }, true),
        };
      case 'ping':
        return { jsonrpc: '2.0', id, result: complete(version, {}, modern) };
      case 'tools/list':
        return { jsonrpc: '2.0', id, result: complete(version, { tools: toolset.tools.map((d) => toMcpTool(d, version)) }, modern) };
      case 'tools/call': {
        const name = params.name;
        if (typeof name !== 'string') return rpcError(id, -32602, 'Invalid params: tools/call needs a string "name"');
        if (!toolset.tools.some((d) => d.name === name)) {
          return rpcError(id, -32602, `Unknown tool: ${name}`, { available: toolset.tools.map((d) => d.name) });
        }
        const args = params.arguments;
        if (args !== undefined && !isObject(args)) return rpcError(id, -32602, 'Invalid params: "arguments" must be an object');
        const controller = new AbortController();
        inFlight.set(id, controller);
        try {
          const result = await toolset.call(name, args ?? {}, { signal: controller.signal });
          if (controller.signal.aborted) return null; // cancelled: no response
          try {
            await options.afterToolCall?.(name, result);
          } catch { /* the embedder's hook must not lose the result */ }
          return { jsonrpc: '2.0', id, result: complete(version, toMcpResult(result, version), modern) };
        } finally {
          inFlight.delete(id);
        }
      }
      default:
        return rpcError(id, -32601, `Method not found: ${method}`);
    }
  }

  return {
    toolset,
    get negotiatedVersion() { return negotiated; },
    async handle(message) {
      let msg = message;
      if (typeof msg === 'string') {
        try {
          msg = JSON.parse(msg);
        } catch {
          return rpcError(null, -32700, 'Parse error: not valid JSON');
        }
      }
      try {
        if (Array.isArray(msg)) {
          if (msg.length === 0) return rpcError(null, -32600, 'Invalid Request: empty batch');
          const out = (await Promise.all(msg.map((m) => handleOne(m)))).filter((r): r is JsonRpcResponse => r !== null);
          return out.length ? out : null;
        }
        return await handleOne(msg);
      } catch (err) {
        const id = isObject(msg) && (typeof msg.id === 'string' || typeof msg.id === 'number') ? msg.id : null;
        return rpcError(id, -32603, `Internal error: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    async close() {
      for (const c of inFlight.values()) c.abort();
      inFlight.clear();
      await toolset.dispose();
    },
  };
}

// ---------------------------------------------------------------------------
// Transports

/** Anything that carries messages: a MessagePort, a Worker, a WebSocket, a `ws` socket. */
export interface McpPortLike {
  postMessage?(message: unknown): void;
  send?(message: string): void;
  addEventListener?(type: 'message', listener: (event: { data: unknown }) => void): void;
  removeEventListener?(type: 'message', listener: (event: { data: unknown }) => void): void;
  on?(type: 'message', listener: (data: unknown) => void): void;
  off?(type: 'message', listener: (data: unknown) => void): void;
  start?(): void;
}

/**
 * Serve `server` over `port`: each message event is handled and its
 * response sent back the same way. With `send` (a WebSocket) messages go
 * as JSON text; with `postMessage`, as objects. Returns a function that
 * stops listening.
 */
export function connectMcpPort(server: McpServer, port: McpPortLike): () => void {
  const asText = typeof port.send === 'function' && typeof port.postMessage !== 'function';
  const reply = (r: unknown) => {
    if (asText) port.send!(JSON.stringify(r));
    else port.postMessage!(r);
  };
  const onData = (data: unknown) => {
    let msg = data;
    if (typeof msg !== 'string' && msg && typeof msg === 'object' && ArrayBuffer.isView(msg)) {
      msg = new TextDecoder().decode(msg as ArrayBufferView);
    } else if (msg instanceof ArrayBuffer) msg = new TextDecoder().decode(msg);
    void server.handle(msg).then((r) => { if (r) reply(r); });
  };
  if (typeof port.addEventListener === 'function') {
    const listener = (event: { data: unknown }) => onData(event.data);
    port.addEventListener('message', listener);
    port.start?.();
    return () => port.removeEventListener?.('message', listener);
  }
  if (typeof port.on === 'function') {
    port.on('message', onData);
    return () => port.off?.('message', onData);
  }
  throw new TypeError('connectMcpPort: the port has neither addEventListener nor on');
}

export interface McpStdioStreams {
  /** Newline-delimited JSON-RPC in: an async iterable of chunks (process.stdin). */
  input: AsyncIterable<Uint8Array | string>;
  /** Out: one JSON message per line (process.stdout). */
  output: { write(chunk: string): unknown };
}

/**
 * Serve `server` over newline-delimited JSON (the MCP stdio transport).
 * Requests are handled concurrently, so a long exec does not hold up a
 * ping or a cancellation. Resolves when the input ends and the requests in
 * flight have answered.
 */
export async function serveMcpStdio(server: McpServer, streams: McpStdioStreams): Promise<void> {
  const decoder = new TextDecoder();
  const pending = new Set<Promise<void>>();
  let buffer = '';
  const write = (r: unknown) => { streams.output.write(JSON.stringify(r) + '\n'); };
  const dispatch = (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    const p = server.handle(trimmed).then((r) => { if (r) write(r); }, () => {});
    pending.add(p);
    void p.finally(() => pending.delete(p));
  };
  for await (const chunk of streams.input) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      dispatch(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
    }
  }
  buffer += decoder.decode();
  dispatch(buffer);
  await Promise.all([...pending]);
}

export { createContainerTools } from './tools/container-tools.js';
export type { ContainerToolset, ContainerToolsOptions, ToolContainer, ToolDefinition, ToolResult } from './tools/container-tools.js';

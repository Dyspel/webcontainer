/**
 * Converters between the neutral tool definitions and results and the
 * shapes of the Anthropic Messages API and the OpenAI APIs. Plain objects:
 * no SDK is needed, and the SDKs accept these as they are.
 */
import type { ContainerToolset, ToolDefinition, ToolResult } from './container-tools.js';

// ---------------------------------------------------------------------------
// Anthropic Messages API

/** A custom tool for `tools` in a Messages API request. */
export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export type AnthropicToolResultContent =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; media_type: string; data: string } };

/** A `tool_result` block for the next user message. */
export interface AnthropicToolResultBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: AnthropicToolResultContent[];
  is_error?: boolean;
}

/** A `tool_use` block from an assistant message (the fields used here). */
export interface AnthropicToolUseBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
}

export function toAnthropicTools(tools: readonly ToolDefinition[]): AnthropicTool[] {
  return tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }));
}

export function toAnthropicToolResult(toolUseId: string, result: ToolResult): AnthropicToolResultBlock {
  const content: AnthropicToolResultContent[] = result.content.map((c) =>
    c.type === 'text'
      ? { type: 'text', text: c.text }
      : { type: 'image', source: { type: 'base64', media_type: c.mimeType, data: c.data } },
  );
  return { type: 'tool_result', tool_use_id: toolUseId, content, ...(result.isError ? { is_error: true } : {}) };
}

/**
 * Run every `tool_use` block of an assistant message's `content`, in
 * parallel, and return the `tool_result` blocks for the next user message
 * (in the same order). Other blocks are ignored.
 */
export async function runAnthropicToolUses(
  toolset: Pick<ContainerToolset, 'call'>,
  content: readonly unknown[],
  options: { signal?: AbortSignal } = {},
): Promise<AnthropicToolResultBlock[]> {
  const uses = content.filter((b): b is AnthropicToolUseBlock =>
    typeof b === 'object' && b !== null && (b as { type?: unknown }).type === 'tool_use');
  return Promise.all(uses.map(async (u) => toAnthropicToolResult(u.id, await toolset.call(u.name, u.input, options))));
}

// ---------------------------------------------------------------------------
// OpenAI

/** A function tool for Chat Completions (`api: 'chat'`). */
export interface OpenAIChatTool {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

/** A function tool for the Responses API (`api: 'responses'`). */
export interface OpenAIResponsesTool {
  type: 'function';
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export function toOpenAITools(tools: readonly ToolDefinition[], options?: { api?: 'chat' }): OpenAIChatTool[];
export function toOpenAITools(tools: readonly ToolDefinition[], options: { api: 'responses' }): OpenAIResponsesTool[];
export function toOpenAITools(
  tools: readonly ToolDefinition[],
  options: { api?: 'chat' | 'responses' } = {},
): Array<OpenAIChatTool | OpenAIResponsesTool> {
  return tools.map((t) =>
    options.api === 'responses'
      ? { type: 'function', name: t.name, description: t.description, parameters: t.inputSchema }
      : { type: 'function', function: { name: t.name, description: t.description, parameters: t.inputSchema } },
  );
}

/** Chat Completions messages answering one tool call. */
export type OpenAIChatMessage =
  | { role: 'tool'; tool_call_id: string; content: string }
  | { role: 'user'; content: Array<{ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }> };

/**
 * The messages answering a Chat Completions tool call: a `tool` message
 * with the text, and, when the result has images (a screenshot), a `user`
 * message carrying them, since `tool` messages take text only.
 */
export function toOpenAIChatToolMessages(toolCallId: string, result: ToolResult): OpenAIChatMessage[] {
  const text = result.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text).join('\n');
  const images = result.content.filter((c): c is { type: 'image'; data: string; mimeType: string } => c.type === 'image');
  const messages: OpenAIChatMessage[] = [{
    role: 'tool',
    tool_call_id: toolCallId,
    content: (result.isError ? 'Error: ' : '') + (text || (images.length ? `(${images.length} image${images.length > 1 ? 's' : ''} follow)` : '')),
  }];
  if (images.length) {
    messages.push({
      role: 'user',
      content: [
        { type: 'text', text: `The image${images.length > 1 ? 's' : ''} returned by tool call ${toolCallId}:` },
        ...images.map((i) => ({ type: 'image_url' as const, image_url: { url: `data:${i.mimeType};base64,${i.data}` } })),
      ],
    });
  }
  return messages;
}

/** A `function_call_output` item for the Responses API (images included). */
export interface OpenAIFunctionCallOutput {
  type: 'function_call_output';
  call_id: string;
  output: string | Array<{ type: 'input_text'; text: string } | { type: 'input_image'; image_url: string }>;
}

export function toOpenAIResponsesOutput(callId: string, result: ToolResult): OpenAIFunctionCallOutput {
  const hasImage = result.content.some((c) => c.type === 'image');
  const prefix = result.isError ? 'Error: ' : '';
  if (!hasImage) {
    return { type: 'function_call_output', call_id: callId, output: prefix + result.content.map((c) => (c as { text: string }).text).join('\n') };
  }
  return {
    type: 'function_call_output',
    call_id: callId,
    output: result.content.map((c, i) =>
      c.type === 'text'
        ? { type: 'input_text' as const, text: (i === 0 ? prefix : '') + c.text }
        : { type: 'input_image' as const, image_url: `data:${c.mimeType};base64,${c.data}` },
    ),
  };
}

/** A tool call as the OpenAI APIs return it: Chat Completions or Responses shape. */
export type OpenAIToolCall =
  | { id: string; type?: 'function'; function: { name: string; arguments: string } }
  | { type: 'function_call'; call_id: string; name: string; arguments: string };

/** Parse an OpenAI tool call's JSON `arguments`; a parse failure is returned as an error result. */
export async function callOpenAITool(
  toolset: Pick<ContainerToolset, 'call'>,
  call: OpenAIToolCall,
  options: { signal?: AbortSignal } = {},
): Promise<{ id: string; result: ToolResult }> {
  const { id, name, raw } = 'function' in call
    ? { id: call.id, name: call.function.name, raw: call.function.arguments }
    : { id: call.call_id, name: call.name, raw: call.arguments };
  let args: unknown;
  try {
    args = raw ? JSON.parse(raw) : {};
  } catch (err) {
    const error = { code: 'INVALID_ARGUMENTS', message: `arguments are not valid JSON: ${(err as Error).message}` };
    return { id, result: { content: [{ type: 'text', text: JSON.stringify({ error }) }], isError: true, structuredContent: { error } } };
  }
  return { id, result: await toolset.call(name, args, options) };
}

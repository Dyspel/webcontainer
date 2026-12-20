/**
 * The provider adapters (src/tools/adapters.ts): neutral definitions and
 * results to the Anthropic Messages API and OpenAI shapes, and back from
 * their tool calls. Pure: a stub toolset.
 */
import { describe, it, expect } from 'vitest';
import {
  toAnthropicTools, toAnthropicToolResult, runAnthropicToolUses,
  toOpenAITools, toOpenAIChatToolMessages, toOpenAIResponsesOutput, callOpenAITool,
} from '../src/tools/adapters.js';
import type { ToolDefinition, ToolResult } from '../src/tools/container-tools.js';

const defs: ToolDefinition[] = [{
  name: 'read_file',
  description: 'Read a file.',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
  annotations: { readOnlyHint: true },
}];

const textResult: ToolResult = { content: [{ type: 'text', text: 'hello' }], isError: false, structuredContent: { a: 1 } };
const imageResult: ToolResult = {
  content: [{ type: 'text', text: '{"width":10}' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }],
  isError: false,
};
const errorResult: ToolResult = { content: [{ type: 'text', text: '{"error":{}}' }], isError: true };

const stub = {
  calls: [] as Array<[string, unknown]>,
  async call(name: string, args: unknown): Promise<ToolResult> {
    this.calls.push([name, args]);
    return name === 'shot' ? imageResult : { content: [{ type: 'text', text: `${name}:${JSON.stringify(args)}` }], isError: false };
  },
};

describe('Anthropic adapter', () => {
  it('converts definitions to tools with input_schema', () => {
    expect(toAnthropicTools(defs)).toEqual([{ name: 'read_file', description: 'Read a file.', input_schema: defs[0].inputSchema }]);
  });

  it('converts results to tool_result blocks, images as base64 sources', () => {
    expect(toAnthropicToolResult('tu_1', textResult)).toEqual({ type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: 'hello' }] });
    expect(toAnthropicToolResult('tu_2', imageResult).content[1]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } });
    expect(toAnthropicToolResult('tu_3', errorResult).is_error).toBe(true);
  });

  it('runs the tool_use blocks of a message, in order', async () => {
    stub.calls = [];
    const blocks = await runAnthropicToolUses(stub, [
      { type: 'text', text: 'Let me look.' },
      { type: 'tool_use', id: 'a', name: 'read_file', input: { path: 'x' } },
      { type: 'tool_use', id: 'b', name: 'shot', input: {} },
    ]);
    expect(blocks.map((b) => b.tool_use_id)).toEqual(['a', 'b']);
    expect(blocks[0].content).toEqual([{ type: 'text', text: 'read_file:{"path":"x"}' }]);
    expect(blocks[1].content[1].type).toBe('image');
    expect(stub.calls).toEqual([['read_file', { path: 'x' }], ['shot', {}]]);
  });
});

describe('OpenAI adapter', () => {
  it('converts definitions for Chat Completions and for the Responses API', () => {
    expect(toOpenAITools(defs)).toEqual([{ type: 'function', function: { name: 'read_file', description: 'Read a file.', parameters: defs[0].inputSchema } }]);
    expect(toOpenAITools(defs, { api: 'responses' })).toEqual([{ type: 'function', name: 'read_file', description: 'Read a file.', parameters: defs[0].inputSchema }]);
  });

  it('answers a chat tool call with a tool message, and images in a user message', () => {
    expect(toOpenAIChatToolMessages('call_1', textResult)).toEqual([{ role: 'tool', tool_call_id: 'call_1', content: 'hello' }]);
    const withImage = toOpenAIChatToolMessages('call_2', imageResult);
    expect(withImage[0]).toEqual({ role: 'tool', tool_call_id: 'call_2', content: '{"width":10}' });
    expect(withImage[1]).toMatchObject({ role: 'user' });
    expect((withImage[1].content as any[])[1]).toEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } });
    expect(toOpenAIChatToolMessages('call_3', errorResult)[0].content).toMatch(/^Error: /);
  });

  it('answers a Responses function call with text, or input_text and input_image parts', () => {
    expect(toOpenAIResponsesOutput('c1', textResult)).toEqual({ type: 'function_call_output', call_id: 'c1', output: 'hello' });
    expect(toOpenAIResponsesOutput('c2', imageResult).output).toEqual([
      { type: 'input_text', text: '{"width":10}' },
      { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
    ]);
  });

  it('parses the JSON arguments of either call shape, and reports bad JSON as an error result', async () => {
    stub.calls = [];
    const chat = await callOpenAITool(stub, { id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } });
    expect(chat.id).toBe('c1');
    const responses = await callOpenAITool(stub, { type: 'function_call', call_id: 'c2', name: 'read_file', arguments: '' });
    expect(responses.id).toBe('c2');
    expect(stub.calls).toEqual([['read_file', { path: 'a' }], ['read_file', {}]]);
    const bad = await callOpenAITool(stub, { id: 'c3', function: { name: 'read_file', arguments: '{nope' } });
    expect(bad.result.isError).toBe(true);
    expect((bad.result.structuredContent as any).error.code).toBe('INVALID_ARGUMENTS');
  });
});

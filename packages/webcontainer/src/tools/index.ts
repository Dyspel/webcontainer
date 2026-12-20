/**
 * Tools for models: definitions, a dispatcher, and adapters for the
 * Anthropic and OpenAI APIs. See docs/API.md, "Tools for models".
 */
export {
  createContainerTools,
  ToolError,
  type ContainerToolset,
  type ContainerToolsOptions,
  type ToolAnnotations,
  type ToolCallOptions,
  type ToolContainer,
  type ToolContent,
  type ToolDefinition,
  type ToolResult,
} from './container-tools.js';
export {
  toAnthropicTools,
  toAnthropicToolResult,
  runAnthropicToolUses,
  toOpenAITools,
  toOpenAIChatToolMessages,
  toOpenAIResponsesOutput,
  callOpenAITool,
  type AnthropicTool,
  type AnthropicToolResultBlock,
  type AnthropicToolResultContent,
  type AnthropicToolUseBlock,
  type OpenAIChatTool,
  type OpenAIResponsesTool,
  type OpenAIChatMessage,
  type OpenAIFunctionCallOutput,
  type OpenAIToolCall,
} from './adapters.js';
export {
  applyPatch,
  applyHunks,
  parsePatch,
  PatchParseError,
  type ApplyPatchResult,
  type ApplyPatchOptions,
  type FilePatch,
  type Hunk,
  type HunkReport,
  type PatchFileResult,
  type PatchIO,
} from './patch.js';
export { validateSchema, type JsonSchema, type SchemaIssue } from './schema.js';

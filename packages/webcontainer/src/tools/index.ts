/**
 * Tools for models: definitions and a dispatcher. See docs/API.md, "Tools for models".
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

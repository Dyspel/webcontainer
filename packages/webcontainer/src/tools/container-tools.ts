/**
 * Tools a model can call to drive a container: definitions with JSON
 * Schemas and descriptions written for the model, and a dispatcher that
 * validates arguments, runs the call and returns content blocks (text, and
 * images for screenshots).
 *
 * Works with anything shaped like a container (`WebContainer`, the
 * isolated proxy, a fork, `bootNode()`): methods are looked up when used,
 * and tools whose methods a container lacks are left out.
 */
import type { ExecOptions, ExecProcess, ExecResult } from '../types.js';
import { validateSchema, type JsonSchema } from './schema.js';
import { applyPatch } from './patch.js';
import {
  DEFAULT_IGNORED_DIRS, PathError, decodeText, fromBase64, fsPath, makeFilter, sniffImage,
  toBase64, toProjectPath, truncateMiddle, walk, type WalkFs,
} from './files.js';

// ---------------------------------------------------------------------------
// Public types

/** MCP-style hints about what a tool does; clients may show or use them. */
export interface ToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** A provider-neutral tool definition. */
export interface ToolDefinition {
  name: string;
  title?: string;
  /** For the model: what it does, when to use it, what it returns, its limits. */
  description: string;
  /** JSON Schema (2020-12 subset) of the arguments object. */
  inputSchema: JsonSchema & { type: 'object' };
  annotations?: ToolAnnotations;
}

export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

/** What a call returns. `isError` marks a failure the model should act on. */
export interface ToolResult {
  content: ToolContent[];
  isError: boolean;
  /** The same result as data (also rendered in the text content). */
  structuredContent?: Record<string, unknown>;
}

/** The parts of a container the tools use. Every method but `fs` and `exec` is optional. */
export interface ToolContainer {
  readonly workdir?: string;
  fs: {
    readFile(path: string, encoding?: any): Promise<any>;
    writeFile(path: string, data: string | Uint8Array, options?: any): Promise<void>;
    readdir(path: string, options?: any): Promise<any>;
    mkdir(path: string, options?: any): Promise<any>;
    rm(path: string, options?: any): Promise<void>;
    rename(oldPath: string, newPath: string): Promise<void>;
  };
  exec(command: string, args: string[], options?: ExecOptions): Promise<ExecResult>;
  snapshot?(options?: { label?: string }): Promise<unknown>;
  restore?(id: string): Promise<unknown>;
  diff?(id: string, options?: { path?: string }): Promise<unknown>;
  listSnapshots?(): Promise<unknown>;
  deleteSnapshot?(id: string): Promise<boolean>;
  fork?(options?: { from?: string }): Promise<ToolContainer>;
  fetchPreview?(port: number, path?: string, init?: any): Promise<any>;
  previewLogs?(port: number, options?: any): Promise<any>;
  previewDom?(port: number, path?: string, options?: any): Promise<any>;
  screenshotPreview?(port: number, path?: string, options?: any): Promise<any>;
  teardown?(): unknown;
}

export interface ContainerToolsOptions {
  /** Only these tools (by name). */
  tools?: string[];
  /** Leave these tools out. */
  exclude?: string[];
  /** Leave out every tool that changes files or runs commands. */
  readOnly?: boolean;
  /** Characters of text in one result before it is cut (default 40 000). */
  maxOutputChars?: number;
  /** exec's default timeout in ms (default 120 000); a call may ask for up to `maxExecTimeoutMs`. */
  execTimeoutMs?: number;
  /** Longest timeout a call may ask for (default 600 000). */
  maxExecTimeoutMs?: number;
  /** Directory names list_files and search skip (default node_modules, .git). */
  ignoredDirs?: string[];
  /** Most forks alive at once (default 8). 0 leaves fork out. */
  maxForks?: number;
}

export interface ToolCallOptions {
  /** Abort the call: exec kills its process. */
  signal?: AbortSignal;
}

export interface ContainerToolset {
  /** The definitions, in a fixed order. */
  readonly tools: ToolDefinition[];
  /** Run a tool. Never throws: failures come back with `isError: true`. */
  call(name: string, args: unknown, options?: ToolCallOptions): Promise<ToolResult>;
  /** A container by the id the tools use: `'main'` or a fork's id. */
  getContainer(id?: string): ToolContainer | undefined;
  /** Kill the processes the tools left running and tear down the forks. */
  dispose(): Promise<void>;
}

/** A failure with a code a model (or program) can branch on. */
export class ToolError extends Error {
  readonly code: string;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;
  constructor(code: string, message: string, hint?: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.hint = hint;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Schemas

const str = (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'string', description, ...extra });
const int = (description: string, extra: JsonSchema = {}): JsonSchema => ({ type: 'integer', description, ...extra });
const bool = (description: string): JsonSchema => ({ type: 'boolean', description });
const strings = (description: string): JsonSchema => ({ type: 'array', items: { type: 'string' }, description });
const PORT = int('The port the server listens on inside the container, e.g. 5173 or 3000.', { minimum: 1, maximum: 65535 });
const PAGE_PATH = str('Path and query inside the server, e.g. "/" or "/about?x=1". Default "/".');
const SNAPSHOT_ID = str('A snapshot id from snapshot or list_snapshots, e.g. "snap-3".', { minLength: 1 });

function object(properties: Record<string, JsonSchema>, required: string[] = []): JsonSchema & { type: 'object' } {
  return { type: 'object', properties, required, additionalProperties: false };
}

const PATHS_NOTE = 'Paths are relative to the project root; a leading "/" or the absolute project path is accepted too.';

// ---------------------------------------------------------------------------
// The toolset

interface ToolImpl {
  def: ToolDefinition;
  /** Tool exists only when the container has these methods. */
  needs: string[];
  mutates: boolean;
  run(c: ToolContainer, args: any, ctx: CallContext): Promise<ToolResult>;
}

interface CallContext {
  containerId: string;
  signal?: AbortSignal;
}

const isFn = (o: unknown, name: string): boolean =>
  typeof o === 'object' && o !== null && typeof (o as Record<string, unknown>)[name] === 'function';

function textResult(text: string, structured?: Record<string, unknown>, isError = false): ToolResult {
  return { content: [{ type: 'text', text }], isError, ...(structured ? { structuredContent: structured } : {}) };
}

function jsonResult(data: Record<string, unknown>): ToolResult {
  return textResult(JSON.stringify(data, null, 2), data);
}

/** A thrown value as a ToolError. */
function asToolError(err: unknown): ToolError {
  if (err instanceof ToolError) return err;
  if (err instanceof PathError) return new ToolError('EINVAL', err.message);
  const e = err as { code?: unknown; message?: unknown } | null;
  const message = e && typeof e.message === 'string' ? e.message : String(err);
  const code = e && typeof e.code === 'string' ? e.code : (/\b(E[A-Z]{3,})\b/.exec(message)?.[1] ?? 'ERROR');
  const hints: Record<string, string> = {
    ENOENT: 'Check the path with list_files or search.',
    EISDIR: 'That is a directory; use list_files to see what is in it.',
    ENOTDIR: 'A part of the path is a file, not a directory.',
    ERR_PREVIEW_NO_SERVER: 'Start the server first, e.g. exec with waitForPort: true, and use the port it reports.',
    ERR_PREVIEW_UNAVAILABLE: 'There is no browser to load pages in here; use fetch_preview to request routes instead.',
    ERR_PREVIEW_NOT_INSTRUMENTED: 'The page is not HTML or blocks inline scripts; use fetch_preview for it.',
    ERR_PREVIEW_TIMEOUT: 'The server or page did not answer in time; check preview_logs and the server output.',
  };
  return new ToolError(code, message, hints[code]);
}

function errorResult(err: unknown): ToolResult {
  const e = asToolError(err);
  const error: Record<string, unknown> = { code: e.code, message: e.message };
  if (e.hint) error.hint = e.hint;
  if (e.details) Object.assign(error, e.details);
  return textResult(JSON.stringify({ error }, null, 2), { error }, true);
}

/**
 * Tools for `container`: `{ tools, call }`. Give `tools` to a model (or
 * through `toAnthropicTools` / `toOpenAITools`), and pass each tool call
 * it makes to `call(name, args)`.
 */
export function createContainerTools(container: ToolContainer, options: ContainerToolsOptions = {}): ContainerToolset {
  if (!container || typeof container !== 'object' || !isFn(container.fs, 'readFile') || !isFn(container, 'exec')) {
    throw new TypeError('createContainerTools: expected a container (an object with fs and exec)');
  }
  const maxOut = options.maxOutputChars ?? 40_000;
  const execTimeout = options.execTimeoutMs ?? 120_000;
  const maxExecTimeout = Math.max(execTimeout, options.maxExecTimeoutMs ?? 600_000);
  const ignoredDirs = options.ignoredDirs ?? DEFAULT_IGNORED_DIRS;
  const maxForks = options.maxForks ?? 8;

  const containers = new Map<string, ToolContainer>([['main', container]]);
  const processes = new Map<string, { handle: ExecProcess; containerId: string; command: string }>();
  let nextFork = 1;
  let nextProc = 1;

  const workdirOf = (c: ToolContainer): string => (typeof c.workdir === 'string' ? c.workdir : '');
  const pathOf = (c: ToolContainer, p: string): string => toProjectPath(p, workdirOf(c));

  // -- exec ------------------------------------------------------------------

  const renderExec = (r: ExecResult, extra: Record<string, unknown> = {}): ToolResult => {
    const budget = Math.max(1000, maxOut - 2000);
    const errShare = r.stdout.length + r.stderr.length === 0 ? 0.5 : Math.max(0.25, Math.min(0.75, r.stderr.length / (r.stdout.length + r.stderr.length)));
    const out = truncateMiddle(r.stdout, Math.floor(budget * (1 - errShare)) || budget);
    const err = truncateMiddle(r.stderr, Math.floor(budget * errShare) || budget);
    const meta: Record<string, unknown> = {
      exitCode: r.exitCode,
      signal: r.signal,
      timedOut: r.timedOut,
      running: r.running,
      durationMs: r.durationMs,
      ...extra,
      files: r.files,
      ports: r.ports,
      errors: r.errors.slice(0, 50),
    };
    if (r.errors.length > 50) meta.moreErrors = r.errors.length - 50;
    const truncated = { stdout: r.truncated.stdout || out.truncated, stderr: r.truncated.stderr || err.truncated };
    if (truncated.stdout || truncated.stderr) meta.truncated = truncated;
    const text =
      JSON.stringify(meta, null, 2) +
      `\n--- stdout ---\n${out.text || '(empty)'}` +
      `\n--- stderr ---\n${err.text || '(empty)'}`;
    return textResult(text, { ...meta, stdout: out.text, stderr: err.text });
  };

  const tools: ToolImpl[] = [
    {
      needs: [],
      mutates: true,
      def: {
        name: 'exec',
        title: 'Run a command',
        description:
          'Run a shell command in the container and return its exit code, stdout and stderr (apart), the files it created, modified or deleted, the ports it opened and the errors parsed from its output (file, line, column, message).\n' +
          'The container is a Linux-like environment running in WebAssembly with node, npm, npx, git and a POSIX shell (pipes, &&, redirects, cd). Use it to install packages (npm install), run scripts, builds, tests and type checks.\n' +
          '`command` is a shell command line; with `args` it is a program run directly with those arguments. stdin is closed unless you pass `stdin`, so prompts get end-of-input: pass flags like --yes. A command is killed after `timeoutMs` (default ' + execTimeout + ').\n' +
          'For a server that keeps running (npm run dev, vite, next dev), set waitForPort: true: the call returns as soon as a port opens, with `process` (an id for stop_process) and the port; then use fetch_preview, preview_logs, preview_dom or screenshot_preview on that port. Without waitForPort such a command runs until the timeout.\n' +
          'Output beyond the limit is cut in the middle, marked "[... N characters omitted ...]".',
        inputSchema: object({
          command: str('The shell command line, e.g. "npm test -- --run" or "ls -la src". With `args`, the program to run.', { minLength: 1 }),
          args: strings('Run `command` as a program with these arguments, without a shell.'),
          cwd: str('Working directory, relative to the project root. Default: the project root.'),
          env: { type: 'object', additionalProperties: { type: 'string' }, description: 'Extra environment variables.' },
          stdin: str('Text written to stdin before it is closed.'),
          timeoutMs: int(`Kill the command after this many milliseconds (default ${execTimeout}, at most ${maxExecTimeout}). With waitForPort, the time allowed for the port to open.`, { minimum: 1, maximum: maxExecTimeout }),
          waitForPort: { type: ['boolean', 'integer'], description: 'true: return as soon as any port opens and leave the process running; a number: wait for that port.' },
        }, ['command']),
        annotations: { destructiveHint: true, openWorldHint: true },
      },
      async run(c, a, ctx) {
        const timeout = Math.min(a.timeoutMs ?? execTimeout, maxExecTimeout);
        const opts: ExecOptions = { timeout, signal: ctx.signal, maxOutput: Math.max(maxOut * 4, 200_000) };
        if (a.cwd !== undefined) opts.cwd = pathOf(c, a.cwd) || '.';
        if (a.env) opts.env = a.env;
        if (a.stdin !== undefined) opts.stdin = a.stdin;
        if (a.waitForPort !== undefined && a.waitForPort !== false) opts.waitForPort = a.waitForPort;
        const r = a.args !== undefined
          ? await c.exec(a.command, a.args, opts)
          : await (c.exec as unknown as (cmd: string, o: ExecOptions) => Promise<ExecResult>).call(c, a.command, opts);
        const extra: Record<string, unknown> = {};
        if (r.running && r.process) {
          const id = `proc-${nextProc++}`;
          processes.set(id, { handle: r.process, containerId: ctx.containerId, command: a.command });
          void r.process.result.then(() => { /* kept so stop_process can report it */ }, () => {});
          extra.process = id;
          extra.note = `The process keeps running. Stop it with stop_process {"process": "${id}"}.`;
        } else if (r.timedOut) {
          extra.note = 'Killed: it ran past timeoutMs. For a server, use waitForPort; for a long build, raise timeoutMs.';
        }
        return renderExec(r, extra);
      },
    },
    {
      needs: [],
      mutates: true,
      def: {
        name: 'stop_process',
        title: 'Stop a running process',
        description:
          'Stop a process that exec left running (started with waitForPort) and return its final result: exit code, all of its output since it started, and the files it changed. Use it to stop a dev server before starting another, or to read the output of one that exited.',
        inputSchema: object({ process: str('The id exec returned, e.g. "proc-1".', { minLength: 1 }) }, ['process']),
        annotations: { destructiveHint: true, idempotentHint: true },
      },
      async run(_c, a) {
        const entry = processes.get(a.process);
        if (!entry) {
          throw new ToolError('ENOENT', `no running process ${JSON.stringify(a.process)}`,
            processes.size ? `Known: ${[...processes.keys()].join(', ')}.` : 'No process is running; exec with waitForPort starts one.');
        }
        entry.handle.kill();
        const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000));
        const r = await Promise.race([entry.handle.result, timeout]);
        processes.delete(a.process);
        if (!r) throw new ToolError('ETIMEDOUT', `process ${a.process} did not exit within 10 s of being killed`);
        return renderExec(r, { process: a.process, stopped: true });
      },
    },

    // -- files ---------------------------------------------------------------
    {
      needs: [],
      mutates: false,
      def: {
        name: 'read_file',
        title: 'Read a file',
        description:
          'Read a text file. Returns its lines, by default from the start up to 2000 lines or ' + maxOut + ' characters; when there is more, the result says so and gives `nextStartLine` to continue. Use startLine/lineCount to read part of a large file (e.g. around a line an error points at). Images (PNG, JPEG, GIF, WebP) are returned as images; other binary files are described, not shown. ' + PATHS_NOTE,
        inputSchema: object({
          path: str('The file to read, e.g. "src/App.tsx".', { minLength: 1 }),
          startLine: int('First line to return, 1-based. Default 1.', { minimum: 1 }),
          lineCount: int('Most lines to return. Default 2000.', { minimum: 1 }),
          lineNumbers: bool('Prefix each line with its number and a tab (like cat -n). Default false. Do not copy the numbers into edits.'),
        }, ['path']),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async run(c, a) {
        const p = pathOf(c, a.path);
        if (!p) throw new ToolError('EISDIR', 'the project root is a directory', 'Use list_files to see what is in it.');
        const bytes = toBytes(await c.fs.readFile(fsPath(p)));
        const text = decodeText(bytes);
        if (text === null) {
          const mime = sniffImage(bytes);
          if (mime && bytes.length <= 5 * 1024 * 1024) {
            const info = { path: p, bytes: bytes.length, mimeType: mime };
            return { content: [{ type: 'text', text: JSON.stringify(info) }, { type: 'image', data: toBase64(bytes), mimeType: mime }], isError: false, structuredContent: info };
          }
          return jsonResult({ path: p, binary: true, bytes: bytes.length, ...(mime ? { mimeType: mime } : {}), note: 'A binary file: its contents are not shown. Inspect it with exec if you need to (e.g. node -e).' });
        }
        const all = text.length === 0 ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);
        const start = (a.startLine ?? 1) - 1;
        const want = a.lineCount ?? 2000;
        if (start > 0 && start >= all.length) {
          throw new ToolError('EINVAL', `startLine ${a.startLine} is past the end: the file has ${all.length} lines`);
        }
        const out: string[] = [];
        let size = 0, cut = false;
        for (let i = start; i < Math.min(all.length, start + want); i++) {
          const line = a.lineNumbers ? `${i + 1}\t${all[i]}` : all[i];
          if (size + line.length + 1 > maxOut && out.length > 0) { cut = true; break; }
          out.push(line.length > maxOut ? line.slice(0, maxOut) + ' [... line cut ...]' : line);
          size += line.length + 1;
        }
        const end = start + out.length;
        const more = end < all.length;
        const meta: Record<string, unknown> = { path: p, totalLines: all.length, startLine: all.length ? start + 1 : 0, endLine: end };
        if (more) meta.nextStartLine = end + 1;
        if (cut) meta.cutAt = 'size';
        const header = all.length === 0
          ? `[${p}: empty file]`
          : `[${p}: lines ${start + 1}-${end} of ${all.length}${more ? `; more: read_file with startLine ${end + 1}` : ''}]`;
        return textResult(`${header}\n${out.join('\n')}`, { ...meta, content: out.join('\n') });
      },
    },
    {
      needs: [],
      mutates: true,
      def: {
        name: 'write_file',
        title: 'Write a file',
        description:
          'Create a file or replace its whole contents; missing parent directories are created. Use it for new files and full rewrites; for changing part of an existing file, apply_patch is shorter and safer. Returns the path, the size and whether it created the file. ' + PATHS_NOTE,
        inputSchema: object({
          path: str('The file to write, e.g. "src/utils/format.ts".', { minLength: 1 }),
          content: str('The complete new contents.'),
          encoding: { type: 'string', enum: ['utf8', 'base64'], description: '"base64" to write binary data given as base64. Default "utf8".' },
        }, ['path', 'content']),
        annotations: { destructiveHint: true, idempotentHint: true },
      },
      async run(c, a) {
        const p = pathOf(c, a.path);
        if (!p) throw new ToolError('EISDIR', 'the project root is a directory');
        const existed = await exists(c, p);
        const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
        if (dir) await c.fs.mkdir(fsPath(dir), { recursive: true });
        const data = a.encoding === 'base64' ? fromBase64(a.content) : a.content;
        await c.fs.writeFile(fsPath(p), data);
        const bytes = typeof data === 'string' ? new TextEncoder().encode(data).length : data.length;
        return jsonResult({ path: p, bytes, created: !existed });
      },
    },
    {
      needs: [],
      mutates: true,
      def: {
        name: 'apply_patch',
        title: 'Edit files with a patch',
        description:
          'Edit files by applying a patch: the usual way to change existing files. Accepts a unified diff as `git diff` prints it (any number of files; "--- a/path" / "+++ b/path" headers, "@@ -l,s +l,s @@" hunks with context lines starting with a space, removed lines with "-", added with "+"; "--- /dev/null" creates a file, "+++ /dev/null" deletes one, "rename from/to" renames) or a "*** Begin Patch" block (*** Update File / *** Add File / *** Delete File / *** Move to, "@@ anchor" lines).\n' +
          'Give 3 lines of unchanged context around each change, copied exactly from the file. Line numbers in @@ headers are hints: a hunk is found at the nearest place its lines match, then ignoring whitespace, then with up to 2 context lines at each end not matching (fuzz). Wrong line counts are tolerated. The file\'s line endings and final newline are kept.\n' +
          'All or nothing: if any hunk does not fit, no file is changed and the result lists each failed hunk with the lines it expected and the closest lines in the file. Then re-read the file and send a corrected patch. ' + PATHS_NOTE,
        inputSchema: object({
          patch: str('The patch text.', { minLength: 1 }),
          dryRun: bool('Check that the patch applies and report what it would do, without writing.'),
        }, ['patch']),
        annotations: { destructiveHint: true },
      },
      async run(c, a) {
        const r = await applyPatch(a.patch, {
          read: async (p) => {
            if (!p) return null;
            let raw: unknown;
            try {
              raw = await c.fs.readFile(fsPath(p));
            } catch (err) {
              if (isNotFound(err)) return null;
              throw err;
            }
            const text = decodeText(toBytes(raw));
            if (text === null) throw new ToolError('EBINARY', `${p} is a binary file; patches only edit text files`);
            return text;
          },
        }, { normalizePath: (p) => pathOf(c, p) });
        const files = r.files.map((f) => {
          const o: Record<string, unknown> = { path: f.path, action: f.action };
          if (f.from) o.from = f.from;
          const notes = f.hunks.filter((h) => h.applied && (h.offset || h.fuzz || h.whitespace))
            .map((h) => `hunk ${h.hunk} at line ${h.line}${h.offset ? ` (offset ${h.offset > 0 ? '+' : ''}${h.offset})` : ''}${h.fuzz ? `, fuzz ${h.fuzz}` : ''}${h.whitespace ? `, whitespace ignored` : ''}`);
          if (f.hunks.length) o.hunks = f.hunks.length;
          if (notes.length) o.notes = notes;
          const failed = f.hunks.filter((h) => !h.applied);
          if (failed.length) o.failedHunks = failed.map(({ hunk, header, error, expected, closest }) => ({ hunk, header, error, expected, closest }));
          if (f.error && !failed.length) o.error = f.error;
          return o;
        });
        if (!r.ok) {
          throw new ToolError('PATCH_FAILED', `the patch was not applied (nothing was changed): ${r.errors.length} problem${r.errors.length === 1 ? '' : 's'}`,
            'Re-read the files involved and send a corrected patch.', { problems: r.errors, files });
        }
        if (!a.dryRun) {
          for (const f of r.files) {
            if (f.action === 'deleted') await c.fs.rm(fsPath(f.path), { force: true });
            else if (f.action === 'renamed' && f.content !== undefined) {
              await writeText(c, f.path, f.content);
              await c.fs.rm(fsPath(f.from!), { force: true });
            } else if (f.content !== undefined && f.action !== 'unchanged') await writeText(c, f.path, f.content);
          }
        }
        return jsonResult({ applied: !a.dryRun, ...(a.dryRun ? { dryRun: true } : {}), files });
      },
    },
    {
      needs: [],
      mutates: false,
      def: {
        name: 'list_files',
        title: 'List files',
        description:
          'List the files and directories under a path, recursively (directories end with "/"), sorted. node_modules and .git are shown but not entered unless includeIgnored is true. Filter with glob patterns: a pattern without "/" matches names at any depth ("*.ts"), one with "/" matches paths from the project root ("src/**/*.test.ts"). Returns at most `limit` entries (default 500) and says when there were more. ' + PATHS_NOTE,
        inputSchema: object({
          path: str('Directory to list. Default: the project root.'),
          maxDepth: int('How many directory levels to go down; 1 lists only the directory itself. Default: no limit.', { minimum: 1 }),
          include: strings('Only files matching any of these globs, e.g. ["*.ts", "*.tsx"]. Directories are then not listed.'),
          exclude: strings('Leave out files and directories matching any of these globs, e.g. ["dist", "*.map"].'),
          includeIgnored: bool('Also go into node_modules and .git. Default false.'),
          limit: int('Most entries to return (default 500, at most 5000).', { minimum: 1, maximum: 5000 }),
        }),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async run(c, a) {
        const root = a.path === undefined ? '' : pathOf(c, a.path);
        const limit = a.limit ?? 500;
        const filter = makeFilter({ include: a.include, exclude: a.exclude });
        const onlyFiles = (a.include?.length ?? 0) > 0;
        if (root) await assertDir(c, root);
        const entries: string[] = [];
        let more = false;
        await walk(c.fs as WalkFs, root, {
          ignoredDirs, includeIgnored: a.includeIgnored === true, maxDepth: a.maxDepth, filter,
          visit: (e) => {
            if (e.type === 'dir' && onlyFiles) return;
            if (entries.length >= limit) { more = true; return false; }
            const rel = root ? e.path.slice(root.length + 1) : e.path;
            entries.push(e.type === 'dir' ? `${rel}/${e.ignored ? ' (not listed)' : ''}` : rel);
          },
        });
        const header = `[${root || '.'}: ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}${more ? `, more not shown: raise limit or narrow with path/include` : ''}; paths relative to ${root || 'the project root'}]`;
        return textResult(`${header}\n${entries.join('\n')}`, { path: root || '.', entries, truncated: more });
      },
    },
    {
      needs: [],
      mutates: false,
      def: {
        name: 'search',
        title: 'Search file contents',
        description:
          'Search the text of files for a string or a regular expression, like ripgrep. Returns matching lines as "file:line:column: text" (1-based), at most `maxResults` (default 100). node_modules, .git and binary files are skipped by default. Filter files with include/exclude globs ("*.ts", "src/**"). Use it to find where something is defined or used before reading or editing. ' + PATHS_NOTE,
        inputSchema: object({
          query: str('The text to find, or a JavaScript regular expression when regex is true.', { minLength: 1 }),
          regex: bool('Treat query as a regular expression (JavaScript syntax). Default false: literal text.'),
          ignoreCase: bool('Match regardless of case. Default false.'),
          path: str('File or directory to search. Default: the project root.'),
          include: strings('Only files matching any of these globs.'),
          exclude: strings('Skip files and directories matching any of these globs.'),
          includeIgnored: bool('Also search node_modules and .git. Default false.'),
          maxResults: int('Most matching lines to return (default 100, at most 1000).', { minimum: 1, maximum: 1000 }),
        }, ['query']),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async run(c, a) {
        let re: RegExp;
        try {
          re = new RegExp(a.regex ? a.query : a.query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), a.ignoreCase ? 'i' : '');
        } catch (err) {
          throw new ToolError('EINVAL', `not a valid regular expression: ${(err as Error).message}`, 'Escape special characters, or set regex: false.');
        }
        const root = a.path === undefined ? '' : pathOf(c, a.path);
        const max = a.maxResults ?? 100;
        const filter = makeFilter({ include: a.include, exclude: a.exclude });
        const matches: Array<{ file: string; line: number; column: number; text: string }> = [];
        let filesSearched = 0, skippedLarge = 0, more = false;
        const deadline = Date.now() + 20_000;
        let timedOut = false;
        const searchFile = async (p: string) => {
          let raw: unknown;
          try { raw = await c.fs.readFile(fsPath(p)); } catch { return; }
          const bytes = toBytes(raw);
          if (bytes.length > 4 * 1024 * 1024) { skippedLarge++; return; }
          const text = decodeText(bytes);
          if (text === null) return;
          filesSearched++;
          const lines = text.split('\n');
          for (let i = 0; i < lines.length; i++) {
            const line = lines[i].replace(/\r$/, '');
            const m = re.exec(line);
            if (!m) continue;
            if (matches.length >= max) { more = true; return; }
            let shown = line;
            if (shown.length > 300) {
              const from = Math.max(0, m.index - 100);
              shown = (from > 0 ? '...' : '') + line.slice(from, from + 300) + (from + 300 < line.length ? '...' : '');
            }
            matches.push({ file: p, line: i + 1, column: m.index + 1, text: shown });
          }
        };
        const single = root ? await isFile(c, root) : false;
        if (single) await searchFile(root);
        else {
          if (root) await assertDir(c, root);
          const files: string[] = [];
          await walk(c.fs as WalkFs, root, {
            ignoredDirs, includeIgnored: a.includeIgnored === true, filter,
            visit: (e) => { if (e.type === 'file') files.push(e.path); },
            shouldStop: () => Date.now() > deadline,
          });
          for (const f of files) {
            if (more) break;
            if (Date.now() > deadline) { timedOut = true; break; }
            await searchFile(f);
          }
        }
        const lines = matches.map((m) => `${m.file}:${m.line}:${m.column}: ${m.text}`);
        const notes: string[] = [];
        if (more) notes.push(`more matches not shown: narrow the search or raise maxResults`);
        if (timedOut) notes.push('stopped after 20 s: narrow the search with path or include');
        if (skippedLarge) notes.push(`${skippedLarge} files over 4 MB skipped`);
        const header = `[${matches.length} match${matches.length === 1 ? '' : 'es'} in ${filesSearched} file${filesSearched === 1 ? '' : 's'} searched${notes.length ? '; ' + notes.join('; ') : ''}]`;
        return textResult(matches.length ? `${header}\n${lines.join('\n')}` : header, {
          matches, filesSearched, truncated: more || timedOut, ...(notes.length ? { notes } : {}),
        });
      },
    },

    // -- previews ------------------------------------------------------------
    {
      needs: ['fetchPreview'],
      mutates: false,
      def: {
        name: 'fetch_preview',
        title: 'Request a route from a server',
        description:
          'Send an HTTP request to a server running in the container (started with exec and waitForPort) and return the status, headers and body, like curl. Works for any route: pages, JSON APIs, assets. The body is the server\'s own output (no scripts run): use preview_dom to see a page after its JavaScript ran. Text bodies are cut at maxBodyChars; images are returned as images; other binary bodies are described.',
        inputSchema: object({
          port: PORT,
          path: PAGE_PATH,
          method: str('HTTP method. Default GET.'),
          headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Request headers.' },
          body: str('Request body (for POST, PUT, PATCH).'),
          timeoutMs: int('Default 30000.', { minimum: 1, maximum: 300_000 }),
          maxBodyChars: int(`Characters of a text body to return (default ${Math.min(20_000, maxOut)}).`, { minimum: 1 }),
        }, ['port']),
        annotations: { readOnlyHint: false, openWorldHint: false },
      },
      async run(c, a) {
        const init: Record<string, unknown> = {};
        if (a.method) init.method = a.method;
        if (a.headers) init.headers = a.headers;
        if (a.body !== undefined) init.body = a.body;
        if (a.timeoutMs) init.timeoutMs = a.timeoutMs;
        const r = await c.fetchPreview!(a.port, a.path ?? '/', init);
        const { body, ...meta } = r as { body: string } & Record<string, unknown>;
        const contentType = String((meta.headers as Record<string, string> | undefined)?.['content-type'] ?? '');
        if (meta.bodyEncoding === 'base64') {
          const mime = /^image\/(png|jpeg|gif|webp)\b/.exec(contentType)?.[0];
          if (mime && body.length <= 7 * 1024 * 1024) {
            return { content: [{ type: 'text', text: JSON.stringify(meta, null, 2) }, { type: 'image', data: body, mimeType: mime }], isError: false, structuredContent: meta };
          }
          const info = { ...meta, body: undefined, note: 'Binary body, not shown.' };
          return jsonResult(info);
        }
        const cut = truncateMiddle(body, Math.min(a.maxBodyChars ?? Math.min(20_000, maxOut), maxOut));
        const out = { ...meta, ...(cut.truncated ? { bodyCut: true } : {}) };
        return textResult(`${JSON.stringify(out, null, 2)}\n--- body ---\n${cut.text}`, { ...out, body: cut.text });
      },
    },
    {
      needs: ['previewLogs'],
      mutates: false,
      def: {
        name: 'preview_logs',
        title: 'Read a page\'s console and network log',
        description:
          'Read what the preview pages of a port logged, like the browser devtools: console messages (with their source location), uncaught errors and unhandled rejections (with stacks), network requests (status, failures, duration) and page loads. Only pages loaded after observation started are covered: load one with preview_dom or screenshot_preview first if none is open. Pass the previous lastSeq as `since` to get only new records. Use it after a change to check the app for runtime errors.',
        inputSchema: object({
          port: PORT,
          since: int('Only records after this sequence number (the lastSeq of a previous call).', { minimum: 0 }),
          kinds: { type: 'array', items: { type: 'string', enum: ['console', 'error', 'network', 'page'] }, description: 'Only these kinds of records.' },
          levels: { type: 'array', items: { type: 'string', enum: ['log', 'info', 'warn', 'error', 'debug', 'trace'] }, description: 'Console records of these levels only.' },
          limit: int('Most records, oldest first (default 100).', { minimum: 1, maximum: 1000 }),
          tail: int('Instead: the newest this many records.', { minimum: 1, maximum: 1000 }),
        }, ['port']),
        annotations: { readOnlyHint: true },
      },
      async run(c, a) {
        const { port, ...rest } = a;
        const r = await c.previewLogs!(port, { limit: 100, ...rest });
        return jsonResult(r as Record<string, unknown>);
      },
    },
    {
      needs: ['previewDom'],
      mutates: false,
      def: {
        name: 'preview_dom',
        title: 'Read a page\'s rendered DOM',
        description:
          'Load a page of a server running in the container in a browser and return its live DOM after its scripts ran (HTML, or the visible text with text: true), optionally only the elements matching a CSS selector. Use it to check what a client-rendered app actually shows. With `path`, that route is loaded; without it, the page already open for the port is read (or "/" is loaded).',
        inputSchema: object({
          port: PORT,
          path: PAGE_PATH,
          selector: str('A CSS selector: only the matching elements, e.g. "main" or "#root .error".'),
          text: bool('Return the visible text (innerText) instead of HTML.'),
          maxLength: int(`Characters to return (default ${Math.min(20_000, maxOut)}).`, { minimum: 1 }),
        }, ['port']),
        annotations: { readOnlyHint: true },
      },
      async run(c, a) {
        const opts: Record<string, unknown> = { maxLength: Math.min(a.maxLength ?? Math.min(20_000, maxOut), maxOut) };
        if (a.selector) opts.selector = a.selector;
        if (a.text) opts.text = true;
        const r = await c.previewDom!(a.port, a.path, opts) as Record<string, unknown> & { content: string };
        const { content, ...meta } = r;
        return textResult(`${JSON.stringify(meta, null, 2)}\n--- ${meta.format === 'text' ? 'text' : 'html'} ---\n${content}`, r);
      },
    },
    {
      needs: ['screenshotPreview'],
      mutates: false,
      def: {
        name: 'screenshot_preview',
        title: 'Screenshot a page',
        description:
          'Take a PNG screenshot of a page of a server running in the container and return it as an image, to check layout and styling. With `path`, that route is loaded; without it, the open page (or "/"). In a browser host the image is re-rendered from the DOM (fidelity "approximate": iframes, video and cross-origin images may be missing; `notes` says what); with Playwright it is real pixels. Keep the size modest (default 1280x800); a fullPage image taller than about 8000 px may be rejected by the model API.',
        inputSchema: object({
          port: PORT,
          path: PAGE_PATH,
          width: int('Viewport width in CSS pixels (default 1280).', { minimum: 100, maximum: 4000 }),
          height: int('Viewport height in CSS pixels (default 800).', { minimum: 100, maximum: 4000 }),
          fullPage: bool('Capture the whole scrollable page, not only the viewport.'),
        }, ['port']),
        annotations: { readOnlyHint: true },
      },
      async run(c, a) {
        const opts: Record<string, unknown> = {};
        if (a.width) opts.width = a.width;
        if (a.height) opts.height = a.height;
        if (a.fullPage) opts.fullPage = true;
        const r = await c.screenshotPreview!(a.port, a.path, opts) as Record<string, unknown> & { data: string; mimeType: string };
        const { data, ...meta } = r;
        return { content: [{ type: 'text', text: JSON.stringify(meta, null, 2) }, { type: 'image', data, mimeType: r.mimeType || 'image/png' }], isError: false, structuredContent: meta };
      },
    },

    // -- checkpoints ---------------------------------------------------------
    {
      needs: ['snapshot'],
      mutates: false,
      def: {
        name: 'snapshot',
        title: 'Save a checkpoint',
        description:
          'Save the whole filesystem as a checkpoint and return its id. Instant and cheap whatever the project size (copy-on-write), so take one before a risky change (an upgrade, a refactor, a big patch) and restore it if things go wrong. Running processes are not part of it.',
        inputSchema: object({ label: str('A short name for it, shown by list_snapshots.') }),
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      async run(c, a) {
        return jsonResult(await c.snapshot!(a.label ? { label: a.label } : undefined) as Record<string, unknown>);
      },
    },
    {
      needs: ['restore'],
      mutates: true,
      def: {
        name: 'restore',
        title: 'Restore a checkpoint',
        description:
          'Roll the whole filesystem back to a checkpoint taken with snapshot, undoing every change since (files written, packages installed, files deleted). The checkpoint stays available. Running processes keep running and see the restored files; a dev server reloads. Returns how many paths were added, modified and deleted by the restore.',
        inputSchema: object({ id: SNAPSHOT_ID }, ['id']),
        annotations: { destructiveHint: true, idempotentHint: true },
      },
      async run(c, a) {
        return jsonResult(await c.restore!(a.id) as Record<string, unknown>);
      },
    },
    {
      needs: ['diff'],
      mutates: false,
      def: {
        name: 'diff',
        title: 'List changes since a checkpoint',
        description:
          'List the paths added, modified and deleted in the project since a checkpoint, project-relative and sorted. Paths only, not contents: read_file a path to see it now. Use `path` to look at one directory (e.g. "src"); node_modules changes are included unless you narrow it.',
        inputSchema: object({ id: SNAPSHOT_ID, path: str('Only changes at or under this path.') }, ['id']),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async run(c, a) {
        const r = await c.diff!(a.id, a.path ? { path: fsPath(pathOf(c, a.path)) } : undefined) as { added: string[]; modified: string[]; deleted: string[] };
        const cap = 500;
        const out: Record<string, unknown> = { id: a.id };
        for (const k of ['added', 'modified', 'deleted'] as const) {
          out[k] = r[k].slice(0, cap);
          if (r[k].length > cap) out[`${k}More`] = r[k].length - cap;
        }
        return jsonResult(out);
      },
    },
    {
      needs: ['listSnapshots'],
      mutates: false,
      def: {
        name: 'list_snapshots',
        title: 'List checkpoints',
        description: 'List the checkpoints of the container, oldest first: id, label, when it was taken.',
        inputSchema: object({}),
        annotations: { readOnlyHint: true, idempotentHint: true },
      },
      async run(c) {
        return jsonResult({ snapshots: await c.listSnapshots!() });
      },
    },
    {
      needs: ['deleteSnapshot'],
      mutates: true,
      def: {
        name: 'delete_snapshot',
        title: 'Delete a checkpoint',
        description: 'Forget a checkpoint you no longer need, releasing the memory it held. Returns whether it existed.',
        inputSchema: object({ id: SNAPSHOT_ID }, ['id']),
        annotations: { destructiveHint: true, idempotentHint: true },
      },
      async run(c, a) {
        return jsonResult({ id: a.id, deleted: await c.deleteSnapshot!(a.id) });
      },
    },
  ];

  // -- forks -------------------------------------------------------------------
  const forkable = maxForks > 0 && isFn(container, 'fork');
  if (forkable) {
    tools.push(
      {
        needs: ['fork'],
        mutates: true,
        def: {
          name: 'fork',
          title: 'Fork the container',
          description:
            'Make an independent copy of the container (instantly, copy-on-write) and return its id. Pass that id as `container` to any other tool to work in the copy: try an alternative approach there without touching the original, and discard_fork it when done. Only files are copied: the fork has no running processes and its own ports. `from` starts it from a checkpoint instead of the current files. At most ' + maxForks + ' forks at once.',
          inputSchema: object({ from: str('Start from this checkpoint id instead of the current files.') }),
          annotations: { destructiveHint: false },
        },
        async run(c, a, ctx) {
          const live = containers.size - 1;
          if (live >= maxForks) {
            throw new ToolError('ELIMIT', `already ${live} forks (the limit is ${maxForks})`, 'discard_fork one you no longer need.');
          }
          const child = await c.fork!(a.from ? { from: a.from } : undefined);
          const id = `fork-${nextFork++}`;
          containers.set(id, child);
          return jsonResult({ container: id, parent: ctx.containerId, ...(a.from ? { from: a.from } : {}), note: `Pass "container": "${id}" to other tools to work in it.` });
        },
      },
      {
        needs: ['fork'],
        mutates: true,
        def: {
          name: 'discard_fork',
          title: 'Discard a fork',
          description: 'Tear down a fork made with fork: its processes stop and its files are gone. The original container is not affected. To keep a fork\'s work, copy the files you need (read_file there, write_file here) or apply the same patch here first.',
          inputSchema: object({ container: str('The fork id, e.g. "fork-1".', { minLength: 1 }) }, ['container']),
          annotations: { destructiveHint: true, idempotentHint: true },
        },
        async run(_c, a) {
          if (a.container === 'main') throw new ToolError('EINVAL', 'the main container cannot be discarded');
          const child = containers.get(a.container);
          if (!child) throw new ToolError('ENOENT', `no fork ${JSON.stringify(a.container)}`);
          for (const [id, p] of processes) if (p.containerId === a.container) { p.handle.kill(); processes.delete(id); }
          containers.delete(a.container);
          await child.teardown?.();
          return jsonResult({ container: a.container, discarded: true });
        },
      },
    );
    // Every other tool can work in a fork.
    for (const t of tools) {
      if (t.def.name === 'fork' || t.def.name === 'discard_fork' || t.def.name === 'stop_process') continue;
      t.def.inputSchema.properties!.container = str('Which container to act on: "main" (the default) or a fork id returned by fork.');
    }
    const forkTool = tools.find((t) => t.def.name === 'fork')!;
    forkTool.def.inputSchema.properties!.container = str('The container to copy: "main" (the default) or another fork id.');
  }

  // -- selection ---------------------------------------------------------------
  const wanted = options.tools ? new Set(options.tools) : null;
  const excluded = new Set(options.exclude ?? []);
  const active = tools.filter((t) =>
    t.needs.every((m) => isFn(container, m)) &&
    (!wanted || wanted.has(t.def.name)) &&
    !excluded.has(t.def.name) &&
    !(options.readOnly && t.mutates),
  );
  if (options.readOnly) {
    for (const t of active) {
      if (t.def.inputSchema.properties?.container) delete t.def.inputSchema.properties.container;
    }
  }
  const byName = new Map(active.map((t) => [t.def.name, t]));

  const capResult = (r: ToolResult): ToolResult => {
    const limit = maxOut + 4000;
    for (const part of r.content) {
      if (part.type === 'text' && part.text.length > limit) part.text = truncateMiddle(part.text, limit).text;
    }
    return r;
  };

  return {
    tools: active.map((t) => t.def),
    getContainer: (id = 'main') => containers.get(id),
    async call(name, args, callOptions = {}) {
      const tool = byName.get(name);
      if (!tool) {
        return errorResult(new ToolError('UNKNOWN_TOOL', `there is no tool named ${JSON.stringify(name)}`, `Available: ${[...byName.keys()].join(', ')}.`));
      }
      const a = args === undefined || args === null ? {} : args;
      const issues = validateSchema(tool.def.inputSchema, a);
      if (issues.length) {
        return errorResult(new ToolError('INVALID_ARGUMENTS', `invalid arguments for ${name}: ${issues.map((i) => `${i.path} ${i.message}`).join('; ')}`,
          'Fix the arguments to match the tool\'s input schema and call it again.', { issues }));
      }
      const { container: containerId = 'main', ...rest } = a as Record<string, unknown> & { container?: string };
      const target = name === 'discard_fork' ? container : containers.get(containerId);
      if (!target) {
        return errorResult(new ToolError('ENOENT', `no container ${JSON.stringify(containerId)}`, `Known: ${[...containers.keys()].join(', ')}. fork makes a new one.`));
      }
      const callArgs = name === 'discard_fork' ? a : rest;
      try {
        if (callOptions.signal?.aborted) throw new ToolError('ABORTED', 'the call was cancelled');
        return capResult(await tool.run(target, callArgs, { containerId, signal: callOptions.signal }));
      } catch (err) {
        return errorResult(err);
      }
    },
    async dispose() {
      for (const p of processes.values()) {
        try { p.handle.kill(); } catch { /* already gone */ }
      }
      processes.clear();
      for (const [id, c] of containers) {
        if (id === 'main') continue;
        try { await c.teardown?.(); } catch { /* already gone */ }
      }
      containers.clear();
      containers.set('main', container);
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers

function toBytes(raw: unknown): Uint8Array {
  if (raw instanceof Uint8Array) return raw;
  if (typeof raw === 'string') return new TextEncoder().encode(raw);
  if (raw && typeof raw === 'object' && ArrayBuffer.isView(raw)) {
    const v = raw as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  throw new ToolError('EIO', 'readFile returned something that is not bytes');
}

/** A missing-file error, whatever shape the filesystem throws it in. */
function isNotFound(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  if (e && e.code === 'ENOENT') return true;
  const text = e && typeof e.message === 'string' ? e.message : String(err);
  return /\bENOENT\b|no such file/i.test(text);
}

async function exists(c: ToolContainer, p: string): Promise<boolean> {
  try {
    await c.fs.readFile(fsPath(p));
    return true;
  } catch {
    return false;
  }
}

async function isFile(c: ToolContainer, p: string): Promise<boolean> {
  try {
    await c.fs.readdir(fsPath(p));
    return false;
  } catch {
    try {
      await c.fs.readFile(fsPath(p));
      return true;
    } catch (err) {
      throw asToolError(err);
    }
  }
}

async function assertDir(c: ToolContainer, p: string): Promise<void> {
  try {
    await c.fs.readdir(fsPath(p));
  } catch (err) {
    const e = asToolError(err);
    if (e.code === 'ENOTDIR') throw new ToolError('ENOTDIR', `${p} is a file, not a directory`, 'Use read_file for a file.');
    throw e;
  }
}

async function writeText(c: ToolContainer, p: string, content: string): Promise<void> {
  const dir = p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
  if (dir) await c.fs.mkdir(fsPath(dir), { recursive: true });
  await c.fs.writeFile(fsPath(p), content);
}

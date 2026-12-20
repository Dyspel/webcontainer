/**
 * The Node side of the MCP server: boot a container, optionally load a
 * project directory from disk into it (and write changes back), and serve
 * the tools over stdio. Behind the `webcontainer-mcp` command; exported
 * from `@dyspel/webcontainer/node`.
 */
import { promises as fsp } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { FileSystemTree } from './types.js';
import type { ToolContainer } from './tools/container-tools.js';
import { createMcpServer, serveMcpStdio, type McpServer, type McpServerOptions } from './mcp.js';

export interface LoadDirectoryOptions {
  /** Directory names not read (default node_modules, .git). */
  skip?: string[];
  /** Stop with an error past this many bytes (default 512 MiB). */
  maxBytes?: number;
}

export interface LoadedDirectory {
  tree: FileSystemTree;
  files: number;
  bytes: number;
  /** Symlinks and special files not loaded, project-relative. */
  skipped: string[];
}

/** Read a directory from disk into a FileSystemTree for `container.mount()`. */
export async function loadDirectory(dir: string, options: LoadDirectoryOptions = {}): Promise<LoadedDirectory> {
  const skip = new Set(options.skip ?? ['node_modules', '.git']);
  const maxBytes = options.maxBytes ?? 512 * 1024 * 1024;
  const root = resolve(dir);
  let files = 0, bytes = 0;
  const skipped: string[] = [];
  const read = async (abs: string): Promise<FileSystemTree> => {
    const tree: FileSystemTree = {};
    const entries = await fsp.readdir(abs, { withFileTypes: true });
    for (const e of entries) {
      const p = join(abs, e.name);
      if (e.isDirectory()) {
        if (skip.has(e.name)) continue;
        tree[e.name] = { directory: await read(p) };
      } else if (e.isFile()) {
        const contents = await fsp.readFile(p);
        bytes += contents.length;
        if (bytes > maxBytes) throw new Error(`${root} holds more than ${maxBytes} bytes (outside ${[...skip].join(', ')}); point --dir at a smaller tree`);
        files++;
        tree[e.name] = { file: { contents: new Uint8Array(contents.buffer, contents.byteOffset, contents.byteLength) } };
      } else {
        skipped.push(relative(root, p).split(sep).join('/'));
      }
    }
    return tree;
  };
  return { tree: await read(root), files, bytes, skipped };
}

/** What the disk sync needs from a container. */
type SyncContainer = ToolContainer & Required<Pick<ToolContainer, 'snapshot' | 'diff' | 'deleteSnapshot'>>;

export interface DirectorySync {
  /** Write what changed in the container since the last sync to disk. */
  sync(): Promise<{ written: number; deleted: number }>;
}

/**
 * Mirror the container's changes into `dir`: each `sync()` writes the files
 * added or modified since the previous one and deletes those deleted. It
 * keeps one snapshot (labelled "mcp-disk-sync") to know what changed.
 * Paths under the `skip` directory names are not written.
 */
export async function createDirectorySync(container: SyncContainer, dir: string, options: { skip?: string[]; log?(line: string): void } = {}): Promise<DirectorySync> {
  const root = resolve(dir);
  const skip = new Set(options.skip ?? ['node_modules', '.git']);
  const label = 'mcp-disk-sync';
  let base = ((await container.snapshot({ label })) as { id: string }).id;
  let queue: Promise<unknown> = Promise.resolve();
  const skipped = (p: string) => p.split('/').some((s) => skip.has(s));
  const run = async () => {
    let diff: { added: string[]; modified: string[]; deleted: string[] };
    try {
      diff = (await container.diff(base)) as typeof diff;
    } catch (err) {
      options.log?.(`disk sync: lost its snapshot (${(err as Error).message}); changes before now are not written`);
      base = ((await container.snapshot({ label })) as { id: string }).id;
      return { written: 0, deleted: 0 };
    }
    let written = 0, deleted = 0;
    for (const p of [...diff.added, ...diff.modified]) {
      if (skipped(p)) continue;
      const target = join(root, ...p.split('/'));
      let data: Uint8Array | null = null;
      try {
        data = await container.fs.readFile('/' + p);
      } catch {
        // A directory (or gone again): make sure it exists.
      }
      if (data === null) {
        await fsp.mkdir(target, { recursive: true }).catch(() => {});
        continue;
      }
      await fsp.mkdir(join(target, '..'), { recursive: true });
      await fsp.writeFile(target, data);
      written++;
    }
    for (const p of diff.deleted) {
      if (skipped(p)) continue;
      await fsp.rm(join(root, ...p.split('/')), { recursive: true, force: true });
      deleted++;
    }
    const next = ((await container.snapshot({ label })) as { id: string }).id;
    await container.deleteSnapshot(base).catch(() => false);
    base = next;
    if (written || deleted) options.log?.(`disk sync: ${written} written, ${deleted} deleted`);
    return { written, deleted };
  };
  return {
    sync() {
      const p = queue.then(run);
      queue = p.catch(() => {});
      return p;
    },
  };
}

export interface McpStdioServerOptions extends McpServerOptions {
  /** Load this project directory into the container. */
  dir?: string;
  /** With `dir`: write the container's changes back to it after each tool call. */
  persist?: boolean;
  /** With `dir`: also load node_modules (default: skipped; run npm install in the container). */
  includeNodeModules?: boolean;
  /** Where log lines go (default stderr). stdout carries the protocol only. */
  log?(line: string): void;
  input?: AsyncIterable<Uint8Array | string>;
  output?: { write(chunk: string): unknown };
  /** A container to serve instead of booting one with bootNode(). */
  container?: ToolContainer;
  /**
   * Offer the tools that need a browser (preview_logs, preview_dom,
   * screenshot_preview). Default: when Playwright can be imported.
   */
  browserTools?: boolean;
}

export interface McpStdioServer {
  server: McpServer;
  container: ToolContainer;
  /** Resolves when stdin ends (the client closed it) and the server has shut down. */
  done: Promise<void>;
}

/**
 * Boot a container (bootNode), load `dir` into it, and serve MCP over
 * stdin/stdout until stdin closes.
 */
export async function startMcpStdioServer(options: McpStdioServerOptions = {}): Promise<McpStdioServer> {
  const log = options.log ?? ((line: string) => { process.stderr.write(`[webcontainer-mcp] ${line}\n`); });
  let container = options.container;
  if (!container) {
    const { bootNode } = await import('./node.js');
    container = (await bootNode()) as unknown as ToolContainer;
  }
  const skip = options.includeNodeModules ? ['.git'] : ['node_modules', '.git'];
  if (options.dir) {
    const loaded = await loadDirectory(options.dir, { skip });
    await (container as unknown as { mount(tree: FileSystemTree): Promise<void> }).mount(loaded.tree);
    log(`loaded ${loaded.files} files (${(loaded.bytes / 1024 / 1024).toFixed(1)} MB) from ${resolve(options.dir)}${loaded.skipped.length ? `; skipped ${loaded.skipped.length} symlinks or special files` : ''}`);
  }
  let sync: DirectorySync | null = null;
  if (options.persist) {
    if (!options.dir) throw new Error('persist needs a project directory (--dir)');
    const c = container as SyncContainer;
    if (typeof c.snapshot !== 'function' || typeof c.diff !== 'function') throw new Error('persist needs a container with snapshot and diff');
    sync = await createDirectorySync(c, options.dir, { skip, log });
  }
  const exclude = [...(options.exclude ?? [])];
  const browser = options.browserTools ?? (await canImport('playwright') || await canImport('playwright-core'));
  if (!browser) {
    exclude.push(...BROWSER_TOOLS);
    if (options.browserTools === undefined) log('Playwright is not installed: preview_logs, preview_dom and screenshot_preview are left out (fetch_preview works)');
  }
  const userHook = options.afterToolCall;
  const server = createMcpServer(container, {
    ...options,
    exclude,
    async afterToolCall(name, result) {
      await userHook?.(name, result);
      if (sync && !READ_ONLY_TOOLS.has(name)) {
        try { await sync.sync(); } catch (err) { log(`disk sync failed: ${(err as Error).message}`); }
      }
    },
  });
  const input = options.input ?? (process.stdin as AsyncIterable<Uint8Array>);
  const output = options.output ?? process.stdout;
  log(`serving ${server.toolset.tools.length} tools over stdio${sync ? `; writing changes back to ${resolve(options.dir!)}` : ''}`);
  const done = (async () => {
    try {
      await serveMcpStdio(server, { input, output });
    } finally {
      if (sync) await sync.sync().catch(() => {});
      await server.close();
      await (container as { teardown?(): unknown }).teardown?.();
    }
  })();
  return { server, container, done };
}

const BROWSER_TOOLS = ['preview_logs', 'preview_dom', 'screenshot_preview'];

async function canImport(name: string): Promise<boolean> {
  try {
    await import(/* @vite-ignore */ name);
    return true;
  } catch {
    return false;
  }
}

const READ_ONLY_TOOLS = new Set(['read_file', 'list_files', 'search', 'fetch_preview', 'preview_logs', 'preview_dom', 'screenshot_preview', 'list_snapshots', 'diff', 'snapshot']);

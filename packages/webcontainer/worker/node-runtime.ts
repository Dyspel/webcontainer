/**
 * Node.js runtime for WebContainer.
 *
 * Provides require(), process, __dirname, __filename, and Node.js
 * built-in module polyfills. Runs inside a Web Worker or on the main thread.
 *
 * The runtime communicates with the WASM kernel via KernelRpc to:
 * - Resolve module specifiers (require paths)
 * - Read source files from the VFS
 * - Access the filesystem (for the `fs` built-in)
 */

import { createBuiltins } from './builtins/index.js';
import pathModule from './builtins/path.js';

/** RPC interface to the WASM kernel. */
export interface KernelRpc {
  // Module resolution
  nodeResolve(specifier: string, fromDir: string): { type: 'builtin' | 'file' | 'notFound'; path: string; error?: string };

  // File operations
  fsReadFile(path: string): Uint8Array;
  fsReadFileUtf8(path: string): string;
  fsWriteFile(path: string, data: Uint8Array): void;
  fsWriteFileStr(path: string, data: string): void;
  fsExists(path: string): boolean;
  fsMkdir(path: string, recursive: boolean): void;
  fsReaddir(path: string): string;
  fsRm(path: string, recursive: boolean): void;
  fsRename(oldPath: string, newPath: string): void;
}

/** Options for executing a Node.js script. */
export interface ExecOptions {
  cwd: string;
  env: Record<string, string>;
  argv: string[];
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
}

/** Result of executing a Node.js script. */
export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Execute a Node.js script file using the runtime.
 */
export function executeScript(
  rpc: KernelRpc,
  scriptPath: string,
  options: ExecOptions
): ExecResult {
  const runtime = new NodeRuntime(rpc, options);

  try {
    runtime.require(scriptPath, pathModule.dirname(scriptPath));
    return {
      exitCode: runtime.exitCode,
      stdout: runtime.stdoutBuf,
      stderr: runtime.stderrBuf,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    runtime.writeStderr(msg + '\n');
    return {
      exitCode: 1,
      stdout: runtime.stdoutBuf,
      stderr: runtime.stderrBuf,
    };
  }
}

/**
 * Execute inline JavaScript code.
 */
export function executeCode(
  rpc: KernelRpc,
  code: string,
  options: ExecOptions
): ExecResult {
  const runtime = new NodeRuntime(rpc, options);
  const filename = pathModule.join(options.cwd, '<eval>');

  try {
    runtime.evalModule(code, filename, options.cwd);
    return {
      exitCode: runtime.exitCode,
      stdout: runtime.stdoutBuf,
      stderr: runtime.stderrBuf,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    runtime.writeStderr(msg + '\n');
    return {
      exitCode: 1,
      stdout: runtime.stdoutBuf,
      stderr: runtime.stderrBuf,
    };
  }
}

/**
 * The Node.js runtime engine. Implements require() with module caching,
 * provides process and other Node.js globals.
 */
class NodeRuntime {
  private rpc: KernelRpc;
  private options: ExecOptions;
  private moduleCache = new Map<string, unknown>();
  private builtins: Record<string, unknown>;

  stdoutBuf = '';
  stderrBuf = '';
  exitCode = 0;

  /** The `process` object exposed to scripts. */
  readonly processObj: Record<string, unknown>;

  constructor(rpc: KernelRpc, options: ExecOptions) {
    this.rpc = rpc;
    this.options = options;
    this.builtins = createBuiltins(rpc);

    // Create the process object
    this.processObj = this.createProcess();
    this.builtins['process'] = this.processObj;
  }

  writeStdout(data: string): void {
    this.stdoutBuf += data;
    this.options.onStdout?.(data);
  }

  writeStderr(data: string): void {
    this.stderrBuf += data;
    this.options.onStderr?.(data);
  }

  /**
   * Require a module by specifier, from a given directory context.
   */
  require(specifier: string, fromDir: string): unknown {
    // Resolve the specifier
    const resolution = this.rpc.nodeResolve(specifier, fromDir);

    if (resolution.type === 'builtin') {
      return this.builtins[resolution.path] ?? {};
    }

    if (resolution.type === 'notFound') {
      throw this.createRequireError(specifier, fromDir, resolution.error || '');
    }

    const filePath = resolution.path;

    // Check cache
    if (this.moduleCache.has(filePath)) {
      return this.moduleCache.get(filePath);
    }

    // Read source
    let source: string;
    try {
      source = this.rpc.fsReadFileUtf8(filePath);
    } catch {
      throw this.createRequireError(specifier, fromDir, `Cannot read '${filePath}'`);
    }

    // Handle JSON files
    if (filePath.endsWith('.json')) {
      const json = JSON.parse(source);
      this.moduleCache.set(filePath, json);
      return json;
    }

    // Execute as CommonJS module
    return this.evalModule(source, filePath, pathModule.dirname(filePath));
  }

  /**
   * Evaluate source code as a CommonJS module.
   */
  evalModule(source: string, filename: string, dirname: string): unknown {
    // Create module object
    const moduleObj = { exports: {} as unknown, id: filename, filename, loaded: false };

    // Cache early to handle circular requires
    this.moduleCache.set(filename, moduleObj.exports);

    // Create require function scoped to this module's directory
    const requireFn = (spec: string) => this.require(spec, dirname);
    requireFn.resolve = (spec: string) => {
      const res = this.rpc.nodeResolve(spec, dirname);
      if (res.type === 'notFound') throw new Error(`Cannot find module '${spec}'`);
      return res.path;
    };
    requireFn.cache = Object.fromEntries(this.moduleCache);

    // Create console that captures output
    const runtimeConsole = this.createConsole();

    // Build the module wrapper
    // Node.js wraps modules in: (function(exports, require, module, __filename, __dirname) { ... })
    const wrappedSource = `(function(exports, require, module, __filename, __dirname, process, console, global, globalThis, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, URL, URLSearchParams, TextEncoder, TextDecoder) {\n${source}\n})`;

    try {
      // eslint-disable-next-line no-eval
      const fn = (0, eval)(wrappedSource);

      const bufferMod = this.builtins['buffer'] as Record<string, unknown>;
      const timersMod = this.builtins['timers'] as Record<string, Function>;

      fn(
        moduleObj.exports,
        requireFn,
        moduleObj,
        filename,
        dirname,
        this.processObj,
        runtimeConsole,
        globalThis,
        globalThis,
        bufferMod?.Buffer,
        timersMod?.setTimeout ?? globalThis.setTimeout,
        timersMod?.clearTimeout ?? globalThis.clearTimeout,
        timersMod?.setInterval ?? globalThis.setInterval,
        timersMod?.clearInterval ?? globalThis.clearInterval,
        timersMod?.setImmediate ?? ((fn: Function) => setTimeout(fn, 0)),
        timersMod?.clearImmediate ?? globalThis.clearTimeout,
        globalThis.URL,
        globalThis.URLSearchParams,
        globalThis.TextEncoder,
        globalThis.TextDecoder,
      );

      moduleObj.loaded = true;
    } catch (err) {
      // Remove from cache on error
      this.moduleCache.delete(filename);
      throw err;
    }

    // Update cache with final exports (in case module.exports was reassigned)
    this.moduleCache.set(filename, moduleObj.exports);
    return moduleObj.exports;
  }

  private createProcess(): Record<string, unknown> {
    const runtime = this;
    return {
      env: { ...this.options.env },
      argv: ['node', ...this.options.argv],
      argv0: 'node',
      cwd: () => this.options.cwd,
      chdir: (dir: string) => { this.options.cwd = dir; },
      exit: (code?: number) => {
        runtime.exitCode = code ?? 0;
        throw new ProcessExitError(runtime.exitCode);
      },
      exitCode: 0,
      pid: 1,
      ppid: 0,
      platform: 'linux',
      arch: 'wasm32',
      version: 'v18.0.0',
      versions: { node: '18.0.0', v8: '0.0.0', modules: '108' },
      release: { name: 'node' },
      title: 'node',
      execPath: '/usr/local/bin/node',
      execArgv: [],
      stdin: { on: () => {}, read: () => null, resume: () => {}, pause: () => {} },
      stdout: {
        write: (data: string) => { runtime.writeStdout(data); return true; },
        on: () => {},
        columns: 80,
        rows: 24,
        isTTY: false,
      },
      stderr: {
        write: (data: string) => { runtime.writeStderr(data); return true; },
        on: () => {},
        columns: 80,
        rows: 24,
        isTTY: false,
      },
      nextTick: (fn: Function, ...args: unknown[]) => { queueMicrotask(() => fn(...args)); },
      hrtime: {
        bigint: () => BigInt(Math.floor(performance.now() * 1e6)),
      },
      memoryUsage: () => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }),
      cpuUsage: () => ({ user: 0, system: 0 }),
      uptime: () => performance.now() / 1000,
      on: () => {},
      once: () => {},
      removeListener: () => {},
      listeners: () => [],
      emitWarning: (msg: string) => { runtime.writeStderr(`Warning: ${msg}\n`); },
    };
  }

  private createConsole() {
    const runtime = this;
    const formatArgs = (...args: unknown[]): string =>
      args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a) ?? String(a))).join(' ');

    return {
      log: (...args: unknown[]) => { runtime.writeStdout(formatArgs(...args) + '\n'); },
      info: (...args: unknown[]) => { runtime.writeStdout(formatArgs(...args) + '\n'); },
      warn: (...args: unknown[]) => { runtime.writeStderr(formatArgs(...args) + '\n'); },
      error: (...args: unknown[]) => { runtime.writeStderr(formatArgs(...args) + '\n'); },
      debug: (...args: unknown[]) => { runtime.writeStdout(formatArgs(...args) + '\n'); },
      dir: (obj: unknown) => { runtime.writeStdout(JSON.stringify(obj, null, 2) + '\n'); },
      trace: (...args: unknown[]) => {
        runtime.writeStderr('Trace: ' + formatArgs(...args) + '\n' + new Error().stack + '\n');
      },
      assert: (val: unknown, ...args: unknown[]) => {
        if (!val) runtime.writeStderr('Assertion failed: ' + formatArgs(...args) + '\n');
      },
      time: () => {},
      timeEnd: () => {},
      timeLog: () => {},
      table: (data: unknown) => { runtime.writeStdout(JSON.stringify(data, null, 2) + '\n'); },
      clear: () => { runtime.writeStdout('\x1b[2J\x1b[H'); },
      count: () => {},
      countReset: () => {},
      group: () => {},
      groupEnd: () => {},
    };
  }

  private createRequireError(specifier: string, fromDir: string, detail: string): Error {
    const err = new Error(
      `Cannot find module '${specifier}'\n` +
      `Require stack:\n- ${fromDir}\n${detail}`
    );
    (err as Error & { code?: string }).code = 'MODULE_NOT_FOUND';
    return err;
  }
}

/** Thrown by process.exit() to unwind the stack. */
class ProcessExitError extends Error {
  code: number;
  constructor(code: number) {
    super(`process.exit(${code})`);
    this.code = code;
    this.name = 'ProcessExitError';
  }
}

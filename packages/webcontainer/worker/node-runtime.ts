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
import { Readable } from './builtins/stream.js';
import { EventEmitter } from './builtins/events.js';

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

/**
 * Runtime controls exposed to the host so it can push stdin data,
 * close stdin, and emit signal events into a running script.
 */
export interface RuntimeControls {
  pushStdin(data: string | Uint8Array): void;
  endStdin(): void;
  emitProcessEvent(event: string, ...args: unknown[]): void;
  forceExit(code: number): void;
}

/** Options for executing a Node.js script. */
export interface ExecOptions {
  cwd: string;
  env: Record<string, string>;
  argv: string[];
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
  /**
   * Called once with a control handle as soon as the runtime is ready
   * (but before user code runs). Lets the host feed stdin, send signals,
   * or force-exit a running script.
   */
  onRuntime?: (controls: RuntimeControls) => void;
}

/** Result of executing a Node.js script. */
export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Execute a Node.js script file using the runtime.
 *
 * Returns a promise that resolves when the script completes AND all
 * async handles (servers, active timers, watchers) have been released.
 * This matches Node.js behavior where `http.createServer().listen()`
 * keeps the process alive until `server.close()` is called.
 */
export async function executeScript(
  rpc: KernelRpc,
  scriptPath: string,
  options: ExecOptions
): Promise<ExecResult> {
  const runtime = new NodeRuntime(rpc, options);
  options.onRuntime?.(runtime.getControls());

  try {
    runtime.require(scriptPath, pathModule.dirname(scriptPath));
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    runtime.writeStderr(msg + '\n');
    return {
      exitCode: 1,
      stdout: runtime.stdoutBuf,
      stderr: runtime.stderrBuf,
    };
  }

  await runtime.waitForExit();
  return {
    exitCode: runtime.exitCode,
    stdout: runtime.stdoutBuf,
    stderr: runtime.stderrBuf,
  };
}

/**
 * Execute inline JavaScript code.
 *
 * Same async semantics as executeScript — waits for active handles to drain.
 */
export async function executeCode(
  rpc: KernelRpc,
  code: string,
  options: ExecOptions
): Promise<ExecResult> {
  const runtime = new NodeRuntime(rpc, options);
  const filename = pathModule.join(options.cwd, '<eval>');
  options.onRuntime?.(runtime.getControls());

  try {
    runtime.evalModule(code, filename, options.cwd);
  } catch (err) {
    const msg = err instanceof Error ? err.stack || err.message : String(err);
    runtime.writeStderr(msg + '\n');
    return {
      exitCode: 1,
      stdout: runtime.stdoutBuf,
      stderr: runtime.stderrBuf,
    };
  }

  await runtime.waitForExit();
  return {
    exitCode: runtime.exitCode,
    stdout: runtime.stdoutBuf,
    stderr: runtime.stderrBuf,
  };
}

/**
 * The Node.js runtime engine. Implements require() with module caching,
 * provides process and other Node.js globals.
 */
/**
 * Runtime context exposed to builtins so they can:
 *  - register/release async handles that keep the runtime alive
 *  - read the current working directory (kept in sync with process.chdir)
 */
export interface HandleTracker {
  addHandle(h: object): void;
  removeHandle(h: object): void;
  getCwd(): string;
}

class NodeRuntime implements HandleTracker {
  private rpc: KernelRpc;
  private options: ExecOptions;
  private moduleCache = new Map<string, unknown>();
  private builtins: Record<string, unknown>;
  private activeHandles = new Set<object>();
  private exitResolver: (() => void) | null = null;

  /**
   * Readable stream that scripts see as process.stdin.
   *
   * Tracked as an active handle once a listener is attached (matching
   * Node's behavior where process.stdin keeps the event loop alive
   * after `.resume()` or `.on('data')`). The handle is released when
   * the stream ends or is destroyed.
   */
  readonly stdin: Readable;

  /** Internal handle object used to track stdin in the active set. */
  private stdinHandle = { __kind: 'stdin' };

  /** Real EventEmitter backing process.on / process.emit / signal handlers. */
  private processEvents = new EventEmitter();

  stdoutBuf = '';
  stderrBuf = '';
  exitCode = 0;

  /** The `process` object exposed to scripts. */
  readonly processObj: Record<string, unknown>;

  constructor(rpc: KernelRpc, options: ExecOptions) {
    this.rpc = rpc;
    this.options = options;
    this.builtins = createBuiltins(rpc, this);

    // Build a Readable and wrap its `on` so the first 'data'/'readable'
    // subscription pins the runtime alive until stdin closes.
    this.stdin = new Readable();
    const originalOn = this.stdin.on.bind(this.stdin);
    let registered = false;
    this.stdin.on = (event: string, listener: (...args: unknown[]) => void) => {
      originalOn(event, listener);
      if (!registered && (event === 'data' || event === 'readable')) {
        registered = true;
        this.addHandle(this.stdinHandle);
        // Release when the stream ends or errors
        originalOn('end', () => this.removeHandle(this.stdinHandle));
        originalOn('close', () => this.removeHandle(this.stdinHandle));
        originalOn('error', () => this.removeHandle(this.stdinHandle));
      }
      return this.stdin;
    };

    // Create the process object
    this.processObj = this.createProcess();
    this.builtins['process'] = this.processObj;
  }

  /**
   * Push data into process.stdin from outside the runtime. WorkerManager
   * calls this when terminal input arrives for a running node script.
   */
  pushStdin(data: string | Uint8Array): void {
    this.stdin.push(data);
  }

  /** Close process.stdin (no more input will arrive). */
  endStdin(): void {
    this.stdin.push(null);
  }

  /**
   * Emit a signal or arbitrary process event. Used for SIGINT/SIGTERM
   * and for process.on('exit', ...) callbacks.
   */
  emitProcessEvent(event: string, ...args: unknown[]): void {
    this.processEvents.emit(event, ...args);
  }

  /**
   * Return a RuntimeControls handle the host uses to drive this
   * runtime from outside (stdin, signals, force-exit).
   */
  getControls(): RuntimeControls {
    return {
      pushStdin: (data) => this.pushStdin(data),
      endStdin: () => this.endStdin(),
      emitProcessEvent: (event, ...args) => this.emitProcessEvent(event, ...args),
      forceExit: (code) => this.forceExit(code),
    };
  }

  /**
   * Register an async handle. The runtime will not resolve waitForExit
   * until all handles are released.
   */
  addHandle(h: object): void {
    this.activeHandles.add(h);
  }

  /**
   * Release an async handle. When the last handle is released, any
   * pending waitForExit promise resolves.
   */
  removeHandle(h: object): void {
    this.activeHandles.delete(h);
    if (this.activeHandles.size === 0 && this.exitResolver) {
      const resolve = this.exitResolver;
      this.exitResolver = null;
      // Defer to microtask so any post-end callbacks run first.
      queueMicrotask(resolve);
    }
  }

  /**
   * Returns a promise that resolves once the top-level script has
   * finished AND all active handles have been released.
   */
  waitForExit(): Promise<void> {
    if (this.activeHandles.size === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.exitResolver = resolve;
    });
  }

  /** Return the current working directory tracked by the runtime. */
  getCwd(): string {
    return this.options.cwd;
  }

  /**
   * Force the runtime to exit, dropping any pending handles.
   * Used by process.exit() and kill signals.
   */
  forceExit(code: number): void {
    this.exitCode = code;
    this.activeHandles.clear();
    if (this.exitResolver) {
      const resolve = this.exitResolver;
      this.exitResolver = null;
      queueMicrotask(resolve);
    }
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

    // If the source uses ESM syntax, transform to CJS before eval
    if (this.looksLikeESM(source)) {
      source = this.transformESMtoCJS(source);
    }

    // Execute as CommonJS module
    return this.evalModule(source, filePath, pathModule.dirname(filePath));
  }

  /**
   * Detect whether source code uses ESM import/export syntax.
   * Checks for top-level `import` or `export` statements outside of
   * strings and comments.
   */
  private looksLikeESM(source: string): boolean {
    // Quick regex check for common ESM patterns at line start
    return /^(import\s+|export\s+|export\s*\{|export\s+default\s)/m.test(source);
  }

  /**
   * Minimal ESM → CJS transform for the common patterns npm packages use.
   * Handles:
   *   import X from 'y'           → const X = require('y'); X = X?.default ?? X;
   *   import { a, b } from 'y'    → const { a, b } = require('y');
   *   import * as X from 'y'      → const X = require('y');
   *   import 'y'                  → require('y');
   *   export default X            → module.exports = X;
   *   export { a, b }             → exports.a = a; exports.b = b;
   *   export const/let/var/function/class → exports.NAME = NAME;
   *
   * This is intentionally simple — it won't handle dynamic imports,
   * re-exports, or complex patterns. But it covers ~90% of what real
   * npm packages ship in their ESM builds.
   */
  private transformESMtoCJS(source: string): string {
    const lines = source.split('\n');
    const transformed: string[] = [];
    const exportedNames: string[] = [];

    for (const line of lines) {
      const trimmed = line.trim();

      // import X from 'y'
      const defaultImport = trimmed.match(
        /^import\s+(\w+)\s+from\s+['"]([^'"]+)['"]\s*;?\s*$/
      );
      if (defaultImport) {
        const [, name, specifier] = defaultImport;
        transformed.push(
          `const ${name} = (function() { const _m = require('${specifier}'); return _m && _m.__esModule ? _m.default : _m; })();`
        );
        continue;
      }

      // import { a, b } from 'y'  OR  import { a as b } from 'y'
      const namedImport = trimmed.match(
        /^import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]\s*;?\s*$/
      );
      if (namedImport) {
        const [, names, specifier] = namedImport;
        const bindings = names.split(',').map((n) => {
          const parts = n.trim().split(/\s+as\s+/);
          return parts.length === 2
            ? `${parts[0].trim()}: ${parts[1].trim()}`
            : parts[0].trim();
        });
        transformed.push(`const { ${bindings.join(', ')} } = require('${specifier}');`);
        continue;
      }

      // import * as X from 'y'
      const namespaceImport = trimmed.match(
        /^import\s+\*\s+as\s+(\w+)\s+from\s+['"]([^'"]+)['"]\s*;?\s*$/
      );
      if (namespaceImport) {
        const [, name, specifier] = namespaceImport;
        transformed.push(`const ${name} = require('${specifier}');`);
        continue;
      }

      // import 'y' (side-effect import)
      const bareImport = trimmed.match(/^import\s+['"]([^'"]+)['"]\s*;?\s*$/);
      if (bareImport) {
        transformed.push(`require('${bareImport[1]}');`);
        continue;
      }

      // export default EXPR — always put on exports.default to avoid
      // conflicting with named exports
      const exportDefault = trimmed.match(/^export\s+default\s+(.+)$/);
      if (exportDefault) {
        const expr = exportDefault[1].replace(/;$/, '');
        transformed.push(`exports.default = ${expr};`);
        exportedNames.push('__default__');
        continue;
      }

      // export { a, b, c }
      const exportNamed = trimmed.match(/^export\s*\{([^}]+)\}\s*;?\s*$/);
      if (exportNamed) {
        const names = exportNamed[1].split(',').map((n) => n.trim());
        for (const n of names) {
          const parts = n.split(/\s+as\s+/);
          const localName = parts[0].trim();
          const exportName = parts.length === 2 ? parts[1].trim() : localName;
          transformed.push(`Object.defineProperty(exports, '${exportName}', { get: () => ${localName}, enumerable: true });`);
        }
        continue;
      }

      // export const/let/var NAME = ...
      const exportDecl = trimmed.match(
        /^export\s+(const|let|var)\s+(\w+)\s*=\s*(.+)$/
      );
      if (exportDecl) {
        const [, keyword, name, init] = exportDecl;
        transformed.push(`${keyword} ${name} = ${init}`);
        exportedNames.push(name);
        continue;
      }

      // export function NAME(...)
      const exportFunc = trimmed.match(/^export\s+function\s+(\w+)/);
      if (exportFunc) {
        transformed.push(line.replace(/^(\s*)export\s+/, '$1'));
        exportedNames.push(exportFunc[1]);
        continue;
      }

      // export class NAME
      const exportClass = trimmed.match(/^export\s+class\s+(\w+)/);
      if (exportClass) {
        transformed.push(line.replace(/^(\s*)export\s+/, '$1'));
        exportedNames.push(exportClass[1]);
        continue;
      }

      // Pass through unchanged
      transformed.push(line);
    }

    // Append exports for named declarations (skip the default marker)
    for (const name of exportedNames) {
      if (name === '__default__') continue;
      transformed.push(`exports.${name} = ${name};`);
    }

    if (exportedNames.length > 0) {
      transformed.push('exports.__esModule = true;');
    }

    return transformed.join('\n');
  }

  /**
   * Evaluate source code as a CommonJS module.
   */
  evalModule(source: string, filename: string, dirname: string): unknown {
    // Create module object
    const moduleObj: {
      exports: unknown;
      id: string;
      filename: string;
      loaded: boolean;
      require?: unknown;
    } = { exports: {} as unknown, id: filename, filename, loaded: false };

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
    requireFn.main = moduleObj;

    // module.require — some packages access this instead of the free require
    moduleObj.require = requireFn;

    // Create console that captures output
    const runtimeConsole = this.createConsole();

    // Strip shebang line (Node.js does this automatically). Replace with
    // a blank line so stack trace line numbers stay correct.
    let cleanSource = source;
    if (cleanSource.startsWith('#!')) {
      const nl = cleanSource.indexOf('\n');
      cleanSource = nl === -1 ? '' : cleanSource.slice(nl);
    }

    // Build the module wrapper
    // Node.js wraps modules in: (function(exports, require, module, __filename, __dirname) { ... })
    const wrappedSource = `(function(exports, require, module, __filename, __dirname, process, console, global, globalThis, Buffer, setTimeout, clearTimeout, setInterval, clearInterval, setImmediate, clearImmediate, URL, URLSearchParams, TextEncoder, TextDecoder) {\n${cleanSource}\n})`;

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
      stdin: this.stdin,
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
      on: (event: string, listener: (...args: unknown[]) => void) => {
        runtime.processEvents.on(event, listener);
        return runtime.processObj;
      },
      once: (event: string, listener: (...args: unknown[]) => void) => {
        runtime.processEvents.once(event, listener);
        return runtime.processObj;
      },
      off: (event: string, listener: (...args: unknown[]) => void) => {
        runtime.processEvents.off(event, listener);
        return runtime.processObj;
      },
      removeListener: (event: string, listener: (...args: unknown[]) => void) => {
        runtime.processEvents.off(event, listener);
        return runtime.processObj;
      },
      removeAllListeners: (event?: string) => {
        runtime.processEvents.removeAllListeners(event);
        return runtime.processObj;
      },
      emit: (event: string, ...args: unknown[]) => {
        runtime.processEvents.emit(event, ...args);
        return true;
      },
      listeners: (event: string) => runtime.processEvents.listeners(event),
      listenerCount: (event: string) => runtime.processEvents.listenerCount(event),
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

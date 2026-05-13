/**
 * Node.js `child_process` built-in polyfill.
 *
 * Delegates to a shared process bridge singleton that the main-thread
 * WorkerManager registers itself with. This lets scripts running inside
 * the node runtime spawn shell commands, node scripts, and bin shims
 * through the same dispatch path used by `container.spawn()`.
 *
 * Supported:
 *   - spawn(cmd, args, opts) → ChildProcess with stdout/stderr/exit
 *   - exec(cmd, cb) → callback-style shell execution
 *   - execSync(cmd) → throws (synchronous shell is not feasible without
 *     blocking the main thread)
 *
 * Signal handling:
 *   - SIGKILL forces immediate termination of the container process.
 *   - SIGTERM / SIGINT / SIGHUP / SIGUSR1 / SIGUSR2 / SIGPIPE / SIGALRM are
 *     delivered as events on the child's `process` object (via the runtime
 *     `emitSignal` hook) so the child can trap them with `process.on(...)`.
 *     If the child has no handler registered, the underlying runtime will
 *     follow Node's default behavior for that signal.
 *
 * Limitations:
 *   - exec's maxBuffer / timeout options are honored only loosely
 *   - stdin is buffered via the container process input stream
 */

import { EventEmitter } from './events.js';
import { Readable } from './stream.js';
import type { HandleTracker } from '../node-runtime.js';

/**
 * Minimal shape of the container process returned by the bridge.
 * This is the interface the WorkerManager needs to expose.
 */
export interface BridgeContainerProcess {
  input: WritableStream<string>;
  output: ReadableStream<string>;
  exit: Promise<number>;
  kill(): void;
  getPid(): number;
  /** Emit a signal event on the child's process object (optional). */
  emitSignal?(signal: string): void;
}

const SIGNAL_MAP: Record<number, string> = {
  1: 'SIGHUP', 2: 'SIGINT', 3: 'SIGQUIT', 6: 'SIGABRT',
  9: 'SIGKILL', 14: 'SIGALRM', 15: 'SIGTERM',
};

function signalName(num: number): string {
  return SIGNAL_MAP[num] ?? `SIG${num}`;
}

/**
 * Function signature that the main thread registers so the runtime
 * can spawn child processes.
 */
export type ProcessSpawner = (
  command: string,
  args: string[],
  cwd: string,
  env?: Record<string, string>
) => BridgeContainerProcess;

/**
 * Synchronous shell executor function signature.
 * Returns { stdout, exitCode } synchronously.
 */
export type ShellExecutor = (
  command: string,
  cwd: string,
  env?: Record<string, string>
) => { stdout: string; exitCode: number };

/**
 * Shared process bridge. The main-thread WorkerManager sets the spawner
 * once it's available; until then, child_process.spawn throws.
 */
export class ProcessBridge {
  private spawner: ProcessSpawner | null = null;
  private shellExecute: ShellExecutor | null = null;
  private defaultCwd = '/';

  setSpawner(spawner: ProcessSpawner, cwd: string): void {
    this.spawner = spawner;
    this.defaultCwd = cwd;
  }

  setShellExecute(fn: ShellExecutor): void {
    this.shellExecute = fn;
  }

  getSpawner(): ProcessSpawner | null {
    return this.spawner;
  }

  getShellExecute(): ShellExecutor | null {
    return this.shellExecute;
  }

  getDefaultCwd(): string {
    return this.defaultCwd;
  }
}

export function getProcessBridge(): ProcessBridge {
  const g = globalThis as { __webcontainerProcessBridge?: ProcessBridge };
  if (!g.__webcontainerProcessBridge) {
    g.__webcontainerProcessBridge = new ProcessBridge();
  }
  return g.__webcontainerProcessBridge;
}

// -------------------------------------------------------------------------
//   ChildProcess wrapper
// -------------------------------------------------------------------------

/**
 * Node.js child_process.ChildProcess-compatible object wrapping a
 * container process. Routes the container's output stream into the
 * stdout EventEmitter so scripts can do `child.stdout.on('data', ...)`.
 */
/**
 * Writable stdin proxy that forwards data to the child's container
 * process input stream.
 */
class ChildStdin extends EventEmitter {
  writable = true;
  private writer: WritableStreamDefaultWriter<string> | null;

  constructor(input: WritableStream<string>) {
    super();
    try {
      this.writer = input.getWriter();
    } catch {
      this.writer = null;
    }
  }

  write(data: string | Uint8Array, encodingOrCb?: string | (() => void), cb?: () => void): boolean {
    if (!this.writer || !this.writable) return false;
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data);
    const callback = typeof encodingOrCb === 'function' ? encodingOrCb : cb;
    this.writer.write(text).then(() => callback?.()).catch(() => callback?.());
    return true;
  }

  end(): void {
    this.writable = false;
    this.writer?.close().catch(() => {});
    this.writer = null;
  }

  destroy(): void {
    this.writable = false;
    this.writer?.abort().catch(() => {});
    this.writer = null;
  }
}

class ChildProcess extends EventEmitter {
  readonly stdin: ChildStdin;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly stdio: [ChildStdin, Readable, Readable];
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed = false;
  pid: number;
  private _spawned = false;
  private _closed = false;
  private _exitedCode: number | null = null;

  private containerProcess: BridgeContainerProcess;
  private tracker: HandleTracker;

  constructor(containerProcess: BridgeContainerProcess, tracker: HandleTracker) {
    super();
    this.containerProcess = containerProcess;
    this.tracker = tracker;
    this.pid = containerProcess.getPid();

    const stdin = new ChildStdin(containerProcess.input);
    const stdout = new Readable();
    const stderr = new Readable();
    this.stdin = stdin;
    this.stdout = stdout;
    this.stderr = stderr;
    this.stdio = [stdin, stdout, stderr];

    // Keep the runtime alive while the child is running
    tracker.addHandle(this);

    // Pipe container output → stdout events
    this.pipeOutput();

    // Emit 'spawn' — execa waits for both once('spawn') and once('exit')
    // via Promise.allSettled. Without 'spawn', it hangs forever.
    queueMicrotask(() => { this._spawned = true; this.emit('spawn'); });

    // Resolve exit — use setTimeout(0) instead of queueMicrotask to give
    // execa time to set up its event listeners (events.once('close', ...))
    // before we emit. For synchronous commands the exit promise resolves
    // immediately, so microtasks fire before execa's setup completes.
    containerProcess.exit.then((code) => {
      this.exitCode = code;
      this._exitedCode = code;
      setTimeout(() => {
        this.stderr.push(null);
        // Close stdin — execa's waitForStream awaits finished(stdin)
        // which listens for 'close'. Without this, stdin hangs forever.
        this.stdin.writable = false;
        this.stdin.end();
        this.stdin.emit('close');
        this.emit('exit', code, null);
        this._closed = true;
        this.emit('close', code, null);
        this.tracker.removeHandle(this);
      }, 0);
    }).catch((err) => {
      setTimeout(() => {
        this.emit('error', err);
        this.tracker.removeHandle(this);
      }, 0);
    });
  }

  private async pipeOutput(): Promise<void> {
    const reader = this.containerProcess.output.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value !== undefined) {
          this.stdout.push(value);
        }
      }
    } catch {
      // Stream closed
    }
    // Signal end-of-stream
    this.stdout.push(null);
  }

  /**
   * Override on/once so that late listeners for 'exit'/'close' on an
   * already-exited process fire immediately. execa calls
   * events.once(subprocess, 'close') AFTER the process may have already
   * emitted 'close' for synchronous commands.
   */
  override on(event: string, fn: (...args: unknown[]) => void): this {
    if (event === 'spawn' && this._spawned) {
      queueMicrotask(() => fn());
    }
    if ((event === 'close' || event === 'exit') && this._closed) {
      queueMicrotask(() => fn(this._exitedCode, null));
    }
    return super.on(event, fn);
  }

  override once(event: string, fn: (...args: unknown[]) => void): this {
    if (event === 'spawn' && this._spawned) {
      queueMicrotask(() => fn());
      return this;
    }
    if ((event === 'close' || event === 'exit') && this._closed) {
      queueMicrotask(() => fn(this._exitedCode, null));
      return this;
    }
    return super.once(event, fn);
  }

  /**
   * Send a signal to the child process. Supports SIGTERM, SIGINT,
   * SIGHUP (graceful — emit the signal event so the child can clean
   * up) and SIGKILL (immediate termination).
   */
  kill(signal: string | number = 'SIGTERM'): boolean {
    if (this.killed) return false;
    const sig = typeof signal === 'number' ? signalName(signal) : signal;

    if (sig === 'SIGKILL') {
      this.killed = true;
      this.containerProcess.kill();
      return true;
    }

    // For other signals, emit the signal on the child's process events
    // so handlers registered via process.on('SIGTERM', ...) fire.
    // Then the child can decide whether to exit gracefully.
    if (this.containerProcess.emitSignal) {
      this.containerProcess.emitSignal(sig);
    } else {
      // Fallback: kill immediately if signal dispatch isn't available
      this.killed = true;
      this.containerProcess.kill();
    }
    return true;
  }
}

// -------------------------------------------------------------------------
//   Module factory
// -------------------------------------------------------------------------

export function createChildProcessModule(tracker: HandleTracker) {
  const bridge = getProcessBridge();

  type SpawnOptions = {
    cwd?: string;
    env?: Record<string, string>;
    stdio?: 'inherit' | 'pipe' | string | Array<string | number | null | undefined>;
  };

  function spawn(
    command: string,
    argsOrOptions?: string[] | SpawnOptions | null,
    maybeOptions?: SpawnOptions
  ): ChildProcess {
    // Real Node spawn(cmd) / spawn(cmd, args) / spawn(cmd, options) /
    // spawn(cmd, args, options). Next's dev server calls
    // `spawn(cmd, options)` (no args list) which under our previous
    // signature stuffed the options object into the `args` slot and
    // ultimately tripped "args is not iterable" inside WorkerManager.
    let args: string[];
    let options: SpawnOptions;
    if (Array.isArray(argsOrOptions)) {
      args = argsOrOptions;
      options = maybeOptions ?? {};
    } else if (argsOrOptions && typeof argsOrOptions === 'object') {
      args = [];
      options = argsOrOptions;
    } else {
      args = [];
      options = maybeOptions ?? {};
    }

    const spawner = bridge.getSpawner();
    if (!spawner) {
      throw new Error(
        'child_process.spawn unavailable: process bridge not initialized'
      );
    }
    const cp = spawner(command, args, options.cwd ?? bridge.getDefaultCwd(), options.env);
    return new ChildProcess(cp, tracker);
    // NOTE: stdio: 'inherit' is parsed but not wired through. A previous
    // attempt fed the child's combined output back to the parent's
    // process.stdout to mirror Node's fork({stdio: 'inherit'}) semantics,
    // but it cross-contaminated runtime state when the framework-boot
    // matrix ran multiple consecutive dev-server tests in the same
    // vitest worker. The architectural fix would be a per-runtime
    // stdout target; for now we accept that fork+inherit drops worker
    // logs (which matters mostly for Next.js, already documented out
    // in docs/PARITY.md as a separate fork+IPC limit).
  }

  /**
   * exec(cmd, [options], callback)
   *
   * Runs a shell command. Since our shell supports pipes/redirects via
   * the Rust executor, we dispatch through `sh -c '<cmd>'` by calling
   * the spawner with command='sh' and args=['-c', cmd]. The WorkerManager
   * will route `sh` → shell_execute which handles compound commands.
   */
  function exec(
    cmd: string,
    optionsOrCb?:
      | { cwd?: string; env?: Record<string, string>; maxBuffer?: number }
      | ((err: Error | null, stdout: string, stderr: string) => void),
    maybeCb?: (err: Error | null, stdout: string, stderr: string) => void
  ): ChildProcess {
    const spawner = bridge.getSpawner();
    if (!spawner) {
      const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
      if (cb) cb(new Error('child_process.exec unavailable'), '', '');
      throw new Error('child_process.exec unavailable: process bridge not initialized');
    }

    const options = typeof optionsOrCb === 'object' ? optionsOrCb : {};
    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;

    // We need stdout and stderr separated, but our container process
    // merges them. Good enough for most exec() callers.
    const cp = spawner(
      'sh',
      ['-c', cmd],
      options.cwd ?? bridge.getDefaultCwd(),
      options.env
    );

    const child = new ChildProcess(cp, tracker);

    if (callback) {
      let stdout = '';
      child.stdout.on('data', (chunk: unknown) => {
        stdout += typeof chunk === 'string' ? chunk : String(chunk);
      });
      child.on('exit', (code: unknown) => {
        const exitCode = typeof code === 'number' ? code : 0;
        if (exitCode === 0) {
          callback(null, stdout, '');
        } else {
          const err = Object.assign(
            new Error(`Command failed: ${cmd}\n${stdout}`),
            { code: exitCode, cmd }
          );
          callback(err as Error, stdout, '');
        }
      });
      child.on('error', (err: unknown) => {
        callback(err as Error, stdout, '');
      });
    }

    return child;
  }

  function execFile(
    file: string,
    args: string[] | ((err: Error | null, stdout: string, stderr: string) => void) = [],
    optionsOrCb?:
      | { cwd?: string; env?: Record<string, string> }
      | ((err: Error | null, stdout: string, stderr: string) => void),
    maybeCb?: (err: Error | null, stdout: string, stderr: string) => void
  ): ChildProcess {
    // Normalize overloads
    let actualArgs: string[] = [];
    let options: { cwd?: string; env?: Record<string, string> } = {};
    let callback: ((err: Error | null, stdout: string, stderr: string) => void) | undefined;

    if (typeof args === 'function') {
      callback = args;
    } else {
      actualArgs = args;
      if (typeof optionsOrCb === 'function') {
        callback = optionsOrCb;
      } else {
        options = optionsOrCb ?? {};
        callback = maybeCb;
      }
    }

    const spawner = bridge.getSpawner();
    if (!spawner) {
      if (callback) callback(new Error('child_process.execFile unavailable'), '', '');
      throw new Error('child_process.execFile unavailable: process bridge not initialized');
    }

    const cp = spawner(
      file,
      actualArgs,
      options.cwd ?? bridge.getDefaultCwd(),
      options.env
    );
    const child = new ChildProcess(cp, tracker);

    if (callback) {
      let stdout = '';
      child.stdout.on('data', (chunk: unknown) => {
        stdout += typeof chunk === 'string' ? chunk : String(chunk);
      });
      child.on('exit', (code: unknown) => {
        const exitCode = typeof code === 'number' ? code : 0;
        if (exitCode === 0) {
          callback(null, stdout, '');
        } else {
          const err = Object.assign(
            new Error(`Command failed: ${file} ${actualArgs.join(' ')}`),
            { code: exitCode }
          );
          callback(err as Error, stdout, '');
        }
      });
    }
    return child;
  }

  /**
   * Synchronous command execution for shell builtins (echo, ls, cat,
   * grep, etc.). Delegates to the Rust shell executor which runs
   * synchronously on the WASM main thread.
   *
   * Throws for commands that need the async TS runtime (node, npm, npx)
   * since those can't be run synchronously.
   */
  function execSync(
    cmd: string,
    options?: { cwd?: string; env?: Record<string, string>; encoding?: string }
  ): string | Uint8Array {
    const shellExec = bridge.getShellExecute();
    if (!shellExec) {
      throw new Error(
        'child_process.execSync unavailable: shell executor not initialized.'
      );
    }
    const result = shellExec(
      cmd,
      options?.cwd ?? bridge.getDefaultCwd(),
      options?.env
    );
    if (result.exitCode !== 0) {
      const err = Object.assign(
        new Error(`Command failed: ${cmd}\n${result.stdout}`),
        { status: result.exitCode, stdout: result.stdout, stderr: '', cmd }
      );
      throw err;
    }
    const encoding = options?.encoding ?? 'buffer';
    if (encoding === 'buffer') {
      // Return a Buffer-like Uint8Array with a proper toString() that
      // decodes UTF-8. Node's execSync returns a Buffer, and callers
      // rely on buffer.toString() giving the string content.
      const bytes = new TextEncoder().encode(result.stdout);
      (bytes as unknown as { toString: (enc?: string) => string }).toString = (enc?: string) =>
        new TextDecoder(enc || 'utf-8').decode(bytes);
      return bytes;
    }
    return result.stdout;
  }

  function spawnSync(
    command: string,
    args: string[] = [],
    options?: { cwd?: string; env?: Record<string, string>; encoding?: string }
  ): { stdout: string | Uint8Array; stderr: string; status: number; error?: Error } {
    try {
      const fullCmd = [command, ...args].join(' ');
      const stdout = execSync(fullCmd, options);
      return { stdout, stderr: '', status: 0 };
    } catch (err) {
      const e = err as Error & { status?: number; stdout?: string };
      return {
        stdout: e.stdout ?? '',
        stderr: e.message,
        status: e.status ?? 1,
        error: e,
      };
    }
  }

  // fork(modulePath, args?, options?) — semantically equivalent to
  // spawn('node', [modulePath, ...args], options) plus an IPC channel.
  // We can't implement the IPC channel (no native worker_threads), but
  // we CAN make fork prepend 'node' to the args so the spawned module
  // actually loads. Without this, Next.js' fork of
  // start-server.js fires off /home/.../start-server.js as if it
  // were an executable — the kernel has no idea what to do and
  // exits immediately, which Next reads as "session stop" and
  // shuts down the dev server.
  function fork(
    modulePath: string,
    argsOrOptions?: string[] | SpawnOptions | null,
    maybeOptions?: SpawnOptions
  ): ChildProcess {
    let args: string[];
    let options: SpawnOptions;
    if (Array.isArray(argsOrOptions)) {
      args = argsOrOptions;
      options = maybeOptions ?? {};
    } else if (argsOrOptions && typeof argsOrOptions === 'object') {
      args = [];
      options = argsOrOptions;
    } else {
      args = [];
      options = maybeOptions ?? {};
    }
    return spawn('node', [modulePath, ...args], options);
  }

  return {
    spawn,
    exec,
    execFile,
    execSync,
    spawnSync,
    fork,
    ChildProcess,
  };
}

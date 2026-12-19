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
import { feed, Readable, Writable } from './stream.js';
import { StringDecoder } from './string-decoder.js';
import { createBufferModule } from './buffer.js';

const { Buffer } = createBufferModule() as unknown as { Buffer: { concat(list: Uint8Array[]): { toString(e?: string): string }; isEncoding(e: string): boolean } };
import type { HandleTracker } from '../node-runtime.js';
import {
  makeIpcChannel,
  registerChannel,
  unregisterChannel,
  structuredCloneSafe,
} from './ipc-channel.js';
import { spawnRealFork } from './child_process-real.js';
import { getRealWorkerSpawnerForFork } from './worker_threads.js';

/**
 * Recognize the ProcessExitError raised by `process.exit(N)` inside
 * a guest runtime. We check by .name string so we don't have to
 * import the class (which would create a cross-module dependency
 * cycle). Listeners that call process.exit() throw this; we swallow
 * it in our setTimeout-emit shells so it doesn't escape to the host
 * realm as an uncaught exception.
 */
function isProcessExitError(e: unknown): boolean {
  return typeof e === 'object' && e !== null
    && (e as { name?: unknown }).name === 'ProcessExitError';
}

/**
 * Minimal shape of the container process returned by the bridge.
 * This is the interface the WorkerManager needs to expose.
 */
export interface BridgeContainerProcess {
  input: WritableStream<string>;
  output: ReadableStream<string>;
  /** Present when the process was started as a pipe (child_process). */
  stderr?: ReadableStream<string>;
  /** Set when the program could not be started, e.g. 'ENOENT'. */
  spawnError?: string | null;
  exit: Promise<number>;
  kill(): void;
  getPid(): number;
  /** Emit a signal event on the child's process object (optional). */
  emitSignal?(signal: string): void;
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
) => { stdout: string; stderr?: string; exitCode: number };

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
/** The child's stdin: a Writable whose bytes reach the container process's input. */
function childStdin(input: WritableStream<string>): Writable {
  let writer: WritableStreamDefaultWriter<string> | null = null;
  try { writer = input.getWriter(); } catch { /* locked: writes go nowhere */ }
  const decoder = new StringDecoder('utf8');
  const send = (text: string): Promise<void> => (writer && text ? writer.write(text) : Promise.resolve());
  return new Writable({
    write(chunk: Uint8Array, _encoding: string, done: (err?: Error | null) => void) {
      send(decoder.write(chunk)).then(() => done(), () => done());
    },
    final(done: (err?: Error | null) => void) {
      const w = writer;
      send(decoder.end()).then(() => w?.close()).then(() => done(), () => done());
      writer = null;
    },
    destroy(err: Error | null, done: (err?: Error | null) => void) {
      const w = writer;
      writer = null;
      w?.abort().catch(() => {});
      done(err);
    },
  });
}

/** Exit codes a runtime reports when a signal ended it with no handler (worker/node-runtime.ts). */
const SIGNAL_EXIT_CODES: Record<string, number> = {
  SIGHUP: 129, SIGINT: 130, SIGQUIT: 131, SIGABRT: 134, SIGTERM: 143, SIGUSR1: 138, SIGUSR2: 140,
};

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGILL: 4, SIGTRAP: 5, SIGABRT: 6, SIGBUS: 7, SIGFPE: 8, SIGKILL: 9, SIGUSR1: 10,
  SIGSEGV: 11, SIGUSR2: 12, SIGPIPE: 13, SIGALRM: 14, SIGTERM: 15, SIGCHLD: 17, SIGCONT: 18, SIGSTOP: 19, SIGTSTP: 20,
  SIGTTIN: 21, SIGTTOU: 22, SIGURG: 23, SIGXCPU: 24, SIGXFSZ: 25, SIGVTALRM: 26, SIGPROF: 27, SIGWINCH: 28, SIGIO: 29,
  SIGPWR: 30, SIGSYS: 31,
};

function signalOf(signal: unknown): string {
  if (typeof signal === 'number') {
    const name = Object.keys(SIGNAL_NUMBERS).find((k) => SIGNAL_NUMBERS[k] === signal);
    if (name || signal === 0) return name ?? '0';
  } else if (typeof signal === 'string' && signal in SIGNAL_NUMBERS) return signal;
  throw Object.assign(new TypeError(`Unknown signal: ${String(signal)}`), { code: 'ERR_UNKNOWN_SIGNAL' });
}

/** Feed `stream`'s text into `target`, ending it when the stream ends. */
async function pump(stream: ReadableStream<string> | undefined, target: Readable): Promise<void> {
  if (stream) {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) feed(target, value);
      }
    } catch { /* stream closed */ }
  }
  feed(target, null);
  // 'close' on the stream, as a pipe that has closed gives.
  if (!target.readableEnded) await new Promise<void>((resolve) => { target.once('end', () => resolve()); target.once('close', () => resolve()); target.resume(); });
}

class ChildProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly stdio: [Writable, Readable, Readable];
  exitCode: number | null = null;
  signalCode: string | null = null;
  killed = false;
  pid: number | undefined;
  spawnfile: string;
  spawnargs: string[];
  private _spawned = false;
  private _closed = false;
  private _exited = false;
  private _exitArgs: [number | null, string | null] = [null, null];
  /** The last signal kill() delivered. */
  private sent: string | null = null;

  private containerProcess: BridgeContainerProcess;
  private tracker: HandleTracker;

  constructor(containerProcess: BridgeContainerProcess, tracker: HandleTracker, file = '', args: string[] = []) {
    super();
    this.containerProcess = containerProcess;
    this.tracker = tracker;
    this.spawnfile = file;
    this.spawnargs = [file, ...args];
    this.pid = containerProcess.getPid();

    const stdin = childStdin(containerProcess.input);
    const stdout = new Readable({ read() { /* pushed as output arrives */ } });
    const stderr = new Readable({ read() { /* pushed as output arrives */ } });
    this.stdin = stdin;
    this.stdout = stdout;
    this.stderr = stderr;
    this.stdio = [stdin, stdout, stderr];

    // Keep the runtime alive while the child is running
    tracker.addHandle(this);

    const streams = Promise.all([pump(containerProcess.output, stdout), pump(containerProcess.stderr, stderr)]);

    const failure = containerProcess.spawnError;
    if (failure) {
      // The program could not be started: 'error', then 'close', no 'spawn' or 'exit', as in Node.
      this.pid = undefined;
      const err = Object.assign(new Error(`spawn ${file} ${failure}`), {
        errno: failure === 'ENOENT' ? -2 : -1, code: failure, syscall: `spawn ${file}`, path: file, spawnargs: args,
      });
      void streams.then(() => setTimeout(() => {
        this.stdin.destroy();
        this.emitSafely('error', err);
        this._closed = true;
        this._exitArgs = [-2, null];
        this.emitSafely('close', -2, null);
        this.tracker.removeHandle(this);
      }, 0));
      return;
    }

    // Emit 'spawn' — execa waits for both once('spawn') and once('exit')
    // via Promise.allSettled. Without 'spawn', it hangs forever.
    queueMicrotask(() => { this._spawned = true; this.emit('spawn'); });

    // setTimeout, not a microtask: execa sets up events.once('close', …)
    // after spawn() returns, and a quick command has exited by then.
    containerProcess.exit.then((code) => {
      // A runtime a signal ended reports 128 + its number; a killed one -1.
      const signal = code === -1 ? this.sent ?? 'SIGKILL'
        : this.sent && SIGNAL_EXIT_CODES[this.sent] === code ? this.sent : null;
      const exitCode = signal ? null : code;
      this.exitCode = exitCode;
      this.signalCode = signal;
      this._exitArgs = [exitCode, signal];
      setTimeout(() => {
        this._exited = true;
        this.emitSafely('exit', exitCode, signal);
        void streams.then(() => {
          if (!this.stdin.destroyed) this.stdin.destroy();
          this._closed = true;
          this.emitSafely('close', exitCode, signal);
          this.tracker.removeHandle(this);
        });
      }, 0);
    }).catch((err) => {
      setTimeout(() => {
        this.emitSafely('error', err);
        this.tracker.removeHandle(this);
      }, 0);
    });
  }

  /** A listener that calls process.exit() throws ProcessExitError; it must not escape the timer. */
  private emitSafely(event: string, ...args: unknown[]): void {
    try { this.emit(event, ...args); } catch (e) { if (!isProcessExitError(e)) throw e; }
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
    if ((event === 'close' && this._closed) || (event === 'exit' && this._exited)) {
      queueMicrotask(() => fn(...this._exitArgs));
    }
    return super.on(event, fn);
  }

  override once(event: string, fn: (...args: unknown[]) => void): this {
    if (event === 'spawn' && this._spawned) {
      queueMicrotask(() => fn());
      return this;
    }
    if ((event === 'close' && this._closed) || (event === 'exit' && this._exited)) {
      queueMicrotask(() => fn(...this._exitArgs));
      return this;
    }
    return super.once(event, fn);
  }

  /**
   * Send a signal. SIGKILL ends the child at once; any other is delivered to
   * its process.on(signal) handlers, and ends it, as Node's default does,
   * when it has none. Returns false when there is no process to signal.
   */
  kill(signal: string | number = 'SIGTERM'): boolean {
    const sig = signalOf(signal);
    if (this._exited || this.exitCode !== null || this.signalCode !== null || this.pid === undefined) return false;
    if (sig === '0') return true;
    this.killed = true;
    this.sent = sig;
    if (sig === 'SIGKILL' || !this.containerProcess.emitSignal) this.containerProcess.kill();
    else {
      // The child's handler runs now; its process.exit() unwinds by throwing,
      // and that is the child's exit, not an error in this caller.
      try { this.containerProcess.emitSignal(sig); } catch (e) { if (!isProcessExitError(e)) throw e; }
    }
    return true;
  }

  ref(): this { return this; }
  unref(): this { return this; }
  [Symbol.dispose](): void { if (!this.killed) this.kill(); }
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
    return new ChildProcess(cp, tracker, command, args);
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

  /** One shell word for `s`: single-quoted unless it is plainly safe. */
  const shellQuote = (s: string): string => (/^[A-Za-z0-9_\/.:=@%+,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

  type ExecOptions = {
    cwd?: string; env?: Record<string, string>; encoding?: string | null; timeout?: number;
    killSignal?: string | number; maxBuffer?: number; shell?: string | boolean;
  };
  type ExecCallback = (err: Error | null, stdout: unknown, stderr: unknown) => void;

  /**
   * What exec and execFile share, as Node's execFile: collect stdout and
   * stderr, enforce `timeout` and `maxBuffer`, and report a failure as an
   * error carrying code, killed, signal and cmd.
   */
  function run(file: string, args: string[], options: ExecOptions, callback: ExecCallback | undefined, shown: string): ChildProcess {
    const spawner = bridge.getSpawner();
    if (!spawner) throw new Error('child_process: process bridge not initialized');
    const encoding = options.encoding === undefined ? 'utf8' : options.encoding;
    const maxBuffer = options.maxBuffer ?? 1024 * 1024;
    const killSignal = options.killSignal ?? 'SIGTERM';
    signalOf(killSignal);
    const child = new ChildProcess(spawner(file, args, options.cwd ?? bridge.getDefaultCwd(), options.env), tracker, file, args);
    const out: Uint8Array[] = [];
    const err: Uint8Array[] = [];
    let sizes = [0, 0];
    let failure: Error | null = null;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    if (options.timeout && options.timeout > 0) {
      timer = setTimeout(() => { timer = null; timedOut = true; child.kill(killSignal); }, options.timeout);
    }
    const collect = (index: number, into: Uint8Array[], name: string) => (chunk: Uint8Array) => {
      if (failure) return;
      sizes[index] += chunk.length;
      if (sizes[index] > maxBuffer) {
        // Node keeps what fits.
        const room = chunk.length - (sizes[index] - maxBuffer);
        if (room > 0) into.push(chunk.subarray(0, room));
        failure = Object.assign(new RangeError(`${name} maxBuffer length exceeded`), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
        child.kill(killSignal);
        return;
      }
      into.push(chunk);
    };
    child.stdout.on('data', collect(0, out, 'stdout') as (...a: unknown[]) => void);
    child.stderr.on('data', collect(1, err, 'stderr') as (...a: unknown[]) => void);
    const text = (chunks: Uint8Array[]): unknown => {
      const all = Buffer.concat(chunks);
      return encoding && encoding !== 'buffer' && Buffer.isEncoding(encoding) ? all.toString(encoding) : all;
    };
    let reported = false;
    const report = (e: Error | null): void => {
      if (reported) return;
      reported = true;
      if (timer) clearTimeout(timer);
      if (callback) callback(e, text(out), text(err));
    };
    child.on('error', (e: unknown) => {
      Object.assign(e as object, { cmd: shown });
      report(e as Error);
    });
    child.on('close', (code: unknown, signal: unknown) => {
      if (code === -2 && child.pid === undefined) return; // reported by 'error'
      if (failure) { report(Object.assign(failure, { cmd: shown })); return; }
      if (code === 0 && signal === null) { report(null); return; }
      report(Object.assign(new Error(`Command failed: ${shown}\n${String(text(err))}`), {
        code: code ?? null, killed: child.killed || timedOut, signal: signal ?? null, cmd: shown,
      }));
    });
    return child;
  }

  /**
   * exec(cmd, [options], callback): run `cmd` through the shell. Our shell
   * runs pipes, redirects and builtins, and dispatches node/npm/npx.
   */
  function exec(cmd: string, optionsOrCb?: ExecOptions | ExecCallback | null, maybeCb?: ExecCallback): ChildProcess {
    const options = (typeof optionsOrCb === 'object' && optionsOrCb) || {};
    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb;
    return run('sh', ['-c', cmd], options, callback, cmd);
  }

  function execFile(
    file: string,
    argsOrOptionsOrCb?: string[] | ExecOptions | ExecCallback | null,
    optionsOrCb?: ExecOptions | ExecCallback | null,
    maybeCb?: ExecCallback,
  ): ChildProcess {
    const rest = [argsOrOptionsOrCb, optionsOrCb, maybeCb];
    const args = (Array.isArray(argsOrOptionsOrCb) ? argsOrOptionsOrCb : []).map(String);
    const options = (rest.find((a) => a !== null && typeof a === 'object' && !Array.isArray(a)) as ExecOptions | undefined) ?? {};
    const callback = rest.find((a) => typeof a === 'function') as ExecCallback | undefined;
    const shown = [file, ...args].join(' ');
    if (options.shell) return run('sh', ['-c', [file, ...args].map(shellQuote).join(' ')], options, callback, shown);
    return run(file, args, options, callback, shown);
  }

  /**
   * Synchronous command execution for shell builtins (echo, ls, cat,
   * grep, etc.). Delegates to the Rust shell executor which runs
   * synchronously on the WASM main thread.
   *
   * Throws for commands that need the async TS runtime (node, npm, npx)
   * since those can't be run synchronously.
   */
  type SyncOptions = { cwd?: string; env?: Record<string, string>; encoding?: string; stdio?: unknown; input?: unknown };

  /** Node's Buffer for `text`, or the text itself when an encoding is asked for. */
  const encoded = (text: string, encoding: string | undefined): string | Uint8Array => {
    if (encoding && encoding !== 'buffer') return text;
    return (Buffer as unknown as { from(s: string): Uint8Array }).from(text);
  };

  function runSync(cmd: string, options?: SyncOptions): { stdout: string; stderr: string; exitCode: number } {
    const shellExec = bridge.getShellExecute();
    if (!shellExec) throw new Error('child_process: shell executor not initialized.');
    const r = shellExec(cmd, options?.cwd ?? bridge.getDefaultCwd(), options?.env);
    return { stdout: r.stdout, stderr: r.stderr ?? '', exitCode: r.exitCode };
  }

  /**
   * Synchronous command execution for shell builtins (echo, ls, cat,
   * grep, etc.), on the Rust shell, which runs synchronously.
   * node, npm and npx need the async runtime, so here they are "not found".
   */
  function execSync(cmd: string, options?: SyncOptions): string | Uint8Array {
    const result = runSync(cmd, options);
    // With no stdio option, Node passes the child's stderr on to ours.
    if (options?.stdio === undefined && result.stderr) {
      try {
        (globalThis as { process?: { stderr?: { write?: (s: string) => boolean } } }).process?.stderr?.write?.(result.stderr);
      } catch { /* no stderr to pass it to */ }
    }
    if (result.exitCode !== 0) {
      throw Object.assign(new Error(`Command failed: ${cmd}${result.stderr ? `\n${result.stderr}` : ''}`), {
        status: result.exitCode, signal: null, stdout: encoded(result.stdout, options?.encoding), stderr: encoded(result.stderr, options?.encoding), cmd,
      });
    }
    return encoded(result.stdout, options?.encoding);
  }

  /**
   * execFileSync(file, args?, options?): run `file` with `args` passed as
   * separate words (no shell interpretation of their contents), on the same
   * synchronous executor as execSync. Throws like Node on a non-zero exit.
   */
  function execFileSync(
    file: string,
    argsOrOptions?: string[] | { cwd?: string; env?: Record<string, string>; encoding?: string },
    maybeOptions?: { cwd?: string; env?: Record<string, string>; encoding?: string },
  ): string | Uint8Array {
    const args = Array.isArray(argsOrOptions) ? argsOrOptions : [];
    const options = Array.isArray(argsOrOptions) ? maybeOptions : argsOrOptions ?? undefined;
    const cmd = [file, ...args.map(String)].map(shellQuote).join(' ');
    try {
      return execSync(cmd, options);
    } catch (err) {
      const e = err as Error & { cmd?: string; status?: number; stdout?: string };
      e.message = `Command failed: ${[file, ...args].join(' ')}`;
      e.cmd = [file, ...args].join(' ');
      throw e;
    }
  }

  function spawnSync(command: string, argsOrOptions?: string[] | SyncOptions, maybeOptions?: SyncOptions) {
    const args = (Array.isArray(argsOrOptions) ? argsOrOptions : []).map(String);
    const options = Array.isArray(argsOrOptions) ? maybeOptions : argsOrOptions;
    // Each argument stays one word: joining them unquoted split an
    // argument that contained a space.
    const result = runSync([command, ...args].map(shellQuote).join(' '), options);
    if (result.exitCode === 127 && !result.stdout && result.stderr === `${command}: command not found\n`) {
      // As Node: the program could not be started.
      const error = Object.assign(new Error(`spawnSync ${command} ENOENT`), {
        errno: -2, code: 'ENOENT', syscall: `spawnSync ${command}`, path: command, spawnargs: args,
      });
      return { error, status: null, signal: null, output: null, pid: 0, stdout: null, stderr: null };
    }
    const stdout = encoded(result.stdout, options?.encoding);
    const stderr = encoded(result.stderr, options?.encoding);
    return { status: result.exitCode, signal: null, output: [null, stdout, stderr], pid: 0, stdout, stderr };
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

    // Phase 12 — when a real-worker spawner is registered AND
    // WC_REAL_FORK isn't explicitly disabled, route through the
    // real-thread path. Matches the Phase-6 WC_REAL_THREADS=0 pattern.
    // Cooperative fallback when:
    //   - no spawner registered (browser without COOP+COEP, host
    //     without Node worker_threads, etc.)
    //   - user explicitly opts out via WC_REAL_FORK=0
    //   - the modulePath read or spawner call throws
    {
      // Phase 12 — OPT-IN by default because the first iteration's
      // child realm has no fs/require (see child_process-real.md). Setting
      // WC_REAL_FORK=1 (env or globalThis) routes through the real path.
      // Once the per-realm kernel-rpc bridge is built, this can flip to
      // opt-out matching the WC_REAL_THREADS pattern.
      const procEnv = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
      const gEnv = (globalThis as { WC_REAL_FORK?: unknown }).WC_REAL_FORK;
      const realEnabled =
        /^(1|true|on)$/i.test(String(procEnv?.WC_REAL_FORK ?? '')) ||
        /^(1|true|on)$/i.test(String(gEnv ?? ''));
      const spawnerFn = getRealWorkerSpawnerForFork();
      if (realEnabled && typeof spawnerFn === 'function') {
        try {
          const kernelRpc = (tracker as unknown as {
            rpc?: {
              fsReadFileUtf8: (p: string) => string;
              fsWriteFileStr: (p: string, d: string) => void;
              fsExists: (p: string) => boolean;
              fsMkdir: (p: string, r: boolean) => void;
              fsReaddir: (p: string) => string;
            };
          }).rpc;
          const moduleSource = kernelRpc?.fsReadFileUtf8(modulePath) ?? '';
          if (!moduleSource) throw new Error('phase12: empty module source');
          const child = spawnRealFork(spawnerFn, {
            moduleSource,
            args,
            env: { ...(options.env ?? {}) },
            // Give the child a working require()/fs by letting it block on
            // this realm over the sync bridge (worker/sync-bridge.ts).
            // Without this the child is the historical no-fs island.
            kernel: kernelRpc,
          }) as unknown as ChildProcess;
          return child;
        } catch {
          // Real path failed — fall through to cooperative below.
        }
      }
    }

    // Capture the calling runtime's stdout/stderr writers BEFORE the
    // child runtime is constructed. Once `new NodeRuntime()` runs in
    // spawn() below, globalThis.process is reassigned to the child's
    // process object, so any later globalThis.process access points at
    // the wrong runtime. Real Node fork() defaults to stdio:'inherit'
    // for stdout/stderr; we mirror that by forwarding chunks from the
    // child's combined output back through the captured writer.
    const parentProc = (globalThis as { process?: {
      stdout?: { write?: (s: string) => boolean };
      stderr?: { write?: (s: string) => boolean };
    } }).process;
    const parentStdoutWrite = parentProc?.stdout?.write
      ? parentProc.stdout.write.bind(parentProc.stdout)
      : null;

    // Set up the bidirectional IPC channel. Cooperative fork: both
    // sides run in the same JS realm, so the channel is just a pair
    // of EventEmitters. The channel id is passed to the child via
    // NODE_CHANNEL_FD (Node's own convention for "you have IPC").
    const channel = makeIpcChannel();
    const channelId = registerChannel(channel);
    const env = { ...(options.env ?? {}), NODE_CHANNEL_FD: String(channelId) };
    const child = spawn('node', [modulePath, ...args], { ...options, env });
    attachParentIpc(child, channel, channelId);

    // Inherit child's stdout/stderr into the calling runtime's stdout,
    // matching real Node's fork() default. The forwarding is per-fork
    // (not global) so multiple parallel forks each route to their own
    // parent without cross-contamination. ContainerProcess merges
    // stdout/stderr into one stream, so we listen on child.stdout only.
    if (parentStdoutWrite && options.stdio !== 'ignore') {
      child.stdout.on('data', (chunk: unknown) => {
        const text = typeof chunk === 'string'
          ? chunk
          : (chunk && typeof (chunk as { toString?: () => string }).toString === 'function'
              ? (chunk as { toString: () => string }).toString()
              : String(chunk));
        try { parentStdoutWrite(text); }
        catch (e) {
          if (!isProcessExitError(e)) throw e;
        }
      });
    }

    return child;
  }

  /**
   * Wire the parent-side IPC surface onto a ChildProcess returned
   * by fork(). The child runtime's process object reads
   * NODE_CHANNEL_FD and wires its own send / on('message') against
   * the same channel via the registry — see worker/process-object.ts.
   */
  function attachParentIpc(child: ChildProcess, channel: ReturnType<typeof makeIpcChannel>, channelId: number): void {
    (child as ChildProcess & { connected: boolean }).connected = true;

    // child.send(msg, cb?) — clone and post to the child's listeners.
    // Wrap the emit in try/catch so a ProcessExitError thrown by the
    // peer's message listener (a common pattern: `process.on('message',
    // … process.exit(0))`) doesn't escape to the host realm as an
    // uncaught exception. The peer runtime's own exit handler tears
    // down its state — the parent doesn't need to see the error.
    (child as ChildProcess & { send: (msg: unknown, cb?: (err: Error | null) => void) => boolean })
      .send = (msg: unknown, cb?: (err: Error | null) => void) => {
        if (!channel.parentConnected) {
          if (cb) queueMicrotask(() => cb(new Error('channel closed')));
          return false;
        }
        const cloned = structuredCloneSafe(msg);
        queueMicrotask(() => {
          try { channel.childEmitter.emit('message', cloned); }
          catch (e) {
            const isProcessExit = e && typeof e === 'object' && (e as { name?: string }).name === 'ProcessExitError';
            if (!isProcessExit) throw e;
          }
        });
        if (cb) queueMicrotask(() => cb(null));
        return true;
      };

    // child.disconnect() — tear down the channel and emit disconnect
    // on both sides. The child's process.connected goes false; its
    // process.on('disconnect') fires.
    (child as ChildProcess & { disconnect: () => void }).disconnect = () => {
      if (!channel.parentConnected) return;
      channel.parentConnected = false;
      channel.childConnected = false;
      queueMicrotask(() => {
        try { channel.parentEmitter.emit('disconnect'); }
        catch (e) { if (!isProcessExitError(e)) throw e; }
      });
      queueMicrotask(() => {
        try { channel.childEmitter.emit('disconnect'); }
        catch (e) { if (!isProcessExitError(e)) throw e; }
      });
      unregisterChannel(channelId);
    };

    // child.on('message', fn) — subscribe to messages FROM the child.
    // We override the EventEmitter on() so subscribers register on
    // the IPC emitter, not the ChildProcess's own emitter (which
    // already carries spawn/exit/close).
    const origOn = child.on.bind(child);
    child.on = ((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'message' || event === 'disconnect') {
        channel.parentEmitter.on(event, listener);
        return child;
      }
      return origOn(event, listener);
    }) as typeof child.on;

    const origOnce = child.once.bind(child);
    child.once = ((event: string, listener: (...args: unknown[]) => void) => {
      if (event === 'message' || event === 'disconnect') {
        channel.parentEmitter.once(event, listener);
        return child;
      }
      return origOnce(event, listener);
    }) as typeof child.once;

    const origOff = child.off?.bind(child);
    if (origOff) {
      child.off = ((event: string, listener: (...args: unknown[]) => void) => {
        if (event === 'message' || event === 'disconnect') {
          channel.parentEmitter.off(event, listener);
          return child;
        }
        return origOff(event, listener);
      }) as typeof child.off;
    }

    // When the child exits, auto-disconnect.
    child.on('exit', () => {
      if (channel.parentConnected) {
        channel.parentConnected = false;
        channel.childConnected = false;
        unregisterChannel(channelId);
      }
    });
  }

  return {
    spawn,
    exec,
    execFile,
    execSync,
    execFileSync,
    spawnSync,
    fork,
    ChildProcess,
  };
}

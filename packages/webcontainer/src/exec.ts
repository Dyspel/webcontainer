/**
 * `container.exec()`: run a command and return what happened as data —
 * exit code, stdout and stderr apart, duration, the files it changed, the
 * ports it opened and the errors in its output. Built on the same process
 * start as `spawn`; see exec-changes.ts and exec-errors.ts for the parts.
 */
import type { KernelWasm } from './kernel-bridge.js';
import type { ContainerProcess } from './process.js';
import type { ExecOptions, ExecPort, ExecProcess, ExecResult } from './types.js';
import { trackFileChanges } from './exec-changes.js';
import { parseErrors, stripAnsi } from './exec-errors.js';

/** What exec needs from a container. */
export interface ExecRuntime {
  workdir: string;
  kernel: KernelWasm;
  /**
   * Start a process whose output stream is not buffered. `onStream` must be
   * attached before the program runs: a shell builtin finishes inside the
   * call.
   */
  spawn(
    command: string,
    args: string[],
    cwd: string,
    env: Record<string, string> | undefined,
    onStream: (stream: 'stdout' | 'stderr', data: string) => void,
  ): ContainerProcess;
  /** Subscribe to the container's `port` events. */
  onPort(listener: (port: number, state: 'open' | 'close', url: string) => void): () => void;
}

export const DEFAULT_MAX_OUTPUT = 1024 * 1024;

/** The last `max` characters written. Trimmed lazily, so a push is cheap. */
class Tail {
  private text = '';
  dropped = false;
  constructor(private readonly max: number) {}
  push(data: string): void {
    this.text += data;
    if (this.text.length > this.max * 2) this.trim();
  }
  private trim(): void {
    if (this.text.length > this.max) {
      this.text = this.text.slice(this.text.length - this.max);
      this.dropped = true;
    }
  }
  value(): string {
    this.trim();
    return this.text;
  }
}

function resolveCwd(workdir: string, cwd: string): string {
  const parts = cwd.startsWith('/') ? [] : workdir.split('/').filter(Boolean);
  for (const seg of cwd.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return '/' + parts.join('/');
}

const now = (): number =>
  typeof globalThis.performance?.now === 'function' ? globalThis.performance.now() : Date.now();

/**
 * Run `command`. With `args` (an array, even empty) the program is started
 * directly, as `spawn` does; without, `command` is a shell command line run
 * by `sh -c`, as Node's `child_process.exec` does.
 */
export function runExec(
  rt: ExecRuntime,
  command: string,
  args: string[] | undefined,
  opts: ExecOptions = {},
): Promise<ExecResult> {
  if (typeof command !== 'string' || command.length === 0) {
    throw new TypeError('exec: command must be a non-empty string');
  }
  const argv = args === undefined ? ['-c', command] : args.map((a, i) => {
    if (a === null || a === undefined) throw new TypeError(`exec: args[${i}] is ${a}; must be string-coercible`);
    return String(a);
  });
  const program = args === undefined ? 'sh' : command;
  const workdir = rt.workdir;
  const cwd = opts.cwd ? resolveCwd(workdir, opts.cwd) : workdir;
  const env = opts.env
    ? Object.fromEntries(Object.entries(opts.env).map(([k, v]) => [k, String(v)]))
    : undefined;
  const maxOutput = opts.maxOutput !== undefined && opts.maxOutput >= 0 ? opts.maxOutput : DEFAULT_MAX_OUTPUT;
  const stdout = new Tail(maxOutput);
  const stderr = new Tail(maxOutput);

  const tracker = trackFileChanges(rt.kernel, { workdir, includeNodeModules: opts.includeNodeModules === true });
  const ports = new Map<number, ExecPort>();
  let onPortOpen: ((port: number) => void) | null = null;
  const unsubscribe = rt.onPort((port, state, url) => {
    if (state === 'open') {
      ports.delete(port); // reopened: move to the end
      ports.set(port, { port, url, open: true });
      onPortOpen?.(port);
    } else {
      const p = ports.get(port);
      if (p) p.open = false;
    }
  });

  const started = now();
  let proc: ContainerProcess;
  try {
    proc = rt.spawn(program, argv, cwd, env, (stream, data) => (stream === 'stdout' ? stdout : stderr).push(data));
  } catch (err) {
    tracker.stop();
    unsubscribe();
    throw err;
  }

  // stdin is closed, as for a command run with `< /dev/null`: a program
  // that asks a question gets end-of-input instead of waiting forever.
  const writer = proc.input.getWriter();
  if (opts.stdin) void writer.write(opts.stdin).catch(() => { /* exited */ });
  void writer.close().catch(() => { /* exited */ });

  let exited = false;
  let killedBy: 'timeout' | 'kill' | null = null;
  const kill = (why: 'timeout' | 'kill') => {
    if (exited) return;
    killedBy ??= why;
    proc.kill();
  };
  let timer: ReturnType<typeof setTimeout> | null =
    opts.timeout && opts.timeout > 0 ? setTimeout(() => kill('timeout'), opts.timeout) : null;
  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const signal = opts.signal;
  const onAbort = () => kill('kill');
  if (signal) {
    if (signal.aborted) queueMicrotask(onAbort);
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  const result = (code: number | null, running: boolean, final: boolean): ExecResult => {
    const durationMs = Math.round(now() - started);
    // A script's parts reach it through terminal-mode pipes, which turn
    // newlines into CRLF; a command's output has the newlines it wrote.
    const clean = (s: string) => (opts.color ? s : stripAnsi(s)).replace(/\r\n/g, '\n');
    const out = clean(stdout.value());
    const err = clean(stderr.value());
    const files = final ? tracker.stop() : tracker.current();
    return {
      exitCode: running || killedBy ? null : code,
      signal: killedBy ? 'SIGTERM' : null,
      timedOut: killedBy === 'timeout',
      running,
      stdout: out,
      stderr: err,
      durationMs,
      files,
      ports: [...ports.values()].map((p) => ({ ...p })),
      // One pass over both, so an error both print is reported once.
      errors: parseErrors(out && err ? `${out}\n${err}` : out || err, { workdir, cwd }),
      truncated: { stdout: stdout.dropped, stderr: stderr.dropped },
    };
  };

  const finished = proc.exit.then((code) => {
    exited = true;
    clearTimer();
    signal?.removeEventListener('abort', onAbort);
    unsubscribe();
    onPortOpen = null;
    return result(code, false, true);
  });

  const want = opts.waitForPort;
  if (want === undefined || want === false) return finished;

  return new Promise<ExecResult>((resolve) => {
    let settled = false;
    onPortOpen = (port) => {
      if (settled || exited || (typeof want === 'number' && port !== want)) return;
      settled = true;
      onPortOpen = null;
      // The limit was for the port to open; the server now runs on.
      clearTimer();
      const early = result(null, true, false);
      const handle: ExecProcess = { kill: () => kill('kill'), result: finished };
      Object.defineProperty(early, 'process', { value: handle, enumerable: false });
      resolve(early);
    };
    // A program can get as far as listen() inside the spawn call (a script
    // read from a file runs synchronously up to its first wait), so the port
    // may already be open.
    for (const p of ports.values()) {
      if (p.open) onPortOpen(p.port);
    }
    void finished.then((r) => {
      if (settled) return;
      settled = true;
      resolve(r);
    });
  });
}

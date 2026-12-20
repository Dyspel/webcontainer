import type { WebContainerProcess } from './types.js';

/**
 * Implementation of WebContainerProcess.
 * Wraps a process running in a Web Worker.
 */
export class ContainerProcess implements WebContainerProcess {
  readonly exit: Promise<number>;
  readonly input: WritableStream<string>;
  readonly output: ReadableStream<string>;

  private pid: number;
  private exitResolve!: (code: number) => void;
  private outputController!: ReadableStreamDefaultController<string>;
  private killed = false;
  private exitResolved = false;
  private dimensions: { cols: number; rows: number };
  /** True when spawn() was given a terminal size (or resize() was called). */
  terminalGiven = false;
  /**
   * When false (from `spawn(..., { output: false })`) the output stream
   * exists but never emits chunks — matching the upstream API contract
   * that `output: false` suppresses all terminal output.
   */
  private outputEnabled: boolean;
  /**
   * Started by child_process: output is a pipe, not a terminal, so newlines
   * stay as written, and stderr is a stream of its own.
   */
  readonly piped: boolean;
  /** The child's stderr, when piped. Otherwise stderr joins `output`. */
  readonly stderr: ReadableStream<string> | undefined;
  private stderrController: ReadableStreamDefaultController<string> | undefined;
  /** Where stderr goes instead, for a script part run inside another process. */
  errorSink: ((data: string) => void) | null = null;
  /** Set when the program could not be started (Node's spawn error code, e.g. ENOENT). */
  spawnError: string | null = null;
  /**
   * Sees every chunk the program writes, told apart by stream, whether or
   * not stderr also joins `output` and whether or not output is enabled.
   * Used by `container.exec()`, which reports stdout and stderr separately.
   */
  onStream: ((stream: 'stdout' | 'stderr', data: string) => void) | null = null;

  /**
   * Input written to `proc.input` before the runtime has attached its
   * stdin handler. Handlers are wired asynchronously (onRuntime fires
   * after worker/runtime construction), so a consumer that writes
   * immediately after spawn() must not lose data — the upstream
   * contract allows `spawn(); input.getWriter().write(...)` with no
   * intervening await. Flushed in-order when `onInput` is attached.
   */
  private pendingInput: string[] = [];
  private pendingInputEnd = false;
  private _onInput: ((data: string) => void) | null = null;
  private _onInputEnd: (() => void) | null = null;

  /**
   * Callback for handling input data.
   * Override this to intercept input (used by ShellSession).
   * Assigning a handler flushes any input buffered before attach.
   */
  get onInput(): ((data: string) => void) | null {
    return this._onInput;
  }
  set onInput(fn: ((data: string) => void) | null) {
    this._onInput = fn;
    if (fn) {
      for (const chunk of this.pendingInput.splice(0)) fn(chunk);
      this.maybeFlushInputEnd();
    }
  }

  /**
   * Callback invoked when the input stream is closed from the outside
   * (e.g. `proc.input.getWriter().close()`). Used by the node runtime
   * to close process.stdin so readline and other consumers see EOF.
   * A close that raced ahead of attach is delivered on assignment,
   * after any buffered chunks.
   */
  get onInputEnd(): (() => void) | null {
    return this._onInputEnd;
  }
  set onInputEnd(fn: (() => void) | null) {
    this._onInputEnd = fn;
    this.maybeFlushInputEnd();
  }

  private maybeFlushInputEnd(): void {
    if (this.pendingInputEnd && this.pendingInput.length === 0 && this._onInputEnd) {
      this.pendingInputEnd = false;
      this._onInputEnd();
    }
  }

  /**
   * Emit a signal on the process's event system. Used by child.kill('SIGTERM')
   * to deliver signals to the child's process.on('SIGTERM', ...) handlers.
   * Set by WorkerManager when wiring runtime controls.
   */
  emitSignal: ((signal: string) => void) | undefined = undefined;

  /**
   * Stops the runtime behind this process when it is killed (closing its
   * servers). Set by WorkerManager when wiring runtime controls.
   */
  onKill: (() => void) | null = null;

  /**
   * Callback for handling resize events.
   */
  onResize: ((dims: { cols: number; rows: number }) => void) | null = null;

  constructor(
    pid: number,
    opts?: { output?: boolean; dimensions?: { cols: number; rows: number }; piped?: boolean }
  ) {
    this.pid = pid;
    this.outputEnabled = opts?.output !== false;
    this.piped = opts?.piped === true;
    this.stderr = this.piped
      ? new ReadableStream<string>({ start: (controller) => { this.stderrController = controller; } })
      : undefined;
    // Honor the initial terminal size passed at spawn time
    // (`spawn(..., { terminal: { cols, rows } })`); default to 80x24.
    this.dimensions = opts?.dimensions
      ? { cols: opts.dimensions.cols, rows: opts.dimensions.rows }
      : { cols: 80, rows: 24 };
    this.terminalGiven = opts?.dimensions !== undefined;

    // Set up exit promise
    this.exit = new Promise<number>((resolve) => {
      this.exitResolve = resolve;
    });

    // Set up output readable stream
    this.output = new ReadableStream<string>({
      start: (controller) => {
        this.outputController = controller;
      },
    });

    // Set up input writable stream. Chunks/EOF arriving before the
    // runtime attaches its handlers are buffered, never dropped.
    this.input = new WritableStream<string>({
      write: (chunk) => {
        if (this.killed) return;
        if (this._onInput) this._onInput(chunk);
        else this.pendingInput.push(chunk);
      },
      close: () => {
        if (this.killed) return;
        this.pendingInputEnd = true;
        this.maybeFlushInputEnd();
      },
      abort: () => {
        if (this.killed) return;
        this.pendingInputEnd = true;
        this.maybeFlushInputEnd();
      },
    });
  }

  kill(): void {
    if (this.killed) return;
    this.killed = true;
    try { this.onKill?.(); } catch { /* the runtime is already gone */ }
    this.resolveExit(-1);
  }

  resize(dimensions: { cols: number; rows: number }): void {
    this.dimensions = dimensions;
    this.terminalGiven = true;
    this.onResize?.(dimensions);
  }

  /** Push data to the output stream (called by the runtime). */
  pushOutput(data: string): void {
    if (this.killed) return;
    this.onStream?.('stdout', data);
    this.enqueueOutput(data);
  }

  private enqueueOutput(data: string): void {
    if (!this.outputController) return;
    // `spawn(..., { output: false })`: swallow all output chunks.
    if (!this.outputEnabled) return;
    // A terminal wants \r\n; a pipe gets the bytes as written.
    const normalized = this.piped ? data : data.replace(/\r?\n/g, '\r\n');
    try {
      this.outputController.enqueue(normalized);
    } catch {
      // Controller already closed (e.g. logger.error racing with
      // resolveExit's close()). Swallow — the output is lost but we
      // don't want the error to propagate up through writeStderr and
      // unwind the guest runtime.
    }
  }

  /** Push to stderr: its own stream when piped, else the output stream. */
  pushError(data: string): void {
    if (this.errorSink) { this.errorSink(data); return; }
    if (this.killed) return;
    this.onStream?.('stderr', data);
    if (!this.stderrController) { this.enqueueOutput(data); return; }
    if (!this.outputEnabled) return;
    try { this.stderrController.enqueue(data); } catch { /* closed */ }
  }

  /** Close the output stream and resolve exit (called by the runtime). */
  resolveExit(code: number): void {
    if (this.exitResolved) return;
    this.exitResolved = true;
    try {
      this.outputController?.close();
    } catch {
      // Already closed
    }
    try { this.stderrController?.close(); } catch { /* already closed */ }
    this.exitResolve(code);
  }

  /** Get the process ID. */
  getPid(): number {
    return this.pid;
  }

  /** Get current terminal dimensions. */
  getDimensions(): { cols: number; rows: number } {
    return this.dimensions;
  }
}

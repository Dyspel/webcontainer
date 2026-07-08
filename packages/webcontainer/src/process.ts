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
  /**
   * When false (from `spawn(..., { output: false })`) the output stream
   * exists but never emits chunks — matching the upstream API contract
   * that `output: false` suppresses all terminal output.
   */
  private outputEnabled: boolean;

  /**
   * Callback for handling input data.
   * Override this to intercept input (used by ShellSession).
   */
  onInput: ((data: string) => void) | null = null;

  /**
   * Callback invoked when the input stream is closed from the outside
   * (e.g. `proc.input.getWriter().close()`). Used by the node runtime
   * to close process.stdin so readline and other consumers see EOF.
   */
  onInputEnd: (() => void) | null = null;

  /**
   * Emit a signal on the process's event system. Used by child.kill('SIGTERM')
   * to deliver signals to the child's process.on('SIGTERM', ...) handlers.
   * Set by WorkerManager when wiring runtime controls.
   */
  emitSignal: ((signal: string) => void) | undefined = undefined;

  /**
   * Callback for handling resize events.
   */
  onResize: ((dims: { cols: number; rows: number }) => void) | null = null;

  constructor(
    pid: number,
    opts?: { output?: boolean; dimensions?: { cols: number; rows: number } }
  ) {
    this.pid = pid;
    this.outputEnabled = opts?.output !== false;
    // Honor the initial terminal size passed at spawn time
    // (`spawn(..., { terminal: { cols, rows } })`); default to 80x24.
    this.dimensions = opts?.dimensions
      ? { cols: opts.dimensions.cols, rows: opts.dimensions.rows }
      : { cols: 80, rows: 24 };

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

    // Set up input writable stream
    this.input = new WritableStream<string>({
      write: (chunk) => {
        if (!this.killed) {
          if (this.onInput) {
            this.onInput(chunk);
          }
        }
      },
      close: () => {
        if (!this.killed && this.onInputEnd) {
          this.onInputEnd();
        }
      },
      abort: () => {
        if (!this.killed && this.onInputEnd) {
          this.onInputEnd();
        }
      },
    });
  }

  kill(): void {
    if (this.killed) return;
    this.killed = true;
    this.resolveExit(-1);
  }

  resize(dimensions: { cols: number; rows: number }): void {
    this.dimensions = dimensions;
    this.onResize?.(dimensions);
  }

  /** Push data to the output stream (called by the runtime). */
  pushOutput(data: string): void {
    if (this.killed || !this.outputController) return;
    // `spawn(..., { output: false })`: swallow all output chunks.
    if (!this.outputEnabled) return;
    // Convert bare \n to \r\n for terminal compatibility
    const normalized = data.replace(/\r?\n/g, '\r\n');
    try {
      this.outputController.enqueue(normalized);
    } catch {
      // Controller already closed (e.g. logger.error racing with
      // resolveExit's close()). Swallow — the output is lost but we
      // don't want the error to propagate up through writeStderr and
      // unwind the guest runtime.
    }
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

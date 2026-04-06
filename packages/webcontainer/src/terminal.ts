/**
 * Terminal adapter for connecting xterm.js (or any terminal emulator)
 * to WebContainer processes.
 *
 * Provides:
 * - Bidirectional stream bridging (terminal ↔ process)
 * - ANSI escape code passthrough
 * - Terminal resize propagation
 * - Automatic cleanup on process exit
 */

import type { WebContainerProcess } from './types.js';

/** Terminal emulator interface (compatible with xterm.js ITerminal). */
export interface ITerminal {
  onData(callback: (data: string) => void): { dispose(): void };
  onResize?(callback: (size: { cols: number; rows: number }) => void): { dispose(): void };
  write(data: string): void;
  readonly cols: number;
  readonly rows: number;
}

/** Options for attaching a terminal to a process. */
export interface TerminalAttachOptions {
  /** Write a clear sequence to the terminal before attaching (default: false) */
  clear?: boolean;
  /** Auto-dispose the terminal attachment when the process exits (default: true) */
  autoDispose?: boolean;
}

/** A disposable terminal attachment. Call dispose() to detach. */
export interface TerminalAttachment {
  /** Detach the terminal from the process. */
  dispose(): void;
  /** Promise that resolves with the process exit code. */
  readonly exit: Promise<number>;
}

/**
 * Attach a terminal emulator to a WebContainer process.
 *
 * Bridges the terminal's input/output to the process's stdin/stdout
 * streams, with full ANSI passthrough.
 *
 * Usage with xterm.js:
 * ```ts
 * const terminal = new Terminal();
 * terminal.open(containerEl);
 * const proc = await container.spawn('jsh');
 * const attachment = attachTerminal(terminal, proc);
 * // Later: attachment.dispose();
 * ```
 */
export function attachTerminal(
  terminal: ITerminal,
  process: WebContainerProcess,
  options?: TerminalAttachOptions
): TerminalAttachment {
  const disposables: Array<{ dispose(): void }> = [];
  let disposed = false;

  // Clear terminal if requested
  if (options?.clear) {
    terminal.write('\x1b[2J\x1b[H');
  }

  // Set initial terminal dimensions
  process.resize({ cols: terminal.cols, rows: terminal.rows });

  // Terminal input → process stdin
  const inputWriter = process.input.getWriter();

  const dataDisposable = terminal.onData((data) => {
    if (!disposed) {
      inputWriter.write(data).catch(() => {
        // Process may have already exited
      });
    }
  });
  disposables.push(dataDisposable);

  // Terminal resize → process resize
  if (terminal.onResize) {
    const resizeDisposable = terminal.onResize((size) => {
      if (!disposed) {
        process.resize(size);
      }
    });
    disposables.push(resizeDisposable);
  }

  // Process output → terminal write (with ANSI passthrough)
  const outputReader = process.output.getReader();

  const readOutput = async () => {
    try {
      while (true) {
        const { done, value } = await outputReader.read();
        if (done || disposed) break;
        // Pass through directly — all ANSI escape codes preserved
        terminal.write(value);
      }
    } catch {
      // Stream closed or disposed
    }
  };

  readOutput();

  // Auto-cleanup on process exit
  const exitPromise = process.exit.then((code) => {
    if (options?.autoDispose !== false) {
      dispose();
    }
    return code;
  });

  function dispose() {
    if (disposed) return;
    disposed = true;

    for (const d of disposables) {
      try { d.dispose(); } catch { /* ignore */ }
    }
    disposables.length = 0;

    try { inputWriter.close(); } catch { /* ignore */ }
    try { outputReader.cancel(); } catch { /* ignore */ }
  }

  return {
    dispose,
    exit: exitPromise,
  };
}

/**
 * ANSI escape code helpers for terminal control.
 */
export const ANSI = {
  // Cursor movement
  cursorUp: (n = 1) => `\x1b[${n}A`,
  cursorDown: (n = 1) => `\x1b[${n}B`,
  cursorForward: (n = 1) => `\x1b[${n}C`,
  cursorBack: (n = 1) => `\x1b[${n}D`,
  cursorTo: (col: number) => `\x1b[${col + 1}G`,
  cursorPosition: (row: number, col: number) => `\x1b[${row + 1};${col + 1}H`,
  saveCursor: '\x1b[s',
  restoreCursor: '\x1b[u',
  hideCursor: '\x1b[?25l',
  showCursor: '\x1b[?25h',

  // Erasing
  eraseLine: '\x1b[2K',
  eraseToEnd: '\x1b[K',
  eraseToStart: '\x1b[1K',
  eraseScreen: '\x1b[2J',

  // Text style
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  underline: '\x1b[4m',

  // Colors
  red: '\x1b[31m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  blue: '\x1b[34m',
  magenta: '\x1b[35m',
  cyan: '\x1b[36m',
  white: '\x1b[37m',
  gray: '\x1b[90m',

  // Background
  bgRed: '\x1b[41m',
  bgGreen: '\x1b[42m',
  bgYellow: '\x1b[43m',
  bgBlue: '\x1b[44m',
};

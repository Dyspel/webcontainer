/**
 * Node.js `readline` built-in polyfill.
 *
 * Implements the core line-by-line input API that CLIs use:
 *   const rl = readline.createInterface({ input: process.stdin, output });
 *   rl.on('line', (line) => ...);
 *   rl.question('Prompt? ', (answer) => ...);
 *   rl.close();
 *
 * Backed by a Readable input stream (process.stdin in practice). Data
 * events are accumulated into a buffer and split on newline; each
 * complete line fires 'line'. question() prints a prompt to the output
 * stream, then resolves with the next line.
 */

import { EventEmitter } from './events.js';

export interface ReadlineInterfaceOptions {
  input: {
    on(event: string, listener: (...args: unknown[]) => void): unknown;
    pause?: () => unknown;
    resume?: () => unknown;
  };
  output?: {
    write(data: string): unknown;
  };
  terminal?: boolean;
  prompt?: string;
  historySize?: number;
  tabSize?: number;
  crlfDelay?: number;
}

class Interface extends EventEmitter {
  private input: ReadlineInterfaceOptions['input'];
  private output: ReadlineInterfaceOptions['output'] | null;
  private buffer = '';
  private closed = false;
  private promptString: string;
  private history: string[] = [];
  private pendingQuestion: ((answer: string) => void) | null = null;

  constructor(options: ReadlineInterfaceOptions) {
    super();
    this.input = options.input;
    this.output = options.output ?? null;
    this.promptString = options.prompt ?? '> ';

    // Subscribe to input data events
    this.input.on('data', (chunk: unknown) => {
      if (this.closed) return;
      const text = typeof chunk === 'string'
        ? chunk
        : chunk instanceof Uint8Array
          ? new TextDecoder().decode(chunk)
          : String(chunk);
      this.ingest(text);
    });

    this.input.on('end', () => {
      this.flushRemainder();
      this.close();
    });
  }

  /**
   * Split incoming text into lines. Partial lines are kept in `buffer`.
   */
  private ingest(text: string): void {
    this.buffer += text;
    let idx: number;
    while ((idx = this.findLineEnd()) !== -1) {
      const line = this.buffer.slice(0, idx);
      // Skip the line terminator
      const skip = this.buffer[idx] === '\r' && this.buffer[idx + 1] === '\n' ? 2 : 1;
      this.buffer = this.buffer.slice(idx + skip);
      this.emitLine(line);
    }
  }

  private findLineEnd(): number {
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (ch === '\n' || ch === '\r') return i;
    }
    return -1;
  }

  private emitLine(line: string): void {
    if (line.length > 0) this.history.unshift(line);

    // A pending question() call consumes the next line exclusively
    if (this.pendingQuestion) {
      const resolver = this.pendingQuestion;
      this.pendingQuestion = null;
      resolver(line);
      return;
    }

    this.emit('line', line);
  }

  private flushRemainder(): void {
    if (this.buffer.length > 0) {
      const line = this.buffer;
      this.buffer = '';
      this.emitLine(line);
    }
  }

  /**
   * Write the prompt string to the output.
   */
  prompt(_preserveCursor?: boolean): void {
    if (this.closed) return;
    // PG-2 fix: nuxt's dev-keys subscriber creates a readline Interface
    // and immediately calls .prompt() — if the caller's `output` is
    // something that exists but lacks a `.write` method (process.stdout
    // when stdin/stdout are non-TTY MessagePort-backed streams), this
    // would throw TypeError and unwind into nuxt CLI's exit path.
    // Guard the write so missing-write is a silent no-op like in
    // headless / piped Node environments.
    const out = this.output as { write?: (s: string) => unknown } | null;
    if (out && typeof out.write === 'function') out.write(this.promptString);
  }

  /**
   * Prompt for a line of input. Supports both callback and promise
   * styles (Node's modern API returns a promise when no callback given).
   */
  question(
    query: string,
    cbOrOptions?: ((answer: string) => void) | { signal?: AbortSignal },
    maybeCb?: (answer: string) => void
  ): Promise<string> | void {
    if (this.closed) return;

    const callback =
      typeof cbOrOptions === 'function' ? cbOrOptions : maybeCb;

    this.output?.write(query);

    if (callback) {
      this.pendingQuestion = callback;
      return;
    }

    return new Promise<string>((resolve) => {
      this.pendingQuestion = resolve;
    });
  }

  /**
   * Write data to the output stream. Used by CLIs that mix prompts
   * with status output.
   */
  write(data: string): void {
    if (this.closed) return;
    this.output?.write(data);
  }

  /**
   * Return an async iterator over lines for `for await (const line of rl)`.
   */
  [Symbol.asyncIterator](): AsyncIterator<string> {
    const lines: string[] = [];
    let resolvers: Array<(val: IteratorResult<string>) => void> = [];
    let ended = false;

    this.on('line', (line: unknown) => {
      if (resolvers.length > 0) {
        const resolve = resolvers.shift()!;
        resolve({ value: line as string, done: false });
      } else {
        lines.push(line as string);
      }
    });

    this.on('close', () => {
      ended = true;
      for (const resolve of resolvers) resolve({ value: undefined, done: true });
      resolvers = [];
    });

    return {
      next(): Promise<IteratorResult<string>> {
        if (lines.length > 0) {
          return Promise.resolve({ value: lines.shift()!, done: false });
        }
        if (ended) {
          return Promise.resolve({ value: undefined, done: true });
        }
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      },
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.input.pause?.();
    this.emit('close');
  }

  pause(): this {
    this.input.pause?.();
    return this;
  }

  resume(): this {
    this.input.resume?.();
    return this;
  }

  getPrompt(): string {
    return this.promptString;
  }

  setPrompt(prompt: string): void {
    this.promptString = prompt;
  }
}

/**
 * Build the readline module object for the builtins registry.
 */
export function createReadlineModule() {
  function createInterface(options: ReadlineInterfaceOptions): Interface {
    return new Interface(options);
  }

  return {
    createInterface,
    Interface,
    // Cursor movement helpers (no-ops for non-TTY output)
    clearLine: (_stream: unknown, _dir: number, cb?: () => void) => {
      cb?.();
      return true;
    },
    clearScreenDown: (_stream: unknown, cb?: () => void) => {
      cb?.();
      return true;
    },
    cursorTo: (_stream: unknown, _x: number, _y?: number, cb?: () => void) => {
      cb?.();
      return true;
    },
    moveCursor: (_stream: unknown, _dx: number, _dy: number, cb?: () => void) => {
      cb?.();
      return true;
    },
    // PG-2: nuxt CLI's dev-keys subscriber calls readline.
    // emitKeypressEvents(process.stdin) so it can react to keyboard
    // shortcuts ("o" to open, "h" to toggle, etc). With no real TTY
    // we can't deliver keypress events, but the call MUST exist
    // (returning a function would crash with "is not a function")
    // — a no-op is the correct shape. Without this, nuxt's startup
    // path throws TypeError, the rejection cascades through nuxt
    // CLI's IPC handler, process.exit(1) fires, our suppress kicks
    // in (port already registered), and the request handler is left
    // in a torn-down zombie state returning 504.
    emitKeypressEvents: (_stream?: unknown, _readlineInterface?: unknown) => {},
  };
}

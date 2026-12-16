/**
 * Interactive shell session with line editing, history, tab completion,
 * and signal handling.
 *
 * This implements a shell that runs inside a WebContainerProcess,
 * providing a familiar terminal experience:
 * - Line editing (left/right arrows, home/end, backspace, delete)
 * - Command history (up/down arrows)
 * - Tab completion for file paths and commands
 * - Signal handling (Ctrl+C, Ctrl+D, Ctrl+L)
 * - Prompt customization
 */

import type { WebContainer } from './webcontainer.js';
import type { WebContainerProcess } from './types.js';
import { ContainerProcess } from './process.js';
import { ANSI } from './terminal.js';
import { tokenizeAndExpand, needsShellParsing, type ExpansionContext } from './shell-parser.js';

/** Options for creating a shell session. */
export interface ShellSessionOptions {
  /** Terminal dimensions */
  terminal?: { cols: number; rows: number };
  /** Custom prompt string or function */
  prompt?: string | ((cwd: string) => string);
  /** Environment variables */
  env?: Record<string, string>;
  /** Maximum history entries (default: 500) */
  maxHistory?: number;
  /** Entry names of a directory, or null if there is none; used for glob expansion. */
  readdir?: (path: string) => string[] | null;
}

/** Key codes received from the terminal. */
const KEY = {
  ENTER: '\r',
  BACKSPACE: '\x7f',
  DELETE: '\x1b[3~',
  TAB: '\t',
  CTRL_C: '\x03',
  CTRL_D: '\x04',
  CTRL_L: '\x0c',
  CTRL_U: '\x15',
  CTRL_K: '\x0b',
  CTRL_A: '\x01',
  CTRL_E: '\x05',
  CTRL_W: '\x17',
  UP: '\x1b[A',
  DOWN: '\x1b[B',
  RIGHT: '\x1b[C',
  LEFT: '\x1b[D',
  HOME: '\x1b[H',
  END: '\x1b[F',
  HOME_ALT: '\x1bOH',
  END_ALT: '\x1bOF',
};

/**
 * Create an interactive shell session.
 *
 * Returns a WebContainerProcess that represents the shell.
 * Input from the terminal is processed by the shell (line editing,
 * history, signals), and commands are dispatched to the container.
 *
 * Usage:
 * ```ts
 * const proc = createShellSession(container, { terminal: { cols: 80, rows: 24 } });
 * attachTerminal(terminal, proc);
 * ```
 */
export function createShellSession(
  container: WebContainer,
  options?: ShellSessionOptions
): WebContainerProcess {
  const shell = new ShellSession(container, options ?? {});
  return shell.process;
}

class ShellSession {
  private container: WebContainer;
  private options: ShellSessionOptions;
  readonly process: ContainerProcess;

  // Line editing state
  private lineBuffer = '';
  private cursorPos = 0;
  private cols: number;
  private rows: number;
  /** How many terminal rows the previous refreshLine render occupied.
   *  Used to clear every wrapped row before redrawing (not just the last). */
  private renderedRows = 1;

  // History
  private history: string[] = [];
  private historyIndex = -1;
  private savedLine = '';
  private maxHistory: number;

  // Shell state
  private cwd: string;
  private env: Record<string, string>;
  private running = true;
  private childProcess: WebContainerProcess | null = null;

  // Escape sequence accumulator
  private escBuffer = '';
  private inEscape = false;

  constructor(container: WebContainer, options: ShellSessionOptions) {
    this.container = container;
    this.options = options;
    this.cols = options.terminal?.cols ?? 80;
    this.rows = options.terminal?.rows ?? 24;
    this.cwd = container.workdir;
    this.env = { ...options.env, HOME: container.workdir, PATH: '/usr/local/bin:/usr/bin:/bin' };
    this.maxHistory = options.maxHistory ?? 500;

    // Create the shell process
    this.process = new ContainerProcess(0);

    // Start reading input
    this.startInputLoop();

    // Show initial prompt
    this.writePrompt();
  }

  private getPrompt(): string {
    if (typeof this.options.prompt === 'function') {
      return this.options.prompt(this.cwd);
    }
    if (typeof this.options.prompt === 'string') {
      return this.options.prompt;
    }
    // Default prompt: cwd short path + $
    const home = this.env.HOME || '/home/project';
    let displayPath = this.cwd;
    if (displayPath.startsWith(home)) {
      displayPath = '~' + displayPath.slice(home.length);
    }
    return `${ANSI.green}${ANSI.bold}❯${ANSI.reset} ${ANSI.cyan}${displayPath}${ANSI.reset} ${ANSI.yellow}$ ${ANSI.reset}`;
  }

  private writePrompt(): void {
    // A fresh prompt starts a new render cycle — reset the wrap-row counter
    // so the next refreshLine doesn't try to walk up through output we
    // intentionally emitted (command output, ^C marker, etc.).
    this.renderedRows = 1;
    this.process.pushOutput(this.getPrompt());
  }

  private write(data: string): void {
    this.process.pushOutput(data);
  }

  private startInputLoop(): void {
    // Hook into the process's input callback to intercept keystrokes
    this.process.onInput = (data: string) => {
      this.onInput(data);
    };

    // Track terminal resize
    this.process.onResize = (dims) => {
      this.cols = dims.cols;
      this.rows = dims.rows;
      // The command in the foreground has the terminal: it sees the resize.
      this.childProcess?.resize({ cols: dims.cols, rows: dims.rows });
    };
  }

  /** Queue for serializing input processing (handles async tab completion). */
  private inputQueue: Promise<void> = Promise.resolve();
  /** A command line is running (from Enter until the next prompt). */
  private busy = false;
  /**
   * Keys typed while a command line is running and no child is there to
   * read them: they are handled at the next prompt, as a terminal's
   * type-ahead would be, instead of being drawn into the output or lost.
   */
  private typeahead = '';

  private onInput(data: string): void {
    if (!this.running) return;

    // Serialize all input processing to handle async operations (tab completion)
    this.inputQueue = this.inputQueue.then(() => this.processInput(data));
  }

  private async processInput(data: string): Promise<void> {
    if (!this.running) return;

    // A command line is starting or finishing: keep the keys for the prompt.
    if (this.busy && !this.childProcess && data !== KEY.CTRL_C) {
      this.typeahead += data;
      return;
    }
    // If a child process is running, forward input to it
    if (this.childProcess) {
      // Handle Ctrl+C during child process
      if (data === KEY.CTRL_C) {
        this.childProcess.kill();
        this.childProcess = null;
        this.write('^C\n');
        this.writePrompt();
        return;
      }
      // Forward to child
      const childWriter = this.childProcess.input.getWriter();
      childWriter.write(data).catch(() => {});
      childWriter.releaseLock();
      return;
    }

    // Process each character/sequence
    for (let i = 0; i < data.length; i++) {
      // Enter started a command: what follows it waits for the next prompt.
      if (this.busy) {
        this.typeahead += data.slice(i);
        return;
      }
      const ch = data[i];

      // Handle escape sequences
      if (this.inEscape) {
        this.escBuffer += ch;
        if (this.isEscapeComplete(this.escBuffer)) {
          this.handleEscapeSequence(this.escBuffer);
          this.escBuffer = '';
          this.inEscape = false;
        }
        continue;
      }

      if (ch === '\x1b') {
        this.inEscape = true;
        this.escBuffer = '\x1b';
        continue;
      }

      await this.handleKey(ch);
    }
  }

  private isEscapeComplete(seq: string): boolean {
    if (seq.length < 2) return false;
    // CSI sequences: ESC [ ... letter
    if (seq[1] === '[') {
      if (seq.length < 3) return false;
      const last = seq[seq.length - 1];
      // CSI sequences end with a letter or ~
      return (last >= 'A' && last <= 'Z') || (last >= 'a' && last <= 'z') || last === '~';
    }
    // SS3 sequences: ESC O letter
    if (seq[1] === 'O') {
      return seq.length >= 3;
    }
    // Single char after ESC
    return true;
  }

  private handleEscapeSequence(seq: string): void {
    switch (seq) {
      case KEY.UP:
        this.historyUp();
        break;
      case KEY.DOWN:
        this.historyDown();
        break;
      case KEY.LEFT:
        this.moveCursorLeft();
        break;
      case KEY.RIGHT:
        this.moveCursorRight();
        break;
      case KEY.HOME:
      case KEY.HOME_ALT:
        this.moveCursorToStart();
        break;
      case KEY.END:
      case KEY.END_ALT:
        this.moveCursorToEnd();
        break;
      case KEY.DELETE:
        this.deleteCharForward();
        break;
    }
  }

  private async handleKey(ch: string): Promise<void> {
    switch (ch) {
      case KEY.ENTER:
        this.handleEnter();
        break;
      case KEY.BACKSPACE:
        this.deleteCharBackward();
        break;
      case KEY.TAB:
        await this.handleTab();
        break;
      case KEY.CTRL_C:
        this.handleCtrlC();
        break;
      case KEY.CTRL_D:
        this.handleCtrlD();
        break;
      case KEY.CTRL_L:
        this.handleCtrlL();
        break;
      case KEY.CTRL_U:
        this.clearLineBeforeCursor();
        break;
      case KEY.CTRL_K:
        this.clearLineAfterCursor();
        break;
      case KEY.CTRL_A:
        this.moveCursorToStart();
        break;
      case KEY.CTRL_E:
        this.moveCursorToEnd();
        break;
      case KEY.CTRL_W:
        this.deleteWordBackward();
        break;
      default:
        // Insert printable characters
        if (ch >= ' ' || ch === '\t') {
          this.insertChar(ch);
        }
        break;
    }
  }

  // -- Line editing operations --

  private insertChar(ch: string): void {
    this.lineBuffer =
      this.lineBuffer.slice(0, this.cursorPos) + ch + this.lineBuffer.slice(this.cursorPos);
    this.cursorPos++;
    this.refreshLine();
  }

  private deleteCharBackward(): void {
    if (this.cursorPos === 0) return;
    this.lineBuffer =
      this.lineBuffer.slice(0, this.cursorPos - 1) + this.lineBuffer.slice(this.cursorPos);
    this.cursorPos--;
    this.refreshLine();
  }

  private deleteCharForward(): void {
    if (this.cursorPos >= this.lineBuffer.length) return;
    this.lineBuffer =
      this.lineBuffer.slice(0, this.cursorPos) + this.lineBuffer.slice(this.cursorPos + 1);
    this.refreshLine();
  }

  private deleteWordBackward(): void {
    if (this.cursorPos === 0) return;
    let pos = this.cursorPos - 1;
    // Skip trailing spaces
    while (pos > 0 && this.lineBuffer[pos] === ' ') pos--;
    // Skip word
    while (pos > 0 && this.lineBuffer[pos - 1] !== ' ') pos--;
    this.lineBuffer = this.lineBuffer.slice(0, pos) + this.lineBuffer.slice(this.cursorPos);
    this.cursorPos = pos;
    this.refreshLine();
  }

  private clearLineBeforeCursor(): void {
    this.lineBuffer = this.lineBuffer.slice(this.cursorPos);
    this.cursorPos = 0;
    this.refreshLine();
  }

  private clearLineAfterCursor(): void {
    this.lineBuffer = this.lineBuffer.slice(0, this.cursorPos);
    this.refreshLine();
  }

  private moveCursorLeft(): void {
    if (this.cursorPos > 0) {
      this.cursorPos--;
      this.write(ANSI.cursorBack());
    }
  }

  private moveCursorRight(): void {
    if (this.cursorPos < this.lineBuffer.length) {
      this.cursorPos++;
      this.write(ANSI.cursorForward());
    }
  }

  private moveCursorToStart(): void {
    if (this.cursorPos > 0) {
      this.write(ANSI.cursorBack(this.cursorPos));
      this.cursorPos = 0;
    }
  }

  private moveCursorToEnd(): void {
    const delta = this.lineBuffer.length - this.cursorPos;
    if (delta > 0) {
      this.write(ANSI.cursorForward(delta));
      this.cursorPos = this.lineBuffer.length;
    }
  }

  /**
   * Redraw the prompt and current line buffer at the same start position the
   * previous render used. Correct across row wraps.
   *
   * Subtlety: `\r\x1b[K` (eraseToEnd) only clears the row the cursor is on.
   * Once prompt + buffer wraps onto row N+1, each keystroke calls refreshLine
   * from within row N+1 and the previous render on row N stays behind —
   * producing one stale visual copy per keystroke (the "echo-repeat" bug).
   * Track how many rows the last render occupied, walk the cursor up by
   * that many rows, then use `\x1b[J` (erase-to-end-of-screen) so every
   * wrapped row gets cleared.
   */
  private refreshLine(): void {
    const cols = Math.max(1, this.cols);
    const promptLen = this.stripAnsi(this.getPrompt()).length;

    if (this.renderedRows > 1) {
      this.write(`\x1b[${this.renderedRows - 1}A`);
    }
    this.write('\r\x1b[J');

    this.write(this.getPrompt());
    this.write(this.lineBuffer);

    const totalLen = promptLen + this.lineBuffer.length;
    this.renderedRows = Math.max(1, Math.ceil(totalLen / cols));

    // Reposition cursor only when it isn't already at the end. Cross-row
    // moves here are imperfect (cursorBack stays on one row) — only matters
    // for mid-line edits within a wrapped buffer, which is rare. The hot
    // path — typing at the end of a wrapped command — is handled above.
    const targetCol = promptLen + this.cursorPos;
    if (targetCol < totalLen) {
      this.write(ANSI.cursorBack(totalLen - targetCol));
    }
  }

  // -- History --

  private historyUp(): void {
    if (this.history.length === 0) return;
    if (this.historyIndex === -1) {
      this.savedLine = this.lineBuffer;
    }
    if (this.historyIndex < this.history.length - 1) {
      this.historyIndex++;
      this.lineBuffer = this.history[this.history.length - 1 - this.historyIndex];
      this.cursorPos = this.lineBuffer.length;
      this.refreshLine();
    }
  }

  private historyDown(): void {
    if (this.historyIndex <= 0) {
      if (this.historyIndex === 0) {
        this.historyIndex = -1;
        this.lineBuffer = this.savedLine;
        this.cursorPos = this.lineBuffer.length;
        this.refreshLine();
      }
      return;
    }
    this.historyIndex--;
    this.lineBuffer = this.history[this.history.length - 1 - this.historyIndex];
    this.cursorPos = this.lineBuffer.length;
    this.refreshLine();
  }

  private addHistory(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    // Don't add duplicates of the last entry
    if (this.history.length > 0 && this.history[this.history.length - 1] === trimmed) return;
    this.history.push(trimmed);
    if (this.history.length > this.maxHistory) {
      this.history.shift();
    }
  }

  // -- Tab completion --

  private async handleTab(): Promise<void> {
    const beforeCursor = this.lineBuffer.slice(0, this.cursorPos);
    const parts = beforeCursor.split(/\s+/);
    const partial = parts[parts.length - 1] || '';

    if (!partial) return;

    try {
      const completions = await this.getCompletions(partial, parts.length === 1);
      if (completions.length === 0) return;

      if (completions.length === 1) {
        // Single completion — insert it
        const completion = completions[0];
        const suffix = completion.slice(partial.length);
        this.lineBuffer =
          this.lineBuffer.slice(0, this.cursorPos) + suffix + this.lineBuffer.slice(this.cursorPos);
        this.cursorPos += suffix.length;
        this.refreshLine();
      } else {
        // Multiple completions — show them and find common prefix
        const common = this.commonPrefix(completions);
        if (common.length > partial.length) {
          const suffix = common.slice(partial.length);
          this.lineBuffer =
            this.lineBuffer.slice(0, this.cursorPos) + suffix + this.lineBuffer.slice(this.cursorPos);
          this.cursorPos += suffix.length;
          this.refreshLine();
        } else {
          // Show all completions
          this.write('\n');
          this.write(this.formatCompletions(completions));
          this.write('\n');
          this.writePrompt();
          this.write(this.lineBuffer);
          if (this.cursorPos < this.lineBuffer.length) {
            this.write(ANSI.cursorBack(this.lineBuffer.length - this.cursorPos));
          }
        }
      }
    } catch {
      // Completion failed silently
    }
  }

  private async getCompletions(partial: string, isCommand: boolean): Promise<string[]> {
    // If it looks like a path (contains /)
    if (partial.includes('/') || partial.startsWith('.')) {
      return this.getPathCompletions(partial);
    }

    if (isCommand) {
      // Complete commands: shell builtins + common commands
      const builtins = [
        'cd', 'pwd', 'echo', 'export', 'env', 'which', 'cat', 'ls', 'cp', 'mv',
        'rm', 'mkdir', 'touch', 'head', 'tail', 'grep', 'node', 'npm', 'npx',
        'clear', 'exit', 'history', 'forge', 'anvil', 'cast',
      ];
      return builtins.filter((c) => c.startsWith(partial));
    }

    // Complete file paths from current directory
    return this.getPathCompletions(partial);
  }

  private async getPathCompletions(partial: string): Promise<string[]> {
    let dir: string;
    let prefix: string;

    const lastSlash = partial.lastIndexOf('/');
    if (lastSlash === -1) {
      dir = this.cwd;
      prefix = partial;
    } else {
      const dirPart = partial.slice(0, lastSlash + 1);
      prefix = partial.slice(lastSlash + 1);
      if (dirPart.startsWith('/')) {
        dir = dirPart;
      } else {
        dir = this.cwd + '/' + dirPart;
      }
    }

    try {
      const entries = await this.container.fs.readdir(dir);
      const matches = entries.filter((e) => e.startsWith(prefix));

      if (lastSlash === -1) {
        return matches;
      }
      return matches.map((m) => partial.slice(0, lastSlash + 1) + m);
    } catch {
      return [];
    }
  }

  private commonPrefix(strings: string[]): string {
    if (strings.length === 0) return '';
    let prefix = strings[0];
    for (let i = 1; i < strings.length; i++) {
      while (!strings[i].startsWith(prefix)) {
        prefix = prefix.slice(0, -1);
        if (prefix === '') return '';
      }
    }
    return prefix;
  }

  private formatCompletions(completions: string[]): string {
    // Simple column layout
    const maxLen = Math.max(...completions.map((c) => c.length));
    const colWidth = maxLen + 2;
    const numCols = Math.max(1, Math.floor(this.cols / colWidth));
    let output = '';

    for (let i = 0; i < completions.length; i++) {
      output += completions[i].padEnd(colWidth);
      if ((i + 1) % numCols === 0) output += '\n';
    }
    if (completions.length % numCols !== 0) output += '\n';
    return output;
  }

  // -- Signal / special key handlers --

  private handleEnter(): void {
    this.write('\n');
    const line = this.lineBuffer.trim();
    this.lineBuffer = '';
    this.cursorPos = 0;
    this.historyIndex = -1;

    if (!line) {
      this.writePrompt();
      return;
    }

    this.addHistory(line);
    this.busy = true;
    void this.executeCommand(line).finally(() => {
      this.busy = false;
      if (this.typeahead && this.running) {
        const pending = this.typeahead;
        this.typeahead = '';
        this.onInput(pending);
      }
    });
  }

  private handleCtrlC(): void {
    this.write('^C\n');
    this.lineBuffer = '';
    this.cursorPos = 0;
    this.historyIndex = -1;
    this.writePrompt();
  }

  private handleCtrlD(): void {
    if (this.lineBuffer.length === 0) {
      // EOF on empty line — exit shell
      this.write('\nexit\n');
      this.running = false;
      this.process.resolveExit(0);
    }
    // Ctrl+D with content — delete forward (same as Delete key)
    else {
      this.deleteCharForward();
    }
  }

  private handleCtrlL(): void {
    // Clear screen and redraw prompt
    this.write(ANSI.eraseScreen + '\x1b[H');
    this.writePrompt();
    this.write(this.lineBuffer);
    if (this.cursorPos < this.lineBuffer.length) {
      this.write(ANSI.cursorBack(this.lineBuffer.length - this.cursorPos));
    }
  }

  // -- Command execution --

  /**
   * Split a line at top-level `;`, `&&`, `||` separators (respecting quotes
   * and backslash escapes), returning one segment per command and the
   * operator that follows it — or `null` for the final segment.
   *
   * Example: `a && b ; c` → [{cmd:'a', sep:'&&'}, {cmd:'b', sep:';'}, {cmd:'c', sep:null}]
   */
  private splitIntoSegments(line: string): Array<{ command: string; separator: ';' | '&&' | '||' | null }> {
    const out: Array<{ command: string; separator: ';' | '&&' | '||' | null }> = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    let escaped = false;

    const push = (sep: ';' | '&&' | '||' | null) => {
      const trimmed = current.trim();
      if (trimmed.length > 0) out.push({ command: trimmed, separator: sep });
      current = '';
    };

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (escaped) { current += ch; escaped = false; continue; }
      if (ch === '\\' && !inSingle) { escaped = true; current += ch; continue; }
      if (ch === "'" && !inDouble) { inSingle = !inSingle; current += ch; continue; }
      if (ch === '"' && !inSingle) { inDouble = !inDouble; current += ch; continue; }
      if (!inSingle && !inDouble) {
        if (ch === ';') { push(';'); continue; }
        if (ch === '&' && line[i + 1] === '&') { push('&&'); i++; continue; }
        if (ch === '|' && line[i + 1] === '|') { push('||'); i++; continue; }
      }
      current += ch;
    }
    push(null);
    return out;
  }

  private async executeCommand(line: string): Promise<void> {
    const segments = this.splitIntoSegments(line);
    if (segments.length === 0) {
      this.writePrompt();
      return;
    }

    // Walk the chain, respecting &&/|| short-circuiting. `;` always runs the
    // next segment regardless of the previous exit code.
    let lastExit = 0;
    let prevSeparator: ';' | '&&' | '||' | null = null;
    for (const seg of segments) {
      const skip =
        (prevSeparator === '&&' && lastExit !== 0) ||
        (prevSeparator === '||' && lastExit === 0);
      if (!skip) {
        lastExit = await this.executeSingle(seg.command);
        if (!this.running) return; // `exit` in a chain stops everything
      }
      prevSeparator = seg.separator;
    }

    this.writePrompt();
  }

  /**
   * Execute one command (builtin or spawned child) and return its exit code.
   * The caller is responsible for writing the prompt at the chain's end —
   * emitting it after each segment would flood the terminal with prompts on
   * `a && b && c`-style chains.
   */
  private async executeSingle(line: string): Promise<number> {
    // Pipes, redirects and substitutions: the line runs as `jsh -c`, which
    // hands them to the shell executor with this session's variables.
    if (needsShellParsing(line)) return this.runChild('jsh', ['-c', line], this.env);

    const words = tokenizeAndExpand(line, this.expansionContext());
    // Leading NAME=value words: alone they set session variables; before a
    // command they apply to that command only.
    const assignments: Record<string, string> = {};
    while (words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) {
      const word = words.shift()!;
      const eq = word.indexOf('=');
      assignments[word.slice(0, eq)] = word.slice(eq + 1);
    }
    if (words.length === 0) {
      Object.assign(this.env, assignments);
      return this.setStatus(0);
    }
    const [cmd, ...args] = words;

    switch (cmd) {
      case 'cd': {
        const target = args[0] || this.env.HOME || '/home/project';
        this.changeDirectory(target);
        return this.setStatus(0);
      }
      case 'clear': {
        this.write(ANSI.eraseScreen + '\x1b[H');
        return this.setStatus(0);
      }
      case 'exit': {
        this.running = false;
        this.process.resolveExit(0);
        return 0;
      }
      case 'history': {
        for (let i = 0; i < this.history.length; i++) {
          this.write(`  ${String(i + 1).padStart(4)}  ${this.history[i]}\n`);
        }
        return this.setStatus(0);
      }
      case 'export': {
        if (args.length === 0) {
          for (const [k, v] of Object.entries(this.env)) {
            if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) this.write(`export ${k}=${JSON.stringify(v)}\n`);
          }
          return this.setStatus(0);
        }
        for (const arg of args) {
          const eq = arg.indexOf('=');
          if (eq > 0) this.env[arg.slice(0, eq)] = arg.slice(eq + 1);
        }
        return this.setStatus(0);
      }
      case 'unset': {
        for (const name of args) delete this.env[name];
        return this.setStatus(0);
      }
    }

    return this.runChild(cmd, args, { ...this.env, ...assignments });
  }

  private setStatus(code: number): number {
    this.env['?'] = String(code);
    return code;
  }

  private expansionContext(): ExpansionContext {
    return { env: this.env, cwd: this.cwd, readdir: this.options.readdir ?? (() => null) };
  }

  /** Run a command as a child process, streaming its output to the terminal. */
  private async runChild(cmd: string, args: string[], env: Record<string, string>): Promise<number> {
    // Dispatch to container.spawn. Capture the spawned process in a local
    // so that another command starting before this one finishes (e.g. the
    // user typed several commands ahead of slow async work) doesn't null
    // out this.childProcess underneath us — which would surface as
    // "Cannot read properties of null (reading 'exit')".
    let child: WebContainerProcess | null = null;
    try {
      child = await this.container.spawn(cmd, args, {
        cwd: this.cwd,
        env,
        terminal: { cols: this.cols, rows: this.rows },
      });
      this.childProcess = child as ContainerProcess;
      const activeChild = child;

      const reader = activeChild.output.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          this.write(value);
        }
      } catch {
        // Stream closed
      }

      return this.setStatus(await activeChild.exit);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.write(`jsh: ${cmd}: ${msg}\n`);
      return this.setStatus(127);
    } finally {
      if (this.childProcess === (child as ContainerProcess | null)) {
        this.childProcess = null;
      }
    }
  }

  private changeDirectory(target: string): void {
    let newPath: string;
    if (target === '~' || target === '') {
      newPath = this.env.HOME || '/home/project';
    } else if (target === '-') {
      newPath = this.env.OLDPWD || this.cwd;
    } else if (target.startsWith('/')) {
      newPath = target;
    } else if (target.startsWith('~')) {
      newPath = (this.env.HOME || '/home/project') + target.slice(1);
    } else {
      newPath = this.cwd + '/' + target;
    }

    // Normalize path
    newPath = this.normalizePath(newPath);

    // Verify directory exists (best effort)
    this.env.OLDPWD = this.cwd;
    this.cwd = newPath;
    this.env.PWD = newPath;
  }

  private normalizePath(path: string): string {
    const parts = path.split('/').filter(Boolean);
    const normalized: string[] = [];
    for (const part of parts) {
      if (part === '.') continue;
      if (part === '..') {
        normalized.pop();
      } else {
        normalized.push(part);
      }
    }
    return '/' + normalized.join('/');
  }

  private stripAnsi(str: string): string {
    return str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  }
}

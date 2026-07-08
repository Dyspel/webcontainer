/**
 * Shell-syntax parsing helpers.
 *
 * Extracted from worker-manager.ts so that script-dispatch logic can
 * decide whether a command line needs full shell semantics, split a
 * compound command into runnable parts, or tokenize a single command
 * — all without depending on the WorkerManager's runtime state.
 *
 * These three functions handle the subset of POSIX-shell syntax that
 * `npm run <script>`-style invocations actually emit. They are NOT a
 * complete shell implementation: globbing, history expansion, brace
 * expansion, here-docs, and arithmetic are all out of scope.
 */

/**
 * Split a compound command line on `&&` and `;` boundaries that fall
 * outside quotes. Returns the trimmed parts in order; empty parts are
 * dropped. Quoted occurrences of `&&` and `;` are preserved.
 */
export function splitCompoundCommand(line: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) { inSingle = !inSingle; current += ch; }
    else if (ch === '"' && !inSingle) { inDouble = !inDouble; current += ch; }
    else if (!inSingle && !inDouble && ch === '&' && line[i + 1] === '&') {
      parts.push(current.trim());
      current = '';
      i++; // skip second &
    } else if (!inSingle && !inDouble && ch === ';') {
      parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts.filter(Boolean);
}

/**
 * Tokenize a single command into argv. Honors single quotes (literal),
 * double quotes (preserving \ escapes), and backslash escapes outside
 * quotes. Whitespace separates tokens.
 */
/**
 * Like {@link splitCompoundCommand} but preserves the JOINING OPERATOR
 * so a sequence can be executed with correct short-circuit semantics.
 * Each returned part carries the operator that PRECEDES it (`'first'`
 * for the leading command). Splits on `&&`, `||`, and `;` outside
 * quotes; does NOT split on pipes/redirects/backgrounding (those are
 * left inside a part so the caller can detect them and defer to a real
 * shell).
 */
export function splitCompoundCommandWithOps(
  line: string,
): Array<{ cmd: string; op: '&&' | '||' | ';' | 'first' }> {
  const out: Array<{ cmd: string; op: '&&' | '||' | ';' | 'first' }> = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let pendingOp: '&&' | '||' | ';' | 'first' = 'first';
  const flush = (nextOp: '&&' | '||' | ';') => {
    const t = current.trim();
    if (t) out.push({ cmd: t, op: pendingOp });
    current = '';
    pendingOp = nextOp;
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) { inSingle = !inSingle; current += ch; }
    else if (ch === '"' && !inSingle) { inDouble = !inDouble; current += ch; }
    else if (!inSingle && !inDouble && ch === '&' && line[i + 1] === '&') { flush('&&'); i++; }
    else if (!inSingle && !inDouble && ch === '|' && line[i + 1] === '|') { flush('||'); i++; }
    else if (!inSingle && !inDouble && ch === ';') { flush(';'); }
    else current += ch;
  }
  const t = current.trim();
  if (t) out.push({ cmd: t, op: pendingOp });
  return out;
}

export function tokenizeCommand(line: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if ((ch === ' ' || ch === '\t') && !inSingle && !inDouble) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

/**
 * Returns true if the line contains shell metacharacters that require
 * real shell parsing (pipes, redirects, compound operators, command
 * substitution). Quoted metacharacters are ignored.
 *
 * Used as a fast pre-check before deciding whether to dispatch a single
 * command directly via the runtime, or hand the line off to the WASM
 * shell for compound-expression evaluation.
 */
export function needsShellParsing(line: string): boolean {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble) {
      if (ch === '|' || ch === '>' || ch === '<' || ch === '&' ||
          ch === ';' || ch === '`' || ch === '(' || ch === ')') {
        return true;
      }
      // $(...) and ${...}
      if (ch === '$' && i + 1 < line.length &&
          (line[i + 1] === '(' || line[i + 1] === '{')) {
        return true;
      }
    }
  }
  return false;
}

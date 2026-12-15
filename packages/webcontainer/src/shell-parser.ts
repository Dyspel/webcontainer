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

/** What word expansion needs from the shell: variables, and the filesystem for globs. */
export interface ExpansionContext {
  env: Record<string, string | undefined>;
  cwd: string;
  /** Entry names of a directory, or null when it does not exist. */
  readdir(path: string): string[] | null;
}

/**
 * Split a simple command line into words and expand them the way a POSIX
 * shell does: `$NAME`, `${NAME}` and `$?` outside single quotes, `~` at the
 * start of an unquoted word, and `*`, `?` and `[...]` globs in unquoted
 * text. A glob that matches nothing stays as written (bash's default), and
 * an unquoted word that expands to nothing disappears.
 */
export function tokenizeAndExpand(line: string, ctx: ExpansionContext): string[] {
  const words: string[] = [];
  // Each character of the current word, with whether a glob may treat it as
  // special (only unquoted, unescaped characters).
  let chars: Array<{ c: string; glob: boolean }> = [];
  let started = false;
  let quoted = false;
  let inSingle = false;
  let inDouble = false;

  const finish = () => {
    if (!started) return;
    const text = chars.map((x) => x.c).join('');
    if (chars.some((x) => x.glob && (x.c === '*' || x.c === '?' || x.c === '['))) {
      const matches = expandGlob(chars, ctx);
      if (matches.length) words.push(...matches);
      else words.push(text);
    } else if (text.length > 0 || quoted) {
      words.push(text);
    }
    chars = [];
    started = false;
    quoted = false;
  };
  const push = (s: string, glob: boolean) => {
    for (const c of s) chars.push({ c, glob });
    started = true;
  };

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inSingle) {
      if (ch === "'") inSingle = false;
      else push(ch, false);
      continue;
    }
    if (ch === '\\' && i + 1 < line.length) {
      const next = line[i + 1];
      // In double quotes a backslash only escapes $ ` " \ and newline.
      if (!inDouble || '$`"\\\n'.includes(next)) { push(next, false); i++; }
      else push(ch, false);
      continue;
    }
    if (ch === "'" && !inDouble) { inSingle = true; quoted = true; started = true; continue; }
    if (ch === '"') { inDouble = !inDouble; quoted = true; started = true; continue; }
    if (ch === '$') {
      const rest = line.slice(i + 1);
      const braced = /^\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(rest);
      const plain = /^([A-Za-z_][A-Za-z0-9_]*|\?)/.exec(rest);
      const m = braced ?? plain;
      if (m) {
        push(ctx.env[m[1]] ?? '', false);
        if (!started) started = true;
        i += m[0].length;
        continue;
      }
    }
    if (!inDouble && (ch === ' ' || ch === '\t')) { finish(); continue; }
    if (!inDouble && ch === '~' && !started) {
      const next = line[i + 1];
      if (next === undefined || next === '/' || next === ' ' || next === '\t') {
        push(ctx.env.HOME ?? '~', false);
        continue;
      }
    }
    push(ch, !inDouble);
  }
  finish();
  return words;
}

function expandGlob(chars: Array<{ c: string; glob: boolean }>, ctx: ExpansionContext): string[] {
  // Split the pattern into path segments, keeping per-character glob flags.
  const segments: Array<Array<{ c: string; glob: boolean }>> = [[]];
  for (const x of chars) {
    if (x.c === '/') segments.push([]);
    else segments[segments.length - 1].push(x);
  }
  const absolute = chars[0]?.c === '/';
  let results: string[] = [absolute ? '/' : ''];
  segments.forEach((seg, index) => {
    if (index === 0 && absolute) return; // the empty segment before the leading '/'
    const isLast = index === segments.length - 1;
    const literal = seg.map((x) => x.c).join('');
    const hasGlob = seg.some((x) => x.glob && (x.c === '*' || x.c === '?' || x.c === '['));
    const next: string[] = [];
    for (const base of results) {
      const join = (name: string) => (base === '' ? name : base.endsWith('/') ? base + name : `${base}/${name}`);
      if (!hasGlob) {
        if (literal === '' && isLast) next.push(base.endsWith('/') ? base : `${base}/`);
        else next.push(join(literal));
        continue;
      }
      const dirPath = base === '' ? ctx.cwd : base.startsWith('/') ? base : `${ctx.cwd}/${base}`;
      const entries = ctx.readdir(dirPath) ?? [];
      const re = globSegmentToRegExp(seg);
      const dotOk = seg[0]?.c === '.';
      for (const name of [...entries].sort()) {
        if (name.startsWith('.') && !dotOk) continue;
        if (re.test(name)) next.push(join(name));
      }
    }
    results = next;
  });
  return results.filter((r) => r !== '' && r !== '/');
}

function globSegmentToRegExp(seg: Array<{ c: string; glob: boolean }>): RegExp {
  let src = '';
  for (let i = 0; i < seg.length; i++) {
    const { c, glob } = seg[i];
    if (glob && c === '*') src += '[^/]*';
    else if (glob && c === '?') src += '[^/]';
    else if (glob && c === '[') {
      let j = i + 1;
      let cls = '';
      if (seg[j]?.c === '!' || seg[j]?.c === '^') { cls += '^'; j++; }
      while (j < seg.length && seg[j].c !== ']') { cls += seg[j].c.replace(/[\\\]]/g, '\\$&'); j++; }
      if (j < seg.length) { src += `[${cls}]`; i = j; }
      else src += '\\[';
    } else src += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${src}$`);
}

/**
 * Split a script into its lines: newlines outside quotes end a line, a
 * backslash before a newline continues it, and blank lines and `#` comments
 * are dropped. Multi-line constructs (if/for/while, heredocs) are not
 * understood; their lines come back one by one.
 */
export function splitScriptLines(script: string): string[] {
  const lines: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < script.length; i++) {
    const ch = script[i];
    if (ch === '\\' && !inSingle && script[i + 1] === '\n') { i++; continue; }
    if (ch === '\\' && !inSingle && i + 1 < script.length) { current += ch + script[++i]; continue; }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    if (ch === '\n' && !inSingle && !inDouble) { lines.push(current); current = ''; continue; }
    current += ch;
  }
  lines.push(current);
  return lines.map((l) => l.trim()).filter((l) => l !== '' && !l.startsWith('#'));
}

/** A leading `NAME=value` word, as the shell sees it (quotes allowed in the value). */
export const ASSIGNMENT_WORD = /^[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"(?:[^"\\]|\\.)*"|[^\s'"])*/;

/**
 * Replace `$?` with the given exit status wherever the shell would expand it
 * (outside single quotes). Used where a command line is handed on to run
 * elsewhere and the status it refers to is known only here.
 */
export function substituteStatus(line: string, status: number): string {
  let out = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && !inSingle && i + 1 < line.length) { out += ch + line[++i]; continue; }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    if (!inSingle && ch === '$' && line[i + 1] === '?') { out += String(status); i++; continue; }
    out += ch;
  }
  return out;
}

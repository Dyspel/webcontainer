/**
 * Errors read out of a command's output, for `container.exec()`.
 *
 * Pure functions with no container state, so they can be tested alone and
 * run on output that came from anywhere. Recognised formats:
 *
 *   - Node/V8 uncaught errors: `TypeError: msg` followed by `at … (file:l:c)`
 *     frames, or the `file:line` header Node prints above a SyntaxError.
 *   - TypeScript `tsc`: `file(l,c): error TS2322: msg` and the pretty
 *     `file:l:c - error TS2322: msg`, plus file-less `error TS5058: msg`.
 *   - esbuild: `✘ [ERROR] msg` with the `file:l:c:` line under it, and the
 *     one-line `file:l:c: ERROR: msg` form esbuild puts in thrown errors.
 *   - Vite: `[vite:esbuild] msg` / `[plugin:vite:import-analysis] msg`
 *     and `[vite] Internal server error: msg`, located by the `file:` /
 *     `File:` line Vite prints after them.
 *   - npm: consecutive `npm ERR!` / `npm error` lines, one error per block.
 *
 * Every line and column is 1-based. esbuild, Vite and Rollup print 0-based
 * columns; those are moved up by one so all kinds can be compared.
 */

/** One error found in a command's output. */
export interface ExecError {
  /** File the error points at: workdir-relative when inside the workdir. */
  file?: string;
  /** 1-based line. */
  line?: number;
  /** 1-based column. */
  column?: number;
  /** The error text, e.g. `TypeError: x is not a function`. */
  message: string;
  /** Which tool printed it. */
  kind?: 'node' | 'typescript' | 'esbuild' | 'vite' | 'npm';
  /** A code the tool gave the error: `TS2322`, `ERR_MODULE_NOT_FOUND`, `E404`. */
  code?: string;
}

export interface ParseErrorsOptions {
  /** Paths under this directory are reported relative to it. Default `/home/project`. */
  workdir?: string;
  /** Directory relative paths in the output are relative to. Default: the workdir. */
  cwd?: string;
}

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;

/** Remove terminal colour and cursor escape sequences. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, '');
}

function normalizeAbs(path: string): string {
  const out: string[] = [];
  for (const seg of path.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') out.pop();
    else out.push(seg);
  }
  return '/' + out.join('/');
}

/**
 * A path as printed by a tool, made workdir-relative. `wc:///x` and
 * `file:///x` are the absolute path `/x`; a relative path is taken from
 * `cwd`. Paths outside the workdir, and `node:` internals, stay as they are.
 */
export function toWorkdirPath(path: string, workdir = '/home/project', cwd = workdir): string {
  let p = path.trim();
  const scheme = /^(?:wc|file):\/\//.exec(p);
  if (scheme) {
    p = p.slice(scheme[0].length);
    if (!p.startsWith('/')) p = '/' + p;
    try { p = decodeURI(p); } catch { /* keep as printed */ }
  } else if (/^[a-z][a-z0-9+.-]*:/i.test(p)) {
    return p; // node:internal/…, http://…
  }
  const abs = p.startsWith('/') ? normalizeAbs(p) : normalizeAbs(`${cwd}/${p}`);
  const root = normalizeAbs(workdir);
  if (abs === root) return '.';
  if (root === '/') return abs.slice(1);
  if (abs.startsWith(root + '/')) return abs.slice(root.length + 1);
  return p.startsWith('/') ? abs : p;
}

// -- line patterns --------------------------------------------------------

const TSC_PLAIN = /^(.+?)\((\d+),(\d+)\): error (TS\d+): (.*)$/;
const TSC_PRETTY = /^(.+?):(\d+):(\d+) - error (TS\d+): (.*)$/;
const TSC_GLOBAL = /^error (TS\d+): (.*)$/;
const ESBUILD_HEAD = /^\s*(?:✘|×|X) \[ERROR\] (.*)$/;
const ESBUILD_LOC = /^\s+(.+?):(\d+):(\d+):\s*$/;
const ESBUILD_INLINE = /^(.+?):(\d+):(\d+): ERROR: (.*)$/;
const VITE_TIME = '(?:\\d{1,2}:\\d{2}:\\d{2}(?: [AP]M)? )?';
const VITE_KIND = '(?:Internal server error|Pre-transform error): ';
/** `[vite:esbuild] msg`, `[plugin:vite:import-analysis] msg`, `[plugin vite:css] msg`. */
const VITE_TAG = new RegExp(`^${VITE_TIME}(?:\\[vite\\] )?(?:${VITE_KIND})?\\[(?:plugin[: ][^\\]]+|vite:[^\\]]+)\\] (.*)$`);
/** `[vite] Internal server error: msg`, `[vite]: Rollup failed to resolve import …`. */
const VITE_SERVER = new RegExp(`^${VITE_TIME}\\[vite\\](?:: | ${VITE_KIND})(.*)$`);
const VITE_FILE = /^\s*(?:file|File): (.+?):(\d+):(\d+)\s*$/;
const NODE_ERROR = /^(?:Uncaught )?((?:[A-Z][A-Za-z0-9]*)?(?:Error|Exception))(?: \[([A-Z][A-Z0-9_]+)\])?: (.*)$/;
const NODE_BARE = /^(?:Uncaught )?([A-Z][A-Za-z0-9]*Error)$/;
const NODE_FRAME = /^\s+at (?:.*? \()?(.+?):(\d+):(\d+)\)?(?: \{)?\s*$/;
const NODE_HEADER = /^((?:wc:\/\/|file:\/\/)?\/\S*|[\w.@-][^\s:()]*\.(?:[cm]?[jt]sx?|json|vue|svelte|astro)):(\d+)$/;
const NPM_LINE = /^npm (?:ERR!|error)(?: (.*))?$/;

const MAX_FRAME_LOOKAHEAD = 60;

/**
 * Find the errors in a command's output. Returns them in the order they
 * appear, with duplicates (the same place and message) dropped.
 */
export function parseErrors(text: string, options: ParseErrorsOptions = {}): ExecError[] {
  const workdir = options.workdir ?? '/home/project';
  const cwd = options.cwd ?? workdir;
  const rel = (p: string) => toWorkdirPath(p, workdir, cwd);
  const lines = stripAnsi(text).split('\n').map((l) => {
    const noCr = l.endsWith('\r') ? l.slice(0, -1) : l;
    // A progress line redrawn in place: only the text after the last CR shows.
    const cr = noCr.lastIndexOf('\r');
    return cr === -1 ? noCr : noCr.slice(cr + 1);
  });
  const out: ExecError[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m: RegExpExecArray | null;

    // tsc, one-line form. Continuation lines of a chained message are indented.
    if ((m = TSC_PLAIN.exec(line))) {
      let message = m[5];
      while (i + 1 < lines.length && /^\s{2,}\S/.test(lines[i + 1]) && !TSC_PLAIN.test(lines[i + 1].trim())) {
        message += '\n' + lines[++i].trim();
      }
      out.push({ file: rel(m[1]), line: +m[2], column: +m[3], message, kind: 'typescript', code: m[4] });
      continue;
    }
    if ((m = TSC_PRETTY.exec(line))) {
      out.push({ file: rel(m[1]), line: +m[2], column: +m[3], message: m[5], kind: 'typescript', code: m[4] });
      continue;
    }
    if ((m = TSC_GLOBAL.exec(line))) {
      out.push({ message: m[2], kind: 'typescript', code: m[1] });
      continue;
    }

    // esbuild's log: `✘ [ERROR] msg`, a blank line, then `    file:l:c:`.
    if ((m = ESBUILD_HEAD.exec(line))) {
      const err: ExecError = { message: m[1].trim(), kind: 'esbuild' };
      for (let j = i + 1; j < lines.length && j <= i + 4; j++) {
        const loc = ESBUILD_LOC.exec(lines[j]);
        if (loc) {
          Object.assign(err, { file: rel(loc[1]), line: +loc[2], column: +loc[3] + 1 });
          break;
        }
        if (ESBUILD_HEAD.test(lines[j])) break;
      }
      out.push(err);
      continue;
    }
    if ((m = ESBUILD_INLINE.exec(line))) {
      out.push({ file: rel(m[1]), line: +m[2], column: +m[3] + 1, message: m[4], kind: 'esbuild' });
      continue;
    }

    // Vite: the message, then a `file:` line a few lines down.
    if ((m = VITE_TAG.exec(line)) || (m = VITE_SERVER.exec(line))) {
      const err: ExecError = { message: m[1].trim(), kind: 'vite' };
      for (let j = i + 1; j < lines.length && j <= i + 6; j++) {
        const loc = VITE_FILE.exec(lines[j]);
        if (loc) {
          Object.assign(err, { file: rel(loc[1]), line: +loc[2], column: +loc[3] + 1 });
          break;
        }
        if (VITE_TAG.test(lines[j]) || VITE_SERVER.test(lines[j])) break;
      }
      out.push(err);
      continue;
    }

    // Node: `Name: message`, then stack frames. A SyntaxError has no user
    // frame; Node prints the `file:line` header above the source excerpt.
    if ((m = NODE_ERROR.exec(line)) || (m = NODE_BARE.exec(line))) {
      const message = m[0].replace(/^Uncaught /, '');
      const err: ExecError = { message, kind: 'node' };
      if (m[2]) err.code = m[2];
      type Frame = { file: string; line: number; column: number };
      let frame: Frame | null = null;
      let firstFrame: Frame | null = null;
      let j = i + 1;
      for (; j < lines.length && j <= i + MAX_FRAME_LOOKAHEAD; j++) {
        const f = NODE_FRAME.exec(lines[j]);
        if (!f) {
          if (/^\s+at /.test(lines[j])) continue; // `at async Promise.all (index 0)`
          // Node's own sub-lines (`Require stack:`, `- /path`, `{`, code: …) may sit
          // between the message and the frames.
          if (/^\s*$/.test(lines[j]) || /^(?:Require stack:|- |\s)/.test(lines[j]) || /^\s*[{}]/.test(lines[j])) continue;
          break;
        }
        const loc = { file: f[1], line: +f[2], column: +f[3] };
        firstFrame ??= loc;
        if (!frame && !/^node:|^internal\//.test(loc.file) && !/\/node_modules\//.test(loc.file)) frame = loc;
      }
      const at = frame ?? firstFrame;
      if (at && !/^node:|^internal\//.test(at.file)) {
        Object.assign(err, { file: rel(at.file), line: at.line, column: at.column });
      } else {
        for (let k = i - 1; k >= 0 && k >= i - 6; k--) {
          const h = NODE_HEADER.exec(lines[k]);
          if (h && !/^node:/.test(h[1])) {
            Object.assign(err, { file: rel(h[1]), line: +h[2] });
            break;
          }
        }
      }
      out.push(err);
      continue;
    }

    // npm: one error per block of consecutive error lines.
    if ((m = NPM_LINE.exec(line))) {
      const err: ExecError = { message: '', kind: 'npm' };
      const parts: string[] = [];
      let j = i;
      for (; j < lines.length; j++) {
        const n = NPM_LINE.exec(lines[j]);
        if (!n) break;
        const body = (n[1] ?? '').trim();
        const code = /^code (\S+)$/.exec(body);
        if (code) { err.code ??= code[1]; continue; }
        if (!body || /^A complete log of this run can be found in/.test(body) || /^Log files were not written/.test(body)) continue;
        parts.push(body);
      }
      i = j - 1;
      err.message = parts.join('\n');
      if (err.message || err.code) {
        if (!err.message) err.message = err.code!;
        out.push(err);
      }
      continue;
    }
  }

  return dedupe(out);
}

function dedupe(errors: ExecError[]): ExecError[] {
  const seen = new Set<string>();
  const out: ExecError[] = [];
  for (const e of errors) {
    // A Vite "Transform failed with N errors" wrapper repeats the errors
    // listed under it, and a Vite error at a place another tool already
    // reported says the same thing.
    if (e.kind === 'vite' && !e.file && /^Transform failed with \d+ errors?:?$/.test(e.message) && errors.some((o) => o.kind === 'esbuild')) continue;
    if (e.kind === 'vite' && e.file && errors.some((o) => o !== e && o.kind !== 'vite' && o.file === e.file && o.line === e.line)) continue;
    const key = `${e.kind}|${e.file ?? ''}:${e.line ?? ''}:${e.column ?? ''}|${e.message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(e);
  }
  return out;
}

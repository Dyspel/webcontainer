/**
 * apply_patch: parse a patch and apply it to text files, all or nothing.
 *
 * Two formats are read:
 *
 *  - **Unified diff**, as `git diff` / `diff -u` print it: any number of
 *    files, `--- a/x` / `+++ b/x` headers (`/dev/null` for a new or deleted
 *    file), `diff --git` extended headers (`new file mode`, `deleted file
 *    mode`, `rename from/to`, `copy from/to`), `@@ -l,s +l,s @@` hunks and
 *    `\ No newline at end of file`.
 *  - The **`*** Begin Patch` format** (`*** Add File:`, `*** Update File:`,
 *    `*** Move to:`, `*** Delete File:`, `@@ anchor` lines, `*** End of
 *    File`) that several models are trained to write.
 *
 * Hunks are placed the way `patch` places them, and a little more
 * forgivingly: at the stated line, else at the nearest place the context
 * matches; then ignoring trailing whitespace, then any whitespace; then
 * with up to two context lines dropped at each end (fuzz). Line counts in
 * `@@` headers may be wrong: hunk bodies are read by their shape. A file's
 * line endings (LF or CRLF) and its final newline are kept.
 *
 * Pure: the caller supplies `read` and writes the results.
 */

export interface PatchLine {
  op: ' ' | '-' | '+';
  text: string;
}

export interface Hunk {
  /** The `@@` line as written (or `@@` for a hunk without one). */
  header: string;
  /** 1-based first old line from the header; undefined when not given. */
  oldStart?: number;
  oldCount?: number;
  newCount?: number;
  lines: PatchLine[];
  /** `\ No newline at end of file` after the old side's last line. */
  oldNoEol: boolean;
  /** `\ No newline at end of file` after the new side's last line. */
  newNoEol: boolean;
  /** `@@ text` anchors (Begin Patch format): lines to find first, in order. */
  anchors: string[];
  /** Must match at the end of the file (`*** End of File`). */
  atEof: boolean;
}

export interface FilePatch {
  /** The file read; null for a new file. */
  oldPath: string | null;
  /** The file written; null for a deletion. */
  newPath: string | null;
  /** `copy from`: oldPath stays and newPath is made from it. */
  copy?: boolean;
  binary?: boolean;
  hunks: Hunk[];
  format: 'unified' | 'begin-patch';
}

export class PatchParseError extends Error {
  readonly code = 'PATCH_PARSE';
  readonly line?: number;
  constructor(message: string, line?: number) {
    super(line === undefined ? message : `line ${line} of the patch: ${message}`);
    this.name = 'PatchParseError';
    this.line = line;
  }
}

const HUNK_RE = /^@@+ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@+/;

function unquote(p: string): string {
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    const body = p.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < body.length; i++) {
      const c = body[i];
      if (c !== '\\') {
        for (const b of new TextEncoder().encode(c)) bytes.push(b);
        continue;
      }
      const n = body[++i];
      const simple: Record<string, number> = { n: 10, t: 9, r: 13, '"': 34, '\\': 92, a: 7, b: 8, f: 12, v: 11 };
      if (n in simple) bytes.push(simple[n]);
      else if (/[0-7]/.test(n)) {
        const oct = body.slice(i, i + 3);
        bytes.push(parseInt(oct, 8));
        i += 2;
      } else bytes.push(n.charCodeAt(0));
    }
    return new TextDecoder().decode(new Uint8Array(bytes));
  }
  return p;
}

/** The path of a `---` / `+++` line: timestamps dropped, `/dev/null` as null. */
function headerPath(rest: string): string | null {
  let p = rest.includes('\t') ? rest.slice(0, rest.indexOf('\t')) : rest;
  p = p.replace(/\s+\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)? [+-]\d{4}$/, '').trim();
  p = unquote(p);
  return p === '/dev/null' ? null : p;
}

/** Split `a/x b/y` from a `diff --git` line. Same-name paths with spaces are handled. */
function gitHeaderPaths(rest: string): [string, string] | null {
  if (rest.startsWith('"')) {
    const m = /^("(?:[^"\\]|\\.)*")\s+(.+)$/.exec(rest);
    if (m) return [unquote(m[1]), unquote(m[2])];
  }
  // a/<p> b/<p>: when both halves are the same file, the split is in the middle.
  const half = (rest.length - 1) / 2;
  if (Number.isInteger(half) && rest[half] === ' ') {
    const a = rest.slice(0, half), b = rest.slice(half + 1);
    if (a.replace(/^a\//, '') === b.replace(/^b\//, '')) return [a, b];
  }
  const i = rest.indexOf(' b/');
  if (i > 0) return [rest.slice(0, i), rest.slice(i + 1)];
  const parts = rest.split(' ');
  return parts.length === 2 ? [parts[0], parts[1]] : null;
}

function stripPrefixes(fp: FilePatch, strip: boolean): void {
  if (!strip) return;
  if (fp.oldPath?.startsWith('a/')) fp.oldPath = fp.oldPath.slice(2);
  if (fp.newPath?.startsWith('b/')) fp.newPath = fp.newPath.slice(2);
}

/** Parse a patch in either format. Throws PatchParseError. */
export function parsePatch(text: string): FilePatch[] {
  const lines = text.replace(/\r\n/g, '\n').replace(/\r$/, '').split('\n');
  if (lines.some((l) => l.trim() === '*** Begin Patch')) return parseBeginPatch(lines);
  return parseUnified(lines);
}

function newHunk(header: string): Hunk {
  return { header, lines: [], oldNoEol: false, newNoEol: false, anchors: [], atEof: false };
}

function parseUnified(lines: string[]): FilePatch[] {
  const files: FilePatch[] = [];
  // Per-file bookkeeping while reading its headers.
  type Pending = FilePatch & { git?: [string, string]; sawMinus?: boolean; renameFrom?: string; renameTo?: string; isNew?: boolean; isDeleted?: boolean };
  let cur = null as Pending | null;

  const finish = () => {
    if (!cur) return;
    if (!cur.sawMinus && cur.git) {
      // No ---/+++ lines (rename, mode change, empty new file): the git header names the file.
      cur.oldPath = cur.git[0];
      cur.newPath = cur.git[1];
      stripPrefixes(cur, cur.git[0].startsWith('a/') && cur.git[1].startsWith('b/'));
    }
    if (cur.renameFrom !== undefined) cur.oldPath = cur.renameFrom;
    if (cur.renameTo !== undefined) cur.newPath = cur.renameTo;
    if (cur.isNew) cur.oldPath = null;
    if (cur.isDeleted) cur.newPath = null;
    const { git: _g, sawMinus: _s, renameFrom: _rf, renameTo: _rt, isNew: _n, isDeleted: _d, ...fp } = cur;
    if (fp.oldPath !== null || fp.newPath !== null) files.push(fp);
    cur = null;
  };
  const isHeaderPair = (i: number) =>
    lines[i]?.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ');

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('diff --git ')) {
      finish();
      const paths = gitHeaderPaths(line.slice('diff --git '.length));
      cur = { oldPath: null, newPath: null, hunks: [], format: 'unified', git: paths ?? undefined };
      i++;
      continue;
    }
    if (isHeaderPair(i)) {
      if (!cur || cur.sawMinus || cur.hunks.length) {
        finish();
        cur = { oldPath: null, newPath: null, hunks: [], format: 'unified' };
      }
      cur.oldPath = headerPath(lines[i].slice(4));
      cur.newPath = headerPath(lines[i + 1].slice(4));
      cur.sawMinus = true;
      const strip =
        (cur.oldPath === null || cur.oldPath.startsWith('a/')) &&
        (cur.newPath === null || cur.newPath.startsWith('b/')) &&
        (cur.oldPath !== null || cur.newPath !== null);
      stripPrefixes(cur, strip || (cur.git !== undefined && (cur.oldPath?.startsWith('a/') || cur.newPath?.startsWith('b/')) === true));
      i += 2;
      continue;
    }
    if (cur && !cur.sawMinus && cur.git) {
      let m: RegExpExecArray | null;
      if (line.startsWith('new file mode')) cur.isNew = true;
      else if (line.startsWith('deleted file mode')) cur.isDeleted = true;
      else if ((m = /^rename from (.+)$/.exec(line))) cur.renameFrom = unquote(m[1]);
      else if ((m = /^rename to (.+)$/.exec(line))) cur.renameTo = unquote(m[1]);
      else if ((m = /^copy from (.+)$/.exec(line))) { cur.renameFrom = unquote(m[1]); cur.copy = true; }
      else if ((m = /^copy to (.+)$/.exec(line))) cur.renameTo = unquote(m[1]);
      else if (line.startsWith('GIT binary patch') || /^Binary files .* differ$/.test(line)) cur.binary = true;
    } else if (cur && (line.startsWith('GIT binary patch') || /^Binary files .* differ$/.test(line))) {
      cur.binary = true;
    }
    if (line.startsWith('@@')) {
      if (!cur || (!cur.sawMinus && !cur.git)) {
        throw new PatchParseError('a hunk (@@) comes before any file header (--- a/path, +++ b/path)', i + 1);
      }
      const hunk = newHunk(line);
      const m = HUNK_RE.exec(line);
      if (m) {
        hunk.oldStart = Number(m[1]);
        hunk.oldCount = m[2] === undefined ? 1 : Number(m[2]);
        hunk.newCount = m[4] === undefined ? 1 : Number(m[4]);
      }
      i = readUnifiedHunk(lines, i + 1, hunk);
      cur.hunks.push(hunk);
      continue;
    }
    i++;
  }
  finish();
  if (files.length === 0) {
    throw new PatchParseError('no file changes found: expected a unified diff (--- a/path, +++ b/path, @@ hunks) or a "*** Begin Patch" block');
  }
  return files;
}

/** Read a hunk body from `start`; returns the index of the first line after it. */
function readUnifiedHunk(lines: string[], start: number, hunk: Hunk): number {
  const counted = hunk.oldCount !== undefined;
  let oldSeen = 0, newSeen = 0;
  const bare: boolean[] = [];
  let i = start;
  for (; i < lines.length; i++) {
    const l = lines[i];
    if (l.startsWith('@@') || l.startsWith('diff --git ')) break;
    if (l.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) break;
    const satisfied = counted && oldSeen >= hunk.oldCount! && newSeen >= hunk.newCount!;
    const c = l[0];
    if (l.startsWith('\\')) {
      const last = hunk.lines[hunk.lines.length - 1];
      if (last?.op === '-') hunk.oldNoEol = true;
      else if (last?.op === '+') hunk.newNoEol = true;
      else if (last) { hunk.oldNoEol = true; hunk.newNoEol = true; }
      continue;
    }
    if (satisfied && (l === '' || l === '-- ')) break;
    if (c === ' ' || c === '-' || c === '+') {
      hunk.lines.push({ op: c, text: l.slice(1) });
      bare.push(false);
      if (c !== '+') oldSeen++;
      if (c !== '-') newSeen++;
      continue;
    }
    if (l === '') {
      // A blank context line whose leading space was stripped.
      hunk.lines.push({ op: ' ', text: '' });
      bare.push(true);
      oldSeen++; newSeen++;
      continue;
    }
    if (counted && !satisfied && !l.startsWith('```')) {
      // The header says more lines follow: a context line without its space.
      hunk.lines.push({ op: ' ', text: l });
      bare.push(false);
      oldSeen++; newSeen++;
      continue;
    }
    break;
  }
  // Blank lines that only separated this hunk from what follows.
  while (bare.length && bare[bare.length - 1]) {
    bare.pop();
    hunk.lines.pop();
  }
  return i;
}

function parseBeginPatch(lines: string[]): FilePatch[] {
  const files: FilePatch[] = [];
  let i = lines.findIndex((l) => l.trim() === '*** Begin Patch') + 1;
  let cur = null as FilePatch | null;
  let hunk = null as Hunk | null;
  // Add File lines written without their '+': kept unless they end the file.
  const bare = new Set<PatchLine>();
  const closeHunk = () => {
    if (cur && hunk && cur.oldPath === null) {
      while (hunk.lines.length && bare.has(hunk.lines[hunk.lines.length - 1])) hunk.lines.pop();
    }
    if (cur && hunk && (hunk.lines.length || hunk.anchors.length || cur.oldPath === null)) cur.hunks.push(hunk);
    hunk = null;
  };
  const closeFile = () => {
    closeHunk();
    if (cur) files.push(cur);
    cur = null;
  };
  let ended = false;
  for (; i < lines.length; i++) {
    const l = lines[i];
    const t = l.trim();
    let m: RegExpExecArray | null;
    if (t === '*** End Patch') { ended = true; break; }
    if ((m = /^\*\*\* Add File:\s*(.+)$/.exec(t))) {
      closeFile();
      cur = { oldPath: null, newPath: m[1].trim(), hunks: [], format: 'begin-patch' };
      hunk = newHunk('*** Add File');
      continue;
    }
    if ((m = /^\*\*\* Delete File:\s*(.+)$/.exec(t))) {
      closeFile();
      files.push({ oldPath: m[1].trim(), newPath: null, hunks: [], format: 'begin-patch' });
      continue;
    }
    if ((m = /^\*\*\* Update File:\s*(.+)$/.exec(t))) {
      closeFile();
      const p = m[1].trim();
      cur = { oldPath: p, newPath: p, hunks: [], format: 'begin-patch' };
      continue;
    }
    if ((m = /^\*\*\* Move to:\s*(.+)$/.exec(t))) {
      if (!cur || cur.oldPath === null) throw new PatchParseError('"*** Move to:" must follow "*** Update File:"', i + 1);
      cur.newPath = m[1].trim();
      continue;
    }
    if (t === '*** End of File') {
      if (hunk) hunk.atEof = true;
      closeHunk();
      continue;
    }
    if (!cur) {
      if (t === '') continue;
      throw new PatchParseError(`expected "*** Add File:", "*** Update File:" or "*** Delete File:", got ${JSON.stringify(l.slice(0, 80))}`, i + 1);
    }
    if (cur.oldPath === null) {
      // Add File: every line is content, written with a leading '+'.
      hunk ??= newHunk('*** Add File');
      const pl: PatchLine = { op: '+', text: l.startsWith('+') ? l.slice(1) : l };
      if (!l.startsWith('+')) bare.add(pl);
      hunk.lines.push(pl);
      continue;
    }
    if (l.startsWith('@@')) {
      // A new hunk, unless this anchor directly follows another (nested scopes).
      if (hunk && hunk.lines.length) closeHunk();
      hunk ??= newHunk(l);
      const anchor = l.replace(/^@@+/, '').replace(/@@+\s*$/, '').trim();
      if (anchor) hunk.anchors.push(anchor);
      continue;
    }
    hunk ??= newHunk('@@');
    const c = l[0];
    if (c === ' ' || c === '-' || c === '+') hunk.lines.push({ op: c, text: l.slice(1) });
    else hunk.lines.push({ op: ' ', text: l });
  }
  closeFile();
  if (!ended && files.length === 0) throw new PatchParseError('"*** Begin Patch" without any file sections');
  // Blank context lines at a hunk's end are usually separators.
  for (const f of files) {
    for (const h of f.hunks) {
      while (h.lines.length && h.lines[h.lines.length - 1].op === ' ' && h.lines[h.lines.length - 1].text === '' && f.oldPath !== null) h.lines.pop();
    }
  }
  return files;
}

// ---------------------------------------------------------------------------
// Applying

export interface HunkReport {
  /** 1-based, in the order the hunks appear for this file. */
  hunk: number;
  header: string;
  applied: boolean;
  /** 1-based line in the original file where the hunk's old lines start. */
  line?: number;
  /** How far from the header's line it was found. */
  offset?: number;
  /** Context lines dropped at each end to place it (0-2). */
  fuzz?: number;
  /** 'exact', 'trailing' (trailing whitespace ignored) or 'any' (all whitespace). */
  whitespace?: 'exact' | 'trailing' | 'any';
  error?: string;
  /** The lines the hunk expected (old side), when it failed. */
  expected?: string[];
  /** The most similar place in the file, when it failed. */
  closest?: { line: number; matching: number; of: number; actual: string[] };
}

export interface PatchFileResult {
  /** The path written, or for a deletion the path removed. */
  path: string;
  /** For renames and copies: the source. */
  from?: string;
  action: 'created' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'unchanged';
  hunks: HunkReport[];
  /** New contents (absent for deletions and failures). */
  content?: string;
  error?: string;
}

export interface ApplyPatchResult {
  ok: boolean;
  files: PatchFileResult[];
  /** One line per failure, for a model to act on. */
  errors: string[];
}

export interface PatchIO {
  /** A file's text, or null when it does not exist. May throw for non-text files. */
  read(path: string): Promise<string | null>;
}

export interface ApplyPatchOptions {
  /** Most context lines to drop at each end of a hunk (default 2). */
  maxFuzz?: number;
  /** Map each path in the patch (e.g. make it workdir-relative). */
  normalizePath?(path: string): string;
}

type WsMode = 'exact' | 'trailing' | 'any';
const norm = (s: string, mode: WsMode): string =>
  mode === 'exact' ? s : mode === 'trailing' ? s.replace(/\s+$/, '') : s.replace(/\s+/g, ' ').trim();

interface Located {
  pos: number;
  len: number;
  lead: number;
  trail: number;
  fuzz: number;
  ws: WsMode;
}

interface SplitText {
  lines: string[];
  eol: '\n' | '\r\n';
  finalNewline: boolean;
}

function splitText(content: string): SplitText {
  const crlf = (content.match(/\r\n/g) ?? []).length;
  const lf = (content.match(/\n/g) ?? []).length - crlf;
  const eol = crlf > lf ? '\r\n' : '\n';
  const finalNewline = content.endsWith('\n');
  const body = finalNewline ? content.slice(0, -1) : content;
  const lines = content === '' ? [] : body.split('\n').map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  return { lines, eol, finalNewline };
}

function joinText(t: SplitText): string {
  if (t.lines.length === 0) return '';
  return t.lines.join(t.eol) + (t.finalNewline ? t.eol : '');
}

function shortList(lines: string[], max = 12): string[] {
  return lines.length <= max ? lines : [...lines.slice(0, max - 1), `... (${lines.length - max + 1} more lines)`];
}

/** Lines of `h`'s old side. */
const oldSide = (h: Hunk) => h.lines.filter((l) => l.op !== '+').map((l) => l.text);

function edgeContext(h: Hunk): [number, number] {
  let lead = 0;
  while (lead < h.lines.length && h.lines[lead].op === ' ') lead++;
  let trail = 0;
  while (trail < h.lines.length - lead && h.lines[h.lines.length - 1 - trail].op === ' ') trail++;
  return [lead, trail];
}

/**
 * Find where `h` goes in `lines`, avoiding `taken` ranges. `from` is where
 * a search without line numbers starts (after the previous hunk).
 */
function locate(lines: string[], h: Hunk, from: number, taken: Array<[number, number]>, maxFuzz: number): Located | string {
  const old = oldSide(h);
  let start = from;
  for (const anchor of h.anchors) {
    const want = anchor.trim();
    let idx = -1;
    for (let p = start; p < lines.length; p++) if (lines[p].trim() === want) { idx = p; break; }
    if (idx < 0) for (let p = 0; p < start && idx < 0; p++) if (lines[p].trim() === want) idx = p;
    if (idx < 0) return `the anchor line "@@ ${anchor}" was not found in the file`;
    start = idx + 1;
  }
  // Not overlapping a place an earlier hunk took.
  const free = (pos: number, len: number) => taken.every(([a, b]) => !(pos < b && pos + len > a));

  if (old.length === 0) {
    // Pure insertion: the header says where (`-N,0` inserts after line N).
    let pos: number;
    if (h.oldStart !== undefined) pos = h.oldCount === 0 ? h.oldStart : h.oldStart - 1;
    else if (h.anchors.length) pos = start;
    else pos = lines.length;
    pos = Math.max(0, Math.min(pos, lines.length));
    return { pos, len: 0, lead: 0, trail: 0, fuzz: 0, ws: 'exact' };
  }

  const [leadCtx, trailCtx] = edgeContext(h);
  const nonContext = h.lines.some((l) => l.op !== ' ');
  for (let fuzz = 0; fuzz <= maxFuzz; fuzz++) {
    const lead = Math.min(fuzz, leadCtx);
    const trail = Math.min(fuzz, trailCtx);
    if (fuzz > 0 && lead === 0 && trail === 0) break; // nothing more to drop
    const seq = old.slice(lead, old.length - trail);
    if (seq.length === 0 || (fuzz > 0 && !nonContext)) break;
    for (const ws of ['exact', 'trailing', 'any'] as WsMode[]) {
      const want = seq.map((s) => norm(s, ws));
      const fits = (p: number) => {
        if (h.atEof && trail === 0 && p + seq.length !== lines.length) return false;
        for (let j = 0; j < want.length; j++) if (norm(lines[p + j], ws) !== want[j]) return false;
        return free(p, seq.length);
      };
      const last = lines.length - seq.length;
      if (h.oldStart !== undefined && h.anchors.length === 0) {
        // Nearest to the stated line.
        const expected = h.oldStart - 1 + lead;
        for (let d = 0; d <= lines.length; d++) {
          const a = expected - d, b = expected + d;
          if (a >= 0 && a <= last && fits(a)) return { pos: a, len: seq.length, lead, trail, fuzz, ws };
          if (d > 0 && b >= 0 && b <= last && fits(b)) return { pos: b, len: seq.length, lead, trail, fuzz, ws };
          if (a < 0 && b > last) break;
        }
      } else {
        for (let p = start; p <= last; p++) if (fits(p)) return { pos: p, len: seq.length, lead, trail, fuzz, ws };
        for (let p = 0; p < Math.min(start, last + 1); p++) if (fits(p)) return { pos: p, len: seq.length, lead, trail, fuzz, ws };
      }
    }
  }
  return h.atEof ? 'the lines it removes or keeps were not found at the end of the file' : 'the lines it removes or keeps were not found in the file';
}

function closestMatch(lines: string[], old: string[]): HunkReport['closest'] | undefined {
  if (lines.length === 0 || old.length === 0) return undefined;
  const want = old.map((s) => norm(s, 'any'));
  const have = lines.map((s) => norm(s, 'any'));
  let best = -1, bestScore = 0;
  const budget = 4_000_000;
  const step = lines.length * old.length > budget ? Math.ceil((lines.length * old.length) / budget) : 1;
  for (let p = 0; p < lines.length; p += step) {
    let score = 0;
    for (let j = 0; j < want.length && p + j < have.length; j++) if (have[p + j] === want[j]) score++;
    if (score > bestScore) { bestScore = score; best = p; }
  }
  if (best < 0) return undefined;
  return { line: best + 1, matching: bestScore, of: old.length, actual: shortList(lines.slice(best, best + old.length)) };
}

export interface HunksResult {
  content: string;
  reports: HunkReport[];
  ok: boolean;
}

/** Apply `hunks` to `content`. Pure; never throws for a hunk that does not fit. */
export function applyHunks(content: string, hunks: Hunk[], options: { maxFuzz?: number } = {}): HunksResult {
  const maxFuzz = options.maxFuzz ?? 2;
  const text = splitText(content);
  const lines = text.lines;
  const taken: Array<[number, number]> = [];
  const placed: Array<{ h: Hunk; at: Located; index: number }> = [];
  const reports: HunkReport[] = [];
  let from = 0;
  hunks.forEach((h, index) => {
    const at = locate(lines, h, from, taken, maxFuzz);
    if (typeof at === 'string') {
      const old = oldSide(h);
      reports.push({
        hunk: index + 1, header: h.header, applied: false, error: at,
        expected: shortList(old), closest: closestMatch(lines, old),
      });
      return;
    }
    taken.push([at.pos, at.pos + at.len]);
    from = at.pos + at.len;
    placed.push({ h, at, index });
    const report: HunkReport = { hunk: index + 1, header: h.header, applied: true, line: at.pos - at.lead + 1 };
    if (h.oldStart !== undefined) {
      const expected = (h.oldCount === 0 && oldSide(h).length === 0 ? h.oldStart : h.oldStart - 1);
      report.offset = at.pos - at.lead - expected;
    }
    if (at.fuzz) report.fuzz = at.fuzz;
    if (at.ws !== 'exact') report.whitespace = at.ws;
    reports.push(report);
  });
  reports.sort((a, b) => a.hunk - b.hunk);
  const ok = reports.every((r) => r.applied);
  if (!ok) return { content, reports, ok };

  const originalLength = lines.length;
  let finalNewline = text.finalNewline;
  // Bottom-up, so earlier positions stay valid.
  placed.sort((a, b) => b.at.pos - a.at.pos || b.index - a.index);
  for (const { h, at } of placed) {
    const used = h.lines.slice(at.lead, h.lines.length - at.trail);
    const out: string[] = [];
    let k = at.pos;
    for (const l of used) {
      if (l.op === ' ') out.push(lines[k++]); // the file's own line (whitespace kept)
      else if (l.op === '-') k++;
      else out.push(l.text);
    }
    const touchesEnd = at.pos + at.len === originalLength;
    lines.splice(at.pos, at.len, ...out);
    if (touchesEnd) {
      if (h.newNoEol) finalNewline = false;
      else if (h.oldNoEol || originalLength === 0) finalNewline = true;
    }
  }
  if (originalLength === 0 && lines.length > 0 && !placed.some((p) => p.h.newNoEol)) finalNewline = true;
  return { content: joinText({ lines, eol: text.eol, finalNewline }), reports, ok };
}

function describeHunk(path: string, r: HunkReport): string {
  let s = `${path}: hunk ${r.hunk} (${r.header}) failed: ${r.error}`;
  if (r.closest && r.closest.matching > 0) {
    s += `; the closest place is line ${r.closest.line}, where ${r.closest.matching} of its ${r.closest.of} old lines match`;
  }
  return s + '. Re-read the file and make the hunk\'s context and "-" lines match it exactly.';
}

/**
 * Parse and apply `patch`. Nothing is written: the result holds each file's
 * new content, and `ok` is false when any part failed (then the caller
 * should write nothing).
 */
export async function applyPatch(patch: string, io: PatchIO, options: ApplyPatchOptions = {}): Promise<ApplyPatchResult> {
  let parsed: FilePatch[];
  try {
    parsed = parsePatch(patch);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, files: [], errors: [message] };
  }
  const fix = options.normalizePath ?? ((p: string) => p);
  const overlay = new Map<string, string | null>();
  const read = async (p: string): Promise<string | null> => (overlay.has(p) ? overlay.get(p)! : io.read(p));
  const files: PatchFileResult[] = [];
  const errors: string[] = [];

  for (const fp of parsed) {
    const oldPath = fp.oldPath === null ? null : fix(fp.oldPath);
    const newPath = fp.newPath === null ? null : fix(fp.newPath);
    const shown = (newPath ?? oldPath)!;
    const fail = (error: string, hunks: HunkReport[] = []) => {
      files.push({ path: shown, ...(oldPath && newPath && oldPath !== newPath ? { from: oldPath } : {}), action: 'unchanged', hunks, error });
      errors.push(`${shown}: ${error}`);
    };
    if (fp.binary) {
      fail('binary patches are not supported; write the file with write_file instead');
      continue;
    }
    let existing: string | null;
    try {
      existing = await read((oldPath ?? newPath)!);
    } catch (err) {
      fail(err instanceof Error ? err.message : String(err));
      continue;
    }

    if (oldPath === null) {
      // A new file.
      const r = applyHunks('', fp.hunks, options);
      if (!r.ok) {
        for (const h of r.reports.filter((x) => !x.applied)) errors.push(describeHunk(shown, h));
        files.push({ path: shown, action: 'unchanged', hunks: r.reports, error: 'a hunk of the new file did not apply' });
        continue;
      }
      if (existing !== null && existing !== '' && existing !== r.content) {
        fail('the patch creates this file (--- /dev/null), but it already exists; write a diff against its current contents instead');
        continue;
      }
      overlay.set(newPath!, r.content);
      files.push({ path: newPath!, action: 'created', hunks: r.reports.map(({ hunk, header, applied }) => ({ hunk, header, applied })), content: r.content });
      continue;
    }

    if (existing === null) {
      fail(newPath === null ? 'the patch deletes this file, but it does not exist' : 'the file does not exist; to create it, use --- /dev/null (or "*** Add File:")');
      continue;
    }
    const r = applyHunks(existing, fp.hunks, options);
    if (!r.ok) {
      for (const h of r.reports.filter((x) => !x.applied)) errors.push(describeHunk(shown, h));
      files.push({ path: shown, action: 'unchanged', hunks: r.reports, error: `${r.reports.filter((x) => !x.applied).length} of ${r.reports.length} hunks did not apply` });
      continue;
    }
    if (newPath === null) {
      if (fp.hunks.length && r.content.trim() !== '') {
        fail('the patch deletes this file, but its removed lines are not the whole file; re-read the file');
        continue;
      }
      overlay.set(oldPath, null);
      files.push({ path: oldPath, action: 'deleted', hunks: r.reports });
      continue;
    }
    if (newPath !== oldPath) {
      const target = await read(newPath).catch(() => null);
      if (target !== null) {
        fail(`cannot ${fp.copy ? 'copy' : 'rename'} ${oldPath} to ${newPath}: ${newPath} already exists`);
        continue;
      }
      if (!fp.copy) overlay.set(oldPath, null);
      overlay.set(newPath, r.content);
      files.push({ path: newPath, from: oldPath, action: fp.copy ? 'copied' : 'renamed', hunks: r.reports, content: r.content });
      continue;
    }
    overlay.set(newPath, r.content);
    files.push({
      path: newPath,
      action: r.content === existing ? 'unchanged' : 'modified',
      hunks: r.reports,
      content: r.content,
    });
  }
  return { ok: errors.length === 0, files, errors };
}

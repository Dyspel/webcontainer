/**
 * Path handling, globs, text detection and the directory walk behind the
 * read_file, list_files and search tools.
 */

/** Directory names list_files and search skip unless asked. */
export const DEFAULT_IGNORED_DIRS = ['node_modules', '.git'];

export class PathError extends Error {
  readonly code = 'EINVAL';
}

/**
 * A path a model gave, as a workdir-relative path without a leading slash
 * ('' for the project root). Relative paths, a leading `/` (the fs API's
 * workdir-rooted form) and absolute paths under `workdir` all work.
 */
export function toProjectPath(input: string, workdir: string): string {
  let p = input.trim().replace(/\\/g, '/');
  const root = workdir.replace(/\/+$/, '');
  if (root && (p === root || p.startsWith(root + '/'))) p = p.slice(root.length);
  if (p.startsWith('file://')) p = p.slice('file://'.length);
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      if (!out.length) throw new PathError(`"${input}" points outside the project; paths are relative to the project root (${workdir || '/'})`);
      out.pop();
    } else out.push(seg);
  }
  return out.join('/');
}

/** The path for the fs API (workdir-rooted). */
export const fsPath = (projectPath: string): string => '/' + projectPath;

function escapeRe(c: string): string {
  return /[\\^$.*+?()[\]{}|/]/.test(c) ? '\\' + c : c;
}

function globBody(glob: string): string {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        const slashAfter = glob[i + 2] === '/';
        const atStart = i === 0 || glob[i - 1] === '/';
        i += slashAfter ? 2 : 1;
        re += atStart && slashAfter ? '(?:.*/)?' : '.*';
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end < 0) { re += '\\['; continue; }
      let cls = glob.slice(i + 1, end);
      if (cls.startsWith('!')) cls = '^' + cls.slice(1);
      re += '[' + cls.replace(/\\/g, '\\\\') + ']';
      i = end;
    } else if (c === '{') {
      let depth = 1, j = i + 1;
      for (; j < glob.length && depth; j++) {
        if (glob[j] === '{') depth++;
        else if (glob[j] === '}') depth--;
      }
      if (depth) { re += '\\{'; continue; }
      const inner = glob.slice(i + 1, j - 1);
      const parts: string[] = [];
      let d = 0, last = 0;
      for (let k = 0; k < inner.length; k++) {
        if (inner[k] === '{') d++;
        else if (inner[k] === '}') d--;
        else if (inner[k] === ',' && d === 0) { parts.push(inner.slice(last, k)); last = k + 1; }
      }
      parts.push(inner.slice(last));
      re += '(?:' + parts.map(globBody).join('|') + ')';
      i = j - 1;
    } else re += escapeRe(c);
  }
  return re;
}

/**
 * A matcher for a glob, as ripgrep's `-g` reads one: `*`, `?`, `**`,
 * `[abc]`, `{a,b}`. A pattern without a `/` matches a name at any depth
 * (`*.ts`); one with a `/` matches the path from the project root
 * (`src/**\/*.test.ts`). A match on a directory covers what is under it.
 */
export function globMatcher(glob: string): (path: string, isDir?: boolean) => boolean {
  let g = glob.trim().replace(/^\.\//, '');
  const dirOnly = g.endsWith('/');
  g = g.replace(/\/+$/, '');
  const anchored = g.includes('/');
  if (g.startsWith('/')) g = g.slice(1);
  const re = new RegExp('^' + globBody(g) + '$');
  return (path: string, isDir = false) => {
    const parts = path.split('/');
    // The last part may only match a dir-only pattern when it is a directory.
    const top = dirOnly && !isDir ? parts.length - 1 : parts.length;
    if (anchored) {
      for (let n = top; n >= 1; n--) if (re.test(parts.slice(0, n).join('/'))) return true;
      return false;
    }
    for (let k = top - 1; k >= 0; k--) if (re.test(parts[k])) return true;
    return false;
  };
}

export interface FileFilter {
  include?: string[];
  exclude?: string[];
}

/** Whether a file passes `include` (any) and `exclude` (none). */
export function makeFilter(filter: FileFilter): { file(path: string): boolean; dir(path: string): boolean } {
  const inc = (filter.include ?? []).filter(Boolean).map(globMatcher);
  const exc = (filter.exclude ?? []).filter(Boolean).map(globMatcher);
  return {
    file: (p) => (inc.length === 0 || inc.some((m) => m(p))) && !exc.some((m) => m(p)),
    dir: (p) => !exc.some((m) => m(p, true)),
  };
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/** The bytes as text, or null when they look binary (a NUL byte, or not UTF-8). */
export function decodeText(bytes: Uint8Array): string | null {
  const head = bytes.subarray(0, 8192);
  if (head.includes(0)) return null;
  try {
    return utf8.decode(bytes);
  } catch {
    return null;
  }
}

/** An image type models accept, from the file's first bytes. */
export function sniffImage(bytes: Uint8Array): string | null {
  const b = bytes;
  if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return 'image/gif';
  if (b.length > 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
      b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return 'image/webp';
  return null;
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) s += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(s);
}

export function fromBase64(text: string): Uint8Array {
  const s = atob(text.replace(/\s+/g, ''));
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** What the walk needs from a filesystem. */
export interface WalkFs {
  readdir(path: string, options: { withFileTypes: true }): Promise<Array<{ name: string; isFile(): boolean; isDirectory(): boolean }>>;
}

export interface WalkEntry {
  /** Project-relative. */
  path: string;
  type: 'file' | 'dir' | 'other';
  /** A directory skipped because of its name (node_modules, .git). */
  ignored?: boolean;
}

export interface WalkOptions {
  ignoredDirs: string[];
  includeIgnored: boolean;
  maxDepth?: number;
  filter: ReturnType<typeof makeFilter>;
  /** Stop after this returns false. */
  visit(entry: WalkEntry): boolean | void;
  shouldStop?(): boolean;
}

/** Depth-first, names sorted, directories before their contents. */
export async function walk(fs: WalkFs, root: string, options: WalkOptions): Promise<void> {
  let stopped = false;
  const go = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await fs.readdir(fsPath(dir), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (stopped || options.shouldStop?.()) { stopped = true; return; }
      const path = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (!options.filter.dir(path)) continue;
        const ignored = !options.includeIgnored && options.ignoredDirs.includes(e.name);
        if (options.visit({ path, type: 'dir', ...(ignored ? { ignored } : {}) }) === false) { stopped = true; return; }
        if (!ignored && (options.maxDepth === undefined || depth + 1 < options.maxDepth)) await go(path, depth + 1);
      } else {
        if (!options.filter.file(path)) continue;
        if (options.visit({ path, type: e.isFile() ? 'file' : 'other' }) === false) { stopped = true; return; }
      }
    }
  };
  await go(root, 0);
}

/** Cut `text` to `max` characters, keeping its start and end. */
export function truncateMiddle(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  const head = Math.floor(max * 0.4);
  const tail = Math.max(0, max - head);
  const omitted = text.length - head - tail;
  return {
    text: `${text.slice(0, head)}\n[... ${omitted} characters omitted ...]\n${text.slice(text.length - tail)}`,
    truncated: true,
  };
}

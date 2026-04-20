/** Node.js `path` module polyfill (POSIX only). */

export const sep = '/';
export const delimiter = ':';

export function basename(p: string, ext?: string): string {
  let base = p.split('/').pop() || '';
  if (ext && base.endsWith(ext)) {
    base = base.slice(0, -ext.length);
  }
  return base;
}

export function dirname(p: string): string {
  const idx = p.lastIndexOf('/');
  if (idx <= 0) return idx === 0 ? '/' : '.';
  return p.slice(0, idx);
}

export function extname(p: string): string {
  const base = basename(p);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return '';
  return base.slice(dot);
}

export function join(...parts: string[]): string {
  return normalize(parts.filter(Boolean).join('/'));
}

export function normalize(p: string): string {
  const isAbsolute = p.startsWith('/');
  const segments = p.split('/').filter(Boolean);
  const result: string[] = [];
  for (const seg of segments) {
    if (seg === '.') continue;
    if (seg === '..') {
      if (result.length > 0 && result[result.length - 1] !== '..') {
        result.pop();
      } else if (!isAbsolute) {
        result.push('..');
      }
    } else {
      result.push(seg);
    }
  }
  const out = result.join('/');
  return isAbsolute ? '/' + out : out || '.';
}

export function resolve(...parts: string[]): string {
  let resolved = '';
  for (let i = parts.length - 1; i >= 0; i--) {
    resolved = parts[i] + (resolved ? '/' + resolved : '');
    if (resolved.startsWith('/')) break;
  }
  // If still relative, prepend cwd (matches Node.js behavior)
  if (!resolved.startsWith('/')) {
    const proc = (globalThis as { process?: { cwd?: () => string } }).process;
    const cwd = typeof proc?.cwd === 'function' ? proc.cwd() : '/';
    resolved = cwd + '/' + resolved;
  }
  return normalize(resolved);
}

export function isAbsolute(p: string): boolean {
  return p.startsWith('/');
}

export function relative(from: string, to: string): string {
  const fromParts = resolve(from).split('/').filter(Boolean);
  const toParts = resolve(to).split('/').filter(Boolean);
  let common = 0;
  while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
    common++;
  }
  const ups = fromParts.length - common;
  const parts = [...Array(ups).fill('..'), ...toParts.slice(common)];
  return parts.join('/') || '.';
}

export function parse(p: string) {
  const dir = dirname(p);
  const base = basename(p);
  const ext = extname(p);
  const name = base.slice(0, base.length - ext.length);
  return { root: p.startsWith('/') ? '/' : '', dir, base, ext, name };
}

export function format(obj: { dir?: string; root?: string; base?: string; name?: string; ext?: string }): string {
  const dir = obj.dir || obj.root || '';
  const base = obj.base || (obj.name || '') + (obj.ext || '');
  return dir ? dir + '/' + base : base;
}

export const posix = {
  sep, delimiter, basename, dirname, extname, join, normalize,
  resolve, isAbsolute, relative, parse, format,
};

// win32 — in WebContainer everything is POSIX, so win32 === posix
export const win32 = {
  sep: '\\', delimiter: ';', basename, dirname, extname, join, normalize,
  resolve, isAbsolute, relative, parse, format,
};

export default {
  sep, delimiter, basename, dirname, extname, join, normalize,
  resolve, isAbsolute, relative, parse, format, posix, win32,
};

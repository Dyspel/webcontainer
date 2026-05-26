/**
 * Phase 11 — sourcemap-aware stack-trace remapping (clause 6).
 *
 * When the kernel's require() substitutes a .ts/.tsx/.jsx file's
 * bytes with esbuild-transformed JS, an in-script `throw new
 * Error(...)` produces a stack pointing at the TRANSFORMED line —
 * which is rarely the line the developer wrote. This module:
 *
 *   1. Registers each transformed file's source map keyed on its
 *      VFS path, so the cache+map pair stays addressable from any
 *      stack-trace handler.
 *   2. Installs an `Error.prepareStackTrace` callback that walks
 *      the structured stack, looks up each frame's file path in
 *      the registry, and substitutes the ORIGINAL line number when
 *      we have a map for that frame.
 *
 * Notes / limitations:
 *   - Idempotent install. Subsequent `installStackMapper()` calls
 *     are no-ops.
 *   - We don't touch frames whose file isn't registered — V8's
 *     default formatting is fine for those.
 *   - The map is parsed once on first lookup, then cached.
 *   - Column numbers are NOT remapped (line is the user-visible
 *     contract for clause 6); a future pass can add column.
 */
import { decode } from '@jridgewell/sourcemap-codec';

interface CallSite {
  getFileName(): string | null;
  getLineNumber(): number | null;
  getColumnNumber(): number | null;
  getFunctionName(): string | null;
  getMethodName(): string | null;
  toString(): string;
}

type DecodedMap = number[][][];

interface MapEntry {
  raw: string;
  decoded: DecodedMap | null;
}

const maps = new Map<string, MapEntry>();

function getDecoded(path: string): DecodedMap | null {
  const e = maps.get(path);
  if (!e) return null;
  if (e.decoded !== null) return e.decoded;
  try {
    const parsed = JSON.parse(e.raw) as { mappings?: string };
    if (typeof parsed.mappings !== 'string') return null;
    e.decoded = decode(parsed.mappings) as DecodedMap;
    return e.decoded;
  } catch {
    return null;
  }
}

/**
 * Look up the original line for a generated (line, col) pair.
 * `genLine` is 1-based (CallSite.getLineNumber convention);
 * the decoded array is 0-based. Returns null if no mapping found.
 */
function originalLine(path: string, genLine: number, genCol: number): number | null {
  const decoded = getDecoded(path);
  if (!decoded) return null;
  const lineIdx = genLine - 1;
  if (lineIdx < 0 || lineIdx >= decoded.length) return null;
  const segments = decoded[lineIdx];
  if (segments.length === 0) return null;

  // Find the segment whose generated column is <= genCol. Segments
  // are sorted by generated column.
  let chosen: number[] | null = null;
  for (const seg of segments) {
    if (seg.length < 4) continue;
    if (seg[0] <= genCol) chosen = seg;
    else break;
  }
  if (!chosen) chosen = segments[0]; // fall back to first segment on line
  // VLQ decoded segment: [genCol, srcIdx, srcLine, srcCol, nameIdx?]
  // srcLine is 0-based in the codec output.
  return chosen[2] + 1;
}

/** Register a source map for a VFS path. Overwrites any prior entry. */
export function registerSourceMap(path: string, rawMap: string): void {
  maps.set(path, { raw: rawMap, decoded: null });
  installStackMapper();
}

/** Test-only: clear all registered maps. */
export function _resetMaps(): void {
  maps.clear();
}

/** Public: look up the original line for a generated (line, col) on a registered path. */
export function lookupOriginalLine(path: string, genLine: number, genCol: number): number | null {
  return originalLine(path, genLine, genCol);
}

let installed = false;

/**
 * Install the global `Error.prepareStackTrace` callback. Idempotent.
 */
export function installStackMapper(): void {
  if (installed) return;
  installed = true;

  // Cache the previous callback if any so we can chain.
  const prev = Error.prepareStackTrace;

  Error.prepareStackTrace = (err: Error, sites: CallSite[]): string => {
    const headLine = (err && err.toString()) || 'Error';
    const lines = sites.map((cs) => {
      const rawFile = cs.getFileName();
      const line = cs.getLineNumber();
      const col = cs.getColumnNumber();
      // The kernel embeds file URLs as `wc:///path/to/file`. Strip
      // the wc:// scheme prefix for map lookups (our registry keys
      // on the raw VFS path).
      const file = rawFile
        ? rawFile.replace(/^wc:\/\/(?:\/)?/, '/')
        : null;
      if (file && line !== null && maps.has(file)) {
        const orig = originalLine(file, line, col ?? 0);
        if (orig !== null) {
          const fn = cs.getFunctionName() || cs.getMethodName() || '<anonymous>';
          return '    at ' + fn + ' (' + file + ':' + orig + (col ? ':' + col : '') + ')';
        }
      }
      return '    at ' + cs.toString();
    });
    // Chain to a prior handler if one was set (for diagnostics).
    // Cast to any — we don't own the prev callback's CallSite shape.
    if (typeof prev === 'function' && prev !== Error.prepareStackTrace) {
      try { void (prev as (e: Error, s: unknown[]) => unknown)(err, sites); } catch { /* ignore */ }
    }
    return headLine + '\n' + lines.join('\n');
  };

  // Also expose the register function on globalThis so node-runtime
  // can call it without importing the module (lazy-import keeps the
  // kernel hot path sync).
  (globalThis as { __wc_phase11_register_map?: (p: string, m: string) => void })
    .__wc_phase11_register_map = registerSourceMap;
}

// NOTE: previously installed at module load. Switched to lazy
// install — registerSourceMap fires installStackMapper on first
// call — so workers that share a vitest fork but never load a TS
// file aren't subjected to a custom Error.prepareStackTrace they
// don't need (an earlier version caused fork-ipc + stdin tests to
// flake because cs.toString()'s output differs subtly from V8's
// default when prepareStackTrace is set, even when our handler
// falls through to cs.toString()).

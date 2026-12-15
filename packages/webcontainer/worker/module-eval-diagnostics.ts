/**
 * Diagnostic surface for `evalModule` failures.
 *
 * When module evaluation throws — most commonly a SyntaxError from the
 * preprocessing/wrap pipeline — we want to:
 *   1. Annotate the error with the failing module path and source
 *      prefix (so callers can tell which file failed even when the
 *      stack trace is buried in eval'd code).
 *   2. Print a one-line stderr trail (deduped per filename) so
 *      Vite-style boot failures surface without spamming.
 *   3. Optionally dump the wrapped source to disk for offline
 *      parse-bisection — gated on `WC_FAIL_DUMP_DIR` env var or
 *      `globalThis.__wc_fail_dump_dir` so production builds don't
 *      try to write to the developer's machine path.
 *
 * Extracted from node-runtime.ts. Pure side-effect surface (writes
 * to console.error / host-side fs); doesn't transform the error.
 */

interface AnnotatedError extends Error {
  __wc_filename?: string;
  __wc_sourcePrefix?: string;
}

interface HostFs {
  writeFileSync: (p: string, d: string) => void;
  mkdirSync: (p: string, o: { recursive: boolean }) => void;
}

/**
 * Resolve the dump directory from env or globalThis hint. Returns null
 * if no override is set; in that case we fall back to /tmp (always
 * writable) for the file dump.
 */
function getDumpDir(): string | null {
  const g = globalThis as { __wc_fail_dump_dir?: string };
  if (typeof g.__wc_fail_dump_dir === 'string' && g.__wc_fail_dump_dir.length > 0) {
    return g.__wc_fail_dump_dir;
  }
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  const fromEnv = env?.WC_FAIL_DUMP_DIR;
  return typeof fromEnv === 'string' && fromEnv.length > 0 ? fromEnv : null;
}

/**
 * Best-effort load of the host's real `node:fs`. Used so we can write
 * to host disk for offline parse-bisection under vitest. Returns null
 * if we're not in a CJS-host context (e.g., a real browser).
 */
function getHostFs(): HostFs | null {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const g = globalThis as Record<string, any>;
  if (typeof g.require !== 'function') return null;
  try { return g.require('node:fs') as HostFs; } catch { return null; }
}

/**
 * Per-realm dedupe set so we don't dump the same module twice.
 */
function getDedupeSet(): Set<string> {
  const g = globalThis as { __wc_diag?: Set<string> };
  return g.__wc_diag ?? (g.__wc_diag = new Set<string>());
}

/**
 * Dump the wrapped source to disk so a failing parse can be bisected
 * offline. Returns the chosen path (or null if writing failed). Uses
 * filename-as-slug; collisions overwrite, which is what we want.
 */
function dumpWrappedSource(filename: string, wrappedSource: string): string | null {
  const hostFs = getHostFs();
  if (!hostFs) return null;
  const slug = filename.replace(/[^\w.-]/g, '_');
  const dir = getDumpDir() ?? '/tmp/wc-fail';
  const outPath = `${dir}/${slug}`;
  try {
    hostFs.mkdirSync(dir, { recursive: true });
    hostFs.writeFileSync(outPath, wrappedSource);
    return outPath;
  } catch (writeErr) {
    // eslint-disable-next-line no-console
    console.error(`[diag] dump-write failed: ${(writeErr as Error)?.message ?? writeErr}`);
    return null;
  }
}

/**
 * Process an evalModule failure: annotate the error and, with
 * WC_DEBUG_EVAL=1 in the process's environment, print a one-line
 * diagnostic to stderr (deduped) and (on SyntaxError under a Node host)
 * dump the wrapped source for offline bisection.
 *
 * The error itself is NOT thrown — caller throws after this returns.
 */
export function reportModuleEvalFailure(args: {
  err: unknown;
  filename: string;
  cleanSource: string;
  wrappedSource: string;
}): void {
  const { err, filename, cleanSource, wrappedSource } = args;
  if (!(err instanceof Error)) return;

  const annotated = err as AnnotatedError;
  if (!annotated.__wc_filename) {
    annotated.__wc_filename = filename;
    annotated.__wc_sourcePrefix = cleanSource.slice(0, 400);
  }

  // The lines below are for debugging the runtime, not the program: the
  // error itself still reaches the program and Node's own report of it.
  if (!evalDiagnosticsEnabled()) return;

  const seen = getDedupeSet();
  if (seen.has(filename)) return;
  seen.add(filename);

  // Dump-on-SyntaxError: most actionable failure mode for the
  // preprocessing pipeline, since the wrapped source is what acorn
  // (or our eval) couldn't parse.
  const isNodeHost = typeof (globalThis as { process?: { versions?: { node?: string } } })
    .process?.versions?.node === 'string';
  if (err.name === 'SyntaxError' && isNodeHost) {
    const dumped = dumpWrappedSource(filename, wrappedSource);
    if (dumped) {
      const head = wrappedSource.split('\n').slice(0, 10)
        .map((l: string, i: number) => `${i + 1}: ${l.slice(0, 240)}`)
        .join('\n');
      // eslint-disable-next-line no-console
      console.error(`[diag] wrapped source dumped to ${dumped} (${wrappedSource.length} bytes). Lines 1-10:\n${head}`);
    }
  }

  // eslint-disable-next-line no-console
  console.error(
    `[diag] evalModule failed in ${filename}: ${err.name}: ${err.message}\n`
    + `[diag]   stack: ${(err.stack || '').split('\n').slice(0, 6).join(' | ')}\n`
    + `[diag]   source[0..300]: ${cleanSource.slice(0, 300).replace(/\n/g, '\\n')}\n`,
  );
}

/** Runtime diagnostics on stderr, off unless WC_DEBUG_EVAL=1 is in the (guest) process's environment. */
export function evalDiagnosticsEnabled(): boolean {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.WC_DEBUG_EVAL === '1';
}

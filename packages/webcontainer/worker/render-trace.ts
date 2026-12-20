/**
 * Whether the [wc-render] diagnostics are on: WC_DEBUG_RENDER=1 in the
 * process's environment, or `globalThis.__wc_debug_render = true` set by the
 * page. They write to the guest's stderr, so they must never switch on by
 * themselves.
 *
 * The mere existence of `globalThis.__wc_trace_log` used to count too. The
 * Next.js package patches create that array as they run, so every fresh
 * `next dev` printed a line per module load and two per missing file into
 * the user's terminal.
 */
export function renderTraceOn(): boolean {
  const g = globalThis as { __wc_debug_render?: unknown; process?: { env?: Record<string, string | undefined> } };
  return g.__wc_debug_render === true || g.process?.env?.WC_DEBUG_RENDER === '1';
}

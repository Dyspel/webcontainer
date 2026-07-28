/**
 * Shared browser-harness helper (P5b).
 *
 * Every framework browser test waits for the demo page to publish a JSON
 * payload into `#result`, and they all repeated the same two mistakes:
 *
 *   1. `page.waitForFunction(fn, { timeout })` — playwright's signature is
 *      `(pageFunction, arg?, options?)`, so options in the 2nd position are
 *      passed as the ARG and the wait silently keeps the 30 s default. That
 *      bug has been fixed three separate times in this repo; `next build` was
 *      cut off at 30 s for months and the failure was attributed to webpack.
 *   2. On timeout they reported only "waitForFunction exceeded", which is
 *      indistinguishable from a crash and tells a repro nothing about the
 *      stage reached.
 *
 * `waitForPageResult` fixes both by construction: the options object can only
 * land in the right position, and a timeout dumps the page's last `#result`
 * state (the page's own progress log) before rethrowing.
 */

/** Minimal structural type so this helper needs no playwright import. */
interface PageLike {
  waitForFunction(
    pageFunction: () => unknown,
    arg?: unknown,
    options?: { timeout?: number; polling?: number | 'raf' },
  ): Promise<{ jsonValue(): Promise<unknown> }>;
  evaluate<T>(fn: () => T): Promise<T>;
}

export interface WaitForPageResultOptions {
  /** Hard budget. Pick it from what the work actually costs, not a default. */
  timeoutMs: number;
  /** Poll interval; 1 s is plenty for a page that writes a JSON blob. */
  pollMs?: number;
  /** Label used in the timeout diagnostic. */
  label?: string;
  /**
   * Accept a payload. Default: any object carrying an `ok` field — the shape
   * every demo page publishes when it has finished (successfully or not).
   */
  isDone?: (payload: Record<string, unknown>) => boolean;
}

/**
 * Wait for the page's `#result` JSON. On timeout, print the last observed
 * `#result` text (progress log included) and rethrow so the test still fails.
 */
export async function waitForPageResult<T = Record<string, unknown>>(
  page: PageLike,
  options: WaitForPageResultOptions,
): Promise<T> {
  const { timeoutMs, pollMs = 1000, label = 'page' } = options;
  try {
    const handle = await page.waitForFunction(
      () => {
        const el = document.getElementById('result');
        if (!el) return null;
        try {
          const parsed = JSON.parse(el.textContent ?? '');
          return parsed && typeof parsed === 'object' && 'ok' in parsed ? parsed : null;
        } catch {
          return null;
        }
      },
      undefined,
      { timeout: timeoutMs, polling: pollMs },
    );
    return (await handle.jsonValue()) as T;
  } catch (err) {
    // The diagnostic that turns "it timed out" into "it stopped HERE".
    let progress = '(unavailable)';
    try {
      progress = await page.evaluate(
        () => document.getElementById('result')?.textContent ?? '(no #result element)',
      );
    } catch { /* page may be gone */ }
    // eslint-disable-next-line no-console
    console.error(
      `[${label}] TIMED OUT after ${timeoutMs}ms — last page state:\n${String(progress).slice(0, 2500)}`,
    );
    throw err;
  }
}

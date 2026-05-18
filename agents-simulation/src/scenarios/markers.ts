/**
 * Unique markers scenarios emit on success — chosen so they cannot appear
 * by accident inside the runtime's diagnostic dumps (which echo the
 * synthesized source on error and would otherwise spuriously match a
 * casual `'OK'` substring assertion).
 *
 * Convention: tokens are mixed-case + double underscore + no English-word
 * substring. Each token is emitted exactly once at end-of-success.
 */
export const PASS_MARKER     = '__WCSIM_PASS_2k7Q__';
export const FAIL_MARKER     = '__WCSIM_FAIL_2k7Q__';
export const SKIP_MARKER     = '__WCSIM_SKIP_2k7Q__';
export const LISTEN_MARKER   = '__WCSIM_LISTEN_2k7Q__';
export const CLOSE_MARKER    = '__WCSIM_CLOSE_2k7Q__';
export const APP_MARKER      = '__WCSIM_APP_2k7Q__';
export const FS_MARKER       = '__WCSIM_FS_2k7Q__';
export const CLI_MARKER      = '__WCSIM_CLI_2k7Q__';
export const AI_MARKER       = '__WCSIM_AI_2k7Q__';
export const BUNDLED_MARKER  = '__WCSIM_BUNDLED_2k7Q__';

/**
 * Strict-match helper — true iff the marker appears in stdout AND exit
 * code is 0. We require both because the runtime emits diagnostic echos
 * of the source code on failure, which can include the marker literal
 * even though the script never reached its emission point.
 */
export function passed(stdout: string, marker: string, exitCode: number): boolean {
  if (exitCode !== 0) return false;
  return stdout.includes(marker);
}

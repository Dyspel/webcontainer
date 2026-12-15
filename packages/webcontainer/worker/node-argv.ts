/**
 * Split a `node …` command line the way node does.
 *
 *   node [node options] -e CODE [args…]      process.argv = [node, …args]
 *   node [node options] script.js [args…]    process.argv = [node, /abs/script.js, …args]
 *
 * Everything node consumed itself — its options, and `-e`/`-p` together with
 * the code — is `process.execArgv` and is NOT in `process.argv`. Node options
 * stop at the first non-option argument or at `--`; anything after that
 * belongs to the program, including a later `-e`.
 *
 * Options that would change what runs and are not implemented here (`-r`,
 * `--import`, `--loader`, `--env-file`, …) are reported as bad options.
 *
 * Both halves used to be wrong: `-e` was searched for anywhere on the line,
 * so `node tool.js -e production` evaluated the string "production" and never
 * ran tool.js; and the whole line was handed to the guest, so under
 * `node -e CODE` a CLI that reads `process.argv[2]` saw "CODE" as its command.
 */
export type NodeInvocation =
  | { kind: 'repl'; execArgv: string[]; rest: string[] }
  | { kind: 'eval' | 'print'; code: string; execArgv: string[]; rest: string[] }
  | { kind: 'script'; script: string; execArgv: string[]; rest: string[] }
  | { kind: 'bad-option'; option: string; execArgv: string[]; rest: string[] }
  | { kind: 'version'; execArgv: string[]; rest: string[] };

/** Node options whose value is the NEXT argument (when not written `--opt=value`). */
const TAKES_VALUE = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions',
  '--env-file', '--env-file-if-exists', '--input-type', '--title', '--watch-path', '--test-name-pattern',
  '--test-reporter', '--test-reporter-destination', '--inspect-port', '--debug-port', '--max-http-header-size',
  '--stack-trace-limit', '--icu-data-dir', '--openssl-config', '--redirect-warnings', '--trace-event-categories',
  '--unhandled-rejections', '--dns-result-order', '--experimental-default-type', '--diagnostic-dir', '--cpu-prof-dir',
  '--heap-prof-dir', '--report-dir', '--report-filename', '--report-signal', '--secure-heap', '--secure-heap-min',
  '--disable-warning', '--tls-cipher-list', '--tls-keylog', '--use-largepages', '--localstorage-file',
]);

/**
 * Node options that change WHAT RUNS and that this runtime does not implement.
 * They are refused. Accepting and ignoring them would be worse than failing:
 * `node -r dotenv/config app.js` without the preload starts, looks healthy and
 * reads no configuration. Every other node option (heap sizes, warnings,
 * source maps, inspector, experimental switches) is accepted and recorded in
 * execArgv without effect.
 */
const NOT_IMPLEMENTED = new Set([
  '-r', '--require', '--import', '--loader', '--experimental-loader',
  '--env-file', '--env-file-if-exists', '-C', '--conditions',
  '--watch', '--watch-path', '--test',
]);

export function parseNodeArgs(args: readonly string[]): NodeInvocation {
  const execArgv: string[] = [];
  let evaluated: { kind: 'eval' | 'print'; code: string } | null = null;
  let i = 0;
  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { i++; break; }                     // explicit end of node options
    if (a === '-' || !a.startsWith('-')) break;         // the program (or `-` = stdin) starts here
    if (a === '-v' || a === '--version') return { kind: 'version', execArgv: [a], rest: [] };
    if (a === '-e' || a === '--eval' || a === '-p' || a === '--print' || a === '-pe') {
      if (i + 1 >= args.length) return { kind: 'bad-option', option: `${a} requires an argument`, execArgv, rest: [] };
      evaluated = { kind: a === '-e' || a === '--eval' ? 'eval' : 'print', code: args[i + 1] };
      execArgv.push(a, args[++i]);
      continue;
    }
    if (/^--(eval|print)=/.test(a)) {
      evaluated = { kind: a.startsWith('--eval=') ? 'eval' : 'print', code: a.slice(a.indexOf('=') + 1) };
      execArgv.push(a);
      continue;
    }
    const name = a.startsWith('--') && a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    if (NOT_IMPLEMENTED.has(name)) {
      return { kind: 'bad-option', option: `${name} (a real node option; its effect is not implemented in this runtime)`, execArgv, rest: [] };
    }
    execArgv.push(a);
    if (TAKES_VALUE.has(a) && i + 1 < args.length) execArgv.push(args[++i]);
  }
  const rest = args.slice(i);
  if (evaluated) return { ...evaluated, execArgv, rest };
  if (rest.length === 0) {
    // Options and nothing to run. Bare `node` is the REPL; `node --some-flag`
    // alone would be one too, but nothing here drives a REPL with flags, and
    // the caller reported such a line as a bad option before — keep that.
    return execArgv.length ? { kind: 'bad-option', option: execArgv[0], execArgv, rest } : { kind: 'repl', execArgv, rest };
  }
  return { kind: 'script', script: rest[0], execArgv, rest: rest.slice(1) };
}

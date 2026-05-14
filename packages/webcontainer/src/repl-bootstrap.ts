/**
 * Bootstrap source for `node` (no args) REPL inside the WebContainer.
 *
 * Extracted from worker-manager.ts so the JS-string-as-template doesn't
 * obscure the dispatch logic and so it can be lint/format-checked
 * separately. The whole REPL runs as a single guest-side script
 * fed to executeCode(); we hand back a UTF-8 string the caller eval's.
 */

const REPL_SOURCE = `
const vm = require('vm');
const repl_ctx = vm.createContext(Object.assign(Object.create(globalThis), {
  require, console, process, Buffer,
  __filename: '<repl>', __dirname: process.cwd(),
}));
process.stdout.write('Welcome to Node.js (WebContainer)\\nType ".exit" to exit.\\n> ');
process.stdin.setEncoding && process.stdin.setEncoding('utf8');
process.stdin.resume && process.stdin.resume();
let repl_line = '';
let repl_exiting = false;
process.stdin.on('data', function(chunk) {
  if (repl_exiting) return;
  repl_line += chunk;
  let nl;
  while ((nl = repl_line.indexOf('\\n')) !== -1) {
    const line = repl_line.slice(0, nl).trim();
    repl_line = repl_line.slice(nl + 1);
    if (line === '.exit') {
      repl_exiting = true;
      // Defer the exit so the in-flight 'data' callback returns first.
      // Catch the ProcessExitError inside the microtask so it doesn't
      // bubble as uncaught — the runtime already records the exit code
      // via its onExit hook.
      queueMicrotask(() => {
        try { process.exit(0); } catch (e) {
          if ((e && e.name) !== 'ProcessExitError') throw e;
        }
      });
      return;
    }
    if (line === '') { process.stdout.write('> '); continue; }
    try {
      const result = vm.runInContext(line, repl_ctx);
      if (result !== undefined) {
        try { process.stdout.write(require('util').inspect(result, { colors: true }) + '\\n'); }
        catch { process.stdout.write(String(result) + '\\n'); }
      }
    } catch (e) {
      process.stderr.write((e.stack || e.message || e) + '\\n');
    }
    process.stdout.write('> ');
  }
});
`;

export function getReplBootstrapSource(): string {
  return REPL_SOURCE;
}

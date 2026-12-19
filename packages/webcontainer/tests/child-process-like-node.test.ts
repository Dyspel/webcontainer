/** child_process against real Node: stdio streams, exit and signal reporting, exec errors. */
import { describe, it, expect, beforeAll } from 'vitest';
import { loadKernel, runInBoth } from './same-as-node.js';

const PROGRAM = String.raw`
const cp = require('child_process');
const { Writable, Readable } = require('stream');
const out = {};
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
const until = (p, ms = 8000) => Promise.race([p, tick(ms).then(() => 'NEVER')]);
const once = (e, n) => new Promise((r) => e.once(n, (...a) => r(a)));
const node = (code) => ['-e', code];
const collect = (s) => { let t = ''; s.setEncoding('utf8'); s.on('data', (d) => t += d); return () => t; };
const cases = {
  stdio: async () => { const c = cp.spawn('node', node('process.stdin.pipe(process.stdout)')); const r = [c.stdin instanceof Writable, c.stdout instanceof Readable, c.stderr instanceof Readable, typeof c.pid, c.stdio.length]; const t = collect(c.stdout); c.stdin.write('6869', 'hex'); const ended = new Promise((d) => c.stdin.end('!', () => d('endcb'))); const close = await until(once(c, 'close')); return [r, t(), close, c.exitCode, c.signalCode, await until(ended)]; },
  stderr: async () => { const c = cp.spawn('node', node('console.log("o"); console.error("e")')); const o = collect(c.stdout), e = collect(c.stderr); await until(once(c, 'close')); return [o(), e()]; },
  events: async () => { const c = cp.spawn('node', node('')); const seen = []; for (const n of ['spawn', 'exit', 'close', 'error']) c.on(n, (...a) => seen.push([n, ...a])); await until(once(c, 'close')); return seen; },
  noCarriageReturn: async () => until(new Promise((r) => cp.exec('node -e "console.log(1); console.log(2)"', (e, so, se) => r([e, so, se])))),
  execError: async () => until(new Promise((r) => cp.exec('node -e "console.error(\'bad\'); process.exit(3)"', (e, so, se) => r([e.code, e.killed, e.signal, e.message, e.cmd, so, se])))),
  execFile: async () => until(new Promise((r) => cp.execFile('node', ['-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'a b', '$HOME'], (e, so) => r([e, so])))),
  execFileError: async () => until(new Promise((r) => cp.execFile('node', ['-e', 'process.exit(2)'], (e) => r([e.code, e.message, e.cmd])))),
  buffer: async () => until(new Promise((r) => cp.execFile('node', ['-e', 'process.stdout.write("x")'], { encoding: 'buffer' }, (e, so, se) => r([Buffer.isBuffer(so), Buffer.isBuffer(se), String(so)])))),
  enoent: async () => { const c = cp.spawn('no-such-command-x', ['a']); const seen = []; for (const n of ['spawn', 'exit', 'close']) c.on(n, (...a) => seen.push([n, ...a])); const [e] = await until(once(c, 'error')); await tick(20); return [e.code, e.errno, e.syscall, e.path, e.spawnargs, e.message, c.pid, seen]; },
  enoentExec: async () => until(new Promise((r) => cp.execFile('no-such-command-x', (e, so, se) => r([e.code, e.syscall, so, se])))),
  kill: async () => { const c = cp.spawn('node', node('setInterval(() => {}, 1000)')); const exited = once(c, 'exit'), closed = once(c, 'close'); await tick(300); const k = c.kill(); const ex = await until(exited); await until(closed); return [k, ex, c.killed, c.exitCode, c.signalCode, c.kill()]; },
  killHandled: async () => { const c = cp.spawn('node', node('process.on("SIGTERM", () => { console.log("trapped"); process.exit(0); }); setInterval(() => {}, 1000)')); const t = collect(c.stdout); const exited = once(c, 'exit'), closed = once(c, 'close'); await tick(300); c.kill('SIGTERM'); const ex = await until(exited); await until(closed); return [ex, t(), c.killed]; },
  sigkill: async () => { const c = cp.spawn('node', node('setInterval(() => {}, 1000)')); await tick(300); c.kill('SIGKILL'); return [await until(once(c, 'exit')), c.killed]; },
  badSignal: () => { const c = cp.spawn('node', node('')); try { c.kill('SIGNOPE'); return 'no error'; } catch (e) { return e.code; } },
  timeout: async () => until(new Promise((r) => cp.exec('node -e "setInterval(() => {}, 1000)"', { timeout: 400 }, (e) => r([e.killed, e.signal, e.code])))),
  maxBuffer: async () => until(new Promise((r) => cp.exec('node -e "process.stdout.write(\'x\'.repeat(5000))"', { maxBuffer: 100 }, (e, so) => r([e.code, e.message, so.length])))),
  execSyncFail: () => { try { cp.execSync('exit 4', { stdio: 'pipe' }); } catch (e) { return [e.status, e.message]; } },
  shellStderr: async () => until(new Promise((r) => cp.exec('echo o; echo e >&2; echo x 2>/dev/null; nope-cmd-x 2>/dev/null; echo y >/dev/null 2>&1', (e, so, se) => r([e && e.code, so, se])))),
  execSyncStderr: () => { try { cp.execSync('echo e >&2; exit 4', { stdio: 'pipe' }); } catch (e) { return [e.message, String(e.stderr), e.status]; } },
  spawnSyncText: () => { const r = cp.spawnSync('echo', ['a  b'], { encoding: 'utf8' }); return [r.status, r.signal, r.stdout, r.stderr, r.output, r.error]; },
  spawnSyncEnoent: () => { const r = cp.spawnSync('no-such-command-x', ['q']); return [Object.keys(r).sort(), r.status, r.stdout, r.error.code, r.error.errno, r.error.syscall, r.error.path, r.error.spawnargs, r.error.message]; },
  env: async () => until(new Promise((r) => cp.exec('node -e "console.log(process.env.AA, process.cwd())"', { env: { ...process.env, AA: '1' }, cwd: '/' }, (e, so) => r(so)))),
};
(async () => {
  for (const [name, fn] of Object.entries(cases)) { try { out[name] = await until(Promise.resolve(fn())); } catch (e) { out[name] = 'THROW ' + (e.code || e.message); } }
  console.log('@@' + JSON.stringify(out)); process.exit(0);
})();
`;

beforeAll(async () => { await loadKernel(); }, 30_000);

describe('child_process, checked against real Node', () => {
  it('gives the same result in every case', async () => {
    const { real, ours } = await runInBoth(PROGRAM);
    expect(JSON.stringify(real)).not.toMatch(/NEVER|THROW/);
    expect(ours).toEqual(real);
  }, 120_000);
});

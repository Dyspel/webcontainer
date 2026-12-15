/**
 * Start the demo's Vite dev server for a browser test, and stop it.
 *
 * The tests used to start `vite --port 0` and parse the port out of its
 * startup banner. On GitHub's runners the banner never matched within the
 * timeout, so every framework job failed before reaching the browser. Here
 * the port is chosen up front, Vite is bound to 127.0.0.1 with --strictPort,
 * and readiness is an HTTP 200 for the test page. Vite's own output is put
 * in the error if it exits or does not answer.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer, type AddressInfo } from 'node:net';

export const VITE_HOST = '127.0.0.1';

export interface ViteCtx {
  proc: ChildProcess;
  port: number;
}

function freePort(): Promise<number> {
  return new Promise((res, rej) => {
    const srv = createServer();
    srv.once('error', rej);
    srv.listen(0, VITE_HOST, () => {
      const { port } = srv.address() as AddressInfo;
      srv.close(() => res(port));
    });
  });
}

export async function bootDemoVite(cwd: string, readyPath: string, timeoutMs = 60_000): Promise<ViteCtx> {
  const port = await freePort();
  // Its own process group: npx starts vite as a child, and killing npx alone
  // leaves vite running after the test.
  const proc = spawn('npx', ['vite', '--host', VITE_HOST, '--port', String(port), '--strictPort'], {
    cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  let output = '';
  let exited: number | null | undefined;
  proc.stdout!.on('data', (d: Buffer) => { output += d.toString(); });
  proc.stderr!.on('data', (d: Buffer) => { output += d.toString(); });
  proc.on('exit', (c) => { exited = c; });
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (exited !== undefined) throw new Error(`vite exited ${exited}:\n${output}`);
    try {
      if ((await fetch(`http://${VITE_HOST}:${port}/${readyPath.replace(/^\//, '')}`)).ok) break;
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) {
      stopDemoVite({ proc, port });
      throw new Error(`vite did not answer on ${VITE_HOST}:${port} within ${timeoutMs / 1000} s:\n${output}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  return { proc, port };
}

export function stopDemoVite(ctx: ViteCtx): void {
  try { process.kill(-ctx.proc.pid!, 'SIGTERM'); } catch { ctx.proc.kill('SIGTERM'); }
}

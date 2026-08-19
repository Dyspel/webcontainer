/**
 * P30a — a file-worker's env must survive until the child RELEASES, not just
 * until the synchronous eval returns.
 *
 * B15's lesson for parentPort, one variable over. The file hook restored
 * process.env in its finally — correct while module bodies ran synchronously
 * inside the eval window. Async-module propagation defers a restructured
 * body into a microtask, which runs AFTER the restore; SvelteKit's forked()
 * then reads `process.env.SVELTEKIT_FORK` as undefined, skips the child
 * branch, never posts 'ready', and the parent awaits forever. Measured: the
 * sveltekit build froze at `eval …/postbuild/analyse.js`, deterministically,
 * across two unchanged runs.
 */
import { describe, it, expect } from 'vitest';
import { createWorkerFileHook } from '../worker/worker-file-hook.js';

function makeEnv() {
  const proc = { env: { BASE: '1' } as Record<string, string> };
  (globalThis as Record<string, unknown>).process = proc;
  return proc;
}

describe('P30a — worker env window', () => {
  it('a DEFERRED body still sees the worker env (the kit forked() shape)', async () => {
    const proc = makeEnv();
    let deferredSaw: string | undefined = 'unset';
    let release: (() => void) | undefined;
    const wt: Record<string, unknown> = { parentPort: null, workerData: null, isMainThread: true, threadId: 0 };
    const hook = createWorkerFileHook({
      readSource: () => '/* worker */',
      workerThreadsBuiltin: wt,
      evalAsModule: () => {
        // The restructure defers the body; emulate it — the env read happens
        // on a microtask, after the hook's finally has run.
        void Promise.resolve().then(() => {
          deferredSaw = (proc.env as Record<string, string | undefined>).SVELTEKIT_FORK;
        });
        return {};
      },
      // Not what this test is about; the hook applies package patches to the
      // worker entry (P33b) and needs the dep present.
      applyPatches: (_p, s) => s,
    });
    const port = { on: (ev: string, fn: () => void) => { if (ev === 'close') release = fn; } };
    hook('/w.js', { port, workerData: null, threadId: 1, env: { BASE: '1', SVELTEKIT_FORK: 'true' } });
    await Promise.resolve(); // let the deferred body run
    expect(deferredSaw, 'the deferred body must see the worker env').toBe('true');
    // After the child releases, the main view is restored.
    release?.();
    expect(proc.env.SVELTEKIT_FORK).toBeUndefined();
  });
});

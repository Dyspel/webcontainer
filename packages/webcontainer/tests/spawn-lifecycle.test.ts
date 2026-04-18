import { describe, it, expect, vi } from 'vitest';
import { attachSpawnLifecycle } from '../src/webcontainer.js';

function fakeProcess() {
  let resolve!: (code: number) => void;
  const exit = new Promise<number>((r) => { resolve = r; });
  const kill = vi.fn();
  return { kill, exit, finish: (code = 0) => resolve(code) };
}

describe('attachSpawnLifecycle', () => {
  it('no-ops when neither timeout nor signal is set', () => {
    const p = fakeProcess();
    attachSpawnLifecycle(p);
    p.finish(0);
    expect(p.kill).not.toHaveBeenCalled();
  });

  it('kills process after timeout', async () => {
    vi.useFakeTimers();
    try {
      const p = fakeProcess();
      attachSpawnLifecycle(p, { timeout: 50 });
      vi.advanceTimersByTime(49);
      expect(p.kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(2);
      expect(p.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears timeout when process exits before deadline', async () => {
    vi.useFakeTimers();
    try {
      const p = fakeProcess();
      attachSpawnLifecycle(p, { timeout: 1000 });
      p.finish(0);
      await Promise.resolve(); // let the finally callback run
      vi.advanceTimersByTime(2000);
      expect(p.kill).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('kills process when signal is aborted', async () => {
    const ctrl = new AbortController();
    const p = fakeProcess();
    attachSpawnLifecycle(p, { signal: ctrl.signal });
    ctrl.abort();
    expect(p.kill).toHaveBeenCalledTimes(1);
  });

  it('kills process immediately if signal is already aborted', async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const p = fakeProcess();
    attachSpawnLifecycle(p, { signal: ctrl.signal });
    await new Promise((r) => queueMicrotask(() => r(null)));
    expect(p.kill).toHaveBeenCalledTimes(1);
  });

  it('removes abort listener when process exits', async () => {
    const ctrl = new AbortController();
    const removeSpy = vi.spyOn(ctrl.signal, 'removeEventListener');
    const p = fakeProcess();
    attachSpawnLifecycle(p, { signal: ctrl.signal });
    p.finish(0);
    await Promise.resolve();
    await Promise.resolve();
    expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function));
  });
});

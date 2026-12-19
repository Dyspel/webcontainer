/**
 * process.nextTick's queue. Node runs it when a callback from the event loop
 * returns, before the promise callbacks that callback queued; a microtask per
 * tick ran it after them. Guest code entered from the event loop (the main
 * module, timers, immediates) runs through `atBoundary`, which drains the
 * queue when the outermost one returns. Ticks queued anywhere else drain on a
 * microtask, as before.
 */

const queue: Array<() => void> = [];
let scheduled = false;
let draining = false;
let depth = 0;

const isExit = (e: unknown): boolean => (e as Error | undefined)?.name === 'ProcessExitError';

export function queueTick(fn: () => void): void {
  queue.push(fn);
  if (!scheduled) {
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      drainTicks();
    });
  }
}

/** Run every queued tick, and the ticks they queue, now. */
export function drainTicks(): void {
  if (draining) return;
  draining = true;
  try {
    while (queue.length) {
      const fn = queue.shift()!;
      // process.exit() unwinds by throwing; the runtime has recorded it.
      try { fn(); } catch (e) { if (!isExit(e)) throw e; }
    }
  } finally {
    draining = false;
    if (queue.length && !scheduled) {
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        drainTicks();
      });
    }
  }
}

/** Run guest code the event loop started; the outermost return drains the ticks. */
export function atBoundary<T>(fn: () => T): T {
  depth++;
  let ok = false;
  try {
    const result = fn();
    ok = true;
    return result;
  } finally {
    depth--;
    // A throw goes up as it is; its ticks run on the microtask.
    if (ok && depth === 0) drainTicks();
  }
}

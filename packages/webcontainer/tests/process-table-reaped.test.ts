/**
 * A container can run any number of node/npm processes over its life. The
 * kernel's process table kept every process after it ended and counted it
 * against the limit of 64 live processes, so the 65th `node` or `npm` a
 * container ever started got EAGAIN, and waiting for it never ended.
 */
import { describe, expect, test } from 'vitest';
import { runProcess } from './helpers/run-process.js';
import { WebContainer } from '../src/index.js';
import { bootNode } from '../src/node.js';

async function run120(c: Parameters<typeof runProcess>[0]) {
  for (let i = 0; i < 120; i++) {
    const r = await Promise.race([
      runProcess(c, 'node', ['-e', `console.log(${i})`]),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`process #${i + 1} did not exit`)), 20_000)),
    ]);
    expect(r.exitCode).toBe(0);
    expect(r.stdout.trim()).toBe(String(i));
  }
}

describe('processes that ended free their slot', () => {
  test('120 node processes in a row, boot()', async () => {
    const c = await WebContainer.boot();
    try { await run120(c); } finally { await c.teardown(); }
  }, 180_000);

  test('120 node processes in a row, bootNode()', async () => {
    const c = await bootNode();
    try { await run120(c as never); } finally { await (c as { teardown?: () => Promise<void> }).teardown?.(); }
  }, 180_000);
});

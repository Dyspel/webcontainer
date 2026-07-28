/**
 * Phase 12 — real worker_threads-backed child_process.fork() tests.
 *
 * Drives `spawnRealFork` directly with a Node-side RealWorkerSpawner.
 * Each test runs the child on a real OS thread and asserts the
 * IPC + lifecycle contracts hold.
 */
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import { cpus } from 'node:os';
import { spawnRealFork, RealForkChild } from '../worker/builtins/child_process-real.js';
import { createNodeRealWorkerSpawner } from '../worker/real-worker-node.js';

const COOP_FORCED =
  /^(0|false|off)$/i.test(String(process.env.WC_REAL_THREADS ?? '')) ||
  /^(0|false|off)$/i.test(String(process.env.WC_REAL_FORK ?? ''));
const HAS_PARALLEL_HOST = cpus().length >= 2;

let spawner: ReturnType<typeof createNodeRealWorkerSpawner>;
beforeAll(() => { spawner = createNodeRealWorkerSpawner(); }, 10_000);

// Track every child spawned so afterEach can force-terminate any
// worker that didn't self-exit cleanly.
const trackedChildren: RealForkChild[] = [];
function track(c: RealForkChild): RealForkChild { trackedChildren.push(c); return c; }
afterEach(async () => {
  const pending: RealForkChild[] = [];
  while (trackedChildren.length > 0) {
    const c = trackedChildren.pop();
    if (!c) continue;
    try { c.kill('SIGKILL'); } catch { /* already dead */ }
    pending.push(c);
  }
  // Await every child's underlying worker thread to exit so vitest's
  // worker process can drain. Without this, Node Worker.terminate() is
  // async + the test may end before the OS thread is gone, leaving
  // pending handles that prevent the vitest worker from ever exiting.
  await Promise.all(pending.map((c) => c.waitForExit(2000)));
});

function readAll(stream: { on: (e: string, fn: (...a: unknown[]) => void) => void; once?: (e: string, fn: () => void) => void }): Promise<string> {
  return new Promise((resolve) => {
    let buf = '';
    stream.on('data', (chunk: unknown) => {
      buf += typeof chunk === 'string' ? chunk : String(chunk);
    });
    stream.on('end', () => resolve(buf));
  });
}

// Capability gate: real workers require cpus()>=2 for parallelism
// assertions, and the spawner constructor returning null means the
// Node host can't provide one. WC_REAL_FORK=0 forces cooperative.
describe.skipIf(COOP_FORCED || !HAS_PARALLEL_HOST)(
  'Phase 12 — real fork: IPC + lifecycle',
  () => {
    it('1000 messages parent ↔ child, all received in order', async () => {
      expect(spawner, 'Node spawner available').not.toBeNull();
      const child = track(spawnRealFork(spawner!, {
        moduleSource: [
          "var seen = 0;",
          "process.on('message', function(m){",
          "  if (m.i !== seen) { process.send({ outOfOrder: true, at: seen, got: m.i }); process.exit(1); }",
          "  seen++;",
          "  if (seen === 1000) process.send({ done: true });",
          "});",
        ].join('\n'),
      }));
      const got: unknown[] = [];
      child.on('message', (m) => { got.push(m); });
      // Wait for spawn before sending — child needs to register the
      // 'message' listener first.
      await new Promise<void>((r) => { child.once('spawn', () => r()); });
      for (let i = 0; i < 1000; i++) child.send({ i });
      await new Promise<void>((r) => {
        const check = setInterval(() => {
          if (got.some((m) => (m as { done?: boolean })?.done)) {
            clearInterval(check);
            r();
          }
        }, 10);
      });
      expect(got.find((m) => (m as { done?: boolean })?.done)).toBeTruthy();
      expect(got.find((m) => (m as { outOfOrder?: boolean })?.outOfOrder)).toBeUndefined();
      child.kill('SIGKILL');
    }, 20_000);

    it('parent + child run CPU-bound work in parallel (real OS threads)', async () => {
      expect(spawner).not.toBeNull();
      // Child does ~200ms of CPU work; parent does the same.
      // If parallel, wall-clock < 1.33× single (the Phase-6 bar).
      const childSource = [
        "process.on('message', function(){",
        "  var t0 = Date.now();",
        "  var s = 0;",
        "  while (Date.now() - t0 < 200) { s += Math.sin(s); }",
        "  process.send({ done: true, s: s });",
        "});",
      ].join('\n');

      // Serial baseline: parent runs work, then child runs work.
      const c1 = track(spawnRealFork(spawner!, { moduleSource: childSource }));
      await new Promise<void>((r) => { c1.once('spawn', () => r()); });
      const serialStart = Date.now();
      // Parent CPU work
      const tp0 = Date.now();
      let s = 0; while (Date.now() - tp0 < 200) { s += Math.sin(s); }
      c1.send({ go: true });
      await new Promise<void>((r) => { c1.once('message', () => r()); });
      const serialMs = Date.now() - serialStart;
      c1.kill('SIGKILL');

      // Parallel: parent and child run simultaneously.
      const c2 = track(spawnRealFork(spawner!, { moduleSource: childSource }));
      await new Promise<void>((r) => { c2.once('spawn', () => r()); });
      const parallelStart = Date.now();
      const childPromise = new Promise<void>((r) => { c2.once('message', () => r()); });
      c2.send({ go: true });
      const tp1 = Date.now();
      let s2 = 0; while (Date.now() - tp1 < 200) { s2 += Math.sin(s2); }
      void s2;
      await childPromise;
      const parallelMs = Date.now() - parallelStart;
      c2.kill('SIGKILL');

      expect(
        parallelMs,
        `parallel ${parallelMs}ms must be <0.75×serial ${serialMs}ms (Phase-6 bar)`,
      ).toBeLessThan(serialMs * 0.75);
    }, 30_000);

    it('child stdout flows back via process.stdout.write', async () => {
      const child = track(spawnRealFork(spawner!, {
        moduleSource: "process.stdout.write('hello from child\\n'); process.exit(0);",
      }));
      const out = await readAll(child.stdout as unknown as { on: (e: string, fn: (...a: unknown[]) => void) => void });
      expect(out).toContain('hello from child');
    }, 15_000);

    it('console.log + console.error route to stdout/stderr', async () => {
      const child = track(spawnRealFork(spawner!, {
        moduleSource: [
          "console.log('via console.log');",
          "console.error('via console.error');",
          "process.exit(0);",
        ].join('\n'),
      }));
      const [out, err] = await Promise.all([
        readAll(child.stdout as unknown as { on: (e: string, fn: (...a: unknown[]) => void) => void }),
        readAll(child.stderr as unknown as { on: (e: string, fn: (...a: unknown[]) => void) => void }),
      ]);
      expect(out).toContain('via console.log');
      expect(err).toContain('via console.error');
    }, 15_000);

    it('child.kill("SIGTERM") fires process.on("SIGTERM") inside the child', async () => {
      const child = track(spawnRealFork(spawner!, {
        moduleSource: [
          "process.on('SIGTERM', function(){",
          "  process.send({ gotSIGTERM: true });",
          "  process.exit(143);",
          "});",
          // Keep the worker alive so SIGTERM can reach it.
          "var iv = setInterval(function(){}, 1000);",
        ].join('\n'),
      }));
      const messages: unknown[] = [];
      child.on('message', (m) => messages.push(m));
      await new Promise<void>((r) => { child.once('spawn', () => r()); });
      // Small delay to ensure the SIGTERM listener is registered.
      await new Promise((r) => setTimeout(r, 50));
      child.kill('SIGTERM');
      const code = await new Promise<number | null>((r) => { child.once('exit', (c) => r(c as number | null)); });
      expect(messages).toContainEqual({ gotSIGTERM: true });
      expect(code).toBe(143);
    }, 15_000);

    it('parent disconnect → child sees process.on("disconnect")', async () => {
      const child = track(spawnRealFork(spawner!, {
        moduleSource: [
          "process.on('disconnect', function(){",
          "  process.stdout.write('CHILD_DISCONNECTED\\n');",
          "  process.exit(0);",
          "});",
          "var iv = setInterval(function(){}, 1000);",
        ].join('\n'),
      }));
      await new Promise<void>((r) => { child.once('spawn', () => r()); });
      await new Promise((r) => setTimeout(r, 50));
      child.disconnect();
      const out = await readAll(child.stdout as unknown as { on: (e: string, fn: (...a: unknown[]) => void) => void });
      expect(out).toContain('CHILD_DISCONNECTED');
    }, 15_000);

    it('child throws unhandled error → parent sees stderr trace + non-zero exit', async () => {
      const child = track(spawnRealFork(spawner!, {
        moduleSource: "throw new Error('boom from child');",
      }));
      // Register the exit listener BEFORE awaiting the stream: 'exit'
      // emits synchronously when the exit envelope arrives, ahead of the
      // stream's async 'end' — real Node ChildProcess has the same
      // ordering ('close', not 'exit', is the after-streams event).
      const exitP = new Promise<number | null>((r) => { child.once('exit', (c) => r(c as number | null)); });
      const err = await readAll(child.stderr as unknown as { on: (e: string, fn: (...a: unknown[]) => void) => void });
      const code = await exitP;
      expect(err).toContain('boom from child');
      expect(code).not.toBe(0);
    }, 15_000);

    it('child has globals isolated from parent (cross-realm contract)', async () => {
      // Pollute parent globalThis with a marker the child must NOT see.
      (globalThis as { __wc_phase12_parent_marker?: string }).__wc_phase12_parent_marker = 'parent-only';
      try {
        const child = track(spawnRealFork(spawner!, {
          moduleSource: [
            "var m = globalThis.__wc_phase12_parent_marker;",
            "process.send({ sawMarker: m !== undefined, value: m });",
            "process.exit(0);",
          ].join('\n'),
        }));
        const reply = await new Promise<unknown>((r) => { child.once('message', (m) => r(m)); });
        expect(reply).toEqual({ sawMarker: false, value: undefined });
      } finally {
        delete (globalThis as { __wc_phase12_parent_marker?: string }).__wc_phase12_parent_marker;
      }
    }, 15_000);

    // P4b changed this contract. require()/fs USED to throw unconditionally in
    // a real-fork child; with a kernel accessor the sync bridge now serves
    // them (see tests/p4b-fork-kernel-bridge.test.ts for the positive proof).
    // What remains true — and is asserted here — is that a child spawned
    // WITHOUT an accessor still fails loudly rather than silently no-op'ing.
    it('require() without a kernel accessor still fails loudly', async () => {
      const child = track(spawnRealFork(spawner!, {
        // deliberately no `kernel` -> no sync bridge
        moduleSource: [
          "try { require('fs').readFileSync('/nope'); process.send({ unexpected: true }); }",
          "catch (e) { process.send({ msg: e.message }); }",
          "process.exit(0);",
        ].join('\n'),
      }));
      const reply = await new Promise<unknown>((r) => { child.once('message', (m) => r(m)); });
      const m = reply as { msg?: string; unexpected?: boolean };
      expect(m.unexpected).toBeFalsy();
      expect(m.msg).toMatch(/\[wc:phase12\]/);
      expect(m.msg, `expected a bridge-unavailable error, got: ${m.msg}`)
        .toMatch(/sync bridge/i);
    }, 15_000);

    it('require() + fs WORK when a kernel accessor is supplied', async () => {
      const files: Record<string, string> = { '/lib/x.js': 'module.exports = 7;' };
      const child = track(spawnRealFork(spawner!, {
        kernel: {
          fsReadFileUtf8: (p: string) => {
            if (!(p in files)) throw new Error('ENOENT: ' + p);
            return files[p];
          },
          fsWriteFileStr: (p: string, d: string) => { files[p] = d; },
          fsExists: (p: string) => p in files,
          fsMkdir: () => { /* flat */ },
          fsReaddir: () => '[]',
        },
        moduleSource: [
          "const v = require('/lib/x.js');",
          "require('fs').writeFileSync('/out.txt', 'v=' + v);",
          "process.send({ v });",
          "process.exit(0);",
        ].join('\n'),
      }));
      const reply = await new Promise<unknown>((r) => { child.once('message', (m) => r(m)); });
      expect((reply as { v?: number }).v).toBe(7);
      // The write landed in the PARENT's store, not a child-local copy.
      expect(files['/out.txt']).toBe('v=7');
    }, 15_000);

    it('cold fork latency < 1000ms (Worker init + bootstrap eval)', async () => {
      const t0 = Date.now();
      const child = track(spawnRealFork(spawner!, {
        moduleSource: "process.send({ ready: true }); process.exit(0);",
      }));
      await new Promise<void>((r) => { child.once('message', () => r()); });
      const dt = Date.now() - t0;
      expect(dt, `cold fork took ${dt}ms — bound is 1000ms`).toBeLessThan(1000);
    }, 15_000);
  },
);

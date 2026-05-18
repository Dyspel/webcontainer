/**
 * Runner — executes a list of RunSlots against the kernel with bounded
 * concurrency, captures pass/fail/skip outcomes, and streams progress
 * back to a callback for the terminal reporter.
 *
 * One Kernel + WorkerManager per slot, mirroring the mega-matrix pattern.
 * Each slot:
 *   1. Asks env.ts for a fresh kernel.
 *   2. Mounts the shape's installed node_modules (if FIXTURES_ROOT has it).
 *   3. Writes the scenario's synthesized files into the kernel VFS.
 *   4. Spawns the scenario command, captures stdout/stderr/exit + duration.
 *   5. Runs the scenario's assertion.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { Outcome, RunConfig, ScenarioPlan, SpawnOutput } from './types.ts';
import type { RunSlot } from './selectors.ts';
import { makeKernelEnv } from './env.ts';
import type { KernelWasm, WorkerManagerLike } from './env.ts';
import { findFixturesRoot } from './manifest.ts';

interface ProgressEvent {
  type: 'start' | 'finish';
  slot: RunSlot;
  outcome?: Outcome;
  cursor: { done: number; total: number };
}

type TreeNode =
  | { file: { contents: string; encoding?: string } }
  | { directory: Record<string, TreeNode> };

function buildHostTree(hostDir: string): Record<string, TreeNode> {
  const out: Record<string, TreeNode> = {};
  for (const name of readdirSync(hostDir)) {
    const hp = join(hostDir, name);
    let s; try { s = statSync(hp); } catch { continue; }
    if (s.isDirectory()) {
      out[name] = { directory: buildHostTree(hp) };
    } else if (s.isFile()) {
      const bytes = readFileSync(hp);
      let text: string | null = null;
      try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = null; }
      out[name] = text !== null
        ? { file: { contents: text } }
        : { file: { contents: bytes.toString('base64'), encoding: 'base64' } };
    }
  }
  return out;
}

function mountHostDir(kernel: KernelWasm, hostDir: string, vfsDir: string): void {
  try { kernel.fs_mkdir(vfsDir, true); } catch { /* dir may already exist */ }
  const tree = buildHostTree(hostDir);
  try { kernel.mount(JSON.stringify(tree), vfsDir); }
  catch {
    for (const [name, node] of Object.entries(tree)) {
      const vfsPath = `${vfsDir}/${name}`;
      if ('directory' in node) mountHostDir(kernel, join(hostDir, name), vfsPath);
      else if ('file' in node) {
        try {
          const hp = join(hostDir, name);
          const bytes = readFileSync(hp);
          kernel.fs_write_file(vfsPath, new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
        } catch { /* drop offender */ }
      }
    }
  }
}

function writePlanFiles(kernel: KernelWasm, cwd: string, plan: ScenarioPlan): void {
  for (const [relPath, contents] of Object.entries(plan.files)) {
    const abs = `${cwd}/${relPath}`;
    const dir = abs.split('/').slice(0, -1).join('/');
    try { kernel.fs_mkdir(dir, true); } catch { /* exists */ }
    kernel.fs_write_file_str(abs, contents);
  }
}

interface SpawnableProcess {
  output: ReadableStream<string>;
  exit: Promise<number>;
  kill?: () => void;
}

async function captureSpawn(
  manager: WorkerManagerLike,
  plan: ScenarioPlan,
  cwd: string,
): Promise<SpawnOutput> {
  const t0 = Date.now();
  const proc = manager.spawn(plan.spawn.command, plan.spawn.args, cwd, plan.spawn.env) as SpawnableProcess;

  // Pump output + race with timeout.
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  const chunks: Promise<void> = (async () => {
    const r = proc.output.getReader();
    try {
      while (true) {
        const { done, value } = await r.read();
        if (done) break;
        if (value) stdout += value;
      }
    } catch { /* closed */ }
    r.releaseLock();
  })();

  const timeoutMs = plan.timeoutMs ?? 30_000;
  const timer = new Promise<void>((res) => setTimeout(() => { timedOut = true; res(); }, timeoutMs));
  const exit = Promise.race([proc.exit, timer.then(() => -1)]);
  const exitCode = (await exit) ?? 0;

  // Best-effort cleanup if we timed out.
  if (timedOut && typeof proc.kill === 'function') {
    try { proc.kill(); } catch { /* ignore */ }
  }
  // Give the output pump a tiny grace window to drain.
  await Promise.race([chunks, new Promise((res) => setTimeout(res, 100))]);

  return {
    stdout,
    stderr,
    exitCode,
    durationMs: Date.now() - t0,
    timedOut,
  };
}

async function runSlot(slot: RunSlot, fixturesRoot: string | null, slotIdx: number): Promise<Outcome> {
  // Pre-skip if scenario.plan throws.
  let plan: ScenarioPlan;
  try { plan = slot.scenario.plan(slot.pkg, undefined); }
  catch (e: unknown) {
    return {
      persona: slot.persona.id, scenario: slot.scenario.id, pkg: slot.pkg,
      status: 'skip', reason: `plan() threw: ${(e as Error).message}`, durationMs: 0,
    };
  }

  // Pre-skip if fixture isn't installed and the package can't be required.
  // (We still allow the run — kernel may resolve via builtin polyfills.)
  const slug = slot.pkg.replace(/[/@]/g, '-');
  const fixtureNm = fixturesRoot ? `${fixturesRoot}/${slug}/node_modules` : null;
  const fixtureExists = !!(fixtureNm && existsSync(fixtureNm));

  let env: { kernel: KernelWasm; manager: WorkerManagerLike };
  try { env = await makeKernelEnv(`sim-${slotIdx}`); }
  catch (e: unknown) {
    return {
      persona: slot.persona.id, scenario: slot.scenario.id, pkg: slot.pkg,
      status: 'fail', reason: `kernel boot failed: ${(e as Error).message}`, durationMs: 0,
    };
  }
  const { kernel, manager } = env;

  const cwd = `${kernel.workdir}/${slug}`;
  try { kernel.fs_mkdir(cwd, true); } catch { /* exists */ }

  // Mount node_modules from the fixture if available.
  if (fixtureExists) {
    try { mountHostDir(kernel, fixtureNm!, `${cwd}/node_modules`); }
    catch { /* keep going — scenario may still pass via builtins */ }
  }

  // Write scenario files (these clobber package.json from the fixture mount).
  try { writePlanFiles(kernel, cwd, plan); }
  catch (e: unknown) {
    return {
      persona: slot.persona.id, scenario: slot.scenario.id, pkg: slot.pkg,
      status: 'fail', reason: `file write failed: ${(e as Error).message}`, durationMs: 0,
    };
  }

  let captured: SpawnOutput;
  try { captured = await captureSpawn(manager, plan, cwd); }
  catch (e: unknown) {
    return {
      persona: slot.persona.id, scenario: slot.scenario.id, pkg: slot.pkg,
      status: 'fail', reason: `spawn threw: ${(e as Error).message}`, durationMs: 0,
    };
  }

  if (captured.timedOut) {
    return {
      persona: slot.persona.id, scenario: slot.scenario.id, pkg: slot.pkg,
      status: 'fail', reason: `timed out after ${plan.timeoutMs ?? 30_000}ms`,
      durationMs: captured.durationMs,
      tail: (captured.stdout + captured.stderr).slice(-400),
    };
  }

  const assertResult = plan.assert(captured);
  if (assertResult === true) {
    return {
      persona: slot.persona.id, scenario: slot.scenario.id, pkg: slot.pkg,
      status: 'pass', durationMs: captured.durationMs,
      tail: (captured.stdout + captured.stderr).slice(-200),
    };
  }
  return {
    persona: slot.persona.id, scenario: slot.scenario.id, pkg: slot.pkg,
    status: 'fail',
    reason: typeof assertResult === 'string' ? assertResult : `assert returned false (exit=${captured.exitCode})`,
    durationMs: captured.durationMs,
    tail: (captured.stdout + captured.stderr).slice(-400),
  };
}

/**
 * Execute all slots with bounded concurrency. Yields a progress event for
 * each start + finish to keep the terminal reporter live.
 */
export async function runAll(
  slots: RunSlot[],
  config: RunConfig,
  onProgress: (e: ProgressEvent) => void,
): Promise<Outcome[]> {
  const fixturesRoot = config.fixturesRoot ?? findFixturesRoot();
  const outcomes: Outcome[] = [];
  const total = slots.length;
  let done = 0;
  let cursor = 0;

  async function worker(): Promise<void> {
    while (cursor < slots.length) {
      const myIdx = cursor++;
      const slot = slots[myIdx]!;
      onProgress({ type: 'start', slot, cursor: { done, total } });
      const outcome = await runSlot(slot, fixturesRoot, myIdx);
      outcomes.push(outcome);
      done++;
      onProgress({ type: 'finish', slot, outcome, cursor: { done, total } });
    }
  }

  const workers: Promise<void>[] = [];
  for (let i = 0; i < Math.max(1, config.concurrency); i++) workers.push(worker());
  await Promise.all(workers);
  return outcomes;
}

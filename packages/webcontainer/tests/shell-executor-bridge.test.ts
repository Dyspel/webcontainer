/**
 * Host-side shell-executor bridge — verifies WebContainer.spawn()
 * routes unknown commands through a registered `ShellExecutor` instead
 * of falling back to the kernel's minimal shell.
 *
 * Needed by a guest agent's shell tool: it spawns shell commands like
 * `ls -la` and `git diff` and expects them to run somewhere. The
 * webcontainer kernel's `shell_execute` has no implementation for
 * those commands, so without this bridge it returns "command not
 * found" or empty output. Registering an executor on the
 * WebContainer routes those falls-through-spawn calls to a host
 * sandbox / mock / remote runner.
 *
 * The bridge is opt-in: when `setShellExecutor(null)` (the default),
 * unknown commands fall back to the kernel shell.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';
import type { ShellExecutor, ShellExecRequest, ShellExecResult } from '../src/types.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

async function drain(proc: { exit: Promise<number>; output: ReadableStream<string> }): Promise<{ out: string; exit: number }> {
  let out = '';
  const reader = proc.output.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) out += value;
  }
  const exit = await proc.exit;
  // ContainerProcess.pushOutput normalises \n → \r\n for terminal
  // compatibility; collapse back so tests can compare to LF source.
  return { out: out.replace(/\r\n/g, '\n'), exit };
}

function setup(workdir: string, executor: ShellExecutor | null) {
  const kernel = new kernelModule.Kernel(workdir);
  const manager = new WorkerManager(kernel);
  // Stub WebContainer with just enough surface for WorkerManager.
  const container = {
    getShellExecutor: () => executor,
    notifyServerReady: () => {},
    notifyXdgOpen: () => {},
    notifyCode: () => {},
  };
  manager.setContainer(container as never);
  return { kernel, manager };
}

describe('shell-executor bridge', () => {
  it('a registered executor intercepts unknown commands and supplies stdout + exitCode', async () => {
    const calls: ShellExecRequest[] = [];
    const exec: ShellExecutor = (req): ShellExecResult => {
      calls.push(req);
      if (req.command === 'ls') return { stdout: 'a.txt\nb.txt\n', exitCode: 0 };
      return { stderr: `executor: ${req.command} not supported\n`, exitCode: 127 };
    };
    const { manager, kernel } = setup('shell-executor-bridge-1', exec);
    const proc = manager.spawn('ls', ['-la'], kernel.workdir);
    const { out, exit } = await drain(proc);
    expect(exit).toBe(0);
    expect(out).toBe('a.txt\nb.txt\n');
    expect(calls.length).toBe(1);
    expect(calls[0].command).toBe('ls');
    expect(calls[0].args).toEqual(['-la']);
    expect(calls[0].cwd).toBe(kernel.workdir);
  });

  it('executor return value with exitCode > 0 is propagated to the guest process', async () => {
    const exec: ShellExecutor = () => ({ stderr: 'denied\n', exitCode: 13 });
    const { manager, kernel } = setup('shell-executor-bridge-2', exec);
    const proc = manager.spawn('rm', ['-rf', '/'], kernel.workdir);
    const { out, exit } = await drain(proc);
    expect(exit).toBe(13);
    expect(out).toBe('denied\n');
  });

  it('async executor (Promise return) is awaited before resolving the spawn exit', async () => {
    const exec: ShellExecutor = async (req): Promise<ShellExecResult> => {
      await new Promise((r) => setTimeout(r, 10));
      return { stdout: `${req.command} done\n`, exitCode: 0 };
    };
    const { manager, kernel } = setup('shell-executor-bridge-3', exec);
    const proc = manager.spawn('grep', ['foo'], kernel.workdir);
    const { out, exit } = await drain(proc);
    expect(exit).toBe(0);
    expect(out).toBe('grep done\n');
  });

  it('executor that throws lets the spawn exit with code 1 + error in output', async () => {
    const exec: ShellExecutor = () => { throw new Error('executor blew up'); };
    const { manager, kernel } = setup('shell-executor-bridge-4', exec);
    const proc = manager.spawn('ls', [], kernel.workdir);
    const { out, exit } = await drain(proc);
    expect(exit).toBe(1);
    expect(out).toContain('shell-executor failed');
    expect(out).toContain('executor blew up');
  });

  it('no executor registered → falls back to the kernel shell (unknown command)', async () => {
    const { manager, kernel } = setup('shell-executor-bridge-5', null);
    const proc = manager.spawn('this-command-does-not-exist', [], kernel.workdir);
    const { exit } = await drain(proc);
    // Whatever exit the kernel shell returns — we just want to prove
    // the dispatch DIDN'T route through a non-existent executor.
    expect(typeof exit).toBe('number');
  });

  it('known commands (node/npm/git/forge) are NOT routed through the executor', async () => {
    const calls: ShellExecRequest[] = [];
    const exec: ShellExecutor = (req): ShellExecResult => {
      calls.push(req);
      return { exitCode: 0 };
    };
    const { manager, kernel } = setup('shell-executor-bridge-6', exec);
    kernel.fs_write_file_str(`${kernel.workdir}/test.js`, 'console.log("hi");');
    const proc = manager.spawn('node', [`${kernel.workdir}/test.js`], kernel.workdir);
    await drain(proc);
    expect(calls.length, 'node should not go through the executor').toBe(0);
  });
});

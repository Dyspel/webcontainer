/**
 * git CLI parity — exercises the in-runtime git handler against a real
 * kernel + VFS without spawning a process. Validates the offline command
 * set we ship as a builtin (init / add / commit / status / log /
 * rev-parse / branch) plus the ignore-list + author-resolution rules
 * mirrored from the monorepo's git-shim.mjs.
 *
 * Network commands (clone / push / pull / fetch) are NOT tested here —
 * they require a live git smart-HTTP endpoint. Coverage for those lives
 * in the host-bridge integration test.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGitHandler } from '../worker/builtins/git.js';
import { createKernelRpc } from '../worker/kernel-rpc-adapter.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

let kernelModule: { default: (m: WebAssembly.Module) => Promise<void>; Kernel: new (workdir: string) => KernelWasm };

beforeAll(async () => {
  const wasmBin = readFileSync(join(__dirname, '../wasm/webcontainer_kernel_bg.wasm'));
  const compiled = await WebAssembly.compile(wasmBin);
  kernelModule = await import(join(__dirname, '../wasm/webcontainer_kernel.js')) as typeof kernelModule;
  await kernelModule.default(compiled);
}, 30_000);

function fresh(workdir: string) {
  const kernel = new kernelModule.Kernel(workdir);
  const rpc = createKernelRpc(kernel);
  const handler = createGitHandler(rpc);
  const dir = `/home/${workdir}`;
  return { kernel, rpc, handler, dir };
}

describe('git CLI builtin', () => {
  it('git init creates a .git directory', async () => {
    const { handler, dir, rpc } = fresh('git-init');
    const r = await handler.execute(['init'], dir);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('Initialized empty Git repository');
    expect(rpc.fsExists(`${dir}/.git`)).toBe(true);
  });

  it('init → add . → commit yields a non-empty HEAD oid', async () => {
    const { handler, dir, rpc } = fresh('git-add-commit');
    expect((await handler.execute(['init'], dir)).exitCode).toBe(0);
    rpc.fsWriteFileStr(`${dir}/README.md`, '# hello\n');
    rpc.fsWriteFileStr(`${dir}/index.js`, 'console.log(1);\n');
    expect((await handler.execute(['add', '.'], dir)).exitCode).toBe(0);
    const commit = await handler.execute(['commit', '-m', 'initial'], dir);
    expect(commit.exitCode).toBe(0);
    expect(commit.stdout).toMatch(/^\[main [0-9a-f]{7}\] initial/);
    const rev = await handler.execute(['rev-parse', 'HEAD'], dir);
    expect(rev.exitCode).toBe(0);
    expect(rev.stdout.trim()).toMatch(/^[0-9a-f]{40}$/);
  });

  it('git add . skips ALWAYS_IGNORE paths (node_modules, .npm-global, .git-credentials)', async () => {
    const { handler, dir, rpc } = fresh('git-ignore');
    expect((await handler.execute(['init'], dir)).exitCode).toBe(0);
    rpc.fsWriteFileStr(`${dir}/keep.txt`, 'k');
    rpc.fsMkdir(`${dir}/node_modules`, true);
    rpc.fsWriteFileStr(`${dir}/node_modules/skip.txt`, 's');
    rpc.fsMkdir(`${dir}/.npm-global`, true);
    rpc.fsWriteFileStr(`${dir}/.npm-global/skip.txt`, 's');
    rpc.fsWriteFileStr(`${dir}/.git-credentials`, 'http://u:p@h/');
    rpc.fsMkdir(`${dir}/.foundry-cache`, true);
    rpc.fsWriteFileStr(`${dir}/.foundry-cache/skip.txt`, 's');
    expect((await handler.execute(['add', '.'], dir)).exitCode).toBe(0);
    const status = await handler.execute(['status'], dir);
    expect(status.stdout).toContain('keep.txt');
    expect(status.stdout).not.toContain('node_modules');
    expect(status.stdout).not.toContain('.npm-global');
    expect(status.stdout).not.toContain('.git-credentials');
    expect(status.stdout).not.toContain('.foundry-cache');
  });

  it('git commit honours GIT_AUTHOR_NAME / GIT_AUTHOR_EMAIL env over the fallback', async () => {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    const prevName = proc?.env?.GIT_AUTHOR_NAME;
    const prevEmail = proc?.env?.GIT_AUTHOR_EMAIL;
    if (proc?.env) {
      proc.env.GIT_AUTHOR_NAME = 'TestUser';
      proc.env.GIT_AUTHOR_EMAIL = 'test@example.com';
    }
    try {
      const { handler, dir, rpc } = fresh('git-author-env');
      expect((await handler.execute(['init'], dir)).exitCode).toBe(0);
      rpc.fsWriteFileStr(`${dir}/a.txt`, 'a');
      expect((await handler.execute(['add', '.'], dir)).exitCode).toBe(0);
      expect((await handler.execute(['commit', '-m', 'via-env'], dir)).exitCode).toBe(0);
      const log = await handler.execute(['log'], dir);
      expect(log.stdout).toContain('TestUser <test@example.com>');
    } finally {
      if (proc?.env) {
        if (prevName === undefined) delete proc.env.GIT_AUTHOR_NAME;
        else proc.env.GIT_AUTHOR_NAME = prevName;
        if (prevEmail === undefined) delete proc.env.GIT_AUTHOR_EMAIL;
        else proc.env.GIT_AUTHOR_EMAIL = prevEmail;
      }
    }
  });

  it('git config user.name takes precedence over env', async () => {
    const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
    const prevName = proc?.env?.GIT_AUTHOR_NAME;
    if (proc?.env) proc.env.GIT_AUTHOR_NAME = 'EnvName';
    try {
      const { handler, dir, rpc } = fresh('git-author-config');
      expect((await handler.execute(['init'], dir)).exitCode).toBe(0);
      expect((await handler.execute(['config', 'user.name', 'CfgName'], dir)).exitCode).toBe(0);
      expect((await handler.execute(['config', 'user.email', 'cfg@example.com'], dir)).exitCode).toBe(0);
      rpc.fsWriteFileStr(`${dir}/a.txt`, 'a');
      expect((await handler.execute(['add', '.'], dir)).exitCode).toBe(0);
      expect((await handler.execute(['commit', '-m', 'via-cfg'], dir)).exitCode).toBe(0);
      const log = await handler.execute(['log'], dir);
      expect(log.stdout).toContain('CfgName <cfg@example.com>');
      expect(log.stdout).not.toContain('EnvName');
    } finally {
      if (proc?.env) {
        if (prevName === undefined) delete proc.env.GIT_AUTHOR_NAME;
        else proc.env.GIT_AUTHOR_NAME = prevName;
      }
    }
  });

  it('git status of a clean repo with no commits is empty', async () => {
    const { handler, dir } = fresh('git-status-empty');
    expect((await handler.execute(['init'], dir)).exitCode).toBe(0);
    const r = await handler.execute(['status'], dir);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toBe('');
  });

  it('git branch shows * main after init', async () => {
    const { handler, dir, rpc } = fresh('git-branch');
    expect((await handler.execute(['init'], dir)).exitCode).toBe(0);
    rpc.fsWriteFileStr(`${dir}/a.txt`, 'a');
    expect((await handler.execute(['add', '.'], dir)).exitCode).toBe(0);
    expect((await handler.execute(['commit', '-m', 'x'], dir)).exitCode).toBe(0);
    const r = await handler.execute(['branch'], dir);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain('* main');
  });

  it('git log --oneline returns short shas + first-line subjects', async () => {
    const { handler, dir, rpc } = fresh('git-log-oneline');
    expect((await handler.execute(['init'], dir)).exitCode).toBe(0);
    rpc.fsWriteFileStr(`${dir}/a.txt`, 'a');
    expect((await handler.execute(['add', '.'], dir)).exitCode).toBe(0);
    expect((await handler.execute(['commit', '-m', 'first'], dir)).exitCode).toBe(0);
    rpc.fsWriteFileStr(`${dir}/a.txt`, 'aa');
    expect((await handler.execute(['add', '.'], dir)).exitCode).toBe(0);
    expect((await handler.execute(['commit', '-m', 'second'], dir)).exitCode).toBe(0);
    const r = await handler.execute(['log', '--oneline'], dir);
    expect(r.exitCode).toBe(0);
    const lines = r.stdout.trim().split('\n');
    expect(lines.length).toBe(2);
    expect(lines[0]).toMatch(/^[0-9a-f]{7} second$/);
    expect(lines[1]).toMatch(/^[0-9a-f]{7} first$/);
  });
});

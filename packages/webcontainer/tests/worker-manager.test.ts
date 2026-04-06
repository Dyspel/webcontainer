import { describe, it, expect } from 'vitest';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

/**
 * Mock kernel for WorkerManager tests.
 * shell_execute returns a tagged string so tests can verify routing.
 */
function createMockKernel(): KernelWasm {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/', '/home', '/home/project']);

  return {
    workdir: '/home/project',
    fs_read_file(path: string): Uint8Array {
      const data = files.get(path);
      if (!data) throw new Error(`ENOENT: no such file '${path}'`);
      return data;
    },
    fs_read_file_utf8(path: string): string {
      const data = files.get(path);
      if (!data) throw new Error(`ENOENT: no such file '${path}'`);
      return new TextDecoder().decode(data);
    },
    fs_write_file(path: string, data: Uint8Array): void {
      files.set(path, data);
    },
    fs_write_file_str(path: string, data: string): void {
      files.set(path, new TextEncoder().encode(data));
    },
    fs_readdir(path: string): string {
      if (!dirs.has(path)) throw new Error(`ENOENT: '${path}'`);
      const entries: string[] = [];
      const prefix = path === '/' ? '/' : path + '/';
      for (const f of files.keys()) {
        if (f.startsWith(prefix)) {
          const rest = f.slice(prefix.length);
          const name = rest.split('/')[0];
          if (name && !entries.includes(name)) entries.push(name);
        }
      }
      return JSON.stringify(entries);
    },
    fs_readdir_with_types(): string { return '[]'; },
    fs_mkdir(path: string): void { dirs.add(path); },
    fs_rm(path: string): void { files.delete(path); dirs.delete(path); },
    fs_rename(oldPath: string, newPath: string): void {
      const data = files.get(oldPath);
      if (data) { files.set(newPath, data); files.delete(oldPath); }
    },
    fs_exists(path: string): boolean {
      return files.has(path) || dirs.has(path);
    },
    mount() {},
    export() { return '{}'; },
    shell_execute(input: string): string {
      return JSON.stringify({ stdout: `shell:${input}\n`, exitCode: 0 });
    },
    npm_resolve() { return JSON.stringify({ packages: [], fetchList: [] }); },
    npm_install() { return JSON.stringify({ total: 0, installed: 0, message: 'stub' }); },
    net_listen() {},
    net_unlisten() { return true; },
    net_route_request() { return JSON.stringify({ requestId: 0, immediate: true, status: 502 }); },
    net_get_request() { return 'null'; },
    net_respond() {},
    net_list_ports() { return '[]'; },
    get_limits() { return '{}'; },
    set_limits() {},
    get_stats() { return '{}'; },
    node_resolve(specifier: string): string {
      return JSON.stringify({ type: 'notFound', path: '', error: `Cannot find '${specifier}'` });
    },
    process_spawn() { return 1; },
    process_kill() {},
    process_set_exit() {},
    port_register() { return true; },
    port_unregister() { return true; },
  } as KernelWasm;
}

/** Read all output chunks until the stream closes. */
async function readAllOutput(proc: { output: ReadableStream<string> }): Promise<string> {
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
  } catch { /* stream closed */ }
  reader.releaseLock();
  return chunks.join('');
}

describe('WorkerManager', () => {
  it('spawn returns a ContainerProcess', () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('echo', ['hello'], '/home/project');
    expect(proc).toBeDefined();
    expect(proc.exit).toBeInstanceOf(Promise);
  });

  it('assigns incrementing PIDs', () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);
    const p1 = manager.spawn('echo', ['a'], '/home/project');
    const p2 = manager.spawn('echo', ['b'], '/home/project');
    expect(p1.getPid()).toBe(1);
    expect(p2.getPid()).toBe(2);
  });

  it('execSync dispatches to shell_execute', async () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('ls', [], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).toContain('shell:ls');
    expect(await proc.exit).toBe(0);
  });

  it('builds command string with quoted special args', async () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('echo', ['hello world'], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).toContain("'hello world'");
  });

  it('getProcess returns the process before cleanup', () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('echo', [], '/home/project');
    expect(manager.getProcess(proc.getPid())).toBe(proc);
  });

  it('kill removes process from tracking', () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('echo', [], '/home/project');
    manager.kill(proc.getPid());
    expect(manager.getProcess(proc.getPid())).toBeUndefined();
  });

  it('terminateAll kills all tracked processes', () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);
    const p1 = manager.spawn('echo', ['a'], '/home/project');
    const p2 = manager.spawn('echo', ['b'], '/home/project');
    manager.terminateAll();
    expect(manager.getProcess(p1.getPid())).toBeUndefined();
    expect(manager.getProcess(p2.getPid())).toBeUndefined();
  });

  it('npm unsupported subcommand returns error', async () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['publish'], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).toContain('not yet implemented');
    expect(await proc.exit).toBe(1);
  });

  it('npx with missing binary returns error', async () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npx', ['nonexistent'], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).toContain('not found');
    expect(await proc.exit).toBe(1);
  });

  it('npm install without package.json returns error', async () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['install'], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).toContain('Could not read package.json');
    expect(await proc.exit).toBe(1);
  });

  it('npm run lists available scripts', async () => {
    const kernel = createMockKernel();
    kernel.fs_write_file_str(
      '/home/project/package.json',
      JSON.stringify({ name: 'test', scripts: { dev: 'vite', build: 'tsc' } })
    );
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['run'], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).toContain('dev');
    expect(output).toContain('build');
    expect(await proc.exit).toBe(0);
  });

  it('npm run <script> executes via shell_execute', async () => {
    const kernel = createMockKernel();
    kernel.fs_write_file_str(
      '/home/project/package.json',
      JSON.stringify({ name: 'test', version: '1.0.0', scripts: { hello: 'echo hi' } })
    );
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['run', 'hello'], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).toContain('shell:echo hi');
    expect(await proc.exit).toBe(0);
  });

  it('npm run missing script returns error', async () => {
    const kernel = createMockKernel();
    kernel.fs_write_file_str(
      '/home/project/package.json',
      JSON.stringify({ name: 'test', scripts: {} })
    );
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['run', 'nonexistent'], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).toContain('Missing script');
    expect(await proc.exit).toBe(1);
  });
});

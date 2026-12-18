import { describe, it, expect } from 'vitest';
import { WorkerManager, translatePmArgs } from '../src/worker-manager.js';
import {
  parseChainIdArg,
  parseForkUrlArg,
  parseForkBlockArg,
  parseAccountsArg,
  parseMnemonicArg,
  parseBlockTimeArg,
} from '../src/forge/args.js';
import {
  findContractArtifact,
  coerceCtorArg,
  flattenSources,
} from '../src/forge/project.js';
import { parseAnvilArgs } from '../src/anvil-runner.js';
import { FORGE_COMMANDS, parseSnapshot, parseValueArg } from '../src/forge/commands.js';
import type { ForgeCommandContext } from '../src/forge/context.js';
import { CAST_COMMANDS, runCast } from '../src/cast-runner.js';
import type { KernelWasm } from '../src/kernel-bridge.js';
import { getNetworkBridge } from '../worker/builtins/http.js';

describe('translatePmArgs', () => {
  it('bare yarn defaults to install', () => {
    expect(translatePmArgs('yarn', [])).toEqual({ asCommand: 'npm', args: ['install', '--no-package-lock'] });
  });

  it('bare pnpm shows help', () => {
    expect(translatePmArgs('pnpm', [])).toEqual({ asCommand: 'npm', args: ['help'] });
  });

  it('pnpm add → npm install <pkg>', () => {
    expect(translatePmArgs('pnpm', ['add', 'lodash', 'express'])).toEqual({
      asCommand: 'npm', args: ['install', 'lodash', 'express', '--no-package-lock'],
    });
  });

  it('yarn remove → npm uninstall', () => {
    expect(translatePmArgs('yarn', ['remove', 'lodash'])).toEqual({
      asCommand: 'npm', args: ['uninstall', 'lodash'],
    });
  });

  it('pnpm exec → npx', () => {
    expect(translatePmArgs('pnpm', ['exec', 'tsc', '--version'])).toEqual({
      asCommand: 'npx', args: ['tsc', '--version'],
    });
  });

  it('yarn dlx → npx', () => {
    expect(translatePmArgs('yarn', ['dlx', 'create-vite'])).toEqual({
      asCommand: 'npx', args: ['create-vite'],
    });
  });

  it('passes through known subcommands unchanged', () => {
    expect(translatePmArgs('pnpm', ['install'])).toEqual({ asCommand: 'npm', args: ['install', '--no-package-lock'] });
    expect(translatePmArgs('yarn', ['run', 'build'])).toEqual({ asCommand: 'npm', args: ['run', 'build'] });
    expect(translatePmArgs('pnpm', ['test'])).toEqual({ asCommand: 'npm', args: ['test'] });
  });

  it('implicit-run: pnpm build → npm run build', () => {
    expect(translatePmArgs('pnpm', ['build'])).toEqual({
      asCommand: 'npm', args: ['run', 'build'],
    });
  });

  it('implicit-run preserves trailing args', () => {
    expect(translatePmArgs('yarn', ['typecheck', '--watch'])).toEqual({
      asCommand: 'npm', args: ['run', 'typecheck', '--watch'],
    });
  });
});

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
      // Resolve Node.js built-in modules
      const builtins = [
        'path', 'path/posix', 'events', 'util', 'os', 'fs', 'fs/promises',
        'buffer', 'stream', 'stream/promises', 'url', 'querystring', 'assert',
        'http', 'https', 'net', 'crypto', 'timers', 'timers/promises',
        'child_process', 'worker_threads', 'console', 'module',
        'string_decoder', 'perf_hooks',
      ];
      if (builtins.includes(specifier)) {
        return JSON.stringify({ type: 'builtin', path: specifier });
      }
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
    expect(output).toContain('unknown command');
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

  it('npm install runs root postinstall script', async () => {
    const kernel = createMockKernel();
    kernel.fs_write_file_str(
      '/home/project/package.json',
      JSON.stringify({
        name: 'test',
        version: '1.0.0',
        scripts: { postinstall: 'echo hello-from-postinstall' },
      })
    );
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['install'], '/home/project');

    const output = await readAllOutput(proc);
    // The header should mention the lifecycle name, and the script's
    // output (piped through shell_execute's 'shell:<input>' tag) should appear.
    expect(output).toContain('postinstall');
    expect(output).toContain('shell:echo hello-from-postinstall');
    expect(await proc.exit).toBe(0);
  });

  it('npm install --ignore-scripts skips root postinstall', async () => {
    const kernel = createMockKernel();
    kernel.fs_write_file_str(
      '/home/project/package.json',
      JSON.stringify({
        name: 'test',
        version: '1.0.0',
        scripts: { postinstall: 'echo SHOULD-NOT-RUN' },
      })
    );
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['install', '--ignore-scripts'], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).toContain('--ignore-scripts');
    expect(output).not.toContain('SHOULD-NOT-RUN');
    expect(output).not.toContain('> test@1.0.0 postinstall');
    expect(await proc.exit).toBe(0);
  });

  it('npm install with no lifecycle scripts still succeeds', async () => {
    const kernel = createMockKernel();
    kernel.fs_write_file_str(
      '/home/project/package.json',
      JSON.stringify({ name: 'test', version: '1.0.0' })
    );
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['install'], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).not.toContain('postinstall');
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

  it('npm run with node -e dispatches to real node runtime (not shell)', async () => {
    const kernel = createMockKernel();
    kernel.fs_write_file_str(
      '/home/project/package.json',
      JSON.stringify({
        name: 'test',
        version: '1.0.0',
        scripts: { greet: 'node -e "process.stdout.write(\'hi-from-node\')"' },
      })
    );
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['run', 'greet'], '/home/project');

    const output = await readAllOutput(proc);
    // Real node runtime output — NOT the "shell:" prefix from the mock
    expect(output).toContain('hi-from-node');
    expect(output).not.toContain('shell:node');
    expect(await proc.exit).toBe(0);
  });

  it('npm run with shell pipe falls back to shell_execute', async () => {
    const kernel = createMockKernel();
    kernel.fs_write_file_str(
      '/home/project/package.json',
      JSON.stringify({
        name: 'test',
        scripts: { piped: 'echo hi | cat' },
      })
    );
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['run', 'piped'], '/home/project');

    const output = await readAllOutput(proc);
    // Pipe → still goes through the Rust shell executor (mock: prefixes "shell:")
    expect(output).toContain('shell:echo hi | cat');
    expect(await proc.exit).toBe(0);
  });

  it('npm run with bin shim dispatches via node runtime', async () => {
    const kernel = createMockKernel();
    kernel.fs_write_file_str(
      '/home/project/package.json',
      JSON.stringify({
        name: 'test',
        scripts: { dev: 'mybin --flag' },
      })
    );
    // Simulate an installed .bin shim
    kernel.fs_write_file_str(
      '/home/project/node_modules/.bin/mybin',
      '#!/usr/bin/env node\nprocess.stdout.write("shim-ran")\n'
    );
    // Stub nodeResolve so the runtime can load the shim as a file
    kernel.node_resolve = () => JSON.stringify({
      type: 'file',
      path: '/home/project/node_modules/.bin/mybin',
    });

    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['run', 'dev'], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).toContain('shim-ran');
    expect(output).not.toContain('shell:mybin');
    expect(await proc.exit).toBe(0);
  });

  it('npx with existing bin dispatches via node runtime', async () => {
    const kernel = createMockKernel();
    kernel.fs_write_file_str(
      '/home/project/node_modules/.bin/mytool',
      '#!/usr/bin/env node\nprocess.stdout.write("tool-output")\n'
    );
    kernel.node_resolve = () => JSON.stringify({
      type: 'file',
      path: '/home/project/node_modules/.bin/mytool',
    });

    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npx', ['mytool', 'arg1'], '/home/project');

    const output = await readAllOutput(proc);
    expect(output).toContain('tool-output');
    expect(output).not.toContain('shell:node');
    expect(await proc.exit).toBe(0);
  });

  it('end-to-end: node -e starts HTTP server and handles a request', async () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);
    const bridge = getNetworkBridge();
    // Clean slate on the bridge
    for (const p of bridge.ports()) bridge.unregister(p);

    const code = `
      const http = require('http');
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('hello from node ' + req.url);
      });
      server.listen(4100, () => {
        // Give the bridge a moment, then self-shutdown happens via test
      });
    `;

    const proc = manager.spawn('node', ['-e', code], '/home/project');

    // Poll until the server has registered with the bridge
    const start = Date.now();
    while (!bridge.has(4100) && Date.now() - start < 1000) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(bridge.has(4100)).toBe(true);

    const resp = await bridge.dispatch({
      id: 100,
      method: 'GET',
      url: 'http://localhost:4100/hello',
      headers: {},
      port: 4100,
    });
    expect(resp.status).toBe(200);
    expect(new TextDecoder().decode(resp.body)).toBe('hello from node /hello');

    // Kill the process to release the handle
    manager.kill(proc.getPid());
    // Ensure clean state for other tests
    bridge.unregister(4100);
  });

  it('end-to-end: node script spawns a child via child_process', async () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);

    const code = `
      const cp = require('child_process');
      const child = cp.spawn('echo', ['sub-ran']);
      child.stdout.on('data', (d) => process.stdout.write('got:' + d));
      child.on('exit', (code) => process.stdout.write(':exit-' + code));
    `;

    const proc = manager.spawn('node', ['-e', code], '/home/project');
    const output = await readAllOutput(proc);
    expect(output).toContain('got:shell:echo sub-ran');
    expect(output).toContain(':exit-0');
    expect(await proc.exit).toBe(0);
  });

  it('end-to-end: child_process.exec callback receives stdout', async () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);

    const code = `
      const cp = require('child_process');
      cp.exec('ls -la', (err, stdout) => {
        process.stdout.write('cb:' + stdout);
        process.stdout.write(':err-' + (err ? err.message : 'none'));
      });
    `;

    const proc = manager.spawn('node', ['-e', code], '/home/project');
    const output = await readAllOutput(proc);
    // exec dispatches through `sh -c '<cmd>'` which is unwrapped and
    // the inner command hits the mock shell_execute.
    expect(output).toContain('cb:shell:ls -la');
    expect(output).toContain(':err-none');
    expect(await proc.exit).toBe(0);
  });

  it('end-to-end: node script exits naturally when no async handles are active', async () => {
    const kernel = createMockKernel();
    const manager = new WorkerManager(kernel);

    const proc = manager.spawn(
      'node',
      ['-e', 'process.stdout.write("no-async"); ;'],
      '/home/project'
    );

    const output = await readAllOutput(proc);
    expect(output).toContain('no-async');
    expect(await proc.exit).toBe(0);
  });

  it('needsShellParsing: ignores metacharacters inside quotes', async () => {
    const kernel = createMockKernel();
    kernel.fs_write_file_str(
      '/home/project/package.json',
      JSON.stringify({
        name: 'test',
        version: '1.0.0',
        scripts: { say: 'node -e "process.stdout.write(\'a|b\')"' },
      })
    );
    const manager = new WorkerManager(kernel);
    const proc = manager.spawn('npm', ['run', 'say'], '/home/project');

    const output = await readAllOutput(proc);
    // `|` is inside quotes — should NOT trigger shell fallback
    expect(output).toContain('a|b');
    expect(output).not.toContain('shell:node');
    expect(await proc.exit).toBe(0);
  });
});

describe('parseChainIdArg', () => {
  it('defaults to 31337 when --chain-id is absent', () => {
    expect(parseChainIdArg([])).toBe(31337);
    expect(parseChainIdArg(['--port', '8545'])).toBe(31337);
  });

  it('parses --chain-id <n>', () => {
    expect(parseChainIdArg(['--chain-id', '1'])).toBe(1);
    expect(parseChainIdArg(['--chain-id', '137'])).toBe(137);
  });

  it('parses --chain-id=<n>', () => {
    expect(parseChainIdArg(['--chain-id=42'])).toBe(42);
  });

  it('accepts the --chain.id alias', () => {
    expect(parseChainIdArg(['--chain.id', '8453'])).toBe(8453);
    expect(parseChainIdArg(['--chain.id=10'])).toBe(10);
  });

  it('returns null on bad input', () => {
    expect(parseChainIdArg(['--chain-id', 'abc'])).toBeNull();
    expect(parseChainIdArg(['--chain-id', '0'])).toBeNull();
    expect(parseChainIdArg(['--chain-id', '-5'])).toBeNull();
  });
});

describe('parseForkUrlArg', () => {
  it('returns undefined when not provided', () => {
    expect(parseForkUrlArg([])).toBeUndefined();
    expect(parseForkUrlArg(['--chain-id', '1'])).toBeUndefined();
  });

  it('parses --fork-url <url>', () => {
    expect(parseForkUrlArg(['--fork-url', 'https://eth.llamarpc.com'])).toBe(
      'https://eth.llamarpc.com',
    );
  });

  it('parses --fork-url=<url>', () => {
    expect(parseForkUrlArg(['--fork-url=https://eth.llamarpc.com'])).toBe(
      'https://eth.llamarpc.com',
    );
  });

  it('accepts --rpc-url alias', () => {
    expect(parseForkUrlArg(['--rpc-url', 'https://x.com'])).toBe('https://x.com');
  });
});

describe('parseForkBlockArg', () => {
  it('returns undefined when not provided', () => {
    expect(parseForkBlockArg([])).toBeUndefined();
  });

  it('parses --fork-block-number <n>', () => {
    expect(parseForkBlockArg(['--fork-block-number', '12345'])).toBe(12345);
  });

  it('parses --fork-block-number=<n>', () => {
    expect(parseForkBlockArg(['--fork-block-number=99'])).toBe(99);
  });

  it('accepts zero', () => {
    expect(parseForkBlockArg(['--fork-block-number', '0'])).toBe(0);
  });

  it('returns null on bad input', () => {
    expect(parseForkBlockArg(['--fork-block-number', 'abc'])).toBeNull();
    expect(parseForkBlockArg(['--fork-block-number', '-1'])).toBeNull();
  });
});

describe('parseAccountsArg', () => {
  it('returns undefined when not provided', () => {
    expect(parseAccountsArg([])).toBeUndefined();
  });
  it('parses a positive integer', () => {
    expect(parseAccountsArg(['--accounts', '5'])).toBe(5);
    expect(parseAccountsArg(['--accounts=20'])).toBe(20);
  });
  it('rejects zero, negatives, non-integers', () => {
    expect(parseAccountsArg(['--accounts', '0'])).toBeNull();
    expect(parseAccountsArg(['--accounts', '-3'])).toBeNull();
    expect(parseAccountsArg(['--accounts', 'abc'])).toBeNull();
  });
});

describe('parseMnemonicArg', () => {
  it('returns undefined when absent', () => {
    expect(parseMnemonicArg([])).toBeUndefined();
  });
  it('parses --mnemonic "phrase"', () => {
    expect(parseMnemonicArg(['--mnemonic', 'test test test'])).toBe('test test test');
  });
  it('accepts the -m alias', () => {
    expect(parseMnemonicArg(['-m', 'abandon abandon'])).toBe('abandon abandon');
  });
});

describe('parseBlockTimeArg', () => {
  it('returns undefined when absent', () => {
    expect(parseBlockTimeArg([])).toBeUndefined();
  });
  it('parses a non-negative integer', () => {
    expect(parseBlockTimeArg(['--block-time', '12'])).toBe(12);
    expect(parseBlockTimeArg(['--block-time', '0'])).toBe(0);
    expect(parseBlockTimeArg(['-b', '5'])).toBe(5);
  });
  it('rejects negatives and non-integers', () => {
    expect(parseBlockTimeArg(['--block-time', '-1'])).toBeNull();
    expect(parseBlockTimeArg(['--block-time', 'x'])).toBeNull();
  });
});

describe('findContractArtifact', () => {
  const contracts = {
    'src/Counter.sol': { Counter: { marker: 'Counter.sol:Counter' } },
    'src/Token.sol': { ERC20: { marker: 'Token.sol:ERC20' }, Token: { marker: 'Token.sol:Token' } },
    'lib/openzeppelin/Ownable.sol': { Ownable: { marker: 'Ownable' } },
  };

  it('resolves Contract only when the name is unique', () => {
    expect(findContractArtifact(contracts, 'Counter')?.name).toBe('Counter');
    expect(findContractArtifact(contracts, 'Ownable')?.name).toBe('Ownable');
  });

  it('returns null for ambiguous bare names', () => {
    // If two files define a Counter we'd need path:Name; this fixture only has
    // one, so exercise ambiguity explicitly.
    const ambiguous = {
      'a.sol': { Foo: {} },
      'b.sol': { Foo: {} },
    };
    expect(findContractArtifact(ambiguous, 'Foo')).toBeNull();
  });

  it('resolves path:Contract exactly', () => {
    const a = findContractArtifact(contracts, 'src/Token.sol:ERC20');
    expect(a?.name).toBe('ERC20');
  });

  it('returns null on misses', () => {
    expect(findContractArtifact(contracts, 'Nope')).toBeNull();
    expect(findContractArtifact(contracts, 'src/Token.sol:Nope')).toBeNull();
  });
});

describe('coerceCtorArg', () => {
  it('parses uint/int as bigint', () => {
    expect(coerceCtorArg('42', 'uint256')).toBe(42n);
    expect(coerceCtorArg('-7', 'int256')).toBe(-7n);
  });

  it('parses bool', () => {
    expect(coerceCtorArg('true', 'bool')).toBe(true);
    expect(coerceCtorArg('false', 'bool')).toBe(false);
    expect(() => coerceCtorArg('1', 'bool')).toThrow();
  });

  it('validates address format', () => {
    const addr = '0x' + 'a'.repeat(40);
    expect(coerceCtorArg(addr, 'address')).toBe(addr);
    expect(() => coerceCtorArg('not-an-addr', 'address')).toThrow();
  });

  it('passes strings and bytes through', () => {
    expect(coerceCtorArg('hello', 'string')).toBe('hello');
    expect(coerceCtorArg('0xdeadbeef', 'bytes')).toBe('0xdeadbeef');
    expect(coerceCtorArg('0xdeadbeef', 'bytes32')).toBe('0xdeadbeef');
  });

  it('parses fixed/dynamic array literals', () => {
    expect(coerceCtorArg('[1,2,3]', 'uint256[]')).toEqual([1n, 2n, 3n]);
    expect(coerceCtorArg('[true,false]', 'bool[2]')).toEqual([true, false]);
    expect(coerceCtorArg('[]', 'uint256[]')).toEqual([]);
  });
});

describe('flattenSources', () => {
  it('emits dependencies before the entry', () => {
    const out = flattenSources(
      'src/A.sol',
      {
        'src/A.sol': '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.13;\nimport "./B.sol";\ncontract A {}\n',
        'src/B.sol': '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.13;\ncontract B {}\n',
      },
      [],
    );
    const posA = out.indexOf('contract A');
    const posB = out.indexOf('contract B');
    expect(posB).toBeGreaterThan(-1);
    expect(posA).toBeGreaterThan(posB);
  });

  it('deduplicates SPDX and pragma lines', () => {
    const out = flattenSources(
      'src/A.sol',
      {
        'src/A.sol': '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.13;\nimport "./B.sol";\ncontract A {}\n',
        'src/B.sol': '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.13;\ncontract B {}\n',
      },
      [],
    );
    const spdx = (out.match(/SPDX-License-Identifier/g) ?? []).length;
    const pragma = (out.match(/pragma solidity/g) ?? []).length;
    expect(spdx).toBe(1);
    expect(pragma).toBe(1);
  });

  it('strips multi-line imports without leaving orphan identifiers', () => {
    const out = flattenSources(
      'src/A.sol',
      {
        'src/A.sol': `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;
import {
  Foo,
  Bar
} from "./B.sol";
import "./C.sol";
contract A {}
`,
        'src/B.sol': '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.13;\ncontract B {}\n',
        'src/C.sol': '// SPDX-License-Identifier: MIT\npragma solidity ^0.8.13;\ncontract C {}\n',
      },
      [],
    );
    expect(out).not.toContain('import ');
    expect(out).not.toMatch(/^\s*Foo,\s*$/m);
    expect(out).not.toMatch(/^\s*Bar\s*$/m);
    expect(out).not.toContain('} from');
    expect(out).toContain('contract A');
    expect(out).toContain('contract B');
    expect(out).toContain('contract C');
  });

  it('resolves remappings while walking', () => {
    const out = flattenSources(
      'src/A.sol',
      {
        'src/A.sol': 'import "@oz/Owner.sol";\ncontract A {}\n',
        'lib/oz/contracts/Owner.sol': 'contract Owner {}\n',
      },
      ['@oz/=lib/oz/contracts/'],
    );
    expect(out).toContain('contract Owner');
    expect(out).toContain('contract A');
    expect(out).not.toContain('import ');
  });
});

describe('parseValueArg', () => {
  it('returns undefined for no value', () => {
    expect(parseValueArg(undefined)).toBeUndefined();
  });
  it('parses decimal wei by default', () => {
    expect(parseValueArg('1000')).toBe(1000n);
  });
  it('parses hex wei', () => {
    expect(parseValueArg('0xff')).toBe(255n);
  });
  it('parses suffixed units', () => {
    expect(parseValueArg('1ether')).toBe(10n ** 18n);
    expect(parseValueArg('2gwei')).toBe(2n * 10n ** 9n);
    expect(parseValueArg('100wei')).toBe(100n);
  });
  it('parses fractional ether', () => {
    expect(parseValueArg('0.5ether')).toBe(5n * 10n ** 17n);
    expect(parseValueArg('1.25ether')).toBe(125n * 10n ** 16n);
  });
});

describe('parseSnapshot', () => {
  it('parses well-formed .gas-snapshot lines', () => {
    const m = parseSnapshot(
      'CounterTest:testIncrement() (gas: 51614)\nCounterTest:testSetNumber() (gas: 51456)\n',
    );
    expect(m.get('CounterTest:testIncrement()')).toBe(51614);
    expect(m.get('CounterTest:testSetNumber()')).toBe(51456);
  });
  it('ignores blank and malformed lines', () => {
    const m = parseSnapshot('\njust some noise\nX:y() (gas: 100)\n');
    expect(m.size).toBe(1);
    expect(m.get('X:y()')).toBe(100);
  });
});

describe('parseAnvilArgs', () => {
  it('defaults to chain 31337 with no flags', () => {
    const r = parseAnvilArgs([]);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.opts.chainId).toBe(31337);
      expect(r.userChainId).toBe(false);
      expect(r.forkUrl).toBeUndefined();
    }
  });
  it('accepts fork options + chain-id override', () => {
    const r = parseAnvilArgs(['--fork-url', 'https://x', '--fork-block-number', '100', '--chain-id', '1']);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.forkUrl).toBe('https://x');
      expect(r.userChainId).toBe(true);
      expect(r.opts.fork).toEqual({ url: 'https://x', blockTag: 100 });
      expect(r.opts.chainId).toBe(1);
    }
  });
  it('errors on bad --accounts', () => {
    const r = parseAnvilArgs(['--accounts', 'abc']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('--accounts');
  });
  it('errors on negative --block-time', () => {
    const r = parseAnvilArgs(['--block-time', '-5']);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain('--block-time');
  });
});

describe('cast', () => {
  // Minimal fake forgeLite + anvilInstances to exercise routing without WASM.
  function makeCtx(args: string[], accounts: Array<{ chainId: number; instance: { accounts?: string[]; handleRequest?: (b: string) => Promise<string> } }> = []) {
    const out: string[] = [];
    let finalCode = -1;
    const instances = new Map<number, { chainId: number; accounts: string[]; handleRequest(body: string): Promise<string>; fork?: undefined }>();
    for (const a of accounts) {
      instances.set(a.chainId, {
        chainId: a.chainId,
        accounts: a.instance.accounts ?? [],
        async handleRequest(body: string): Promise<string> {
          if (a.instance.handleRequest) return a.instance.handleRequest(body);
          return JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x0' });
        },
      });
    }
    const forgeLite = {
      keccak256Hex(input: string): string {
        return '0x' + 'a'.repeat(64) + `:${input}`; // fake so test only checks it was called
      },
      computeSelector(name: string, types: string[]): string {
        return name.slice(0, 8).padEnd(8, '0') + '_' + types.length;
      },
      encodeAbiArgs(_params: { type: string }[], values: unknown[]): string {
        return values.map(v => String(v)).join('|');
      },
    } as unknown as Parameters<typeof runCast>[0]['forgeLite'];
    const ctx: Parameters<typeof runCast>[0] = {
      args,
      anvilInstances: instances as unknown as Parameters<typeof runCast>[0]['anvilInstances'],
      forgeLite,
      pushOutput: text => out.push(text),
      finish: code => { finalCode = code; },
    };
    return { ctx, out, code: () => finalCode };
  }

  it('lists subcommands when invoked with no args', async () => {
    const { ctx, out, code } = makeCtx([]);
    await runCast(ctx);
    expect(code()).toBe(1);
    expect(out.join('')).toMatch(/Usage: cast/);
    expect(out.join('')).toMatch(/\bcall\b.*\bcode\b/);
  });

  it('rejects unknown subcommands', async () => {
    const { ctx, out, code } = makeCtx(['bogus']);
    await runCast(ctx);
    expect(code()).toBe(1);
    expect(out.join('')).toMatch(/unknown subcommand "bogus"/);
  });

  it('cast to-hex / to-dec round-trips without an anvil', async () => {
    {
      const { ctx, out, code } = makeCtx(['to-hex', '255']);
      await runCast(ctx);
      expect(code()).toBe(0);
      expect(out.join('').trim()).toBe('0xff');
    }
    {
      const { ctx, out, code } = makeCtx(['to-dec', '0xff']);
      await runCast(ctx);
      expect(code()).toBe(0);
      expect(out.join('').trim()).toBe('255');
    }
  });

  it('cast sig computes a selector', async () => {
    const { ctx, out, code } = makeCtx(['sig', 'transfer(address,uint256)']);
    await runCast(ctx);
    expect(code()).toBe(0);
    // Our fake computeSelector returns a known-shaped string — enough to
    // prove the dispatch reached the handler.
    expect(out.join('')).toMatch(/^0x[a-z0-9_]+\n$/);
  });

  it('cast chain-id errors when no anvil is running', async () => {
    const { ctx, out, code } = makeCtx(['chain-id']);
    await runCast(ctx);
    expect(code()).toBe(1);
    expect(out.join('')).toMatch(/no anvil running/);
  });

  it('cast chain-id reports the single running anvil', async () => {
    const { ctx, out, code } = makeCtx(['chain-id'], [{
      chainId: 1337,
      instance: {
        handleRequest: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x539' }),
      },
    }]);
    await runCast(ctx);
    expect(code()).toBe(0);
    expect(out.join('').trim()).toBe('1337');
  });

  it('cast chain-id errors on multiple anvils without --chain-id', async () => {
    const { ctx, out, code } = makeCtx(['chain-id'], [
      { chainId: 1, instance: {} },
      { chainId: 137, instance: {} },
    ]);
    await runCast(ctx);
    expect(code()).toBe(1);
    expect(out.join('')).toMatch(/multiple anvils running/);
  });

  it('CAST_COMMANDS table covers the expected subset', () => {
    expect(Object.keys(CAST_COMMANDS).sort()).toEqual([
      'balance', 'block', 'block-number', 'call', 'chain-id', 'code', 'gas-price',
      'keccak', 'nonce', 'receipt', 'rpc', 'send', 'sig', 'storage', 'to-dec',
      'to-hex', 'tx',
    ]);
  });
});

describe('forge build artifacts', () => {
  // In-memory KernelWasm shim: only the fs methods forgeBuild touches.
  function makeKernel(initial: Record<string, string>): {
    kernel: KernelWasm;
    files: Map<string, string>;
    dirs: Set<string>;
  } {
    const files = new Map<string, string>(Object.entries(initial));
    const dirs = new Set<string>();
    // Seed parent directories so fs_readdir can walk them.
    for (const path of files.keys()) {
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join('/'));
    }
    const kernel = {
      fs_exists: (p: string) => files.has(p) || dirs.has(p),
      fs_read_file: (p: string) => new TextEncoder().encode(files.get(p) ?? ''),
      fs_readdir: (p: string) => {
        const prefix = p.endsWith('/') ? p : p + '/';
        const entries = new Set<string>();
        for (const f of files.keys()) {
          if (f.startsWith(prefix)) entries.add(f.slice(prefix.length).split('/')[0]);
        }
        for (const d of dirs) {
          if (d.startsWith(prefix)) entries.add(d.slice(prefix.length).split('/')[0]);
        }
        return JSON.stringify([...entries]);
      },
      fs_mkdir: (p: string) => { dirs.add(p); },
      fs_write_file_str: (p: string, data: string) => { files.set(p, data); },
    } as unknown as KernelWasm;
    return { kernel, files, dirs };
  }

  function makeCtx(kernel: KernelWasm, compileResult: unknown): { ctx: ForgeCommandContext; out: string[]; code: () => number } {
    const out: string[] = [];
    let exit = -1;
    const forgeLite = {
      compile: async () => compileResult,
    } as unknown as ForgeCommandContext['forgeLite'];
    const ctx: ForgeCommandContext = {
      args: [],
      cwd: '/work',
      kernel,
      forgeLite,
      anvilInstances: new Map(),
      pushOutput: (t: string) => out.push(t),
      finish: (c: number) => { exit = c; },
    };
    return { ctx, out, code: () => exit };
  }

  it('writes Foundry-shaped artifacts to out/<File.sol>/<Contract>.json', async () => {
    const { kernel, files } = makeKernel({
      '/work/src/Counter.sol': 'contract Counter { uint256 public number; }',
    });
    const compileResult = {
      contracts: {
        'src/Counter.sol': {
          Counter: {
            abi: [{ type: 'function', name: 'number', inputs: [], outputs: [{ name: '', type: 'uint256' }] }],
            evm: {
              bytecode: { object: '6080604052', linkReferences: {} },
              deployedBytecode: { object: '0x6080604011', linkReferences: {} },
              methodIdentifiers: { 'number()': '8381f58a' },
            },
          },
        },
      },
      errors: [],
    };
    const { ctx, out, code } = makeCtx(kernel, compileResult);
    await FORGE_COMMANDS.build(ctx);
    expect(code()).toBe(0);
    expect(out.join('')).toMatch(/Compiled 1 contract/);
    expect(out.join('')).toMatch(/Wrote 1 artifact/);
    const written = files.get('/work/out/Counter.sol/Counter.json');
    expect(written).toBeDefined();
    const parsed = JSON.parse(written!) as {
      abi: unknown[];
      bytecode: { object: string; linkReferences: unknown };
      deployedBytecode: { object: string };
      methodIdentifiers: Record<string, string>;
    };
    expect(parsed.bytecode.object).toBe('0x6080604052');
    expect(parsed.deployedBytecode.object).toBe('0x6080604011');
    expect(parsed.methodIdentifiers['number()']).toBe('8381f58a');
    expect(parsed.abi).toHaveLength(1);
  });

  it('writes one artifact per contract in a multi-contract file', async () => {
    const { kernel, files } = makeKernel({
      '/work/src/Multi.sol': 'contract A {} contract B {}',
    });
    const compileResult = {
      contracts: {
        'src/Multi.sol': {
          A: { abi: [], evm: { bytecode: { object: '00' }, deployedBytecode: { object: '00' } } },
          B: { abi: [], evm: { bytecode: { object: '01' }, deployedBytecode: { object: '01' } } },
        },
      },
    };
    const { ctx, code } = makeCtx(kernel, compileResult);
    await FORGE_COMMANDS.build(ctx);
    expect(code()).toBe(0);
    expect(files.has('/work/out/Multi.sol/A.json')).toBe(true);
    expect(files.has('/work/out/Multi.sol/B.json')).toBe(true);
  });

  it('exits 1 and writes nothing when compilation has errors', async () => {
    const { kernel, files } = makeKernel({
      '/work/src/Bad.sol': 'broken',
    });
    const before = files.size;
    const compileResult = {
      contracts: {},
      errors: [{ severity: 'error', message: 'ParserError', formattedMessage: 'ParserError: nope' }],
    };
    const { ctx, out, code } = makeCtx(kernel, compileResult);
    await FORGE_COMMANDS.build(ctx);
    expect(code()).toBe(1);
    expect(out.join('')).toMatch(/ParserError/);
    expect(files.size).toBe(before);
  });
});

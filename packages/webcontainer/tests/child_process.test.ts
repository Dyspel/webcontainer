import { describe, it, expect, beforeEach } from 'vitest';
import {
  createChildProcessModule,
  getProcessBridge,
  type BridgeContainerProcess,
} from '../worker/builtins/child_process.js';
import type { HandleTracker } from '../worker/node-runtime.js';

/** Minimal tracker that counts active handles. */
class MockTracker implements HandleTracker {
  handles = new Set<object>();
  addHandle(h: object) { this.handles.add(h); }
  removeHandle(h: object) { this.handles.delete(h); }
  getCwd() { return '/'; }
}

/**
 * Build a fake BridgeContainerProcess that emits a fixed output and
 * resolves its exit with a specific code.
 */
function fakeContainerProcess(output: string, exitCode: number, pid = 42): BridgeContainerProcess {
  let exitResolve: (n: number) => void = () => {};
  const exitPromise = new Promise<number>((r) => { exitResolve = r; });

  return {
    output: new ReadableStream<string>({
      start(controller) {
        if (output) controller.enqueue(output);
        controller.close();
        queueMicrotask(() => exitResolve(exitCode));
      },
    }),
    exit: exitPromise,
    kill() { exitResolve(137); },
    getPid() { return pid; },
  };
}

beforeEach(() => {
  // Reset the global bridge between tests
  const g = globalThis as { __webcontainerProcessBridge?: unknown };
  g.__webcontainerProcessBridge = undefined;
});

describe('child_process.spawn', () => {
  it('throws if no spawner is registered', () => {
    const tracker = new MockTracker();
    const cp = createChildProcessModule(tracker);
    expect(() => cp.spawn('ls')).toThrow('bridge not initialized');
  });

  it('spawns a child and pipes stdout', async () => {
    const tracker = new MockTracker();
    const bridge = getProcessBridge();
    bridge.setSpawner((_cmd, _args, _cwd) => fakeContainerProcess('hello world', 0), '/');

    const cp = createChildProcessModule(tracker);
    const child = cp.spawn('echo', ['hello', 'world']);

    const chunks: string[] = [];
    child.stdout.on('data', (chunk: unknown) => chunks.push(chunk as string));

    const exitCode = await new Promise<number>((resolve) => {
      child.on('exit', (code: unknown) => resolve(code as number));
    });

    expect(chunks.join('')).toBe('hello world');
    expect(exitCode).toBe(0);
  });

  it('emits close event after exit', async () => {
    const tracker = new MockTracker();
    getProcessBridge().setSpawner(() => fakeContainerProcess('out', 0), '/');

    const cp = createChildProcessModule(tracker);
    const child = cp.spawn('cmd');

    const closed = new Promise<number>((resolve) => {
      child.on('close', (code: unknown) => resolve(code as number));
    });
    expect(await closed).toBe(0);
  });

  it('holds an active handle while running, releases on exit', async () => {
    const tracker = new MockTracker();
    getProcessBridge().setSpawner(() => fakeContainerProcess('x', 0), '/');

    const cp = createChildProcessModule(tracker);
    const child = cp.spawn('cmd');

    expect(tracker.handles.size).toBe(1);
    await new Promise<void>((resolve) => {
      child.on('exit', () => resolve());
    });
    // Give the microtask a tick to run cleanup
    await new Promise((r) => setTimeout(r, 0));
    expect(tracker.handles.size).toBe(0);
  });

  it('propagates non-zero exit codes', async () => {
    const tracker = new MockTracker();
    getProcessBridge().setSpawner(() => fakeContainerProcess('err', 2), '/');

    const cp = createChildProcessModule(tracker);
    const child = cp.spawn('failing');

    const code = await new Promise<number>((resolve) => {
      child.on('exit', (c: unknown) => resolve(c as number));
    });
    expect(code).toBe(2);
  });

  it('kill() terminates the child', async () => {
    const tracker = new MockTracker();
    let killed = false;
    getProcessBridge().setSpawner(() => {
      let resolveExit: (n: number) => void = () => {};
      const exit = new Promise<number>((r) => { resolveExit = r; });
      return {
        output: new ReadableStream<string>({
          start(_c) {
            // Never closes on its own
          },
        }),
        exit,
        kill() { killed = true; resolveExit(137); },
        getPid() { return 99; },
      };
    }, '/');

    const cp = createChildProcessModule(tracker);
    const child = cp.spawn('sleep');
    expect(child.kill()).toBe(true);
    expect(killed).toBe(true);
    expect(child.killed).toBe(true);
  });

  it('exposes pid from the container process', () => {
    const tracker = new MockTracker();
    getProcessBridge().setSpawner(() => fakeContainerProcess('', 0, 777), '/');

    const cp = createChildProcessModule(tracker);
    const child = cp.spawn('cmd');
    expect(child.pid).toBe(777);
  });
});

describe('child_process.exec', () => {
  it('runs a command and delivers stdout via callback', async () => {
    const tracker = new MockTracker();
    let capturedCmd: string[] = [];
    getProcessBridge().setSpawner((cmd, args) => {
      capturedCmd = [cmd, ...args];
      return fakeContainerProcess('done', 0);
    }, '/');

    const cp = createChildProcessModule(tracker);

    const result = await new Promise<{ err: Error | null; stdout: string }>((resolve) => {
      cp.exec('ls -la', (err: Error | null, stdout: string) => {
        resolve({ err, stdout });
      });
    });

    expect(result.err).toBeNull();
    expect(result.stdout).toBe('done');
    // Should route through `sh -c '<cmd>'`
    expect(capturedCmd).toEqual(['sh', '-c', 'ls -la']);
  });

  it('callback receives error on non-zero exit', async () => {
    const tracker = new MockTracker();
    getProcessBridge().setSpawner(() => fakeContainerProcess('failure output', 1), '/');

    const cp = createChildProcessModule(tracker);
    const result = await new Promise<{ err: Error | null; stdout: string }>((resolve) => {
      cp.exec('false', (err: Error | null, stdout: string) => {
        resolve({ err, stdout });
      });
    });

    expect(result.err).toBeTruthy();
    expect(result.stdout).toBe('failure output');
  });

  it('supports options + callback signature', async () => {
    const tracker = new MockTracker();
    let capturedCwd = '';
    getProcessBridge().setSpawner((_c, _a, cwd) => {
      capturedCwd = cwd;
      return fakeContainerProcess('ok', 0);
    }, '/');

    const cp = createChildProcessModule(tracker);
    await new Promise<void>((resolve) => {
      cp.exec('pwd', { cwd: '/tmp/work' }, () => resolve());
    });

    expect(capturedCwd).toBe('/tmp/work');
  });
});

describe('child_process.spawn stdin', () => {
  it('writes to child.stdin reaches the child process', async () => {
    const tracker = new MockTracker();
    let capturedInput: string[] = [];
    getProcessBridge().setSpawner((_cmd, _args, _cwd) => {
      let inputResolve: (n: number) => void = () => {};
      const exit = new Promise<number>((r) => { inputResolve = r; });
      const input = new WritableStream<string>({
        write(chunk) { capturedInput.push(chunk); },
        close() { inputResolve(0); },
      });
      return {
        input,
        output: new ReadableStream<string>({
          start(controller) { controller.close(); },
        }),
        exit,
        kill() { inputResolve(137); },
        getPid() { return 55; },
      };
    }, '/');

    const cp = createChildProcessModule(tracker);
    const child = cp.spawn('node', ['script.js']);

    child.stdin.write('hello from parent\n');
    child.stdin.end();

    await new Promise<void>((resolve) => {
      child.on('exit', () => resolve());
    });

    expect(capturedInput.join('')).toContain('hello from parent');
  });
});

describe('child_process.execFile', () => {
  it('runs file directly (no shell)', async () => {
    const tracker = new MockTracker();
    let captured: string[] = [];
    getProcessBridge().setSpawner((cmd, args) => {
      captured = [cmd, ...args];
      return fakeContainerProcess('output', 0);
    }, '/');

    const cp = createChildProcessModule(tracker);
    await new Promise<void>((resolve) => {
      cp.execFile('node', ['--version'], (_err: Error | null, stdout: string) => {
        expect(stdout).toBe('output');
        resolve();
      });
    });
    expect(captured).toEqual(['node', '--version']);
  });
});

describe('child_process.execSync / spawnSync', () => {
  it('execSync throws when shell executor is not registered', () => {
    // Reset the bridge so no shell executor is available
    const g = globalThis as { __webcontainerProcessBridge?: unknown };
    g.__webcontainerProcessBridge = undefined;

    const tracker = new MockTracker();
    const cp = createChildProcessModule(tracker);
    expect(() => cp.execSync('ls')).toThrow('not initialized');
  });

  it('execSync works when shell executor IS registered', () => {
    const g = globalThis as { __webcontainerProcessBridge?: unknown };
    g.__webcontainerProcessBridge = undefined;

    const tracker = new MockTracker();
    getProcessBridge().setShellExecute((cmd) => ({
      stdout: `executed:${cmd}\n`,
      exitCode: 0,
    }));

    const cp = createChildProcessModule(tracker);
    const result = cp.execSync('echo hello', { encoding: 'utf8' });
    expect(result).toContain('executed:echo hello');
  });

  it('execSync throws on non-zero exit with the error output', () => {
    const g = globalThis as { __webcontainerProcessBridge?: unknown };
    g.__webcontainerProcessBridge = undefined;

    const tracker = new MockTracker();
    getProcessBridge().setShellExecute(() => ({
      stdout: 'error output',
      exitCode: 1,
    }));

    const cp = createChildProcessModule(tracker);
    expect(() => cp.execSync('bad-cmd')).toThrow('Command failed');
  });

  it('spawnSync returns { stdout, status }', () => {
    const g = globalThis as { __webcontainerProcessBridge?: unknown };
    g.__webcontainerProcessBridge = undefined;

    const tracker = new MockTracker();
    getProcessBridge().setShellExecute((cmd) => ({
      stdout: `ran:${cmd}`,
      exitCode: 0,
    }));

    const cp = createChildProcessModule(tracker);
    const result = cp.spawnSync('echo', ['test'], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('ran:echo test');
  });
});

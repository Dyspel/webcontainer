import { describe, it, expect } from 'vitest';
import { createShellSession } from '../src/shell-session.js';
import { ContainerProcess } from '../src/process.js';
import type { WebContainer } from '../src/webcontainer.js';
import type { WebContainerProcess } from '../src/types.js';

function stripAnsi(str: string): string {
  return str.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
}

/**
 * Mock WebContainer with minimal fs and spawn for shell session testing.
 */
function createMockContainer(files: string[] = []): WebContainer {
  return {
    workdir: '/home/project',
    fs: {
      readdir: async (path: string) => {
        if (path === '/home/project') return files;
        return [];
      },
    },
    spawn: async (cmd: string, args: string[]) => {
      const proc = new ContainerProcess(999);
      proc.pushOutput(`exec:${cmd} ${args.join(' ')}\n`);
      proc.resolveExit(0);
      return proc;
    },
  } as unknown as WebContainer;
}

/**
 * Create a test shell with output accumulator and input helper.
 * Uses a simple '$ ' prompt for easy assertion.
 */
function createTestShell(
  files: string[] = [],
  prompt: string | ((cwd: string) => string) = '$ '
) {
  const container = createMockContainer(files);
  const proc = createShellSession(container, { prompt });

  let output = '';
  const reader = proc.output.getReader();
  const readDone = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        output += value;
      }
    } catch { /* stream closed */ }
  })();

  const flush = () => new Promise<void>(r => setTimeout(r, 30));

  return {
    proc,
    getOutput: () => output,
    clearOutput() { const old = output; output = ''; return old; },
    async type(data: string) {
      const writer = proc.input.getWriter();
      await writer.write(data);
      writer.releaseLock();
      await flush();
    },
    flush,
    async cleanup() {
      proc.kill();
      await readDone.catch(() => {});
    },
  };
}

describe('ShellSession', () => {
  it('shows initial prompt', async () => {
    const shell = createTestShell();
    await shell.flush();
    expect(shell.getOutput()).toContain('$ ');
    await shell.cleanup();
  });

  it('empty enter shows new prompt', async () => {
    const shell = createTestShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('\r');
    expect(shell.getOutput()).toContain('$ ');
    await shell.cleanup();
  });

  it('Ctrl+C shows ^C and new prompt', async () => {
    const shell = createTestShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('\x03');
    expect(shell.getOutput()).toContain('^C');
    expect(shell.getOutput()).toContain('$ ');
    await shell.cleanup();
  });

  it('Ctrl+D on empty line exits with code 0', async () => {
    const shell = createTestShell();
    await shell.flush();

    await shell.type('\x04');
    const code = await shell.proc.exit;
    expect(code).toBe(0);
    await shell.cleanup();
  });

  it('exit command exits with code 0', async () => {
    const shell = createTestShell();
    await shell.flush();

    await shell.type('exit\r');
    const code = await shell.proc.exit;
    expect(code).toBe(0);
    await shell.cleanup();
  });

  it('cd changes working directory', async () => {
    const shell = createTestShell([], (cwd: string) => `${cwd}$ `);
    await shell.flush();
    shell.clearOutput();

    await shell.type('cd /tmp\r');
    expect(shell.getOutput()).toContain('/tmp$ ');
    await shell.cleanup();
  });

  it('backspace deletes last character', async () => {
    const shell = createTestShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('abc');
    shell.clearOutput();
    await shell.type('\x7f'); // Backspace
    const output = stripAnsi(shell.getOutput());
    expect(output).toContain('$ ab');
    await shell.cleanup();
  });

  it('Ctrl+U clears line before cursor', async () => {
    const shell = createTestShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('hello');
    shell.clearOutput();
    await shell.type('\x15'); // Ctrl+U
    const output = stripAnsi(shell.getOutput());
    expect(output).not.toContain('hello');
    await shell.cleanup();
  });

  it('Ctrl+L clears screen', async () => {
    const shell = createTestShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('\x0c');
    expect(shell.getOutput()).toContain('\x1b[2J');
    await shell.cleanup();
  });

  it('up arrow recalls previous command', async () => {
    const shell = createTestShell();
    await shell.flush();

    // Use cd (builtin, synchronous execution)
    await shell.type('cd /tmp\r');
    await shell.flush();
    shell.clearOutput();

    await shell.type('\x1b[A'); // Up arrow
    const output = stripAnsi(shell.getOutput());
    expect(output).toContain('cd /tmp');
    await shell.cleanup();
  });

  it('history navigates multiple entries', async () => {
    const shell = createTestShell();
    await shell.flush();

    await shell.type('cd /a\r');
    await shell.flush();
    await shell.type('cd /b\r');
    await shell.flush();
    shell.clearOutput();

    // Up → most recent ('cd /b')
    await shell.type('\x1b[A');
    expect(stripAnsi(shell.getOutput())).toContain('cd /b');
    shell.clearOutput();

    // Up again → previous ('cd /a')
    await shell.type('\x1b[A');
    expect(stripAnsi(shell.getOutput())).toContain('cd /a');
    await shell.cleanup();
  });

  it('down arrow restores line after history', async () => {
    const shell = createTestShell();
    await shell.flush();

    await shell.type('cd /tmp\r');
    await shell.flush();
    shell.clearOutput();

    // Up to recall, then down to restore
    await shell.type('\x1b[A'); // Up → 'cd /tmp'
    expect(stripAnsi(shell.getOutput())).toContain('cd /tmp');
    shell.clearOutput();

    await shell.type('\x1b[B'); // Down → back to empty
    const output = stripAnsi(shell.getOutput());
    expect(output).not.toContain('cd /tmp');
    await shell.cleanup();
  });

  it('tab completes command names', async () => {
    const shell = createTestShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('ec\t');
    const output = stripAnsi(shell.getOutput());
    expect(output).toContain('echo');
    await shell.cleanup();
  });

  it('tab completes file names (common prefix)', async () => {
    const shell = createTestShell(['file1.txt', 'file2.txt']);
    await shell.flush();
    shell.clearOutput();

    await shell.type('cat fi\t');
    const output = stripAnsi(shell.getOutput());
    // Common prefix of file1.txt and file2.txt is 'file'
    expect(output).toContain('cat file');
    await shell.cleanup();
  });

  // -- Command chaining (;, &&, ||) --

  /**
   * Spawn mock that fails when `cmd === 'fail'` so we can drive `&&`/`||`
   * short-circuit logic without a real subprocess.
   */
  function createChainContainer(): WebContainer {
    return {
      workdir: '/home/project',
      fs: { readdir: async () => [] },
      spawn: async (cmd: string, args: string[]) => {
        const proc = new ContainerProcess(999);
        proc.pushOutput(`exec:${cmd} ${args.join(' ')}\n`);
        proc.resolveExit(cmd === 'fail' ? 1 : 0);
        return proc;
      },
    } as unknown as WebContainer;
  }

  function createChainShell() {
    const proc = createShellSession(createChainContainer(), { prompt: '$ ' });
    let output = '';
    const reader = proc.output.getReader();
    const readDone = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          output += value;
        }
      } catch { /* closed */ }
    })();
    const flush = () => new Promise<void>(r => setTimeout(r, 50));
    return {
      getOutput: () => output,
      clearOutput() { output = ''; },
      async type(data: string) {
        const w = proc.input.getWriter();
        await w.write(data);
        w.releaseLock();
        await flush();
      },
      flush,
      async cleanup() {
        proc.kill();
        await readDone.catch(() => {});
      },
    };
  }

  it('; runs the right-hand command regardless of exit code', async () => {
    const shell = createChainShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('echo first ; echo second\r');
    await shell.flush();
    const out = shell.getOutput();
    expect(out).toContain('exec:echo first');
    expect(out).toContain('exec:echo second');
    await shell.cleanup();
  });

  it('&& runs right-hand only when left succeeds', async () => {
    const shell = createChainShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('echo ok && echo after\r');
    await shell.flush();
    expect(shell.getOutput()).toContain('exec:echo after');
    await shell.cleanup();
  });

  it('&& skips right-hand when left fails', async () => {
    const shell = createChainShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('fail && echo skipped\r');
    await shell.flush();
    const out = shell.getOutput();
    expect(out).toContain('exec:fail');
    expect(out).not.toContain('exec:echo skipped');
    await shell.cleanup();
  });

  it('|| runs right-hand only when left fails', async () => {
    const shell = createChainShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('fail || echo recovered\r');
    await shell.flush();
    const out = shell.getOutput();
    expect(out).toContain('exec:fail');
    expect(out).toContain('exec:echo recovered');
    await shell.cleanup();
  });

  it('|| skips right-hand when left succeeds', async () => {
    const shell = createChainShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('echo ok || echo skipped\r');
    await shell.flush();
    const out = shell.getOutput();
    expect(out).toContain('exec:echo ok');
    expect(out).not.toContain('exec:echo skipped');
    await shell.cleanup();
  });

  it('quoted separators stay literal', async () => {
    const shell = createChainShell();
    await shell.flush();
    shell.clearOutput();

    await shell.type('echo "a ; b && c"\r');
    await shell.flush();
    const out = shell.getOutput();
    // Single spawn with the whole quoted string as one arg — no "exec:echo b"
    // or "exec:echo c" from segment splitting.
    expect(out).toContain('exec:echo');
    expect(out).not.toContain('exec:b');
    expect(out).not.toContain('exec:c');
    await shell.cleanup();
  });

  it('chains three segments with mixed operators', async () => {
    const shell = createChainShell();
    await shell.flush();
    shell.clearOutput();

    // fail fails → && skips second, but ; still runs third
    await shell.type('fail && echo skipped ; echo always\r');
    await shell.flush();
    const out = shell.getOutput();
    expect(out).toContain('exec:fail');
    expect(out).not.toContain('exec:echo skipped');
    expect(out).toContain('exec:echo always');
    await shell.cleanup();
  });

  it('history deduplicates consecutive entries', async () => {
    const shell = createTestShell();
    await shell.flush();

    await shell.type('cd /tmp\r');
    await shell.flush();
    await shell.type('cd /tmp\r');
    await shell.flush();
    shell.clearOutput();

    // Up → 'cd /tmp'
    await shell.type('\x1b[A');
    expect(stripAnsi(shell.getOutput())).toContain('cd /tmp');
    shell.clearOutput();

    // Up again → no change (only one entry due to dedup)
    await shell.type('\x1b[A');
    // historyUp doesn't change anything, so no refreshLine, no output
    expect(shell.getOutput()).toBe('');
    await shell.cleanup();
  });
});

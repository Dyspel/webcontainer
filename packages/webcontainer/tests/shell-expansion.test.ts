/**
 * Word expansion on the command lines `jsh` runs itself: variables, `~` and
 * globs, with POSIX quoting. Before it, `echo $HOME` printed `$HOME`,
 * `ls *.js` looked for a file named `*.js`, and `X=5` in a terminal was an
 * unknown command.
 */
import { describe, it, expect } from 'vitest';
import { tokenizeAndExpand, splitScriptLines, substituteStatus, type ExpansionContext } from '../src/shell-parser.js';
import { createShellSession } from '../src/shell-session.js';
import { ContainerProcess } from '../src/process.js';
import { WebContainer } from '../src/webcontainer.js';
import type { WebContainer as WebContainerType } from '../src/webcontainer.js';

const tree: Record<string, string[]> = {
  '/home/project': ['a.js', 'b.js', 'c.ts', '.hidden.js', 'src'],
  '/home/project/src': ['x.js', 'y.json'],
};
const ctx: ExpansionContext = {
  env: { HOME: '/home/project', NAME: 'world', EMPTY: '', '?': '3' },
  cwd: '/home/project',
  readdir: (p) => tree[p] ?? null,
};
const expand = (line: string) => tokenizeAndExpand(line, ctx);

describe('tokenizeAndExpand', () => {
  it('expands $NAME, ${NAME} and $? outside single quotes', () => {
    expect(expand('echo $NAME ${NAME}! "hi $NAME" \'$NAME\' $?')).toEqual(['echo', 'world', 'world!', 'hi world', '$NAME', '3']);
  });

  it('drops an unquoted word that expands to nothing, keeps a quoted one', () => {
    expect(expand('echo $EMPTY $UNSET "$EMPTY" x')).toEqual(['echo', '', 'x']);
  });

  it('expands ~ at the start of an unquoted word only', () => {
    expect(expand('ls ~ ~/src "~" a~')).toEqual(['ls', '/home/project', '/home/project/src', '~', 'a~']);
  });

  it('expands globs, sorted, without dotfiles unless the pattern asks', () => {
    expect(expand('ls *.js')).toEqual(['ls', 'a.js', 'b.js']);
    expect(expand('ls .*.js')).toEqual(['ls', '.hidden.js']);
    expect(expand('ls src/*')).toEqual(['ls', 'src/x.js', 'src/y.json']);
    expect(expand('ls ?.ts [ab].js')).toEqual(['ls', 'c.ts', 'a.js', 'b.js']);
    expect(expand('ls /home/project/src/*.js')).toEqual(['ls', '/home/project/src/x.js']);
  });

  it('leaves a glob that matches nothing, or a quoted one, as written', () => {
    expect(expand('ls *.md "*.js" \\*.js')).toEqual(['ls', '*.md', '*.js', '*.js']);
  });
});

function mockContainer(spawned: Array<{ cmd: string; args: string[]; env?: Record<string, string> }>): WebContainerType {
  return {
    workdir: '/home/project',
    fs: { readdir: async () => [] },
    spawn: async (cmd: string, args: string[], opts?: { env?: Record<string, string> }) => {
      spawned.push({ cmd, args, env: opts?.env });
      const proc = new ContainerProcess(999);
      proc.resolveExit(0);
      return proc;
    },
  } as unknown as WebContainerType;
}

describe('scripts', () => {
  it('splits lines outside quotes, joins backslash continuations, drops comments', () => {
    expect(splitScriptLines('a\n\n# c\nb "x\ny" \\\n  c\n  d  ')).toEqual(['a', 'b "x\ny"   c', 'd']);
  });

  it('substitutes $? outside single quotes', () => {
    expect(substituteStatus(`echo $? "$?" '$?' \\$?`, 4)).toBe(`echo 4 "4" '$?' \\$?`);
  });
});

describe('the interactive shell', () => {
  async function run(lines: string[]) {
    const spawned: Array<{ cmd: string; args: string[]; env?: Record<string, string> }> = [];
    const proc = createShellSession(mockContainer(spawned), { prompt: '$ ', readdir: (p) => tree[p] ?? null });
    proc.output.pipeTo(new WritableStream({ write() {} })).catch(() => {});
    const input = proc.input.getWriter();
    for (const line of lines) {
      await input.write(line + '\r');
      await new Promise((r) => setTimeout(r, 30));
    }
    return spawned;
  }

  it('keeps variables set with NAME=value and export, and expands them', async () => {
    const spawned = await run(['X=5', 'export Y=7', 'echo $X $Y $HOME', 'unset X', 'echo [$X]']);
    expect(spawned.map((s) => [s.cmd, ...s.args])).toEqual([
      ['echo', '5', '7', '/home/project'],
      ['echo', '[]'],
    ]);
    expect(spawned[0].env?.Y).toBe('7');
  });

  it('gives a NAME=value prefix to that command only', async () => {
    const spawned = await run(['NODE_ENV=production node app.js', 'node app.js']);
    expect(spawned[0].env?.NODE_ENV).toBe('production');
    expect(spawned[1].env?.NODE_ENV).toBeUndefined();
  });

  it('expands globs in arguments', async () => {
    const spawned = await run(['ls *.js']);
    expect(spawned[0].args).toEqual(['a.js', 'b.js']);
  });

  it('keeps what is typed while a command runs, and runs it afterwards', async () => {
    const spawned: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const container = {
      workdir: '/home/project',
      fs: { readdir: async () => [] },
      spawn: async (cmd: string, args: string[]) => {
        spawned.push([cmd, ...args].join(' '));
        const proc = new ContainerProcess(999);
        if (cmd === 'slow') void gate.then(() => proc.resolveExit(0));
        else proc.resolveExit(0);
        return proc;
      },
    } as unknown as WebContainerType;
    const proc = createShellSession(container, { prompt: '$ ' });
    proc.output.pipeTo(new WritableStream({ write() {} })).catch(() => {});
    const input = proc.input.getWriter();
    // Typed all at once: the second and third lines arrive while `slow` runs.
    await input.write('slow\rX=2\recho $X\r');
    await new Promise((r) => setTimeout(r, 50));
    expect(spawned).toEqual(['slow']);
    release();
    await new Promise((r) => setTimeout(r, 100));
    expect(spawned).toEqual(['slow', 'echo 2']);
  });

  it('runs a pipeline through jsh -c', async () => {
    const spawned = await run(['cat a.js | grep x']);
    expect(spawned[0]).toMatchObject({ cmd: 'jsh', args: ['-c', 'cat a.js | grep x'] });
  });
});

describe('on a real container', () => {
  async function sh(container: WebContainer, line: string): Promise<string> {
    const proc = await container.spawn('jsh', ['-c', line]);
    let out = '';
    proc.output.pipeTo(new WritableStream({ write(d) { out += d; } })).catch(() => {});
    await proc.exit;
    await new Promise((r) => setTimeout(r, 20));
    return out.replace(/\r/g, '');
  }

  it('expands variables and globs, and answers node -v and npm -v', async () => {
    const container = await WebContainer.boot({ isolation: 'same-realm' }) as WebContainer;
    try {
      await container.fs.writeFile('one.js', '');
      await container.fs.writeFile('two.js', '');
      expect(await sh(container, 'echo $HOME')).toBe(`${container.workdir}\n`);
      expect(await sh(container, 'ls *.js')).toBe('one.js\ntwo.js\n');
      expect(await sh(container, 'node -v')).toBe('v22.12.0\n');
      expect(await sh(container, 'node --version')).toBe('v22.12.0\n');
      expect(await sh(container, 'npm -v')).toBe('10.9.0\n');
      // Several lines: variables, cd, $? and exit carry from line to line.
      await container.fs.mkdir('sub');
      expect(await sh(container, 'X=5\necho x=$X\ncd sub && pwd\npwd\nfalse\necho s=$?\nexit 3\necho never'))
        .toBe(`x=5\n${container.workdir}/sub\n${container.workdir}/sub\ns=1\n`);
      expect(await sh(container, 'ls; echo $?\nNAME=w node -e "console.log(process.env.NAME)"\necho [$NAME]'))
        .toBe('one.js\nsub\ntwo.js\n0\nw\n[]\n');
      expect(await sh(container, '# a comment\necho a \\\n  b')).toBe('a b\n');
      expect(await sh(container, 'node -e "process.exit(4)" || echo failed=$?')).toBe('failed=4\n');
      expect(await sh(container, 'grep -c o one.js; grep -n x one.js || echo none')).toBe('0\nnone\n');
    } finally {
      await container.teardown();
    }
  });
});

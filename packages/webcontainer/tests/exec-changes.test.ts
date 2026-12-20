/**
 * trackFileChanges(): the files container.exec() reports as created,
 * modified and deleted. Run against a small in-memory kernel so each kind of
 * write is checked on its own; tests/exec.test.ts checks the real kernel.
 */
import { describe, it, expect } from 'vitest';
import { trackFileChanges } from '../src/exec-changes.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

function fakeKernel() {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/', '/home', '/home/project', '/tmp']);
  const enc = (s: string) => new TextEncoder().encode(s);
  const parent = (p: string) => p.slice(0, p.lastIndexOf('/')) || '/';
  const abs = (p: string) => (p.startsWith('/') ? p : `/home/project/${p}`);
  const under = (p: string, root: string) => p === root || p.startsWith(root + '/');
  const k = {
    workdir: '/home/project',
    fs_read_file(p: string) {
      const f = files.get(abs(p));
      if (!f) throw new Error('ENOENT');
      return f;
    },
    fs_readdir_with_types(p: string) {
      p = abs(p);
      if (!dirs.has(p)) throw new Error('ENOTDIR');
      const out: Array<{ name: string; isFile: boolean; isDirectory: boolean }> = [];
      for (const d of dirs) if (d !== p && parent(d) === p) out.push({ name: d.split('/').pop()!, isFile: false, isDirectory: true });
      for (const f of files.keys()) if (parent(f) === p) out.push({ name: f.split('/').pop()!, isFile: true, isDirectory: false });
      return JSON.stringify(out);
    },
    fs_write_file_str(p: string, s: string) { files.set(abs(p), enc(s)); },
    fs_write_file(p: string, b: Uint8Array) { files.set(abs(p), b); },
    fs_mkdir(p: string) { dirs.add(abs(p)); },
    fs_rm(p: string) {
      p = abs(p);
      for (const f of [...files.keys()]) if (under(f, p)) files.delete(f);
      for (const d of [...dirs]) if (under(d, p)) dirs.delete(d);
    },
    fs_rename(a: string, b: string) {
      a = abs(a); b = abs(b);
      for (const f of [...files.keys()]) if (under(f, a)) { files.set(b + f.slice(a.length), files.get(f)!); files.delete(f); }
      for (const d of [...dirs]) if (under(d, a)) { dirs.add(b + d.slice(a.length)); dirs.delete(d); }
    },
    fs_symlink(_target: string, link: string) { files.set(abs(link), enc('link')); },
    mount() {},
    npm_install() { return '{}'; },
    /** Stands in for the shell's own redirects and rm. */
    shell_execute(script: string) {
      if (script === 'echo > shell.txt') files.set('/home/project/shell.txt', enc('\n'));
      if (script === 'rm keep.txt') files.delete('/home/project/keep.txt');
      if (script === 'echo >> edit.txt') files.set('/home/project/edit.txt', enc('edited by shell'));
      return '{"stdout":"","exitCode":0}';
    },
  };
  const seed = (p: string, s: string) => {
    let d = parent(p);
    while (!dirs.has(d)) { dirs.add(d); d = parent(d); }
    files.set(p, enc(s));
  };
  return { kernel: k as unknown as KernelWasm & typeof k, seed, files };
}

describe('trackFileChanges', () => {
  it('tells created, modified and deleted files apart', () => {
    const { kernel, seed } = fakeKernel();
    seed('/home/project/edit.txt', '1');
    seed('/home/project/gone.txt', 'x');
    const t = trackFileChanges(kernel);
    kernel.fs_write_file_str('/home/project/new.txt', 'n');
    kernel.fs_write_file('edit.txt', new TextEncoder().encode('2'));
    kernel.fs_rm('/home/project/gone.txt', false);
    expect(t.stop()).toEqual({ created: ['new.txt'], modified: ['edit.txt'], deleted: ['gone.txt'] });
  });

  it('does not count a rewrite with the same bytes, or a file made and removed again', () => {
    const { kernel, seed } = fakeKernel();
    seed('/home/project/package-lock.json', '{}');
    const t = trackFileChanges(kernel);
    kernel.fs_write_file_str('/home/project/package-lock.json', '{}');
    kernel.fs_write_file_str('/home/project/tmp.txt', 't');
    kernel.fs_rm('/home/project/tmp.txt', false);
    expect(t.stop()).toEqual({ created: [], modified: [], deleted: [] });
  });

  it('follows every file through a directory rename and a recursive rm', () => {
    const { kernel, seed } = fakeKernel();
    seed('/home/project/old/a.js', 'a');
    seed('/home/project/old/sub/b.js', 'b');
    seed('/home/project/dist/out.js', 'o');
    const t = trackFileChanges(kernel);
    kernel.fs_rename('/home/project/old', '/home/project/moved');
    kernel.fs_rm('/home/project/dist', true);
    expect(t.stop()).toEqual({
      created: ['moved/a.js', 'moved/sub/b.js'],
      modified: [],
      deleted: ['dist/out.js', 'old/a.js', 'old/sub/b.js'],
    });
  });

  it('sees what the shell changes, though the shell writes out of sight', () => {
    const { kernel, seed } = fakeKernel();
    seed('/home/project/keep.txt', 'k');
    seed('/home/project/edit.txt', 'e');
    const t = trackFileChanges(kernel);
    kernel.shell_execute('echo > shell.txt');
    kernel.shell_execute('rm keep.txt');
    kernel.shell_execute('echo >> edit.txt');
    expect(t.stop()).toEqual({ created: ['shell.txt'], modified: ['edit.txt'], deleted: ['keep.txt'] });
  });

  it('skips node_modules unless asked, and .git always', () => {
    const { kernel, seed } = fakeKernel();
    seed('/home/project/node_modules/a/index.js', 'a');
    const t = trackFileChanges(kernel);
    const withModules = trackFileChanges(kernel, { includeNodeModules: true });
    kernel.fs_write_file_str('/home/project/node_modules/b/index.js', 'b');
    kernel.fs_rm('/home/project/node_modules/a', true);
    kernel.fs_write_file_str('/home/project/.git/objects/ab/cdef', 'obj');
    kernel.fs_write_file_str('/home/project/src.js', 's');
    expect(t.stop()).toEqual({ created: ['src.js'], modified: [], deleted: [] });
    expect(withModules.stop()).toEqual({ created: ['node_modules/b/index.js', 'src.js'], modified: [], deleted: ['node_modules/a/index.js'] });
  });

  it('ignores files outside the workdir, and stops recording when stopped', () => {
    const { kernel } = fakeKernel();
    const t = trackFileChanges(kernel);
    kernel.fs_write_file_str('/tmp/out.txt', 'o');
    const first = t.stop();
    kernel.fs_write_file_str('/home/project/after.txt', 'a');
    expect(first).toEqual({ created: [], modified: [], deleted: [] });
    expect(t.current()).toEqual({ created: [], modified: [], deleted: [] });
  });

  it('reports workdir-relative paths for a tracker rooted in a subdirectory', () => {
    const { kernel } = fakeKernel();
    const t = trackFileChanges(kernel, { workdir: '/home/project/app' });
    kernel.fs_write_file_str('/home/project/app/src/x.ts', 'x');
    kernel.fs_write_file_str('/home/project/other.ts', 'o');
    expect(t.stop().created).toEqual(['src/x.ts']);
  });
});

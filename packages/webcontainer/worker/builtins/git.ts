/**
 * Git command handler backed by isomorphic-git, operating on the VFS
 * via KernelRpc. Implements the subset of git commands the CLI uses.
 */

import git from 'isomorphic-git';
import type { KernelRpc } from '../node-runtime.js';

// Note: isomorphic-git requires a real Buffer (with valueOf, toString, etc.)
// on globalThis. The host page must set globalThis.Buffer before booting
// the WebContainer. Use `import { Buffer } from 'buffer'` in the demo's
// entry point.

/** Build an fs plugin for isomorphic-git that delegates to KernelRpc. */
function createFsPlugin(rpc: KernelRpc) {
  function resolve(p: string): string {
    const parts = p.split('/').filter(Boolean);
    const out: string[] = [];
    for (const s of parts) {
      if (s === '.') continue;
      if (s === '..') { out.pop(); continue; }
      out.push(s);
    }
    return '/' + out.join('/');
  }

  const makeStat = (isDir: boolean, size: number) => {
    const now = new Date();
    return {
      isFile: () => !isDir, isDirectory: () => isDir,
      isSymbolicLink: () => false,
      size, mode: isDir ? 0o40755 : 0o100644,
      mtimeMs: now.getTime(), ctimeMs: now.getTime(),
      mtime: now, ctime: now, atime: now, birthtime: now,
      atimeMs: now.getTime(), birthtimeMs: now.getTime(),
      uid: 1000, gid: 1000, ino: 0, dev: 0, nlink: 1,
      type: isDir ? 'dir' as const : 'file' as const,
    };
  };

  // isomorphic-git calls fs.readFile (top-level), NOT fs.promises.readFile.
  // It detects promise-based fs by calling fs.readFile() and checking if it returns a promise.
  const plugin = {
    async readFile(path: string, opts?: { encoding?: string } | string) {
      const enc = typeof opts === 'string' ? opts : opts?.encoding;
      const r = resolve(path);
      return (enc === 'utf8' || enc === 'utf-8') ? rpc.fsReadFileUtf8(r) : new Uint8Array(rpc.fsReadFile(r));
    },
    async writeFile(path: string, data: string | Uint8Array) {
      const r = resolve(path);
      typeof data === 'string' ? rpc.fsWriteFileStr(r, data) : rpc.fsWriteFile(r, data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer));
    },
    async unlink(path: string) { rpc.fsRm(resolve(path), false); },
    async readdir(path: string): Promise<string[]> { return JSON.parse(rpc.fsReaddir(resolve(path))); },
    async mkdir(path: string) { rpc.fsMkdir(resolve(path), false); },
    async rmdir(path: string) { rpc.fsRm(resolve(path), false); },
    async stat(path: string) {
      const r = resolve(path);
      if (!rpc.fsExists(r)) throw Object.assign(new Error(`ENOENT: '${path}'`), { code: 'ENOENT' });
      try { return makeStat(false, rpc.fsReadFile(r).length); }
      catch { return makeStat(true, 0); }
    },
    async lstat(path: string) {
      const r = resolve(path);
      if (!rpc.fsExists(r)) throw Object.assign(new Error(`ENOENT: '${path}'`), { code: 'ENOENT' });
      try { return makeStat(false, rpc.fsReadFile(r).length); }
      catch { return makeStat(true, 0); }
    },
    async readlink(path: string) { return resolve(path); },
    async symlink(target: string, path: string) {
      // No real symlinks — copy the file
      const r = resolve(target);
      const p = resolve(path);
      try { rpc.fsWriteFile(p, rpc.fsReadFile(r)); } catch {}
    },
  };
  return plugin;
}

const AUTHOR = { name: 'WebContainer', email: 'webcontainer@localhost' };

export function createGitHandler(rpc: KernelRpc) {
  const fs = createFsPlugin(rpc);

  return {
    async execute(args: string[], cwd: string): Promise<{ stdout: string; exitCode: number }> {
      try { return await run(args, cwd); }
      catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        const stack = err instanceof Error ? err.stack : '';
        // Log full error for debugging
        console.error('[git]', msg, stack);
        return { stdout: `fatal: ${msg}\n`, exitCode: 128 };
      }
    },
  };

  async function run(args: string[], dir: string): Promise<{ stdout: string; exitCode: number }> {
    const sub = args[0] ?? '';
    if (!sub) return { stdout: 'usage: git <command> [<args>]\n', exitCode: 1 };

    if (sub === 'init') {
      await git.init({ fs, dir, defaultBranch: 'main' });
      return { stdout: `Initialized empty Git repository in ${dir}/.git/\n`, exitCode: 0 };
    }

    if (sub === 'add') {
      const target = args[1] ?? '.';
      if (target === '.' || target === '-A') {
        const files = await listFiles(dir, dir);
        for (const f of files) {
          try { await git.add({ fs, dir, filepath: f }); }
          catch (e: unknown) { console.error(`[git add] failed for '${f}':`, (e as Error).message); }
        }
      } else {
        await git.add({ fs, dir, filepath: target });
      }
      return { stdout: '', exitCode: 0 };
    }

    if (sub === 'commit') {
      const msgIdx = args.indexOf('-m');
      const message = msgIdx !== -1 && args[msgIdx + 1] ? args[msgIdx + 1] : 'commit';
      const sha = await git.commit({ fs, dir, message, author: AUTHOR });
      return { stdout: `[main ${sha.slice(0, 7)}] ${message}\n`, exitCode: 0 };
    }

    if (sub === 'status') {
      const matrix = await git.statusMatrix({ fs, dir });
      const lines: string[] = [];
      for (const [filepath, head, workdir, stage] of matrix) {
        let x = ' ', y = ' ';
        if (head === 0 && workdir === 2 && stage === 0) { x = '?'; y = '?'; }
        else if (head === 0 && stage === 2) x = 'A';
        else if (head === 1 && stage === 2) x = 'M';
        else if (head === 1 && stage === 0) x = 'D';
        if (head === 1 && workdir === 2 && stage === 1) y = 'M';
        if (head === 1 && workdir === 0) { x = 'D'; y = ' '; }
        if (x !== ' ' || y !== ' ') lines.push(`${x}${y} ${filepath}`);
      }
      return { stdout: lines.length ? lines.join('\n') + '\n' : '', exitCode: 0 };
    }

    if (sub === 'log') {
      try {
        const oneline = args.includes('--oneline');
        const commits = await git.log({ fs, dir, depth: oneline ? 10 : 5 });
        const lines = commits.map((c) => oneline
          ? `${c.oid.slice(0, 7)} ${c.commit.message.split('\n')[0]}`
          : `commit ${c.oid}\nAuthor: ${c.commit.author.name} <${c.commit.author.email}>\n` +
            `Date:   ${new Date(c.commit.author.timestamp * 1000).toUTCString()}\n\n    ${c.commit.message.trim()}\n`);
        return { stdout: lines.join('\n') + '\n', exitCode: 0 };
      } catch { return { stdout: '', exitCode: 0 }; }
    }

    if (sub === 'rev-parse') {
      if (args.includes('--show-toplevel')) return { stdout: dir + '\n', exitCode: 0 };
      if (args.includes('--git-dir')) return { stdout: dir + '/.git\n', exitCode: 0 };
      const ref = args[args.length - 1];
      try {
        const oid = await git.resolveRef({ fs, dir, ref: ref === 'rev-parse' ? 'HEAD' : ref });
        return { stdout: oid + '\n', exitCode: 0 };
      } catch { return { stdout: 'fatal: not a git repository\n', exitCode: 128 }; }
    }

    if (sub === 'branch') {
      try {
        const branches = await git.listBranches({ fs, dir });
        const current = await git.currentBranch({ fs, dir }) ?? 'main';
        return { stdout: branches.map((b) => (b === current ? `* ${b}` : `  ${b}`)).join('\n') + '\n', exitCode: 0 };
      } catch { return { stdout: '* main\n', exitCode: 0 }; }
    }

    if (sub === 'check-ignore') return { stdout: '', exitCode: 1 };

    if (sub === 'rev-list') {
      try {
        const commits = await git.log({ fs, dir, depth: 1000 });
        return { stdout: `${commits.length}\n`, exitCode: 0 };
      } catch { return { stdout: '0\n', exitCode: 0 }; }
    }

    if (sub === 'diff') return { stdout: '', exitCode: 0 };

    return { stdout: `git: '${sub}' is not a git command.\n`, exitCode: 1 };
  }

  /** Recursively list files under dir, returning paths relative to root. */
  async function listFiles(root: string, current: string): Promise<string[]> {
    const entries: string[] = JSON.parse(rpc.fsReaddir(current));
    const files: string[] = [];
    for (const entry of entries) {
      if (entry === '.git') continue;
      const full = current + '/' + entry;
      const rel = full.slice(root.length + 1);
      try { rpc.fsReadFile(full); files.push(rel); }
      catch { files.push(...await listFiles(root, full)); }
    }
    return files;
  }
}

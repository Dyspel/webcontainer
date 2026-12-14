/**
 * Git command handler backed by isomorphic-git, operating on the VFS
 * via KernelRpc. Implements the subset of git commands the CLI uses.
 */

import git from 'isomorphic-git';
import http from 'isomorphic-git/http/web';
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
    async mkdir(path: string) { rpc.fsMkdir(resolve(path), true); },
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

/**
 * Paths we never want in a workspace repo. Matched as path prefixes
 * against repo-root-relative paths. Mirrors the monorepo's git-shim
 * exclusion list — keeps host tooling sidecars (tool caches and bundles,
 * npm-global, dyspel config) and the credential file out of every
 * `git add .`.
 */
const ALWAYS_IGNORE: readonly string[] = [
  '.git-webc/',
  '.cc-wasm/',
  '.npm-global/',
  '.foundry-cache/',
  'node_modules/',
  '.git-credentials',
  '.gitconfig',
  '.dyspel/',
];

function shouldIgnore(filepath: string): boolean {
  for (const prefix of ALWAYS_IGNORE) {
    if (filepath === prefix.replace(/\/$/, '')) return true;
    if (filepath.startsWith(prefix)) return true;
  }
  return false;
}

function getEnv(rpc: KernelRpc, key: string): string | undefined {
  // KernelRpc doesn't expose env; read from the current realm's
  // process.env. The handler runs in the worker realm where
  // process.env is the script's exec env. _rpc is reserved for the
  // future cross-realm env API.
  void rpc;
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.[key];
}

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

    // Top-level flags that come BEFORE any subcommand. Mirrors the
    // monorepo's git-shim.mjs aliases.
    if (sub === '--version' || sub === '-v') {
      return { stdout: 'git-webc 0.1.0 (isomorphic-git)\n', exitCode: 0 };
    }
    if (sub === '--help' || sub === '-h') {
      return {
        stdout:
          'usage: git <command> [<args>]\n\n'
          + 'Commands: init, clone, add, commit, status, log, push, pull,\n'
          + '          fetch, remote, config, branch, rev-parse, rev-list,\n'
          + '          diff, check-ignore\n',
        exitCode: 0,
      };
    }

    if (sub === 'init') {
      await git.init({ fs, dir, defaultBranch: 'main' });
      return { stdout: `Initialized empty Git repository in ${dir}/.git/\n`, exitCode: 0 };
    }

    if (sub === 'add') {
      const target = args[1] ?? '.';
      if (target === '.' || target === '-A' || target === '--all') {
        const files = await listFiles(dir, dir);
        for (const f of files) {
          if (shouldIgnore(f)) continue;
          try { await git.add({ fs, dir, filepath: f }); }
          catch (e: unknown) { console.error(`[git add] failed for '${f}':`, (e as Error).message); }
        }
      } else {
        for (let i = 1; i < args.length; i++) {
          const path = args[i];
          if (!path || path.startsWith('-')) continue;
          if (shouldIgnore(path)) continue;
          await git.add({ fs, dir, filepath: path });
        }
      }
      return { stdout: '', exitCode: 0 };
    }

    if (sub === 'commit') {
      const msgIdx = args.indexOf('-m');
      const longMsgIdx = msgIdx === -1 ? args.indexOf('--message') : msgIdx;
      const message = longMsgIdx !== -1 && args[longMsgIdx + 1] ? args[longMsgIdx + 1] : 'commit';
      // Author: per-repo config → env (GIT_AUTHOR_NAME/EMAIL) → fallback.
      // Matches the monorepo shim's resolution order.
      const cfgName = await git.getConfig({ fs, dir, path: 'user.name' }).catch(() => null);
      const cfgEmail = await git.getConfig({ fs, dir, path: 'user.email' }).catch(() => null);
      const name = cfgName || getEnv(rpc, 'GIT_AUTHOR_NAME') || AUTHOR.name;
      const email = cfgEmail || getEnv(rpc, 'GIT_AUTHOR_EMAIL') || AUTHOR.email;
      const sha = await git.commit({ fs, dir, message, author: { name, email } });
      return { stdout: `[main ${sha.slice(0, 7)}] ${message}\n`, exitCode: 0 };
    }

    if (sub === 'status') {
      const matrix = await git.statusMatrix({ fs, dir });
      const lines: string[] = [];
      for (const [filepath, head, workdir, stage] of matrix) {
        // Match the same ignore rules `git add .` uses — otherwise
        // `status` shows sidecar paths as untracked even though
        // `add .` would never stage them.
        if (shouldIgnore(filepath)) continue;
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

    // ── Network ops (clone/push/pull) + config/remote — extensions for
    //    Dyspel's Silo auto-push flow. isomorphic-git's http/web backend
    //    speaks the smart-HTTP protocol; auth comes from
    //    ~/.git-credentials (one URL per line).
    if (sub === 'clone') {
      const url = args[1];
      if (!url) return { stdout: 'fatal: clone requires a url\n', exitCode: 1 };
      const target = args[2] ?? dir;
      try { rpc.fsMkdir(target, true); } catch { /* already exists */ }
      const onAuth = () => authFor(url, rpc);
      await git.clone({ fs, http, dir: target, url, onAuth, singleBranch: true, depth: 0 });
      return { stdout: `Cloned into ${target}\n`, exitCode: 0 };
    }

    if (sub === 'push') {
      const remote = args[1] && !args[1].startsWith('-') ? args[1] : 'origin';
      const ref = args[2] && !args[2].startsWith('-') ? args[2] : 'main';
      const force = args.includes('--force') || args.includes('-f')
        || getEnv(rpc, 'GIT_WEBC_FORCE_PUSH') === '1';
      const url = await git.getConfig({ fs, dir, path: `remote.${remote}.url` }).catch(() => null);
      const onAuth = () => (url ? authFor(url, rpc) : { username: 'dyspel', password: '' });
      const res = await git.push({ fs, http, dir, remote, ref, onAuth, force });
      if (res.ok) return { stdout: `pushed ${ref} → ${remote}\n`, exitCode: 0 };
      const err = (res as { error?: string; errors?: string[] }).error
        ?? (res as { errors?: string[] }).errors?.join('; ')
        ?? JSON.stringify(res);
      return { stdout: `fatal: push failed: ${err}\n`, exitCode: 1 };
    }

    if (sub === 'pull') {
      const remote = args[1] && !args[1].startsWith('-') ? args[1] : 'origin';
      const ref = args[2] && !args[2].startsWith('-') ? args[2] : 'main';
      const url = await git.getConfig({ fs, dir, path: `remote.${remote}.url` }).catch(() => null);
      const onAuth = () => (url ? authFor(url, rpc) : { username: 'dyspel', password: '' });
      const name = await git.getConfig({ fs, dir, path: 'user.name' }).catch(() => null) ?? AUTHOR.name;
      const email = await git.getConfig({ fs, dir, path: 'user.email' }).catch(() => null) ?? AUTHOR.email;
      await git.pull({ fs, http, dir, remote, ref, onAuth, author: { name, email } });
      return { stdout: `pulled ${ref} from ${remote}\n`, exitCode: 0 };
    }

    if (sub === 'fetch') {
      const remote = args[1] && !args[1].startsWith('-') ? args[1] : 'origin';
      const url = await git.getConfig({ fs, dir, path: `remote.${remote}.url` }).catch(() => null);
      const onAuth = () => (url ? authFor(url, rpc) : { username: 'dyspel', password: '' });
      await git.fetch({ fs, http, dir, remote, onAuth });
      return { stdout: `fetched from ${remote}\n`, exitCode: 0 };
    }

    if (sub === 'remote') {
      const op = args[1];
      if (!op || op === '-v') {
        const remotes = await git.listRemotes({ fs, dir });
        const out = remotes.map((r) => `${r.remote}\t${r.url} (fetch)\n${r.remote}\t${r.url} (push)`).join('\n');
        return { stdout: out ? out + '\n' : '', exitCode: 0 };
      }
      if (op === 'add') {
        const name = args[2]; const url = args[3];
        if (!name || !url) return { stdout: 'usage: git remote add <name> <url>\n', exitCode: 1 };
        await git.addRemote({ fs, dir, remote: name, url, force: true });
        return { stdout: '', exitCode: 0 };
      }
      if (op === 'set-url') {
        const name = args[2]; const url = args[3];
        if (!name || !url) return { stdout: 'usage: git remote set-url <name> <url>\n', exitCode: 1 };
        await git.addRemote({ fs, dir, remote: name, url, force: true });
        return { stdout: '', exitCode: 0 };
      }
      return { stdout: `git remote: unknown subcommand '${op}'\n`, exitCode: 1 };
    }

    if (sub === 'config') {
      // Supports `git config <key>` (get) and `git config <key> <value>` (set).
      // Flags like --global are accepted and ignored — iso-git writes to
      // the per-repo config which is the only thing this handler knows about.
      const rest = args.slice(1).filter((a) => !a.startsWith('--'));
      const key = rest[0]; const value = rest[1];
      if (!key) return { stdout: 'usage: git config <key> [<value>]\n', exitCode: 1 };
      if (value === undefined) {
        const v = await git.getConfig({ fs, dir, path: key }).catch(() => null);
        return { stdout: v != null ? `${v}\n` : '', exitCode: v != null ? 0 : 1 };
      }
      await git.setConfig({ fs, dir, path: key, value });
      return { stdout: '', exitCode: 0 };
    }

    return { stdout: `git: '${sub}' is not a git command.\n`, exitCode: 1 };
  }

  /**
   * Look up HTTP basic-auth credentials for the given URL in
   * ~/.git-credentials. Format: one URL per line including userinfo,
   * e.g. `http://dyspel:<token>@localhost:1454`. Matching is by host
   * only so the scheme can differ (host page on https, credential
   * file stored with http, fine).
   */
  function authFor(url: string, _rpc: KernelRpc): { username: string; password: string } {
    try {
      const u = new URL(url);
      const home = '/home/project';
      const raw = rpc.fsReadFileUtf8(home + '/.git-credentials');
      for (const line of raw.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        try {
          const c = new URL(t);
          if (c.host === u.host) {
            return {
              username: decodeURIComponent(c.username || 'dyspel'),
              password: decodeURIComponent(c.password || ''),
            };
          }
        } catch { /* skip malformed */ }
      }
    } catch { /* credentials file missing */ }
    return { username: 'dyspel', password: '' };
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

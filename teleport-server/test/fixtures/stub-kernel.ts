/**
 * Shared stub kernel for tests. Pre-PR4 each test file inlined ~150
 * lines of an in-memory KernelWasm stub; this is the single source of
 * truth.
 *
 * Only the methods the teleport pipeline actually touches have real
 * semantics; everything else is a no-op or returns an empty shape.
 * Initial contents can be passed as `{ "/path": "string contents" }`.
 */

import type { KernelWasm } from '../../../packages/webcontainer/src/kernel-bridge.js';

export function makeStubKernel(initialContent: { [path: string]: string } = {}): KernelWasm {
  const files = new Map<string, Uint8Array>();
  const dirs = new Set<string>(['/']);
  const symlinks = new Map<string, string>();
  for (const [p, c] of Object.entries(initialContent)) {
    files.set(p, new TextEncoder().encode(c));
  }

  function ensureParentDirs(p: string): void {
    const parts = p.split('/').filter(Boolean);
    parts.pop();
    let cur = '';
    for (const part of parts) {
      cur += '/' + part;
      dirs.add(cur);
    }
  }

  return {
    workdir: '/',
    fs_read_file(p) {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT ${p}`);
      return f;
    },
    fs_read_file_utf8(p) {
      const f = files.get(p);
      if (!f) throw new Error(`ENOENT ${p}`);
      return new TextDecoder().decode(f);
    },
    fs_write_file(p, d) {
      ensureParentDirs(p);
      files.set(p, new Uint8Array(d));
    },
    fs_write_file_str(p, d) {
      ensureParentDirs(p);
      files.set(p, new TextEncoder().encode(d));
    },
    fs_readdir(p) {
      const out: string[] = [];
      const prefix = p === '/' ? '/' : p + '/';
      for (const k of files.keys()) {
        if (k.startsWith(prefix)) {
          const rest = k.slice(prefix.length).split('/')[0];
          if (rest && !out.includes(rest)) out.push(rest);
        }
      }
      return JSON.stringify(out);
    },
    fs_readdir_with_types(p) {
      return this.fs_readdir(p);
    },
    fs_mkdir(p, recursive) {
      if (recursive) ensureParentDirs(p);
      dirs.add(p);
    },
    fs_rm(p) {
      files.delete(p);
      dirs.delete(p);
      symlinks.delete(p);
    },
    fs_rename(from, to) {
      const f = files.get(from);
      if (f !== undefined) {
        files.set(to, f);
        files.delete(from);
      }
    },
    fs_exists(p) {
      return files.has(p) || dirs.has(p) || symlinks.has(p);
    },
    fs_symlink(target, link) {
      symlinks.set(link, target);
    },
    fs_readlink(p) {
      const t = symlinks.get(p);
      if (t === undefined) throw new Error('EINVAL');
      return t;
    },
    mount(treeJson) {
      const tree = JSON.parse(treeJson) as Record<string, unknown>;
      const walk = (obj: Record<string, unknown>, base: string): void => {
        for (const [name, node] of Object.entries(obj)) {
          if (!node || typeof node !== 'object') continue;
          const n = node as Record<string, unknown>;
          const p = base === '/' ? `/${name}` : `${base}/${name}`;
          if (n.file) {
            const f = n.file as { contents?: string };
            if (typeof f.contents === 'string') {
              files.set(p, new TextEncoder().encode(f.contents));
            }
          } else if (n.directory) {
            dirs.add(p);
            walk(n.directory as Record<string, unknown>, p);
          }
        }
      };
      walk(tree, '/');
    },
    export() {
      const root: Record<string, unknown> = {};
      for (const [p, bytes] of files.entries()) {
        const parts = p.split('/').filter(Boolean);
        let node: Record<string, unknown> = root;
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i];
          if (i === parts.length - 1) {
            node[part] = { file: { contents: new TextDecoder().decode(bytes) } };
          } else {
            const existing = node[part] as { directory?: Record<string, unknown> } | undefined;
            if (!existing || !existing.directory) {
              const d = { directory: {} as Record<string, unknown> };
              node[part] = d;
              node = d.directory;
            } else {
              node = existing.directory!;
            }
          }
        }
      }
      return JSON.stringify(root);
    },
    shell_execute() {
      return JSON.stringify({ stdout: '', exitCode: 0 });
    },
    process_spawn() {
      return 1;
    },
    process_kill() {},
    process_set_exit() {},
    npm_resolve() {
      return JSON.stringify({ packages: [], fetchList: [] });
    },
    npm_install() {
      return JSON.stringify({ installed: 0 });
    },
    net_listen() {},
    net_unlisten() {
      return true;
    },
    net_route_request() {
      return JSON.stringify({ requestId: 0, immediate: true, status: 502 });
    },
    net_get_request() {
      return 'null';
    },
    net_respond() {},
    net_list_ports() {
      return '[]';
    },
    node_resolve() {
      return JSON.stringify({ type: 'notFound', path: '', error: '' });
    },
    get_limits() {
      return '{}';
    },
    set_limits() {},
    get_stats() {
      return '{}';
    },
    port_register() {
      return true;
    },
    port_unregister() {
      return true;
    },
  };
}

/** Poll predicate until truthy or timeout, common test helper. */
export async function waitFor(
  pred: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

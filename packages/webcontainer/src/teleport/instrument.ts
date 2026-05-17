/**
 * Wrap a KernelWasm to emit KernelEvents on every mutating call.
 *
 * Read-only methods pass through unchanged. Bulk operations (mount,
 * npm_install) are NOT exploded into per-file events here; the host
 * should trigger a snapshot after them. This keeps the event log
 * proportional to *user* mutations, not to package-fetch noise.
 */

import type { KernelWasm } from '../kernel-bridge.js';
import type { KernelEventSink } from './sink.js';
import { uint8ToBase64 } from './sink.js';

export interface InstrumentOptions {
  /** Called immediately after mount(); host should schedule a snapshot. */
  onBulkMutation?: () => void;
}

export function instrumentKernel(
  kernel: KernelWasm,
  sink: KernelEventSink,
  opts: InstrumentOptions = {},
): KernelWasm {
  // We bind every method to the underlying kernel — wasm-bindgen classes
  // need `this` to be the real instance, so plain method references break.
  // The wrapper is a plain object whose own properties are bound delegates.

  const w: KernelWasm = {
    get workdir() {
      return kernel.workdir;
    },

    // ───── Filesystem reads (pass-through) ─────
    fs_read_file: kernel.fs_read_file.bind(kernel),
    fs_read_file_utf8: kernel.fs_read_file_utf8.bind(kernel),
    fs_readdir: kernel.fs_readdir.bind(kernel),
    fs_readdir_with_types: kernel.fs_readdir_with_types.bind(kernel),
    fs_exists: kernel.fs_exists.bind(kernel),
    fs_readlink: kernel.fs_readlink.bind(kernel),

    // ───── Filesystem mutations ─────
    //
    // emit-then-mutate: if the sink rejects (e.g. outbound buffer full)
    // we propagate the error to the caller BEFORE mutating the kernel.
    // This keeps kernel state + server log in sync; a divergent emit
    // failure used to leave the kernel changed but the change unsent.
    fs_write_file(path: string, data: Uint8Array): void {
      sink.emitEvent({
        kind: 'fs.write',
        path,
        data: uint8ToBase64(data),
        encoding: 'base64',
      });
      kernel.fs_write_file(path, data);
    },

    fs_write_file_str(path: string, data: string): void {
      sink.emitEvent({ kind: 'fs.write', path, data, encoding: 'utf8' });
      kernel.fs_write_file_str(path, data);
    },

    fs_mkdir(path: string, recursive: boolean): void {
      sink.emitEvent({ kind: 'fs.mkdir', path, recursive });
      kernel.fs_mkdir(path, recursive);
    },

    fs_rm(path: string, recursive: boolean): void {
      sink.emitEvent({ kind: 'fs.rm', path, recursive });
      kernel.fs_rm(path, recursive);
    },

    fs_rename(oldPath: string, newPath: string): void {
      sink.emitEvent({ kind: 'fs.rename', from: oldPath, to: newPath });
      kernel.fs_rename(oldPath, newPath);
    },

    fs_symlink(target: string, linkPath: string): void {
      sink.emitEvent({ kind: 'fs.symlink', target, link: linkPath });
      kernel.fs_symlink(target, linkPath);
    },

    // ───── Bulk ops ─────
    mount(treeJson: string, mountPoint?: string): void {
      kernel.mount(treeJson, mountPoint);
      // Don't emit per-file events; the host should snapshot after.
      opts.onBulkMutation?.();
    },

    export(path?: string): string {
      return kernel.export(path);
    },

    // ───── Shell — internal effects route back through this same wrapper
    //       via process_spawn / fs_* — so we don't double-emit. ─────
    shell_execute: kernel.shell_execute.bind(kernel),

    // ───── Processes ─────
    process_spawn(
      command: string,
      argsJson: string,
      cwd?: string,
      envJson?: string,
    ): number {
      const pid = kernel.process_spawn(command, argsJson, cwd, envJson);
      let args: string[] = [];
      try {
        const parsed = JSON.parse(argsJson);
        if (Array.isArray(parsed)) args = parsed.map(String);
      } catch {
        // ignore
      }
      let env: Record<string, string> = {};
      if (envJson) {
        try {
          const parsed = JSON.parse(envJson);
          if (parsed && typeof parsed === 'object') {
            env = parsed as Record<string, string>;
          }
        } catch {
          // ignore
        }
      }
      sink.emitEvent({
        kind: 'process.spawn',
        pid,
        argv: [command, ...args],
        env,
        cwd: cwd ?? kernel.workdir,
      });
      return pid;
    },

    process_kill: kernel.process_kill.bind(kernel),

    process_set_exit(pid: number, code: number): void {
      kernel.process_set_exit(pid, code);
      sink.emitEvent({ kind: 'process.exit', pid, code });
    },

    // ───── Package management (pass-through; effects already routed
    //       through fs_* via the host orchestrator) ─────
    npm_resolve: kernel.npm_resolve.bind(kernel),
    npm_install: (resolveResultJson: string, tarballsB64Json: string, projectRoot?: string) => {
      const out = kernel.npm_install(resolveResultJson, tarballsB64Json, projectRoot);
      // Bulk: snapshot signal.
      opts.onBulkMutation?.();
      return out;
    },

    // ───── Network ─────
    net_listen(port: number, pid: number): void {
      kernel.net_listen(port, pid);
      // No URL is known at this layer; emit placeholder and let the host
      // overwrite via a subsequent port.register if it has the URL.
      sink.emitEvent({ kind: 'port.register', port, pid, url: '' });
    },

    net_unlisten(port: number): boolean {
      const ok = kernel.net_unlisten(port);
      if (ok) sink.emitEvent({ kind: 'port.unregister', port });
      return ok;
    },

    net_route_request: kernel.net_route_request.bind(kernel),
    net_get_request: kernel.net_get_request.bind(kernel),
    net_respond: kernel.net_respond.bind(kernel),
    net_list_ports: kernel.net_list_ports.bind(kernel),

    // ───── Node module resolution (read) ─────
    node_resolve: kernel.node_resolve.bind(kernel),

    // ───── Limits / stats (read) ─────
    get_limits: kernel.get_limits.bind(kernel),
    set_limits: kernel.set_limits.bind(kernel),
    get_stats: kernel.get_stats.bind(kernel),

    // ───── Legacy port API ─────
    port_register(port: number, pid: number, url: string): boolean {
      const ok = kernel.port_register(port, pid, url);
      if (ok) sink.emitEvent({ kind: 'port.register', port, pid, url });
      return ok;
    },

    port_unregister(port: number): boolean {
      const ok = kernel.port_unregister(port);
      if (ok) sink.emitEvent({ kind: 'port.unregister', port });
      return ok;
    },
  };

  return w;
}

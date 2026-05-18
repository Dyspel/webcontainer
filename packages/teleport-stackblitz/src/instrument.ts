/**
 * Wrap a StackBlitz WebContainer to emit KernelEvents on every mutation
 * routed through its public API. Returns a Proxy that transparently
 * stands in for the original container.
 *
 * Scope: one-way StackBlitz → teleport-server.
 *
 * What gets captured:
 *   - container.fs.{writeFile, mkdir, rm, rename, symlink} as fs.* events.
 *   - container.spawn → process.spawn + (when proc.exit settles) process.exit.
 *     pid is *synthesized* by a counter (StackBlitz's WebContainerProcess
 *     does not expose a stable pid in older SDK versions; we don't trust
 *     it across reconnects).
 *   - container.on('port', ...) → port.register / port.unregister.
 *
 * What is NOT captured:
 *   - Mutations that happen *inside* a spawned process (e.g. files written
 *     by `npm install`, by user shell, etc.). The user-controlled JS API
 *     is the only hook point. Periodic snapshots (see snapshot.ts) are the
 *     only way to surface this state — schedule one after each meaningful
 *     spawn completion via `opts.onProcessExit`.
 *   - Env mutations: StackBlitz doesn't expose process env at this layer.
 *   - xattrs: not in StackBlitz's surface at all.
 *
 * The emit-then-mutate ordering is preserved: if the sink throws
 * (back-pressure or shutdown), the underlying fs call never runs, so
 * client + server stay consistent.
 */

import type { KernelEventSink } from './sink.js';
import { uint8ToBase64 } from './sink.js';
import type { SbDirent, SbFs, SbPortListener, SbProcess, SbWebContainer } from './types.js';

export interface InstrumentOptions {
  /**
   * Called after `container.spawn(...)` resolves and the process exits
   * (or fails to start). Host should schedule a snapshot here because
   * the spawn likely mutated the FS in ways we couldn't observe.
   */
  onProcessExit?: (pid: number, code: number) => void;
  /**
   * Called immediately after `container.mount(...)` completes. Same
   * snapshot rationale as `onProcessExit`.
   */
  onBulkMutation?: () => void;
  /**
   * Default cwd reported in process.spawn events when the caller doesn't
   * pass options.cwd and container.workdir is undefined. Defaults to '/'.
   */
  defaultCwd?: string;
}

const READ_TEXT = ['utf-8', 'utf8'] as const;

function bytesFromContents(contents: string | Uint8Array, encoding?: string): {
  data: string;
  encoding: 'utf8' | 'base64';
} {
  if (typeof contents === 'string') {
    // StackBlitz accepts string + 'utf-8' encoding; we always treat
    // string content as UTF-8.
    return { data: contents, encoding: 'utf8' };
  }
  if (encoding && READ_TEXT.includes(encoding as (typeof READ_TEXT)[number])) {
    return { data: new TextDecoder().decode(contents), encoding: 'utf8' };
  }
  return { data: uint8ToBase64(contents), encoding: 'base64' };
}

export function instrumentStackblitz(
  container: SbWebContainer,
  sink: KernelEventSink,
  opts: InstrumentOptions = {},
): SbWebContainer {
  const defaultCwd = opts.defaultCwd ?? container.workdir ?? '/';
  let pidCounter = 0;

  const rawFs = container.fs;
  const wrappedFs: SbFs = Object.assign(Object.create(Object.getPrototypeOf(rawFs)) as SbFs, rawFs, {
    async writeFile(
      path: string,
      contents: string | Uint8Array,
      options?: { encoding?: string } | string,
    ): Promise<void> {
      const enc = typeof options === 'string' ? options : options?.encoding;
      const { data, encoding } = bytesFromContents(contents, enc);
      sink.emitEvent({ kind: 'fs.write', path, data, encoding });
      return rawFs.writeFile.call(rawFs, path, contents, options as never);
    },

    async mkdir(path: string, options?: { recursive?: boolean }): Promise<void | string> {
      const recursive = options?.recursive ?? false;
      sink.emitEvent({ kind: 'fs.mkdir', path, recursive });
      return rawFs.mkdir.call(rawFs, path, options);
    },

    async rm(path: string, options?: { recursive?: boolean; force?: boolean }): Promise<void> {
      const recursive = options?.recursive ?? false;
      sink.emitEvent({ kind: 'fs.rm', path, recursive });
      return rawFs.rm.call(rawFs, path, options);
    },

    async rename(oldPath: string, newPath: string): Promise<void> {
      sink.emitEvent({ kind: 'fs.rename', from: oldPath, to: newPath });
      return rawFs.rename.call(rawFs, oldPath, newPath);
    },

    async symlink(target: string, link: string): Promise<void> {
      if (!rawFs.symlink) {
        throw new Error('container.fs.symlink not supported by this WebContainer version');
      }
      sink.emitEvent({ kind: 'fs.symlink', target, link });
      return rawFs.symlink.call(rawFs, target, link);
    },
  } satisfies Partial<SbFs>);

  // Subscribe to port events. StackBlitz returns an unsubscribe fn from
  // `on(...)`. We don't currently expose a teardown for the wrapper, so
  // the subscription stays alive for the lifetime of the container.
  const portListener: SbPortListener = (port, type, url) => {
    if (type === 'open') sink.emitEvent({ kind: 'port.register', port, pid: 0, url });
    else if (type === 'close') sink.emitEvent({ kind: 'port.unregister', port });
  };
  try {
    container.on('port', portListener);
  } catch (err) {
    // If the host hasn't fully booted, on('port') may throw. Swallow —
    // the user can re-instrument once boot() resolves.
    void err;
  }

  const wrappedSpawn = async (
    command: string,
    args: string[] = [],
    options: { cwd?: string; env?: Record<string, string>; output?: boolean } = {},
  ): Promise<SbProcess> => {
    const proc = await container.spawn.call(container, command, args, options);
    const pid = ++pidCounter;
    const cwd = options.cwd ?? defaultCwd;
    const env = options.env ?? {};
    sink.emitEvent({
      kind: 'process.spawn',
      pid,
      argv: [command, ...args],
      env,
      cwd,
    });
    // Hook exit. StackBlitz's WebContainerProcess.exit is a Promise<number>.
    void Promise.resolve(proc.exit)
      .then((code) => {
        sink.emitEvent({ kind: 'process.exit', pid, code });
        opts.onProcessExit?.(pid, code);
      })
      .catch((err) => {
        sink.emitEvent({ kind: 'process.exit', pid, code: -1 });
        opts.onProcessExit?.(pid, -1);
        void err;
      });
    return proc;
  };

  // Use a Proxy so any container method we don't override falls through
  // to the original, including future API additions.
  return new Proxy(container, {
    get(target, prop, receiver) {
      if (prop === 'fs') return wrappedFs;
      if (prop === 'spawn') return wrappedSpawn;
      if (prop === 'mount' && typeof target.mount === 'function') {
        return async (tree: unknown, mountOpts?: { mountPoint?: string }) => {
          await target.mount!.call(target, tree, mountOpts);
          opts.onBulkMutation?.();
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  }) as SbWebContainer;
}

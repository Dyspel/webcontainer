/**
 * QuickJS-backed executeCode — drop-in replacement for the AST
 * transform path when WC_USE_QUICKJS=1.
 *
 * First landing supports `node -e <code>` style snippets:
 *   process.stdout.write / process.stderr.write
 *   process.exit(code)
 *   process.cwd() / process.argv / process.env
 *   console.log / error / warn
 *
 * No require/import graph yet — just enough for integration tests
 * that exercise the spawn → eval → output path. The module loader
 * for full npm packages lands once this integration is green.
 */

import type { KernelRpc } from '../node-runtime.js';
import type { ExecOptions, ExecResult } from '../node-runtime.js';
import { createBuiltins } from '../builtins/index.js';
import { GuestRuntime } from './guest-runtime.js';
import { installVfsRequire } from './vfs-require.js';

export async function executeCodeQuickJS(
  rpc: KernelRpc,
  code: string,
  options: ExecOptions,
): Promise<ExecResult> {
  const rt = await GuestRuntime.create();
  let stdout = '';
  let stderr = '';
  let exitCode = 0;
  let exited = false;

  // Build the TS-side builtin layer with a minimal HandleTracker
  // stub. The QuickJS runtime doesn't use the same handle-refcount
  // model as NodeRuntime, so handles tracked here just no-op.
  const handleCount = { n: 0 };
  const tracker = {
    addHandle: () => { handleCount.n++; },
    removeHandle: () => { handleCount.n--; },
    getCwd: () => options.cwd,
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const builtins = createBuiltins(rpc, tracker as any);
  const builtinRegistry = {
    get: (name: string) => builtins[name],
  };

  try {
    rt.setHostImport('__wcStdoutWrite', {
      invoke: ([data]) => {
        if (typeof data === 'string') {
          stdout += data;
          options.onStdout?.(data);
        }
        return true;
      },
    });
    rt.setHostImport('__wcStderrWrite', {
      invoke: ([data]) => {
        if (typeof data === 'string') {
          stderr += data;
          options.onStderr?.(data);
        }
        return true;
      },
    });
    rt.setHostImport('__wcExit', {
      invoke: ([code]) => {
        exitCode = typeof code === 'number' ? code : 0;
        exited = true;
        // Throw inside guest to unwind. The evalModule promise
        // catch below will see this as a rejection and treat as
        // clean-exit since `exited` is true.
        throw new Error('__wcExit');
      },
    });
    rt.setHostImport('__wcCwd', { invoke: () => options.cwd });
    rt.setHostImport('__wcArgv', { invoke: () => options.argv ?? ['node'] });
    rt.setHostImport('__wcEnv', { invoke: () => options.env ?? {} });

    // Install kernel-backed require() + module loader. Resolution
    // + source reads go through the real VFS via rpc, and
    // builtins (fs/http/etc) are served by the existing TS layer.
    installVfsRequire(rt,
      {
        nodeResolve: (spec, fromDir) => rpc.nodeResolve(spec, fromDir),
        fsReadFileUtf8: (path) => rpc.fsReadFileUtf8(path),
      },
      builtinRegistry,
      options.cwd,
    );

    // Guest globals shim. Installed BEFORE eval so module-top
    // references to process / console work.
    rt.eval(`
      globalThis.process = {
        get cwd() { return () => __host.__wcCwd(); },
        get argv() { return __host.__wcArgv(); },
        get env() { return __host.__wcEnv(); },
        get platform() { return 'linux'; },
        get version() { return 'v20.0.0'; },
        exit(code) { __host.__wcExit(code || 0); },
        stdout: {
          write(data) { return __host.__wcStdoutWrite(String(data)); },
        },
        stderr: {
          write(data) { return __host.__wcStderrWrite(String(data)); },
        },
      };
      // process.cwd is a method, not a getter — override above
      // gave a getter that returns a fn. Replace with the fn
      // directly so process.cwd() works.
      process.cwd = () => __host.__wcCwd();
      globalThis.console = {
        log: (...args) => __host.__wcStdoutWrite(args.map(String).join(' ') + '\\n'),
        error: (...args) => __host.__wcStderrWrite(args.map(String).join(' ') + '\\n'),
        warn: (...args) => __host.__wcStderrWrite(args.map(String).join(' ') + '\\n'),
        info: (...args) => __host.__wcStdoutWrite(args.map(String).join(' ') + '\\n'),
        debug: (...args) => __host.__wcStderrWrite(args.map(String).join(' ') + '\\n'),
      };
    `);

    await rt.evalModule(code, '<eval>');
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    // `__wcExit` throws are expected — user called process.exit.
    if (!exited && !msg.includes('__wcExit')) {
      stderr += msg + '\n';
      exitCode = 1;
      options.onStderr?.(msg + '\n');
    }
  } finally {
    rt.dispose();
  }

  return { exitCode, stdout, stderr };
}

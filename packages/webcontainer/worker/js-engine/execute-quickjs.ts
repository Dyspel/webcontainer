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

    // ---- Timers ------------------------------------------------
    // Host-managed timer ids so the guest can clear/cancel. Map
    // numeric guest-side id → host-side id returned by the
    // underlying setTimeout/setInterval. Guests always see
    // numeric ids even when the host returns an opaque token.
    const timers = new Map<number, ReturnType<typeof setTimeout>>();
    let nextTimerId = 1;

    rt.setHostImport('__wcSetTimeout', {
      invoke: ([cb, ms]) => {
        const id = nextTimerId++;
        const fn = cb as (() => void) | undefined;
        timers.set(id, setTimeout(() => {
          timers.delete(id);
          if (typeof fn === 'function') {
            try { fn(); } catch (e) {
              stderr += (e instanceof Error ? e.message : String(e)) + '\n';
            }
          }
        }, (ms as number) || 0));
        return id;
      },
    });
    rt.setHostImport('__wcSetInterval', {
      invoke: ([cb, ms]) => {
        const id = nextTimerId++;
        const fn = cb as (() => void) | undefined;
        timers.set(id, setInterval(() => {
          if (typeof fn === 'function') {
            try { fn(); } catch (e) {
              stderr += (e instanceof Error ? e.message : String(e)) + '\n';
            }
          }
        }, (ms as number) || 0));
        return id;
      },
    });
    rt.setHostImport('__wcClearTimer', {
      invoke: ([id]) => {
        const token = timers.get(id as number);
        if (token !== undefined) {
          clearTimeout(token as ReturnType<typeof setTimeout>);
          timers.delete(id as number);
        }
        return undefined;
      },
    });

    // ---- Web globals (URL/TextEncoder/etc. via eval of polyfills) -
    // Simpler than full host-bridge routing: ship the browser
    // implementations as guest-side JS. QuickJS doesn't have any
    // of these, so we install minimal spec-compliant versions.
    rt.eval(`
      globalThis.setTimeout = (cb, ms) => __host.__wcSetTimeout(cb, ms || 0);
      globalThis.setInterval = (cb, ms) => __host.__wcSetInterval(cb, ms || 0);
      globalThis.clearTimeout = (id) => __host.__wcClearTimer(id);
      globalThis.clearInterval = (id) => __host.__wcClearTimer(id);
      globalThis.setImmediate = (cb) => __host.__wcSetTimeout(cb, 0);
      globalThis.clearImmediate = (id) => __host.__wcClearTimer(id);
      globalThis.queueMicrotask = (cb) => Promise.resolve().then(cb);

      // TextEncoder/Decoder — UTF-8 only, adequate for npm code.
      globalThis.TextEncoder = class {
        get encoding() { return 'utf-8'; }
        encode(input) {
          if (typeof input !== 'string') input = String(input ?? '');
          const out = [];
          for (let i = 0; i < input.length; i++) {
            let c = input.charCodeAt(i);
            if (c >= 0xd800 && c <= 0xdbff && i + 1 < input.length) {
              const c2 = input.charCodeAt(i + 1);
              if (c2 >= 0xdc00 && c2 <= 0xdfff) {
                c = 0x10000 + ((c - 0xd800) << 10) + (c2 - 0xdc00);
                i++;
              }
            }
            if (c < 0x80) out.push(c);
            else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
            else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
            else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
          }
          return new Uint8Array(out);
        }
      };
      globalThis.TextDecoder = class {
        constructor(enc) { this.encoding = (enc || 'utf-8').toLowerCase(); }
        decode(bytes) {
          if (!bytes) return '';
          const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes.buffer || bytes);
          let result = '';
          let i = 0;
          while (i < arr.length) {
            let c = arr[i++];
            if (c < 0x80) { result += String.fromCharCode(c); }
            else if (c < 0xc0) continue;
            else if (c < 0xe0) result += String.fromCharCode(((c & 0x1f) << 6) | (arr[i++] & 0x3f));
            else if (c < 0xf0) result += String.fromCharCode(((c & 0x0f) << 12) | ((arr[i++] & 0x3f) << 6) | (arr[i++] & 0x3f));
            else {
              const cp = ((c & 0x07) << 18) | ((arr[i++] & 0x3f) << 12) | ((arr[i++] & 0x3f) << 6) | (arr[i++] & 0x3f);
              const cc = cp - 0x10000;
              result += String.fromCharCode(0xd800 + (cc >> 10), 0xdc00 + (cc & 0x3ff));
            }
          }
          return result;
        }
      };
    `);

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
      globalThis.process.nextTick = (cb, ...args) => Promise.resolve().then(() => cb(...args));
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

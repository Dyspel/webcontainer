/**
 * VFS-backed require()/import loader for the QuickJS runtime,
 * bridging three layers:
 *   - Kernel RPC (VFS + node-resolve)
 *   - Existing TS builtin modules (fs/http/net/crypto/etc.)
 *   - Guest QuickJS context
 *
 * Four call shapes handled:
 *   1. Sync method:  fs.readFileSync(path) → host returns value
 *   2. Async method: fs.promises.readFile(path) → host returns a
 *      guest-side Promise backed by ctx.newPromise() that settles
 *      when the underlying host Promise does
 *   3. Class construct: new http.Server() → host instantiates,
 *      returns an opaque handle the guest wraps; subsequent method
 *      calls route through __wcInstanceCall(id, method, args)
 *   4. Instance method: server.listen(port) → __wcInstanceCall
 *      looks up the held instance, invokes the method
 *
 * Instance lifetimes: host holds a Map<number, instance>. Guest
 * calls __wcInstanceRelease when wrappers get GC'd (best effort;
 * finalization isn't guaranteed in QuickJS, so the map can grow
 * during a session — cleared on runtime dispose).
 */

import type { GuestRuntime } from './guest-runtime.js';

export interface KernelAccess {
  nodeResolve: (spec: string, fromDir: string) => { type: string; path?: string };
  fsReadFileUtf8: (path: string) => string;
}

export interface BuiltinRegistry {
  get: (name: string) => unknown;
}

interface Snapshot {
  methods: string[];
  asyncMethods: string[];
  classes: string[];
  values: Record<string, unknown>;
  nested: Record<string, Snapshot>;
}

export function installVfsRequire(
  rt: GuestRuntime,
  kernel: KernelAccess,
  builtins: BuiltinRegistry,
  initialCwd: string,
): void {
  const builtinSnapshots = new Map<string, Snapshot | null>();
  // Instance handles — host keeps real live objects here; guest
  // wrappers reference them by numeric id.
  const instances = new Map<number, unknown>();
  let nextInstanceId = 1;

  // --- resolver + snapshot + per-call dispatch ---------------------

  rt.setHostImport('__wcVfsResolve', {
    invoke: ([spec, fromDir]) => {
      const s = spec as string;
      const from = (fromDir as string) || initialCwd;
      const cleanSpec = s.startsWith('node:') ? s.slice(5) : s;
      const res = kernel.nodeResolve(cleanSpec, from);
      if (res.type === 'builtin') return { kind: 'builtin', name: cleanSpec };
      if (res.type === 'file' && res.path) {
        try {
          return { kind: 'source', path: res.path, source: kernel.fsReadFileUtf8(res.path) };
        } catch (err) {
          return { kind: 'notfound', spec: s, detail: err instanceof Error ? err.message : String(err) };
        }
      }
      return { kind: 'notfound', spec: s };
    },
  });

  rt.setHostImport('__wcBuiltinSnapshot', {
    invoke: ([name]) => {
      const n = name as string;
      if (builtinSnapshots.has(n)) return builtinSnapshots.get(n);
      const mod = builtins.get(n);
      const snapshot = snapshotHostModule(n, mod);
      builtinSnapshots.set(n, snapshot);
      return snapshot;
    },
  });

  /** Walk a dotted module path (e.g. "fs.promises") to the real
   *  host object. */
  function resolveHostNamespace(modulePath: string): Record<string, unknown> | null {
    const segments = modulePath.split('.');
    let mod: unknown = builtins.get(segments[0]);
    for (let i = 1; i < segments.length && mod; i++) {
      mod = (mod as Record<string, unknown>)[segments[i]];
    }
    return mod as Record<string, unknown> | null;
  }

  rt.setHostImport('__wcBuiltinCall', {
    invoke: ([modulePath, method, args]) => {
      const mod = resolveHostNamespace(modulePath as string);
      if (!mod || typeof mod[method as string] !== 'function') {
        throw new Error(`Builtin ${modulePath}.${method} is not a function`);
      }
      return (mod[method as string] as (...a: unknown[]) => unknown)(...(args as unknown[]));
    },
  });

  /** Async host-call: returns a guest-side Promise that settles
   *  when the underlying host Promise does. For builtins whose
   *  methods are declared async in the snapshot. */
  rt.setHostImport('__wcBuiltinCallAsync', {
    invoke: ([modulePath, method, args]) => {
      const mod = resolveHostNamespace(modulePath as string);
      if (!mod || typeof mod[method as string] !== 'function') {
        throw new Error(`Async builtin ${modulePath}.${method} is not a function`);
      }
      const result = (mod[method as string] as (...a: unknown[]) => unknown)(...(args as unknown[]));
      // Return the raw result; the guest wrapper turned it into
      // a Promise already if appropriate. For Promises we
      // allow them to settle as-is via the guest's await chain.
      return result;
    },
  });

  rt.setHostImport('__wcNewInstance', {
    invoke: ([modulePath, className, ctorArgs]) => {
      const mod = resolveHostNamespace(modulePath as string);
      const ctor = mod?.[className as string] as (new (...a: unknown[]) => unknown) | undefined;
      if (typeof ctor !== 'function') {
        throw new Error(`Class ${modulePath}.${className} is not a constructor`);
      }
      const instance = new ctor(...(ctorArgs as unknown[]));
      const id = nextInstanceId++;
      instances.set(id, instance);
      return id;
    },
  });

  rt.setHostImport('__wcInstanceCall', {
    invoke: ([id, method, args]) => {
      const inst = instances.get(id as number) as Record<string, unknown> | undefined;
      if (!inst) throw new Error(`Instance ${id} not found (released?)`);
      const fn = inst[method as string];
      if (typeof fn !== 'function') {
        throw new Error(`Instance method '${method}' is not a function on instance ${id}`);
      }
      return (fn as (...a: unknown[]) => unknown).apply(inst, args as unknown[]);
    },
  });

  rt.setHostImport('__wcInstanceGet', {
    invoke: ([id, prop]) => {
      const inst = instances.get(id as number) as Record<string, unknown> | undefined;
      if (!inst) throw new Error(`Instance ${id} not found (released?)`);
      const v = inst[prop as string];
      if (typeof v === 'function') {
        // Functions can't round-trip through JSON — return a
        // sentinel the guest uses to construct a method caller
        // that routes back via __wcInstanceCall.
        return { __wcKind: 'method' };
      }
      return v;
    },
  });

  rt.setHostImport('__wcInstanceSet', {
    invoke: ([id, prop, value]) => {
      const inst = instances.get(id as number) as Record<string, unknown> | undefined;
      if (!inst) throw new Error(`Instance ${id} not found (released?)`);
      inst[prop as string] = value;
      return undefined;
    },
  });

  rt.setHostImport('__wcInstanceRelease', {
    invoke: ([id]) => {
      instances.delete(id as number);
      return undefined;
    },
  });

  // --- guest-side proxy factory ------------------------------------

  rt.eval(`
    (function() {
      const cache = {};
      const builtinCache = {};

      // Promise-returning async method: invoke host, if it returned
      // a thenable, wire it to a fresh Promise. If it was a plain
      // value, resolve immediately.
      function asyncCall(modulePath, method, args) {
        return new Promise((resolve, reject) => {
          try {
            const res = __host.__wcBuiltinCallAsync(modulePath, method, args);
            if (res && typeof res.then === 'function') {
              res.then(resolve, reject);
            } else {
              resolve(res);
            }
          } catch (e) {
            reject(e);
          }
        });
      }

      // Guest-side Instance wrapper for a host class. Holds
      // __wcHostId; method/prop accesses forward to the host.
      function makeInstance(id, className) {
        const wrapper = {
          __wcHostId: id,
          __wcClassName: className,
        };
        // Prop getter/setter via a Proxy so instance.foo reads/
        // writes through to the real host instance. Methods
        // auto-bind via __wcInstanceCall on first access.
        return new Proxy(wrapper, {
          get(target, prop) {
            if (prop === '__wcHostId') return id;
            if (prop === '__wcClassName') return className;
            if (prop === 'then' || typeof prop === 'symbol') {
              return undefined;
            }
            const hostVal = __host.__wcInstanceGet(id, String(prop));
            // Host marks function-valued props with a sentinel so
            // the guest builds a method caller that routes back
            // via __wcInstanceCall.
            if (hostVal && hostVal.__wcKind === 'method') {
              return (...args) => __host.__wcInstanceCall(id, String(prop), args);
            }
            return hostVal;
          },
          set(target, prop, value) {
            __host.__wcInstanceSet(id, String(prop), value);
            return true;
          },
          has(target, prop) {
            // Defensive; most code checks prop via typeof !== 'undefined'.
            return true;
          },
        });
      }

      function buildProxy(name, snap) {
        if (!snap) return {};
        const proxy = {};
        for (const key of snap.methods || []) {
          proxy[key] = (...args) => __host.__wcBuiltinCall(name, key, args);
        }
        for (const key of snap.asyncMethods || []) {
          proxy[key] = (...args) => asyncCall(name, key, args);
        }
        for (const [key, val] of Object.entries(snap.values || {})) {
          proxy[key] = val;
        }
        for (const className of snap.classes || []) {
          // Expose the class as a constructible function. Guest
          // does: new proxy.EventEmitter(). Ctor args cross the
          // bridge, host news-up, returns an instance id, guest
          // gets a Proxy wrapper.
          proxy[className] = function (...ctorArgs) {
            const id = __host.__wcNewInstance(name, className, ctorArgs);
            return makeInstance(id, className);
          };
          // Set .name so guest-side identity tests work.
          try { Object.defineProperty(proxy[className], 'name', { value: className }); } catch {}
        }
        for (const [subKey, subSnap] of Object.entries(snap.nested || {})) {
          proxy[subKey] = buildProxy(name + '.' + subKey, subSnap);
        }
        return proxy;
      }

      function buildBuiltin(name) {
        if (builtinCache[name]) return builtinCache[name];
        const snap = __host.__wcBuiltinSnapshot(name);
        const proxy = buildProxy(name, snap);
        builtinCache[name] = proxy;
        return proxy;
      }

      function makeRequire(fromDir) {
        return function require(spec) {
          if (cache[spec]) return cache[spec];
          const res = __host.__wcVfsResolve(spec, fromDir);
          if (res.kind === 'builtin') {
            const mod = buildBuiltin(res.name);
            cache[spec] = mod;
            return mod;
          }
          if (res.kind === 'source') {
            if (cache[res.path]) return cache[res.path];
            const mod = { exports: {} };
            const exports = mod.exports;
            cache[res.path] = mod.exports;
            const moduleDir = res.path.slice(0, res.path.lastIndexOf('/')) || '/';
            const childRequire = makeRequire(moduleDir);
            try {
              (new Function('module', 'exports', 'require', '__dirname', '__filename', res.source))(
                mod, exports, childRequire, moduleDir, res.path
              );
            } catch (e) {
              throw new Error("Failed to load '" + spec + "' from '" + fromDir + "': " + e.message);
            }
            cache[res.path] = mod.exports;
            return mod.exports;
          }
          throw new Error("Cannot find module '" + spec + "' (from " + fromDir + ")");
        };
      }
      globalThis.require = makeRequire('${initialCwd}');
      globalThis.__wcMakeRequire = makeRequire;
    })();
  `);
}

/**
 * Snapshot a host builtin into { methods, asyncMethods, classes,
 * values, nested }. Decides whether a function is a class by
 * checking Function.prototype heritage (class expressions have
 * a non-empty prototype with a constructor whose prototype
 * property is NOT the Object prototype). Functions on an object
 * get categorized as async if they're native async (returns a
 * Promise) — we don't have a reliable way to detect that from
 * the function declaration alone, so instead we maintain a small
 * per-module hint map for the stdlib.
 */
// Known async method hints — methods whose call returns a Promise.
// Keyed by dotted module path. When a method appears here it's
// projected into the `asyncMethods` bucket so the guest wraps it
// in a Promise-materialising caller.
const ASYNC_HINTS: Record<string, string[]> = {
  'fs.promises': ['readFile', 'writeFile', 'appendFile', 'readdir', 'stat', 'lstat', 'access', 'unlink', 'mkdir', 'rmdir', 'rm', 'copyFile', 'rename', 'realpath', 'readlink', 'symlink', 'chmod', 'chown', 'utimes', 'truncate', 'open'],
  'dns.promises': ['lookup', 'resolve', 'resolve4', 'resolve6', 'reverse'],
  'timers.promises': ['setTimeout', 'setImmediate', 'setInterval'],
};

function snapshotHostModule(name: string, mod: unknown, depth = 3): Snapshot | null {
  // Allow functions here too — Node's `events` module IS the
  // EventEmitter class with static props attached
  // (`Object.assign(EventEmitter, { EventEmitter, once, ... })`).
  // Ignoring functions treats such modules as empty.
  if (!mod || (typeof mod !== 'object' && typeof mod !== 'function')) return null;
  const methods: string[] = [];
  const asyncMethods: string[] = [];
  const classes: string[] = [];
  const values: Record<string, unknown> = {};
  const nested: Record<string, Snapshot> = {};
  const asyncHints = new Set(ASYNC_HINTS[name] ?? []);

  for (const key of Object.keys(mod)) {
    let v: unknown;
    try { v = (mod as Record<string, unknown>)[key]; } catch { continue; }
    if (typeof v === 'function') {
      if (isLikelyClass(v as (...a: unknown[]) => unknown)) {
        classes.push(key);
      } else if (asyncHints.has(key)) {
        asyncMethods.push(key);
      } else {
        methods.push(key);
      }
    } else if (v === null || v === undefined) {
      values[key] = v;
    } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      values[key] = v;
    } else if (typeof v === 'object' && depth > 0) {
      const sub = snapshotHostModule(`${name}.${key}`, v, depth - 1);
      if (sub && (sub.methods.length > 0 || sub.classes.length > 0 || Object.keys(sub.nested).length > 0 || sub.asyncMethods.length > 0)) {
        nested[key] = sub;
      } else {
        values[key] = undefined;
      }
    }
  }
  return { methods, asyncMethods, classes, values, nested };
}

/** Heuristic: class declarations have a .prototype whose own
 *  property set is non-empty (the class body's methods), OR a
 *  prototype whose constructor points back at fn AND whose
 *  descriptor isn't writable. Classes are also typically
 *  UpperCamelCase but we don't rely on naming. */
function isLikelyClass(fn: (...a: unknown[]) => unknown): boolean {
  try {
    const proto = (fn as { prototype?: unknown }).prototype;
    if (!proto || typeof proto !== 'object') return false;
    // Arrow functions have no .prototype, skipped above.
    // Regular functions have a default prototype with just
    // `constructor`. Classes typically have more own keys.
    const ownKeys = Object.getOwnPropertyNames(proto).filter((k) => k !== 'constructor');
    if (ownKeys.length > 0) return true;
    // ES6 class declarations can't be called without `new`. Try
    // calling; if it throws, it's a class.
    try {
      (fn as () => void)();
      return false;
    } catch (e) {
      const msg = e instanceof Error ? e.message : '';
      if (/without.*new|cannot be invoked without/i.test(msg)) return true;
      return false;
    }
  } catch {
    return false;
  }
}

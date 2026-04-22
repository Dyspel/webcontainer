/**
 * VFS-backed require()/import loader for the QuickJS runtime.
 *
 * Bridges two worlds:
 *   - The kernel's RPC-exposed VFS + node-resolve (same as the
 *     legacy runtime's `require()` uses)
 *   - The existing TS builtin layer (fs/http/net/crypto/etc)
 *
 * When a guest inside QuickJS does `require('fs')`:
 *   - Runs through installRequire() below
 *   - Dispatched via __host.__wcVfsResolve which returns a sentinel
 *   - Guest-side require turns it into the host's builtin fs module
 *     (whose methods are themselves host-imports)
 *
 * When a guest does `require('./foo.js')` or `require('lodash')`:
 *   - Kernel resolver returns an absolute VFS path
 *   - Host reads UTF-8 content, hands it to the guest
 *   - Guest evaluates it in a CJS harness, caches the exports
 */

import type { GuestRuntime } from './guest-runtime.js';

export interface KernelAccess {
  /** Resolve a specifier against a base directory. Returns the
   *  absolute VFS path + kind (file|builtin|notFound). */
  nodeResolve: (spec: string, fromDir: string) => { type: string; path?: string };
  /** Read a file's UTF-8 content from the VFS. */
  fsReadFileUtf8: (path: string) => string;
}

export interface BuiltinRegistry {
  /** Returns the host-side builtin module for `name` (e.g. 'fs',
   *  'http', 'net'). Returns undefined for unknown builtins. */
  get: (name: string) => unknown;
}

/**
 * Install a kernel-backed `require()` on the guest's globalThis.
 * Each module loaded through it gets its own `require` bound to its
 * own directory (closure-based per-module require, matches Node).
 *
 * For builtin modules (fs, path, http, etc.), the loader calls into
 * the host's TS builtin layer and exposes its methods as a host-
 * side proxy. The guest gets real behavior, not stubs.
 */
export function installVfsRequire(
  rt: GuestRuntime,
  kernel: KernelAccess,
  builtins: BuiltinRegistry,
  initialCwd: string,
): void {
  // Track each imported builtin by name so we only wrap the host-
  // side once per module. The wrap pattern: on first require,
  // we grab the host module and project its methods as a JSON-
  // serialisable view the guest can hold references to.
  const builtinSnapshots = new Map<string, unknown>();

  rt.setHostImport('__wcVfsResolve', {
    invoke: ([spec, fromDir]) => {
      const s = spec as string;
      const from = (fromDir as string) || initialCwd;
      const cleanSpec = s.startsWith('node:') ? s.slice(5) : s;
      const res = kernel.nodeResolve(cleanSpec, from);
      if (res.type === 'builtin') {
        return { kind: 'builtin', name: cleanSpec };
      }
      if (res.type === 'file' && res.path) {
        try {
          const source = kernel.fsReadFileUtf8(res.path);
          return { kind: 'source', path: res.path, source };
        } catch (err) {
          return {
            kind: 'notfound',
            spec: s,
            detail: err instanceof Error ? err.message : String(err),
          };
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

  // Host-side method dispatcher: guest's builtin proxy calls
  //   __host.__wcBuiltinCall('fs', 'readFileSync', [path, encoding])
  //   __host.__wcBuiltinCall('fs.promises', 'readFile', [path])
  // Dotted `module` path walks the host-side object graph for
  // nested namespaces (fs.promises, path.posix, etc.).
  rt.setHostImport('__wcBuiltinCall', {
    invoke: ([modulePath, method, args]) => {
      const mp = modulePath as string;
      const m = method as string;
      const segments = mp.split('.');
      let mod: unknown = builtins.get(segments[0]);
      for (let i = 1; i < segments.length && mod; i++) {
        mod = (mod as Record<string, unknown>)[segments[i]];
      }
      const asRecord = mod as Record<string, unknown> | undefined;
      if (!asRecord || typeof asRecord[m] !== 'function') {
        throw new Error(`Builtin ${mp}.${m} is not a function`);
      }
      return (asRecord[m] as (...a: unknown[]) => unknown)(...(args as unknown[]));
    },
  });

  // Install the guest-side require closure factory.
  rt.eval(`
    (function() {
      const cache = {};
      const builtinCache = {};
      function buildProxy(name, snap) {
        if (!snap) return {};
        const proxy = {};
        for (const key of snap.methods || []) {
          proxy[key] = (...args) => __host.__wcBuiltinCall(name, key, args);
        }
        for (const [key, val] of Object.entries(snap.values || {})) {
          proxy[key] = val;
        }
        // Recursively project sub-namespaces (fs.promises,
        // path.posix, etc.). Sub-calls land at
        // __wcBuiltinCall(name + '.' + subKey, method, args).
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
 * Flatten a host builtin module into a JSON-serialisable descriptor:
 *   { methods: [name...], values: { name: serializableValue } }
 * Methods reach back through __wcBuiltinCall; scalar values are
 * inlined. Nested namespaces (e.g. fs.promises) aren't supported
 * in this first landing — the guest sees them as undefined and we
 * add them as specific carve-outs when a probe needs them.
 */
interface Snapshot {
  methods: string[];
  values: Record<string, unknown>;
  nested: Record<string, Snapshot>;
}

function snapshotHostModule(
  name: string,
  mod: unknown,
  depth = 2,
): Snapshot | null {
  if (!mod || typeof mod !== 'object') return null;
  const methods: string[] = [];
  const values: Record<string, unknown> = {};
  const nested: Record<string, Snapshot> = {};
  for (const key of Object.keys(mod)) {
    // Bail on lazy getters that throw — some builtins defensively
    // throw on property access before init.
    let v: unknown;
    try { v = (mod as Record<string, unknown>)[key]; } catch { continue; }
    if (typeof v === 'function') {
      methods.push(key);
    } else if (v === null || typeof v === 'undefined') {
      values[key] = v;
    } else if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      values[key] = v;
    } else if (typeof v === 'object' && depth > 0) {
      // Recurse into sub-namespaces (fs.promises, path.posix, url,
      // etc.). Bounded depth so circular or enormous graphs don't
      // explode — 2 levels covers every Node stdlib shape I know of.
      const sub = snapshotHostModule(`${name}.${key}`, v, depth - 1);
      if (sub && (sub.methods.length > 0 || Object.keys(sub.nested).length > 0)) {
        nested[key] = sub;
      } else {
        values[key] = undefined;
      }
    }
  }
  return { methods, values, nested };
}

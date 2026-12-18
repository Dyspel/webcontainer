/**
 * Per-runtime hoist of host globals onto `globalThis` so module bodies
 * eval'd through the CJS wrapper see the values they expect.
 *
 * Three reasons we can't hoist these once at boot:
 *   1. Multiple runtimes share the same realm. The "current" runtime's
 *      `process` / `console` / Buffer must win on every eval, so we
 *      re-hoist before each module body runs.
 *   2. Bundled deps (Next.js's @edge-runtime/primitives → undici)
 *      do `class File extends Blob` at module top level; if Blob isn't
 *      on globalThis at parse time the eval throws.
 *   3. Buffer needs to come from THIS runtime's buffer module — the
 *      wrapper IIFE used to take it as a formal parameter, but
 *      strict-mode collisions with `const Buffer = …` in third-party
 *      bundles forced it onto globalThis instead.
 *
 * Pure side effects on globalThis. Idempotent: no-ops once a name is
 * already set to the desired value.
 */

import { installRelayFetch } from './builtins/outbound-fetch.js';
import { installWasmSyncShim } from './builtins/wasm-precompile.js';
import { installWasmMainWait } from './builtins/wasm-main-wait.js';
import { sharesRealmWithNodeHost } from './host-realm.js';

/**
 * Modern Web/Node 18+ globals that bundled packages routinely assume
 * are present at module-top-level eval time. Hoisted from the host
 * runtime's globalThis when the guest scope hasn't already shadowed
 * them.
 */
const HOST_GLOBALS_TO_HOIST: readonly string[] = [
  'Blob', 'File', 'FormData', 'Headers', 'Request', 'Response',
  'AbortController', 'AbortSignal', 'crypto', 'fetch',
  'TextEncoder', 'TextDecoder', 'URL', 'URLSearchParams',
  'ReadableStream', 'WritableStream', 'TransformStream',
  'WeakRef',
  // WebSocket — needed by worker/builtins/tls.ts to reach the
  // WC_TLS_RELAY_URL. Node 22+ has WebSocket as a host global;
  // browser Workers have it natively. The hoist ensures guest
  // code (and our own builtins that read globalThis.WebSocket)
  // see it regardless of which realm we ended up in.
  'WebSocket', 'CloseEvent', 'MessageEvent',
];

export interface RuntimeAmbients {
  /** This runtime's `process` polyfill. */
  process: unknown;
  /** This runtime's `console` polyfill. */
  console: unknown;
  /** This runtime's buffer module (or undefined if not loaded). */
  buffer?: { Buffer?: unknown };
}

/**
 * Apply the per-runtime hoists. Call right before invoking the wrapper
 * IIFE for a module body — every required module gets the latest
 * runtime's view of `process` / `console` / Buffer / Web globals.
 */
export function applyRuntimeAmbients(ambients: RuntimeAmbients): void {
  const gg = globalThis as Record<string, unknown>;

  // Hoist this runtime's Buffer impl IF nobody else has set it. We
  // intentionally don't overwrite a previously-set Buffer — that would
  // surprise host code that injected its own.
  if (ambients.buffer?.Buffer && !gg.Buffer) {
    gg.Buffer = ambients.buffer.Buffer;
  }

  // process / console MUST point at this runtime's polyfills so module
  // bodies see the right stdout/stderr writers and exit hook. Plain
  // assignment throws in strict mode when guest code from a PRIOR
  // runtime defined the property non-writable (seen in the in-realm
  // framework matrix: a fixture's node_modules polyfill locked
  // `globalThis.process`, and every later framework boot died with
  // "Cannot assign to read only property 'process'"). Fall back to
  // defineProperty; if the property is also non-configurable there is
  // nothing more we can do in-realm — leave it and let the module see
  // the previous runtime's shim rather than crash the boot.
  const setAmbient = (key: 'process' | 'console', value: unknown): void => {
    if (gg[key] === value) return;
    try {
      gg[key] = value;
      if (gg[key] === value) return;
    } catch { /* read-only data property — try defineProperty */ }
    try {
      Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
    } catch { /* non-configurable — unfixable in-realm */ }
  };
  // In a realm shared with a Node host, globalThis.process and console are
  // dispatchers that already resolve to the running guest (host-realm.ts);
  // replacing them here would hand the host the guest's for good.
  if (!sharesRealmWithNodeHost()) {
    setAmbient('process', ambients.process);
    setAmbient('console', ambients.console);
  }

  // Common alias `global` for Node compat.
  if (!gg.global) gg.global = globalThis;

  // `globalThis.Bare` — minimal stub for the Bare/Pear runtime
  // ambient. The bare-* family of packages (bare-path, bare-fs,
  // bare-url, bare-module, bare-process, …) read `Bare.platform` /
  // `Bare.Addon.host` / `Bare.argv` at module top-level outside any
  // try/catch, so an undefined `Bare` global throws ReferenceError
  // before `require()` returns. We provide just enough surface for
  // module loading to complete; methods that would actually exercise
  // the Bare runtime (Bare.exit, Bare.Addon.load) are no-ops or
  // return undefined. Mirrors the require.addon stub philosophy in
  // worker/node-runtime.ts.
  if (!gg.Bare) {
    const noop = () => undefined;
    gg.Bare = {
      platform: 'linux',
      arch: 'x64',
      argv: [],
      version: '1.0.0',
      versions: { bare: '1.0.0' },
      exitCode: 0,
      exit: noop,
      suspend: noop,
      resume: noop,
      Addon: new Proxy({ host: 'linux-x64' } as Record<string, unknown>, {
        get(target, prop) {
          if (prop in target) return target[prop as string];
          // Default methods (resolve/load) return undefined; that's
          // what bare-module's `try { return Bare.Addon.resolve(...) }`
          // branches expect when no addon is found.
          return noop;
        },
      }),
    };
  }

  // Web globals — only hoist if NOT already set, so the host's choice
  // of polyfill (or the platform's native impl) wins over redundant
  // re-assignment.
  for (const name of HOST_GLOBALS_TO_HOIST) {
    if (gg[name] === undefined) {
      const hostValue = (globalThis as Record<string, unknown>)[name];
      if (hostValue !== undefined) gg[name] = hostValue;
    }
  }

  // Guest `fetch` must consult the P4a outbound relay, exactly as
  // node:http/node:https already do. Without this the relay covers only half
  // the outbound surface, and every browser-targeted HTTP client (axios's
  // browser build, ky, supabase-js) silently bypasses it. Idempotent, and a
  // straight pass-through when no handler is installed.
  installRelayFetch();

  // B9: guest code that synchronously compiles a >8MB wasm binary (Next's
  // swc-wasm-nodejs is 55.7MB) is refused by Chromium on a main thread, and
  // our guest always runs on one. This lets such a compile be served from a
  // module pre-compiled during the async import() that loaded the package.
  // A cache miss falls through to the original constructor unchanged.
  installWasmMainWait(); // first: the sync shim wraps the Module this installs
  installWasmSyncShim();

}

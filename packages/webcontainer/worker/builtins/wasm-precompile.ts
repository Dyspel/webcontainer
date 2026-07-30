/**
 * Make an oversized SYNCHRONOUS `new WebAssembly.Module(bytes)` succeed on a
 * main thread, by compiling the bytes asynchronously *before* the guest
 * reaches that call and serving the constructor from a cache.
 *
 * WHY (B9). `@next/swc-wasm-nodejs/wasm.js` is wasm-bindgen's *nodejs*
 * target, so its module body ends with:
 *
 *     const bytes = require('fs').readFileSync(path);   // 55,710,470 bytes
 *     const wasmModule = new WebAssembly.Module(bytes);
 *     const wasmInstance = new WebAssembly.Instance(wasmModule, imports);
 *
 * Chromium refuses a synchronous compile larger than 8MB on a main thread.
 * Our guest always runs on one — isolated mode is an opaque-origin *iframe*,
 * and an iframe's scripts share the renderer main thread — so Next only
 * worked because the harness launched Chromium with
 * `--enable-features=WebAssemblyUnlimitedSyncCompilation`. No stock browser
 * has that flag, which made every Next ✓ conditional on a non-default
 * browser. That target emits no async init, so "call the package's async
 * entry point instead" is not available; there isn't one.
 *
 * MEASURED, not assumed (tests/p11a-wasm-sync-compile-physics.test.ts, stock
 * Chromium, flag asserted absent):
 *   - sync `new WebAssembly.Module(12MB)` on the main thread → RangeError
 *   - async `WebAssembly.compile(12MB)` on the main thread → OK, unrestricted
 *   - sync compile inside a Worker → OK
 *   - a compiled Module survives structured clone and stays usable
 *
 * The second line is the one this module exploits: async compile has no size
 * ceiling, so no Worker and no structured clone are needed. If the bytes are
 * compiled during the `await import(...)` that loads the package, the
 * synchronous constructor a moment later can hand back the finished Module.
 *
 * SCOPE, deliberately narrow:
 *   - Pre-warming only happens at dynamic-import boundaries, the only async
 *     window before a CJS module body runs. A plain synchronous
 *     `require()` of such a package is NOT covered and still throws exactly
 *     as before. Next reaches swc through `await import()`
 *     (next/dist/build/swc/index.js:692), which is why this works there.
 *   - On a cache miss the original constructor runs unchanged, so behaviour
 *     with no pre-warm is byte-identical to before this module existed.
 *   - Only buffers over the 8MB ceiling are cached; small modules compile
 *     synchronously just fine and must not pay for a fingerprint.
 */

/** Chromium's synchronous main-thread compile ceiling. */
export const SYNC_COMPILE_LIMIT = 8 * 1024 * 1024;

/** Marker so repeated installs don't wrap the wrapper. */
const SHIM_MARK = '__wc_wasmSyncShimInstalled';

/** fingerprint → compiled module. */
const compiled = new Map<string, WebAssembly.Module>();

type BytesLike = ArrayBuffer | ArrayBufferView;

/** Normalise the many shapes `new WebAssembly.Module()` accepts. */
function toBytes(src: unknown): Uint8Array | null {
  if (src instanceof Uint8Array) return src;
  if (ArrayBuffer.isView(src)) {
    const v = src as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  if (src instanceof ArrayBuffer) return new Uint8Array(src);
  return null;
}

/**
 * Cheap content key. Hashing 55MB on the critical path would cost more than
 * the compile we're avoiding, so we sample: length plus bytes at fixed
 * fractions. Collisions would need two same-length wasm binaries agreeing at
 * every sampled offset; a miss is safe anyway (falls through to the real
 * constructor), and a false hit is not reachable in practice because the only
 * entries are ones we pre-warmed from the very file about to be read.
 */
function fingerprint(bytes: Uint8Array): string {
  const n = bytes.byteLength;
  const parts: number[] = [n];
  const samples = 32;
  for (let i = 0; i < samples; i++) {
    const idx = Math.floor((n - 1) * (i / (samples - 1)));
    parts.push(bytes[idx]);
  }
  return parts.join(',');
}

/**
 * Compile `bytes` asynchronously and remember it for a later synchronous
 * `new WebAssembly.Module(sameBytes)`. No-op for buffers under the ceiling.
 * Never throws — a failed pre-warm just means the sync path behaves as before.
 */
export async function precompileWasm(src: BytesLike, path = '<anonymous>'): Promise<boolean> {
  const bytes = toBytes(src);
  if (!bytes || bytes.byteLength <= SYNC_COMPILE_LIMIT) return false;
  const key = fingerprint(bytes);
  if (compiled.has(key)) return true;
  let ok = false;
  try {
    // Cast: a VFS-backed view may sit on a SharedArrayBuffer, which the DOM
    // types exclude from BufferSource even though the engine compiles it fine.
    const mod = await WebAssembly.compile(bytes as unknown as BufferSource);
    compiled.set(key, mod);
    ok = true;
  } catch {
    ok = false; // invalid wasm, OOM, whatever — let the sync path report it
  }
  wasmTrace().precompiled.push({ path, bytes: bytes.byteLength, ok });
  return ok;
}

/** Test/diagnostic surface: how many oversized modules are pre-warmed. */
export function precompiledCount(): number {
  return compiled.size;
}

/**
 * Which path actually served each oversized compile. A green Next row proves
 * nothing on its own — it could mean the launch flag was still present — so
 * the harness reads this to confirm the cache is what made the sync call
 * succeed. `served` counts constructor calls answered from the cache.
 */
export interface WasmCompileTrace {
  precompiled: Array<{ path: string; bytes: number; ok: boolean }>;
  served: number;
  /** Oversized sync compiles that found no cache entry (would RangeError). */
  missed: number;
  /**
   * Package dirs the pre-warm probed, and the specifier that triggered each.
   * A browser run costs ~15 minutes, so "it didn't work" must be diagnosable
   * from one run: without this, a miss cannot be told apart from a pre-warm
   * that looked in the wrong place.
   */
  attempted: Array<{ spec: string; root: string; found: number }>;
}

export function wasmTrace(): WasmCompileTrace {
  const gg = globalThis as unknown as Record<string, unknown>;
  let t = gg.__wc_wasmTrace as WasmCompileTrace | undefined;
  if (!t) {
    t = { precompiled: [], served: 0, missed: 0, attempted: [] };
    gg.__wc_wasmTrace = t;
  }
  if (!t.attempted) t.attempted = [];
  return t;
}

/** Test surface: drop the cache. */
export function clearPrecompiled(): void {
  compiled.clear();
}

/**
 * Package directories to probe for an oversized `.wasm`, most specific first.
 *
 * Split out of the runtime and exported ONLY so it can be locked cheaply.
 * Getting this wrong is invisible in unit tests and costs a 15-minute browser
 * run to observe: the first attempt read the package name off the specifier's
 * first path segment, which is correct for a bare specifier and completely
 * wrong for the shape Next actually uses. `loadWasm` resolves the package
 * before importing it, so the specifier is
 * `/home/project/node_modules/@next/swc-wasm-nodejs` and the first segment is
 * `home` — the pre-warm scanned `/node_modules/home`, found nothing, and the
 * sync compile threw. Next then fell through to its downloadWasmSwc branch
 * and the dev server 503'd every request.
 *
 * The three shapes that reach here:
 *   1. absolute path into node_modules — Next's resolved pkgPath
 *   2. `/@scope/pkg` — what pathToFileURL makes of a bare specifier
 *   3. `@scope/pkg` / `pkg` — an ordinary bare specifier
 */
export function candidateWasmRoots(specifier: string, fromDir: string): string[] {
  let spec = specifier;
  if (spec.startsWith('file://')) {
    try { spec = new URL(spec).pathname; } catch { /* keep original */ }
  }

  const roots: string[] = [];

  if (spec.startsWith('/')) {
    roots.push(spec.replace(/\/+$/, ''));
    const nm = spec.lastIndexOf('/node_modules/');
    if (nm >= 0) {
      const after = spec.slice(nm + '/node_modules/'.length).split('/').filter(Boolean);
      if (after.length) {
        const pkg = after[0].startsWith('@') && after.length > 1
          ? `${after[0]}/${after[1]}`
          : after[0];
        const root = `${spec.slice(0, nm)}/node_modules/${pkg}`;
        if (!roots.includes(root)) roots.push(root);
      }
    }
  }

  const segs = spec.replace(/^\/+/, '').split('/').filter(Boolean);
  if (segs.length && !spec.includes('/node_modules/')) {
    const pkgName = segs[0].startsWith('@') && segs.length > 1
      ? `${segs[0]}/${segs[1]}`
      : segs[0];
    let dir = fromDir || '/';
    for (let i = 0; i < 40; i++) {
      const base = dir === '/' ? '' : dir;
      const root = `${base}/node_modules/${pkgName}`;
      if (!roots.includes(root)) roots.push(root);
      const parent = dir.replace(/\/[^/]*$/, '') || '/';
      if (parent === dir) break;
      dir = parent;
    }
  }

  return roots;
}

/**
 * Install the caching `WebAssembly.Module` in this realm. Idempotent.
 *
 * A Proxy rather than a subclass: it keeps the original as the prototype and
 * the target of every static (`Module.imports`, `Module.exports`,
 * `Module.customSections`), so `instanceof` and the statics keep working on
 * both cached and freshly-compiled modules. A subclass would make cached
 * modules fail `instanceof` against the installed constructor.
 */
export function installWasmSyncShim(): void {
  const gg = globalThis as unknown as Record<string, unknown>;
  if (gg[SHIM_MARK]) return;
  const WA = gg.WebAssembly as typeof WebAssembly | undefined;
  if (!WA || typeof WA.Module !== 'function') return;

  const Orig = WA.Module;
  const Shim = new Proxy(Orig, {
    construct(target, args, newTarget) {
      const bytes = toBytes(args[0]);
      if (bytes && bytes.byteLength > SYNC_COMPILE_LIMIT) {
        const hit = compiled.get(fingerprint(bytes));
        if (hit) {
          wasmTrace().served++;
          return hit as unknown as object;
        }
        // No pre-warm reached this binary — the original constructor is about
        // to throw. Record it: a RangeError with missed=0 means the shim
        // never saw the call at all, which is a different bug entirely.
        wasmTrace().missed++;
      }
      return Reflect.construct(target, args, newTarget);
    },
  });

  try {
    WA.Module = Shim as typeof WebAssembly.Module;
    gg[SHIM_MARK] = true;
  } catch {
    /* frozen WebAssembly namespace — leave the original in place */
  }
}

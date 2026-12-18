/**
 * Threaded wasm on a thread that may not block.
 *
 * A browser refuses `memory.atomic.wait32` on a page's main thread: it traps
 * with "Atomics.wait cannot be called in this context". Rust's futex locks
 * use it whenever a lock is contended, so a wasm instance that shares memory
 * with pool threads (rolldown, under vite 8) traps as soon as the main thread
 * wants a lock a pool thread holds. The trap skips every Rust destructor, so
 * locks the main thread already held stay held and the instance never
 * recovers: the dev server answered every later request with the same error.
 *
 * So, on such a thread, the module is rewritten before it is compiled: each
 * wait calls a helper that asks an exported global whether a hook is
 * installed. Pool threads receive the same compiled module, never set the
 * global, and wait natively. The main thread installs {@link mainThreadWait},
 * which polls the address instead of sleeping.
 *
 * While it polls, it also answers the pool threads' kernel calls
 * ({@link registerWaitPump}). A pool thread does file I/O by asking this
 * thread, and may hold the very lock being waited for, so polling alone could
 * deadlock. One dependency it cannot serve is a message for the event loop
 * (a pool thread starting a thread), hence the time limit.
 */

const HOOK_GLOBAL = '__wc_wait_hook';

/** Give up after this long rather than freeze the page for good. */
export const MAIN_WAIT_LIMIT_MS = 30_000;

/** Modules produced by {@link rewriteAtomicWaits}. */
const rewritten = new WeakMap<WebAssembly.Module, number>();
const pumps = new Set<() => boolean>();

/** Polls since start, for tests and diagnostics (`globalThis.__wc_wasmMainWait`). */
export const mainWaitStats = { rewritten: 0, waits: 0, served: 0, timeouts: 0, longestMs: 0 };

/** Register a function that serves another thread's pending request, if any. */
export function registerWaitPump(pump: () => boolean): () => void {
  pumps.add(pump);
  return () => { pumps.delete(pump); };
}

let cannotBlock: boolean | undefined;
/** Whether this thread is refused `Atomics.wait` (a browser main thread). */
export function threadCannotBlock(): boolean {
  if (cannotBlock === undefined) {
    if (typeof SharedArrayBuffer !== 'function') return false;
    try {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 1, 0);
      cannotBlock = false;
    } catch { cannotBlock = true; }
  }
  return cannotBlock;
}

/* ------------------------------------------------------------------ */
/* Rewriting                                                            */
/* ------------------------------------------------------------------ */

class Unsupported extends Error {}

class Reader {
  constructor(readonly b: Uint8Array, public p = 0, readonly end = b.length) {}
  byte(): number {
    if (this.p >= this.end) throw new Unsupported('truncated');
    return this.b[this.p++];
  }
  u32(): number {
    let r = 0;
    for (let shift = 0; shift < 35; shift += 7) {
      const x = this.byte();
      r += (x & 0x7f) * 2 ** shift;
      if (!(x & 0x80)) return r;
    }
    throw new Unsupported('bad leb');
  }
  /** Skip a LEB of any width (signed constants, block types). */
  leb(): void { while (this.byte() & 0x80) { /* continue */ } }
  skip(n: number): void { this.p += n; if (this.p > this.end) throw new Unsupported('truncated'); }
  name(): string {
    const n = this.u32();
    const start = this.p;
    this.skip(n);
    return new TextDecoder().decode(this.b.slice(start, start + n));
  }
}

function leb(n: number): number[] {
  const out: number[] = [];
  do {
    const x = n % 128;
    n = Math.floor(n / 128);
    out.push(n > 0 ? x | 0x80 : x);
  } while (n > 0);
  return out;
}

function sleb(n: number): number[] {
  const out: number[] = [];
  for (;;) {
    const x = n & 0x7f;
    n >>= 7;
    if ((n === 0 && !(x & 0x40)) || (n === -1 && (x & 0x40))) { out.push(x); return out; }
    out.push(x | 0x80);
  }
}

function memarg(r: Reader): { align: number; offset: number } {
  const align = r.u32();
  if (align & 0x40) throw new Unsupported('multi-memory');
  return { align, offset: r.u32() };
}

/**
 * Skip one instruction, or report it if it is `memory.atomic.wait32`.
 * Anything unknown throws, and the module is then left as it was.
 */
function instruction(r: Reader): { align: number; offset: number } | null {
  const op = r.byte();
  if (op >= 0x45 && op <= 0xc4) return null;
  if (op >= 0x28 && op <= 0x3e) { memarg(r); return null; }
  if (op >= 0x20 && op <= 0x26) { r.u32(); return null; }
  switch (op) {
    case 0x00: case 0x01: case 0x05: case 0x0a: case 0x0b: case 0x0f:
    case 0x19: case 0x1a: case 0x1b: case 0xd1: case 0xd3: case 0xd4:
      return null;
    case 0x02: case 0x03: case 0x04: case 0x06: // block, loop, if, try
    case 0x41: case 0x42: case 0xd0: // i32.const, i64.const, ref.null
      r.leb(); return null;
    case 0x07: case 0x08: case 0x09: case 0x0c: case 0x0d: case 0x10: case 0x12:
    case 0x14: case 0x15: case 0x18: case 0x3f: case 0x40: case 0xd2: case 0xd5: case 0xd6:
      r.u32(); return null;
    case 0x0e: for (let n = r.u32() + 1; n > 0; n--) r.u32(); return null;
    case 0x11: case 0x13: r.u32(); r.u32(); return null;
    case 0x1c: for (let n = r.u32(); n > 0; n--) r.leb(); return null;
    case 0x43: r.skip(4); return null;
    case 0x44: r.skip(8); return null;
    case 0xfc: {
      const sub = r.u32();
      if (sub <= 7) return null;
      if (sub === 8 || sub === 10 || sub === 12 || sub === 14) { r.u32(); r.u32(); return null; }
      if (sub <= 17) { r.u32(); return null; }
      break;
    }
    case 0xfd: {
      const sub = r.u32();
      if (sub <= 11 || sub === 92 || sub === 93) memarg(r);
      else if (sub === 12 || sub === 13) r.skip(16);
      else if (sub >= 21 && sub <= 34) r.skip(1);
      else if (sub >= 84 && sub <= 91) { memarg(r); r.skip(1); }
      return null;
    }
    case 0xfe: {
      const sub = r.u32();
      if (sub === 3) { r.skip(1); return null; }
      const m = memarg(r);
      return sub === 1 ? m : null;
    }
    default:
  }
  throw new Unsupported(`opcode 0x${op.toString(16)}`);
}

interface Section { id: number; start: number; end: number }

/**
 * Rewrite every `memory.atomic.wait32` in `bytes` to go through the hook.
 * Returns null, meaning "use the original", when the module has no shared
 * memory, no waits, or anything this does not understand.
 *
 * Everything added is appended to its section (a type, the helpers, a global,
 * an export, a table slot), so no existing index moves.
 */
export function rewriteAtomicWaits(bytes: Uint8Array): { bytes: Uint8Array; slot: number } | null {
  try { return rewrite(bytes); } catch (e) {
    if (e instanceof Unsupported) return null;
    throw e;
  }
}

function rewrite(bytes: Uint8Array): { bytes: Uint8Array; slot: number } | null {
  if (bytes.length < 8 || bytes[0] !== 0 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d
    || bytes[4] !== 1 || bytes[5] !== 0) return null;
  const sections: Section[] = [];
  const top = new Reader(bytes, 8);
  while (top.p < bytes.length) {
    const id = top.byte();
    const size = top.u32();
    const start = top.p;
    top.skip(size);
    sections.push({ id, start, end: start + size });
  }
  const find = (id: number): Reader | null => {
    const s = sections.find((x) => x.id === id);
    return s ? new Reader(bytes, s.start, s.end) : null;
  };

  // Imports: is the memory shared, and how many functions/globals precede ours?
  let shared = false;
  let funcs = 0;
  let globals = 0;
  const limits = (r: Reader): number => {
    const flags = r.byte();
    if (flags > 3) throw new Unsupported('memory64 limits');
    r.u32();
    if (flags & 1) r.u32();
    return flags;
  };
  const imports = find(2);
  if (imports) {
    for (let n = imports.u32(); n > 0; n--) {
      imports.skip(imports.u32());
      imports.skip(imports.u32());
      const kind = imports.byte();
      if (kind === 0) { imports.u32(); funcs++; }
      else if (kind === 1) return null; // imported table: no slot of our own
      else if (kind === 2) { if (limits(imports) & 2) shared = true; }
      else if (kind === 3) { imports.leb(); imports.byte(); globals++; }
      else if (kind === 4) { imports.byte(); imports.u32(); }
      else throw new Unsupported('import kind');
    }
  }
  const memories = find(5);
  if (memories) for (let n = memories.u32(); n > 0; n--) if (limits(memories) & 2) shared = true;
  if (!shared) return null;

  const [types, functions, tables, globalSec, exports, code] = [1, 3, 4, 6, 7, 10].map(find);
  if (!types || !functions || !tables || !globalSec || !exports || !code) return null;
  const typeCount = types.u32();
  const functionCount = functions.u32();
  const globalCount = globalSec.u32();
  const exportCount = exports.u32();
  const helperBase = funcs + functionCount;
  const hookGlobal = globals + globalCount;

  // Table 0 gets one more slot, for the hook.
  const tableCount = tables.u32();
  if (tables.byte() !== 0x70) return null;
  const tableFlags = tables.byte();
  if (tableFlags > 1) return null;
  const slot = tables.u32();
  const tableMax = tableFlags ? tables.u32() : 0;
  const tableRest = tables.p;

  let tableExported = false;
  const ex = new Reader(bytes, exports.p, exports.end);
  for (let n = exportCount; n > 0; n--) {
    const name = ex.name();
    const kind = ex.byte();
    const index = ex.u32();
    if (name === HOOK_GLOBAL) return null;
    if (kind === 1 && index === 0) tableExported = true;
  }
  if (!tableExported) return null;

  // Code. Only bodies containing the opcode's bytes are decoded; the rest
  // (nearly all of an 11 MB module) are copied as they are.
  const helpers = new Map<string, number>();
  const helperArgs: { align: number; offset: number }[] = [];
  const out: Uint8Array[] = [];
  let copied = code.p;
  const codeCount = code.u32();
  const firstBody = code.p;
  copied = firstBody;
  for (let n = codeCount; n > 0; n--) {
    const entry = code.p;
    const size = code.u32();
    const start = code.p;
    code.skip(size);
    const end = code.p;
    let candidate = false;
    for (let i = bytes.indexOf(0xfe, start); i >= 0 && i < end - 1; i = bytes.indexOf(0xfe, i + 1)) {
      if (bytes[i + 1] === 0x01) { candidate = true; break; }
    }
    if (!candidate) continue;

    const r = new Reader(bytes, start, end);
    for (let locals = r.u32(); locals > 0; locals--) { r.u32(); r.leb(); }
    const pieces: (Uint8Array | number[])[] = [];
    let from = start;
    while (r.p < end) {
      const at = r.p;
      const wait = instruction(r);
      if (!wait) continue;
      const key = `${wait.align}:${wait.offset}`;
      let helper = helpers.get(key);
      if (helper === undefined) {
        helper = helperBase + helperArgs.length;
        helpers.set(key, helper);
        helperArgs.push(wait);
      }
      pieces.push(bytes.subarray(from, at), [0x10, ...leb(helper)]);
      from = r.p;
    }
    if (pieces.length === 0) continue;
    pieces.push(bytes.subarray(from, end));
    const total = pieces.reduce((a, p) => a + p.length, 0);
    out.push(bytes.subarray(copied, entry), Uint8Array.from(leb(total)), ...pieces.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p))));
    copied = end;
  }
  if (helperArgs.length === 0) return null;
  out.push(bytes.subarray(copied, code.end));

  const bodies = helperArgs.map(({ align, offset }) => {
    const body = [
      0x00, // no locals
      0x23, ...leb(hookGlobal), 0x45, 0x04, 0x7f, // global.get; i32.eqz; if (result i32)
      0x20, 0, 0x20, 1, 0x20, 2, 0xfe, 0x01, ...leb(align), ...leb(offset),
      0x05, // else
      0x20, 0, 0x41, ...sleb(offset | 0), 0x6a, 0x20, 1, 0x20, 2,
      0x41, ...sleb(slot), 0x11, ...leb(typeCount), 0x00, // call_indirect
      0x0b, 0x0b,
    ];
    return [...leb(body.length), ...body];
  });
  const hookName = [...new TextEncoder().encode(HOOK_GLOBAL)];
  const rest = (r: Reader): Uint8Array => bytes.subarray(r.p, r.end);
  const n = helperArgs.length;
  const replaced = new Map<number, (Uint8Array | number[])[]>([
    [1, [leb(typeCount + 1), rest(types), [0x60, 3, 0x7f, 0x7f, 0x7e, 1, 0x7f]]],
    [3, [leb(functionCount + n), rest(functions), helperArgs.flatMap(() => leb(typeCount))]],
    [4, [leb(tableCount), [0x70, tableFlags], leb(slot + 1), tableFlags ? leb(tableMax + 1) : [], bytes.subarray(tableRest, tables.end)]],
    [6, [leb(globalCount + 1), rest(globalSec), [0x7f, 1, 0x41, 0, 0x0b]]],
    [7, [leb(exportCount + 1), rest(exports), leb(hookName.length), hookName, [3], leb(hookGlobal)]],
    [10, [leb(codeCount + n), ...out, ...bodies]],
  ]);

  const chunks: (Uint8Array | number[])[] = [bytes.subarray(0, 8)];
  for (const s of sections) {
    const content = replaced.get(s.id) ?? [bytes.subarray(s.start, s.end)];
    chunks.push([s.id], leb(content.reduce((a, c) => a + c.length, 0)), ...content);
  }
  const result = new Uint8Array(chunks.reduce((a, c) => a + c.length, 0));
  let at = 0;
  for (const c of chunks) { result.set(c, at); at += c.length; }
  return { bytes: result, slot };
}

/* ------------------------------------------------------------------ */
/* Waiting                                                              */
/* ------------------------------------------------------------------ */

/**
 * `memory.atomic.wait32` without sleeping: 0 once the value changes, 1 if it
 * already differed, 2 on timeout (nanoseconds; negative means none).
 */
export function mainThreadWait(
  memory: WebAssembly.Memory, address: number, expected: number, timeout: bigint, limitMs = MAIN_WAIT_LIMIT_MS,
): 0 | 1 | 2 {
  const index = (address >>> 0) / 4;
  const view = new Int32Array(memory.buffer);
  if (Atomics.load(view, index) !== expected) return 1;
  mainWaitStats.waits++;
  const start = performance.now();
  const timeoutMs = timeout < 0n ? Infinity : Number(timeout) / 1e6;
  const done = (r: 0 | 2): 0 | 2 => {
    mainWaitStats.longestMs = Math.max(mainWaitStats.longestMs, performance.now() - start);
    return r;
  };
  for (;;) {
    for (let i = 0; i < 1000; i++) if (Atomics.load(view, index) !== expected) return done(0);
    for (const pump of pumps) if (pump()) mainWaitStats.served++;
    const elapsed = performance.now() - start;
    if (elapsed >= timeoutMs) return done(2);
    if (elapsed >= limitMs) {
      mainWaitStats.timeouts++;
      throw new Error(`threaded wasm: the main thread waited ${Math.round(elapsed / 1000)}s for a lock held by another thread; giving up so the page does not freeze`);
    }
  }
}

/** `(import "m" "h" (func (param i32 i32 i64) (result i32))) (export "f" (func 0))` */
const TRAMPOLINE = Uint8Array.of(
  0, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
  1, 8, 1, 0x60, 3, 0x7f, 0x7f, 0x7e, 1, 0x7f,
  2, 7, 1, 1, 0x6d, 1, 0x68, 0, 0,
  7, 5, 1, 1, 0x66, 0, 0,
);

/** Point an instance of a rewritten module at {@link mainThreadWait}. */
export function installWaitHook(
  instance: WebAssembly.Instance, slot: number, imports: WebAssembly.Imports | undefined,
  native: Pick<typeof WebAssembly, 'Module' | 'Instance'> = WebAssembly,
): void {
  const isShared = (x: unknown): x is WebAssembly.Memory =>
    x instanceof WebAssembly.Memory && x.buffer instanceof SharedArrayBuffer;
  const candidates = [
    ...Object.values(instance.exports),
    ...Object.values(imports ?? {}).flatMap((ns) => Object.values(ns as Record<string, unknown>)),
  ];
  const memory = candidates.find(isShared);
  const table = Object.values(instance.exports)
    .find((x): x is WebAssembly.Table => x instanceof WebAssembly.Table && x.length > slot);
  const flag = instance.exports[HOOK_GLOBAL] as WebAssembly.Global | undefined;
  if (!memory || !table || !flag) return;
  const tramp = new native.Instance(new native.Module(TRAMPOLINE), {
    m: { h: (a: number, e: number, t: bigint) => mainThreadWait(memory, a, e, t) },
  });
  table.set(slot, tramp.exports.f as () => unknown);
  flag.value = 1;
}

function bytesOf(src: unknown): Uint8Array | null {
  if (src instanceof Uint8Array) return src;
  if (ArrayBuffer.isView(src)) return new Uint8Array(src.buffer, src.byteOffset, src.byteLength);
  if (src instanceof ArrayBuffer) return new Uint8Array(src);
  return null;
}

/** The bytes to compile on this thread, and what to note about the result. */
function prepare(src: unknown): { source: unknown; note: (m: WebAssembly.Module) => void } {
  const bytes = bytesOf(src);
  const r = bytes && rewriteAtomicWaits(bytes);
  return r
    ? { source: r.bytes, note: (m) => { rewritten.set(m, r.slot); mainWaitStats.rewritten++; } }
    : { source: src, note: () => { /* unchanged */ } };
}

const INSTALLED = '__wc_wasmMainWaitInstalled';

/**
 * Make this realm's `WebAssembly` compile threaded modules with the rewrite
 * and hook their instances. Does nothing on a thread that can block. Modules
 * without shared memory compile from their original bytes.
 */
export function installWasmMainWait(): void {
  const g = globalThis as unknown as Record<string, unknown>;
  const WA = g.WebAssembly as typeof WebAssembly | undefined;
  if (g[INSTALLED] || !WA || typeof WA.Module !== 'function' || !threadCannotBlock()) return;
  const native = { Module: WA.Module, Instance: WA.Instance, compile: WA.compile, instantiate: WA.instantiate };
  const hook = (module: WebAssembly.Module, instance: WebAssembly.Instance, imports?: WebAssembly.Imports) => {
    const slot = rewritten.get(module);
    if (slot !== undefined) installWaitHook(instance, slot, imports, native);
  };
  try {
    WA.Module = new Proxy(native.Module, {
      construct(target, args, newTarget) {
        const { source, note } = prepare(args[0]);
        const m = Reflect.construct(target, [source, ...args.slice(1)], newTarget) as WebAssembly.Module;
        note(m);
        return m;
      },
    });
    WA.Instance = new Proxy(native.Instance, {
      construct(target, args, newTarget) {
        const i = Reflect.construct(target, args, newTarget) as WebAssembly.Instance;
        hook(args[0] as WebAssembly.Module, i, args[1] as WebAssembly.Imports);
        return i;
      },
    });
    WA.compile = async function compile(src: BufferSource, ...more: unknown[]) {
      const { source, note } = prepare(src);
      const m = await (native.compile as (...a: unknown[]) => Promise<WebAssembly.Module>).call(WA, source, ...more);
      note(m);
      return m;
    } as typeof WA.compile;
    WA.instantiate = async function instantiate(src: unknown, imports?: WebAssembly.Imports, ...more: unknown[]) {
      const call = native.instantiate as unknown as (...a: unknown[]) => Promise<unknown>;
      if (!bytesOf(src)) {
        const i = await call.call(WA, src, imports, ...more) as WebAssembly.Instance;
        hook(src as WebAssembly.Module, i, imports);
        return i;
      }
      const { source, note } = prepare(src);
      const r = await call.call(WA, source, imports, ...more) as WebAssembly.WebAssemblyInstantiatedSource;
      note(r.module);
      hook(r.module, r.instance, imports);
      return r;
    } as typeof WA.instantiate;
    g[INSTALLED] = true;
    g.__wc_wasmMainWait = mainWaitStats;
  } catch { /* frozen namespace: leave it */ }
}

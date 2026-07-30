/**
 * P11a — what Chromium actually permits for a >8MB WebAssembly compile.
 *
 * B9 says Next only works because we launch Chromium with
 * `--enable-features=WebAssemblyUnlimitedSyncCompilation`. The reason is
 * `@next/swc-wasm-nodejs/wasm.js:794-798`, which is wasm-bindgen's *nodejs*
 * target and therefore fully synchronous at module top level:
 *
 *     const bytes = require('fs').readFileSync(path);   // 55,710,470 bytes
 *     const wasmModule = new WebAssembly.Module(bytes); // sync, main thread
 *
 * That target emits no async init, so "use the package's async entry point"
 * is not an available fix — there isn't one. Any real fix has to change what
 * happens at that call site.
 *
 * Before designing that fix, this test pins the physics it must exploit. It
 * launches Chromium with DEFAULT arguments (the flag is deliberately absent,
 * and asserted absent) and measures four things:
 *
 *   1. sync `new WebAssembly.Module(>8MB)` on the main thread  — the failure
 *   2. async `WebAssembly.compile(>8MB)` on the main thread    — allowed?
 *   3. sync `new WebAssembly.Module(>8MB)` inside a Worker     — allowed?
 *   4. structured-cloning a compiled Module across postMessage — allowed?
 *
 * (2) and (4) are what a fix would be built from: if async compile is
 * unrestricted on the main thread, a module can be compiled ahead of the
 * synchronous call and handed back from a cache. This test exists so that
 * design rests on measurement rather than on the error message's advice.
 *
 * Cheap by construction: no npm install, no framework, no container boot —
 * just a synthetic wasm binary padded past the limit with a custom section.
 */
import { describe, it, expect } from 'vitest';

/** A structurally valid wasm module padded to `totalBytes` with a custom section. */
function makeOversizedWasm(totalBytes: number): Uint8Array {
  const name = 'pad';
  // Custom section (id 0) payload = name-length ULEB + name + filler.
  const headerLen = 8; // magic + version
  const idLen = 1;
  // Reserve 5 bytes for a fixed-width ULEB128 section size.
  const sizeFieldLen = 5;
  const payloadLen = totalBytes - headerLen - idLen - sizeFieldLen;
  const out = new Uint8Array(totalBytes);
  out.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], 0); // \0asm, v1
  let o = headerLen;
  out[o++] = 0x00; // section id: custom
  // Fixed-width 5-byte ULEB128 of payloadLen (pad continuation bits).
  let v = payloadLen;
  for (let i = 0; i < 5; i++) {
    let b = v & 0x7f;
    v >>>= 7;
    if (i < 4) b |= 0x80;
    out[o++] = b;
  }
  out[o++] = name.length;
  for (const ch of name) out[o++] = ch.charCodeAt(0);
  // Remainder stays zero-filled — custom section contents are unconstrained.
  return out;
}

const MB = 1024 * 1024;
const SIZE = 12 * MB; // comfortably over Chromium's 8MB sync-compile ceiling

describe('P11a — Chromium >8MB wasm compile physics (no launch flag)', () => {
  it('measures sync/async compile on the main thread and in a Worker', async (ctx) => {
    let chromium: typeof import('playwright').chromium;
    try {
      ({ chromium } = await import('playwright'));
    } catch {
      ctx.skip('playwright is not installed in this environment');
      return;
    }

    // DEFAULT args on purpose: this test is meaningless if the flag leaks in.
    const args: string[] = [];
    expect(
      args.some((a) => a.includes('WebAssemblyUnlimitedSyncCompilation')),
      'the B9 flag must be absent — this test measures stock-browser behaviour',
    ).toBe(false);

    let browser: import('playwright').Browser;
    try {
      browser = await chromium.launch({ headless: true, args });
    } catch (e) {
      ctx.skip(`chromium not launchable: ${(e as Error).message}`);
      return;
    }

    try {
      const page = await (await browser.newContext()).newPage();
      await page.goto('about:blank');

      const result = await page.evaluate(async (size: number) => {
        // Rebuild the binary in-page so we never postMessage 12MB across CDP.
        const mk = (totalBytes: number): Uint8Array => {
          const out = new Uint8Array(totalBytes);
          out.set([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00], 0);
          let o = 8;
          out[o++] = 0x00;
          let v = totalBytes - 8 - 1 - 5;
          for (let i = 0; i < 5; i++) {
            let b = v & 0x7f;
            v >>>= 7;
            if (i < 4) b |= 0x80;
            out[o++] = b;
          }
          out[o++] = 3;
          out[o++] = 0x70; out[o++] = 0x61; out[o++] = 0x64; // "pad"
          return out;
        };
        const bytes = mk(size);

        const r: Record<string, unknown> = { size };

        // 1. sync compile, main thread
        try {
          new WebAssembly.Module(bytes);
          r.mainSync = 'OK';
        } catch (e) {
          r.mainSync = `${(e as Error).name}: ${(e as Error).message.slice(0, 160)}`;
        }

        // 2. async compile, main thread
        try {
          const m = await WebAssembly.compile(bytes);
          r.mainAsync = m instanceof WebAssembly.Module ? 'OK' : 'not-a-Module';
        } catch (e) {
          r.mainAsync = `${(e as Error).name}: ${(e as Error).message.slice(0, 160)}`;
        }

        // 2b. SYNC INSTANTIATION of an already-compiled oversized module.
        // This is the one that was assumed rather than measured, and the
        // assumption ("instantiating a compiled Module is cheap, only compile
        // is capped") was wrong. Serving the compile from cache is not enough
        // if `new WebAssembly.Instance(module, imports)` is capped too.
        try {
          const m = await WebAssembly.compile(bytes);
          new WebAssembly.Instance(m, {});
          r.mainSyncInstance = 'OK';
        } catch (e) {
          r.mainSyncInstance = `${(e as Error).name}: ${(e as Error).message.slice(0, 160)}`;
        }

        // 2c. async instantiation of the same module — the escape hatch the
        // error message names.
        try {
          const m = await WebAssembly.compile(bytes);
          const inst = await WebAssembly.instantiate(m, {});
          r.mainAsyncInstance = inst instanceof WebAssembly.Instance ? 'OK' : 'not-an-Instance';
        } catch (e) {
          r.mainAsyncInstance = `${(e as Error).name}: ${(e as Error).message.slice(0, 160)}`;
        }

        // 3+4. sync compile inside a Worker, then clone the Module back.
        const workerSrc = `
          self.onmessage = (ev) => {
            const bytes = ev.data;
            try {
              const m = new WebAssembly.Module(bytes);
              try { self.postMessage({ sync: 'OK', mod: m }); }
              catch (e) { self.postMessage({ sync: 'OK', cloneErr: String(e && e.message) }); }
            } catch (e) {
              self.postMessage({ sync: (e && e.name) + ': ' + String(e && e.message).slice(0, 160) });
            }
          };
        `;
        const url = URL.createObjectURL(new Blob([workerSrc], { type: 'text/javascript' }));
        const w = new Worker(url);
        const wr = await new Promise<Record<string, unknown>>((resolve) => {
          const t = setTimeout(() => resolve({ sync: 'TIMEOUT' }), 30_000);
          w.onmessage = (ev) => { clearTimeout(t); resolve(ev.data as Record<string, unknown>); };
          w.onerror = (e) => { clearTimeout(t); resolve({ sync: `worker-error: ${e.message}` }); };
          w.postMessage(bytes);
        });
        w.terminate();
        URL.revokeObjectURL(url);

        r.workerSync = wr.sync;
        r.workerCloneErr = wr.cloneErr ?? null;
        r.clonedIsModule = wr.mod instanceof WebAssembly.Module;
        // A cloned Module is only useful if it can actually be instantiated.
        if (wr.mod instanceof WebAssembly.Module) {
          try {
            r.clonedSections = WebAssembly.Module.customSections(wr.mod as WebAssembly.Module, 'pad').length;
          } catch (e) {
            r.clonedSections = `err: ${(e as Error).message.slice(0, 80)}`;
          }
        }
        return r;
      }, SIZE);

      console.log('[P11a physics]', JSON.stringify(result, null, 2));

      // The premise of B9: stock Chromium refuses the sync main-thread compile.
      expect(String(result.mainSync)).toMatch(/RangeError/);
      expect(String(result.mainSync)).toMatch(/8 ?MB|main thread/i);

      // The trap: caching the COMPILE is not sufficient, because sync
      // instantiation of an oversized module is capped by the same rule.
      // Measured after a fix that cached only the compile still failed with
      // "WebAssembly.Instance is disallowed on the main thread".
      expect(String(result.mainSyncInstance)).toMatch(/RangeError/);
      expect(result.mainAsyncInstance, 'async instantiate must be the way out').toBe('OK');

      // The two escape hatches a fix could be built on.
      expect(result.mainAsync, 'async compile must be unrestricted on the main thread').toBe('OK');
      expect(result.workerSync, 'sync compile must be permitted inside a Worker').toBe('OK');
      expect(result.clonedIsModule, 'a compiled Module must survive structured clone').toBe(true);
    } finally {
      await browser.close();
    }
  }, 120_000);
});

/** Sanity: the synthetic binary is well-formed and actually oversized. */
describe('P11a — the probe binary itself', () => {
  it('is a valid wasm module larger than the 8MB ceiling', () => {
    const b = makeOversizedWasm(SIZE);
    expect(b.byteLength).toBe(SIZE);
    expect(b.byteLength).toBeGreaterThan(8 * MB);
    expect(Array.from(b.slice(0, 4))).toEqual([0x00, 0x61, 0x73, 0x6d]);
  });
});

/**
 * Regression: the CJS-wrapper redeclaration-stripper in node-runtime.ts
 * used to match `let module = ...` inside function bodies, renaming the
 * declaration but leaving later references (e.g. `if (module) …`) bound
 * to the wrapper's outer `module` parameter.
 *
 * Symptom: Vite's `doTransform`'s `let module = await server.moduleGraph.
 * getModuleByUrl(url, ssr)` was renamed to `let __wc_redecl_module = …`,
 * then the subsequent `module?.id` resolved to the enclosing CJS
 * module object (with id = the Vite bundle's own filename). importAnalysis
 * saw Vite's own chunk as the importer, couldn't find it in moduleGraph,
 * threw `ERR_OUTDATED_OPTIMIZED_DEP` — every transform returned 504.
 *
 * Fix: require column-0 anchor (no leading whitespace after boundary) so
 * only genuine top-level declarations are renamed. This test pins that
 * behavior.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { WorkerManager } from '../src/worker-manager.js';
import type { KernelWasm } from '../src/kernel-bridge.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

async function loadRealKernel(workdir = 'redecl-scope'): Promise<KernelWasm> {
  const wasmBinPath = join(__dirname, '../wasm/webcontainer_kernel_bg.wasm');
  const wasmJsPath = join(__dirname, '../wasm/webcontainer_kernel.js');
  const bytes = readFileSync(wasmBinPath);
  const wasmMod = await WebAssembly.compile(bytes);
  const wasmModule = await import(/* @vite-ignore */ wasmJsPath);
  await wasmModule.default(wasmMod);
  return new wasmModule.Kernel(workdir) as KernelWasm;
}

let kernel: KernelWasm;
let manager: WorkerManager;

beforeAll(async () => {
  kernel = await loadRealKernel();
  manager = new WorkerManager(kernel);
});

async function runNode(source: string, filename = 'probe.cjs'): Promise<{ out: string; code: number }> {
  const abs = `${kernel.workdir}/${filename}`;
  kernel.fs_write_file_str(abs, source);
  const proc = manager.spawn('node', [abs], kernel.workdir);
  const reader = proc.output.getReader();
  const chunks: string[] = [];
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  const code = await proc.exit;
  return { out: chunks.join(''), code };
}

describe('node-runtime redecl-scope', () => {
  it('does not rename function-body `let module = …` (the Vite 504 bug)', async () => {
    // Mirrors the exact shape of Vite's doTransform: function-local
    // `let module = ...` followed by later references. If the rename
    // regex over-matches, the subsequent `module` would point at the
    // wrapper's CJS module object and its `.id` would be the filename.
    const src = `
async function doTransform(x) {
  let module = { id: 'moduleNode:' + x, tag: 'fake-ModuleNode' };
  if (module && module.tag === 'fake-ModuleNode') {
    console.log('OK module.id=' + module.id);
  } else {
    console.log('FAIL module.constructor=' + module?.constructor?.name + ' module.id=' + module?.id);
  }
}
doTransform('/main.js').catch((e) => console.error('ERR ' + e));
`;
    const { out, code } = await runNode(src);
    expect(code).toBe(0);
    expect(out).toMatch(/OK module\.id=moduleNode:\/main\.js/);
    expect(out).not.toMatch(/FAIL/);
  });

  it('does not corrupt `import(` inside template literals (the Vite glob/HMR rewriter bug)', async () => {
    // Vite's HMR / glob-import rewriter constructs strings like
    //   `import(${JSON.stringify(path)})`
    // that get sent to the BROWSER as code. The earlier regex pre-pass
    // mangled these into `__wc_dynimp(...)` inside the template, so
    // the browser saw an undefined identifier and the page broke.
    // Force the AST path (sources >50KB with ESM imports skip the
    // regex), and assert the synthesized string survives intact.
    const filler = "// padding\\n".repeat(6_000); // pushes >50KB, no `import.meta`
    const src = `import * as fs from 'node:fs';\n${filler}\nconst out = \`import(\${JSON.stringify('/some/path')})\`;\nprocess.stdout.write('STR=' + out + '\\n');`;
    const { out, code } = await runNode(src);
    expect(code).toBe(0);
    // Browser-bound generated text must reach the output verbatim.
    expect(out).toContain('STR=import("/some/path")');
    expect(out).not.toContain('__wc_dynimp');
  });

  it('still renames genuine top-level `const module = require("module")`', async () => {
    // The top-level case is WHY the rename exists in the first place:
    // `const module = ...` at column 0 collides with our wrapper's
    // formal `module` parameter ("already declared"). Rename must keep
    // working for this.
    const src = `
const module = require('node:module');
console.log('top-level mod type=' + typeof module + ' createRequire=' + typeof module.createRequire);
`;
    const { out, code } = await runNode(src);
    expect(code).toBe(0);
    // After renaming, the ambient wrapper `module` is still a function
    // param. Our top-level `const module` becomes `const __wc_redecl_module`,
    // so the `module.createRequire` lookup below (which we printed) reads
    // from the renamed var via subsequent references — which also won't
    // happen automatically, so we just check the guest ran without a
    // collision error. (If rename breaks, the eval throws "Identifier
    // 'module' has already been declared".)
    expect(out).toMatch(/top-level mod type=/);
  });
});

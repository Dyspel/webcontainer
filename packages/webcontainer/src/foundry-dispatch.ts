/**
 * Foundry CLI dispatch — `forge`, `anvil`, `cast`.
 *
 * Lives outside WorkerManager because Foundry support is a runtime
 * addon, not a core webcontainer concern: it depends on a separate
 * `@foundry-webc/forge-lite` package that ships its own WASM, and is
 * dynamically imported so a build that doesn't include the addon
 * still tree-shakes cleanly.
 */

import type { KernelWasm } from './kernel-bridge.js';
import type { ContainerProcess } from './process.js';
import type { AnvilLikeInstance } from './forge/project.js';
import type { ForgeCommandContext } from './forge/context.js';
import { FORGE_COMMANDS } from './forge/commands.js';
import { runAnvil } from './anvil-runner.js';
import { runCast } from './cast-runner.js';

/**
 * Hooks the dispatcher needs to drive a process to completion. The
 * caller (WorkerManager) owns kernel-pid bookkeeping and the
 * ContainerProcess; this module just calls back through.
 */
export interface FoundryDispatchHooks {
  kernel: KernelWasm;
  process: ContainerProcess;
  /** Shared anvil-instance registry across forge/anvil/cast invocations. */
  anvilInstances: Map<number, AnvilLikeInstance>;
  /** Mark the process exit code in the kernel registry. */
  setKernelExit(code: number): void;
}

type ForgeLite = typeof import('@foundry-webc/forge-lite');

/**
 * Indirect dynamic-import of the forge-lite addon. The `eval` form
 * stops Vite's import-analysis from trying to resolve the dependency
 * at build time — forge-lite is a runtime-only addon and many builds
 * deliberately omit it.
 *
 * Pre-injection escape hatch: host pages that bundle forge-lite via
 * a static import (so Vite's optimizer pre-bundles it) can pre-set
 * `globalThis.__wc_forgeLite` to the resolved module. The dispatcher
 * picks that up before falling back to the indirect-eval path —
 * required for dev-server hosts where the browser's native `import()`
 * can't resolve bare specifiers.
 */
async function loadForgeLite(): Promise<ForgeLite> {
  const preinjected = (globalThis as { __wc_forgeLite?: ForgeLite }).__wc_forgeLite;
  if (preinjected) {
    const wasmUrlSet = (preinjected as { __wcWasmUrlSet?: boolean }).__wcWasmUrlSet;
    if (!wasmUrlSet) {
      preinjected.setWasmUrl(
        new URL('/foundry_evm_bg.wasm', globalThis.location?.origin || 'http://localhost:5175'),
      );
      (preinjected as { __wcWasmUrlSet?: boolean }).__wcWasmUrlSet = true;
    }
    return preinjected;
  }
  const dyn = (0, eval)("import('@foundry-webc/forge-lite')") as Promise<ForgeLite>;
  const mod = await dyn;
  mod.setWasmUrl(
    new URL('/foundry_evm_bg.wasm', globalThis.location?.origin || 'http://localhost:5175'),
  );
  return mod;
}

/**
 * Drive a process to completion exactly once. Subsequent calls are
 * no-ops — guards against runners that emit a final-status more than
 * once and against the error-path firing on top of a normal exit.
 */
function makeFinish(hooks: FoundryDispatchHooks): (code: number) => void {
  let done = false;
  return (code: number) => {
    if (done) return;
    done = true;
    hooks.setKernelExit(code);
    hooks.process.resolveExit(code);
  };
}

/** Report "addon not installed" for the given Foundry sub-tool. */
function reportAddonMissing(tool: string, hooks: FoundryDispatchHooks): void {
  hooks.process.pushOutput(`${tool}: @foundry-webc/forge-lite not available\n`);
  hooks.setKernelExit(127);
  hooks.process.resolveExit(127);
}

/** Run `forge <subcommand> [args]`. */
export function dispatchForge(
  args: string[],
  cwd: string,
  hooks: FoundryDispatchHooks,
): void {
  const subcommand = args[0] || 'help';
  const handler = FORGE_COMMANDS[subcommand];
  if (!handler) {
    hooks.process.pushOutput(`forge ${subcommand}: unknown subcommand\n`);
    hooks.process.pushOutput(
      `Subcommands: ${Object.keys(FORGE_COMMANDS).sort().join(', ')}\n`,
    );
    hooks.setKernelExit(1);
    hooks.process.resolveExit(1);
    return;
  }
  loadForgeLite()
    .then(async (forgeLite) => {
      const finish = makeFinish(hooks);
      const ctx: ForgeCommandContext = {
        args: args.slice(1),
        cwd,
        kernel: hooks.kernel,
        forgeLite,
        anvilInstances: hooks.anvilInstances,
        pushOutput: text => hooks.process.pushOutput(text),
        finish,
      };
      try {
        await handler(ctx);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        hooks.process.pushOutput(`forge ${subcommand}: ${msg}\n`);
        finish(1);
      }
    })
    .catch(() => reportAddonMissing('forge', hooks));
}

/** Run `anvil [args]`. */
export function dispatchAnvil(args: string[], hooks: FoundryDispatchHooks): void {
  loadForgeLite()
    .then(async (forgeLite) => {
      const finish = makeFinish(hooks);
      await runAnvil({
        args,
        anvilInstances: hooks.anvilInstances,
        forgeLite,
        pushOutput: text => hooks.process.pushOutput(text),
        finish,
      });
    })
    .catch(() => reportAddonMissing('anvil', hooks));
}

/** Run `cast [args]`. */
export function dispatchCast(args: string[], hooks: FoundryDispatchHooks): void {
  loadForgeLite()
    .then(async (forgeLite) => {
      const finish = makeFinish(hooks);
      await runCast({
        args,
        anvilInstances: hooks.anvilInstances,
        forgeLite,
        pushOutput: text => hooks.process.pushOutput(text),
        finish,
      });
    })
    .catch(() => reportAddonMissing('cast', hooks));
}

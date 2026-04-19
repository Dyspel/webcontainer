/**
 * Context passed to every forge subcommand. Encapsulates everything a handler
 * needs so the handlers themselves are pure functions of (ctx, args) and can
 * be unit-tested with a mocked kernel + fake process.
 */
import type { KernelWasm } from '../kernel-bridge.js';
import type { AnvilLikeInstance } from './project.js';

type ForgeLiteModule = typeof import('@foundry-webc/forge-lite');

export interface ForgeCommandContext {
  /** Arguments *after* the subcommand (e.g. for `forge install X`, args = ['X']). */
  readonly args: string[];
  readonly cwd: string;
  readonly kernel: KernelWasm;
  readonly forgeLite: ForgeLiteModule;
  readonly anvilInstances: Map<number, AnvilLikeInstance>;

  /** Stream a line to the user's terminal. */
  pushOutput(text: string): void;
  /** Mark the subcommand as complete with the given exit code. */
  finish(code: number): void;
}

/** A forge subcommand handler. Returns when the command is complete. */
export type ForgeCommand = (ctx: ForgeCommandContext) => Promise<void> | void;

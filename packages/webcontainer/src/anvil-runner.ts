/**
 * `anvil` CLI handler. Parses flags, builds options for forge-lite's
 * createAnvil, routes chain-ID collisions, and prints the startup banner.
 */

import {
  hasChainIdFlag,
  parseAccountsArg,
  parseBlockTimeArg,
  parseChainIdArg,
  parseForkBlockArg,
  parseForkUrlArg,
  parseMnemonicArg,
} from './forge/args.js';
import type { AnvilLikeInstance } from './forge/project.js';

type ForgeLiteModule = typeof import('@foundry-webc/forge-lite');

export interface AnvilRunnerContext {
  readonly args: string[];
  readonly anvilInstances: Map<number, AnvilLikeInstance>;
  readonly forgeLite: ForgeLiteModule;
  pushOutput(text: string): void;
  finish(code: number): void;
}

/**
 * Parse anvil flags upfront; return either the error reason for the user,
 * or the resolved createAnvil options. Split out so it can be unit-tested.
 */
export function parseAnvilArgs(
  args: string[],
):
  | { ok: true; opts: AnvilCreateOpts; requestedChainId: number; userChainId: boolean; forkUrl?: string }
  | { ok: false; message: string } {
  const requestedChainId = parseChainIdArg(args);
  if (requestedChainId === null) return { ok: false, message: 'anvil: --chain-id requires a positive integer' };

  const forkUrl = parseForkUrlArg(args);
  const forkBlock = parseForkBlockArg(args);
  if (forkBlock === null) return { ok: false, message: 'anvil: --fork-block-number requires a non-negative integer' };

  const accountCount = parseAccountsArg(args);
  if (accountCount === null) return { ok: false, message: 'anvil: --accounts requires a positive integer' };

  const mnemonic = parseMnemonicArg(args);
  const blockTime = parseBlockTimeArg(args);
  if (blockTime === null) return { ok: false, message: 'anvil: --block-time requires a non-negative integer' };

  const userChainId = hasChainIdFlag(args);
  const opts: AnvilCreateOpts = {};
  if (userChainId || !forkUrl) opts.chainId = requestedChainId;
  if (forkUrl) {
    opts.fork = { url: forkUrl };
    if (forkBlock !== undefined) opts.fork.blockTag = forkBlock;
  }
  if (accountCount !== undefined) opts.accountCount = accountCount;
  if (mnemonic !== undefined) opts.mnemonic = mnemonic;
  if (blockTime !== undefined) opts.blockTime = blockTime;

  return { ok: true, opts, requestedChainId, userChainId, forkUrl };
}

interface AnvilCreateOpts {
  chainId?: number;
  fork?: { url: string; blockTag?: string | number };
  accountCount?: number;
  mnemonic?: string;
  blockTime?: number;
}

/** Run the anvil subcommand. Stays alive after setup — doesn't call finish(). */
export async function runAnvil(ctx: AnvilRunnerContext): Promise<void> {
  const parsed = parseAnvilArgs(ctx.args);
  if (!parsed.ok) {
    ctx.pushOutput(parsed.message + '\n');
    ctx.finish(1);
    return;
  }
  const { opts, requestedChainId, forkUrl } = parsed;

  // Chain-id collision check is deferred for fork mode — the upstream chain
  // ID is the source of truth there, and we don't know it until we connect.
  if (!forkUrl && ctx.anvilInstances.has(requestedChainId)) {
    ctx.pushOutput(
      `anvil: chain ${requestedChainId} already running (use a different --chain-id)\n`,
    );
    ctx.finish(1);
    return;
  }

  try {
    const anvil = await ctx.forgeLite.createAnvil(opts);

    if (ctx.anvilInstances.has(anvil.chainId)) {
      ctx.pushOutput(`anvil: chain ${anvil.chainId} already running\n`);
      ctx.finish(1);
      return;
    }
    ctx.anvilInstances.set(anvil.chainId, anvil);

    if (anvil.fork) {
      ctx.pushOutput(`Anvil-lite forking ${anvil.fork.url}\n`);
      ctx.pushOutput(`Chain: ${anvil.chainId}, pinned at block ${anvil.fork.blockNumber}\n`);
    } else {
      ctx.pushOutput(`Anvil-lite running on chain ${anvil.chainId}\n`);
    }
    ctx.pushOutput(`Block time: ${opts.blockTime ?? 1}s  Accounts: ${anvil.accounts.length}\n`);
    if (anvil.privateKeys.length > 0) {
      ctx.pushOutput('\nAvailable Accounts\n==================\n');
      for (let i = 0; i < anvil.accounts.length; i++) {
        ctx.pushOutput(`(${i}) ${anvil.accounts[i]} (10000 ETH)\n`);
      }
      ctx.pushOutput('\nPrivate Keys\n============\n');
      for (let i = 0; i < anvil.privateKeys.length; i++) {
        ctx.pushOutput(`(${i}) ${anvil.privateKeys[i]}\n`);
      }
      if (anvil.mnemonic) ctx.pushOutput(`\nMnemonic: ${anvil.mnemonic}\n`);
    }
    if (ctx.anvilInstances.size > 1) {
      const chains = Array.from(ctx.anvilInstances.keys()).sort((a, b) => a - b).join(', ');
      ctx.pushOutput(`\nActive chains: ${chains}\n`);
    }
    ctx.pushOutput('\nListening for JSON-RPC requests...\n');
    // Intentionally no ctx.finish(): anvil stays alive.
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    ctx.pushOutput(`anvil error: ${msg}\n`);
    ctx.finish(1);
  }
}

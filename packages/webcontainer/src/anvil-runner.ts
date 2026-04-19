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
    // Wrap handleRequest so forge create, cast, and other in-process callers
    // log each RPC into this terminal. Matches the upstream anvil UX where
    // the running instance prints per-method activity — previously the tab
    // only showed the startup banner with no sign that deploys were landing.
    const wrapped: typeof anvil = {
      ...anvil,
      async handleRequest(body: string): Promise<string> {
        const startedAt = Date.now();
        const resp = await anvil.handleRequest(body);
        logRpc(ctx, body, resp, Date.now() - startedAt);
        return resp;
      },
    };
    ctx.anvilInstances.set(anvil.chainId, wrapped);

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

/** Pretty-print a JSON-RPC exchange into the anvil-tab terminal. Keeps
 *  one line per call regardless of payload size — the Deploy panel or
 *  cast user can dig into the real request/response elsewhere; here we
 *  just want "something happened." */
function logRpc(ctx: AnvilRunnerContext, reqBody: string, respBody: string, tookMs: number): void {
  let method = '?';
  let summary = '';
  try {
    const req = JSON.parse(reqBody) as unknown;
    const single = Array.isArray(req) ? req[0] : req;
    if (single && typeof single === 'object' && 'method' in single) {
      method = String((single as { method: string }).method);
      const params = (single as { params?: unknown[] }).params;
      if (method === 'eth_sendTransaction' && Array.isArray(params) && params[0]) {
        const tx = params[0] as { to?: string; from?: string };
        summary = tx.to ? `  → ${tx.to.slice(0, 10)}…` : '  (deploy)';
      } else if (method === 'eth_call' && Array.isArray(params) && params[0]) {
        const tx = params[0] as { to?: string };
        if (tx.to) summary = `  → ${tx.to.slice(0, 10)}…`;
      } else if (method === 'eth_getTransactionReceipt' && Array.isArray(params)) {
        summary = `  hash=${String(params[0]).slice(0, 10)}…`;
      }
    }
  } catch {
    /* unparseable — leave method='?' */
  }
  let status = 'ok';
  try {
    const parsed = JSON.parse(respBody) as unknown;
    const first = Array.isArray(parsed) ? parsed[0] : parsed;
    if (first && typeof first === 'object' && 'error' in first) {
      const err = (first as { error?: { message?: string } }).error;
      status = `err: ${err?.message ?? 'rpc error'}`;
    }
  } catch {
    /* unparseable — assume ok */
  }
  ctx.pushOutput(`> ${method.padEnd(28)}${summary}  (${tookMs}ms, ${status})\n`);
}

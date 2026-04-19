/**
 * `cast` CLI handler. Routes most subcommands to a running anvil's JSON-RPC;
 * a couple (keccak, sig, to-hex, to-dec) are pure client-side utilities.
 *
 * Deliberately scoped to the subcommands that map cleanly to what our anvil
 * already implements. Missing subcommands print a clear "not implemented"
 * message rather than silently succeeding.
 */

import { extractFlagValue, hasChainIdFlag, parseChainIdArg } from './forge/args.js';
import type { AnvilLikeInstance } from './forge/project.js';

type ForgeLiteModule = typeof import('@foundry-webc/forge-lite');

export interface CastRunnerContext {
  readonly args: string[];
  readonly anvilInstances: Map<number, AnvilLikeInstance>;
  readonly forgeLite: ForgeLiteModule;
  pushOutput(text: string): void;
  finish(code: number): void;
}

export type CastHandler = (ctx: CastRunnerContext) => Promise<void> | void;

/** Pick an anvil instance by --chain-id or (if exactly one) the only one. */
function selectAnvil(ctx: CastRunnerContext, label: string): AnvilLikeInstance | null {
  const fullArgs = ['cast', ...ctx.args];
  const requested = parseChainIdArg(fullArgs);
  if (requested === null) {
    ctx.pushOutput(`${label}: --chain-id requires a positive integer\n`);
    return null;
  }
  const userSpecified = hasChainIdFlag(fullArgs);
  if (userSpecified) {
    const found = ctx.anvilInstances.get(requested);
    if (!found) {
      ctx.pushOutput(
        `${label}: no anvil running on chain ${requested} (start one with \`anvil --chain-id ${requested}\`)\n`,
      );
      return null;
    }
    return found;
  }
  if (ctx.anvilInstances.size === 0) {
    ctx.pushOutput(`${label}: no anvil running (start one with \`anvil\`)\n`);
    return null;
  }
  if (ctx.anvilInstances.size === 1) {
    return ctx.anvilInstances.values().next().value!;
  }
  const chains = Array.from(ctx.anvilInstances.keys()).sort((a, b) => a - b).join(', ');
  ctx.pushOutput(`${label}: multiple anvils running (${chains}); pick one with --chain-id <n>\n`);
  return null;
}

async function rpc(
  anvil: AnvilLikeInstance,
  method: string,
  params: unknown[],
): Promise<{ result?: unknown; error?: { message: string } }> {
  const raw = await anvil.handleRequest(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }));
  return JSON.parse(raw) as { result?: unknown; error?: { message: string } };
}

// --- Pure client-side ---

const castKeccak: CastHandler = ctx => {
  const input = ctx.args[0];
  if (input === undefined) {
    ctx.pushOutput('cast keccak: missing input\n');
    ctx.finish(1);
    return;
  }
  ctx.pushOutput(ctx.forgeLite.keccak256Hex(input) + '\n');
  ctx.finish(0);
};

const castSig: CastHandler = ctx => {
  const sig = ctx.args[0];
  if (sig === undefined) {
    ctx.pushOutput('cast sig: missing signature\n');
    ctx.finish(1);
    return;
  }
  const match = sig.match(/^(\w+)\(([^)]*)\)$/);
  if (!match) {
    ctx.pushOutput(`cast sig: invalid signature "${sig}"\n`);
    ctx.finish(1);
    return;
  }
  const types = match[2].trim() === '' ? [] : match[2].split(',').map(s => s.trim());
  ctx.pushOutput('0x' + ctx.forgeLite.computeSelector(match[1], types) + '\n');
  ctx.finish(0);
};

const castToHex: CastHandler = ctx => {
  const v = ctx.args[0];
  if (v === undefined) {
    ctx.pushOutput('cast to-hex: missing value\n');
    ctx.finish(1);
    return;
  }
  try {
    ctx.pushOutput('0x' + BigInt(v).toString(16) + '\n');
    ctx.finish(0);
  } catch {
    ctx.pushOutput(`cast to-hex: not a number: ${v}\n`);
    ctx.finish(1);
  }
};

const castToDec: CastHandler = ctx => {
  const v = ctx.args[0];
  if (v === undefined) {
    ctx.pushOutput('cast to-dec: missing value\n');
    ctx.finish(1);
    return;
  }
  try {
    ctx.pushOutput(BigInt(v).toString(10) + '\n');
    ctx.finish(0);
  } catch {
    ctx.pushOutput(`cast to-dec: not a number: ${v}\n`);
    ctx.finish(1);
  }
};

// --- RPC-backed ---

const castChainId: CastHandler = async ctx => {
  const a = selectAnvil(ctx, 'cast chain-id');
  if (!a) { ctx.finish(1); return; }
  const r = await rpc(a, 'eth_chainId', []);
  ctx.pushOutput(BigInt(r.result as string).toString() + '\n');
  ctx.finish(0);
};

const castBlockNumber: CastHandler = async ctx => {
  const a = selectAnvil(ctx, 'cast block-number');
  if (!a) { ctx.finish(1); return; }
  const r = await rpc(a, 'eth_blockNumber', []);
  ctx.pushOutput(BigInt(r.result as string).toString() + '\n');
  ctx.finish(0);
};

const castGasPrice: CastHandler = async ctx => {
  const a = selectAnvil(ctx, 'cast gas-price');
  if (!a) { ctx.finish(1); return; }
  const r = await rpc(a, 'eth_gasPrice', []);
  ctx.pushOutput(BigInt(r.result as string).toString() + '\n');
  ctx.finish(0);
};

const castBalance: CastHandler = async ctx => {
  const addr = ctx.args[0];
  if (!addr) { ctx.pushOutput('cast balance: missing address\n'); ctx.finish(1); return; }
  const a = selectAnvil(ctx, 'cast balance');
  if (!a) { ctx.finish(1); return; }
  const r = await rpc(a, 'eth_getBalance', [addr, 'latest']);
  if (r.error) { ctx.pushOutput(`cast balance: ${r.error.message}\n`); ctx.finish(1); return; }
  ctx.pushOutput(BigInt(r.result as string).toString() + '\n');
  ctx.finish(0);
};

const castNonce: CastHandler = async ctx => {
  const addr = ctx.args[0];
  if (!addr) { ctx.pushOutput('cast nonce: missing address\n'); ctx.finish(1); return; }
  const a = selectAnvil(ctx, 'cast nonce');
  if (!a) { ctx.finish(1); return; }
  const r = await rpc(a, 'eth_getTransactionCount', [addr, 'latest']);
  if (r.error) { ctx.pushOutput(`cast nonce: ${r.error.message}\n`); ctx.finish(1); return; }
  ctx.pushOutput(BigInt(r.result as string).toString() + '\n');
  ctx.finish(0);
};

const castCode: CastHandler = async ctx => {
  const addr = ctx.args[0];
  if (!addr) { ctx.pushOutput('cast code: missing address\n'); ctx.finish(1); return; }
  const a = selectAnvil(ctx, 'cast code');
  if (!a) { ctx.finish(1); return; }
  const r = await rpc(a, 'eth_getCode', [addr, 'latest']);
  if (r.error) { ctx.pushOutput(`cast code: ${r.error.message}\n`); ctx.finish(1); return; }
  ctx.pushOutput((r.result as string) + '\n');
  ctx.finish(0);
};

const castStorage: CastHandler = async ctx => {
  const addr = ctx.args[0];
  const slot = ctx.args[1];
  if (!addr || slot === undefined) {
    ctx.pushOutput('cast storage: missing <address> <slot>\n');
    ctx.finish(1);
    return;
  }
  const a = selectAnvil(ctx, 'cast storage');
  if (!a) { ctx.finish(1); return; }
  const slotHex = slot.startsWith('0x') ? slot : '0x' + BigInt(slot).toString(16);
  const r = await rpc(a, 'eth_getStorageAt', [addr, slotHex, 'latest']);
  if (r.error) { ctx.pushOutput(`cast storage: ${r.error.message}\n`); ctx.finish(1); return; }
  ctx.pushOutput((r.result as string) + '\n');
  ctx.finish(0);
};

const castBlock: CastHandler = async ctx => {
  const tag = ctx.args[0] ?? 'latest';
  const a = selectAnvil(ctx, 'cast block');
  if (!a) { ctx.finish(1); return; }
  const resolved = /^\d+$/.test(tag) ? '0x' + BigInt(tag).toString(16) : tag;
  const r = await rpc(a, 'eth_getBlockByNumber', [resolved, false]);
  if (r.error) { ctx.pushOutput(`cast block: ${r.error.message}\n`); ctx.finish(1); return; }
  ctx.pushOutput(JSON.stringify(r.result, null, 2) + '\n');
  ctx.finish(0);
};

const castTx: CastHandler = async ctx => {
  const hash = ctx.args[0];
  if (!hash) { ctx.pushOutput('cast tx: missing hash\n'); ctx.finish(1); return; }
  const a = selectAnvil(ctx, 'cast tx');
  if (!a) { ctx.finish(1); return; }
  const r = await rpc(a, 'eth_getTransactionByHash', [hash]);
  if (r.error) { ctx.pushOutput(`cast tx: ${r.error.message}\n`); ctx.finish(1); return; }
  ctx.pushOutput(JSON.stringify(r.result, null, 2) + '\n');
  ctx.finish(0);
};

const castReceipt: CastHandler = async ctx => {
  const hash = ctx.args[0];
  if (!hash) { ctx.pushOutput('cast receipt: missing hash\n'); ctx.finish(1); return; }
  const a = selectAnvil(ctx, 'cast receipt');
  if (!a) { ctx.finish(1); return; }
  const r = await rpc(a, 'eth_getTransactionReceipt', [hash]);
  if (r.error) { ctx.pushOutput(`cast receipt: ${r.error.message}\n`); ctx.finish(1); return; }
  ctx.pushOutput(JSON.stringify(r.result, null, 2) + '\n');
  ctx.finish(0);
};

const castRpc: CastHandler = async ctx => {
  const method = ctx.args[0];
  if (!method) { ctx.pushOutput('cast rpc: missing method\n'); ctx.finish(1); return; }
  const a = selectAnvil(ctx, 'cast rpc');
  if (!a) { ctx.finish(1); return; }
  // Remaining args are stringified JSON params, or plain strings if unparseable.
  const params: unknown[] = [];
  for (const raw of ctx.args.slice(1)) {
    if (raw.startsWith('--')) break;
    try {
      params.push(JSON.parse(raw));
    } catch {
      params.push(raw);
    }
  }
  const r = await rpc(a, method, params);
  if (r.error) { ctx.pushOutput(`cast rpc: ${r.error.message}\n`); ctx.finish(1); return; }
  ctx.pushOutput(JSON.stringify(r.result, null, 2) + '\n');
  ctx.finish(0);
};

function coerceValue(raw: string, type: string): unknown {
  if (type === 'bool') return raw === 'true';
  if (type === 'address') return raw;
  if (type === 'string') return raw;
  if (type === 'bytes' || /^bytes\d+$/.test(type)) return raw;
  if (/^u?int\d*$/.test(type)) return BigInt(raw);
  throw new Error(`cast: unsupported arg type "${type}"`);
}

function computeSelector(
  forgeLite: ForgeLiteModule,
  sig: string,
): { selector: string; inputTypes: string[] } | null {
  const match = sig.match(/^(\w+)\(([^)]*)\)$/);
  if (!match) return null;
  const inputTypes = match[2].trim() === '' ? [] : match[2].split(',').map(s => s.trim());
  return { selector: forgeLite.computeSelector(match[1], inputTypes), inputTypes };
}

const castCall: CastHandler = async ctx => {
  const to = ctx.args[0];
  const sig = ctx.args[1];
  if (!to || !sig) {
    ctx.pushOutput('cast call: missing <to> <"fn(types)">\n');
    ctx.finish(1);
    return;
  }
  const a = selectAnvil(ctx, 'cast call');
  if (!a) { ctx.finish(1); return; }
  const parsed = computeSelector(ctx.forgeLite, sig);
  if (!parsed) {
    ctx.pushOutput(`cast call: invalid signature "${sig}"\n`);
    ctx.finish(1);
    return;
  }
  const remaining: string[] = [];
  for (let i = 2; i < ctx.args.length; i++) {
    if (ctx.args[i].startsWith('--')) break;
    remaining.push(ctx.args[i]);
  }
  if (remaining.length !== parsed.inputTypes.length) {
    ctx.pushOutput(
      `cast call: ${sig} expects ${parsed.inputTypes.length} args, got ${remaining.length}\n`,
    );
    ctx.finish(1);
    return;
  }
  const values = remaining.map((v, i) => coerceValue(v, parsed.inputTypes[i]));
  const encoded = parsed.inputTypes.length === 0
    ? ''
    : ctx.forgeLite.encodeAbiArgs(parsed.inputTypes.map(t => ({ type: t })), values);
  const data = '0x' + parsed.selector + encoded;
  const from = extractFlagValue(ctx.args, ['--from']) ?? a.accounts[0];
  const r = await rpc(a, 'eth_call', [{ from, to, data }, 'latest']);
  if (r.error) { ctx.pushOutput(`cast call: ${r.error.message}\n`); ctx.finish(1); return; }
  ctx.pushOutput((r.result as string) + '\n');
  ctx.finish(0);
};

const castSend: CastHandler = async ctx => {
  const to = ctx.args[0];
  const sig = ctx.args[1];
  if (!to) {
    ctx.pushOutput('cast send: missing <to> [sig [args...]]\n');
    ctx.finish(1);
    return;
  }
  const a = selectAnvil(ctx, 'cast send');
  if (!a) { ctx.finish(1); return; }
  let data = '0x';
  if (sig) {
    const parsed = computeSelector(ctx.forgeLite, sig);
    if (!parsed) {
      ctx.pushOutput(`cast send: invalid signature "${sig}"\n`);
      ctx.finish(1);
      return;
    }
    const remaining: string[] = [];
    for (let i = 2; i < ctx.args.length; i++) {
      if (ctx.args[i].startsWith('--')) break;
      remaining.push(ctx.args[i]);
    }
    if (remaining.length !== parsed.inputTypes.length) {
      ctx.pushOutput(
        `cast send: ${sig} expects ${parsed.inputTypes.length} args, got ${remaining.length}\n`,
      );
      ctx.finish(1);
      return;
    }
    const values = remaining.map((v, i) => coerceValue(v, parsed.inputTypes[i]));
    const encoded = parsed.inputTypes.length === 0
      ? ''
      : ctx.forgeLite.encodeAbiArgs(parsed.inputTypes.map(t => ({ type: t })), values);
    data = '0x' + parsed.selector + encoded;
  }
  const from = extractFlagValue(ctx.args, ['--from']) ?? a.accounts[0];
  const value = extractFlagValue(ctx.args, ['--value']);
  const tx: Record<string, string> = { from, to, data };
  if (value) tx.value = '0x' + BigInt(value).toString(16);
  const send = await rpc(a, 'eth_sendTransaction', [tx]);
  if (send.error) { ctx.pushOutput(`cast send: ${send.error.message}\n`); ctx.finish(1); return; }
  const hash = send.result as string;
  const receipt = await rpc(a, 'eth_getTransactionReceipt', [hash]);
  const rec = receipt.result as { status?: string; gasUsed?: string; blockNumber?: string } | null;
  if (!rec || rec.status !== '0x1') {
    ctx.pushOutput(`cast send: tx reverted (hash ${hash})\n`);
    ctx.finish(1);
    return;
  }
  ctx.pushOutput(`status              1 (success)\n`);
  ctx.pushOutput(`transactionHash     ${hash}\n`);
  ctx.pushOutput(`blockNumber         ${BigInt(rec.blockNumber ?? '0x0')}\n`);
  ctx.pushOutput(`gasUsed             ${BigInt(rec.gasUsed ?? '0x0')}\n`);
  ctx.finish(0);
};

export const CAST_COMMANDS: Record<string, CastHandler> = {
  // pure
  keccak: castKeccak,
  sig: castSig,
  'to-hex': castToHex,
  'to-dec': castToDec,
  // rpc-backed
  'chain-id': castChainId,
  'block-number': castBlockNumber,
  'gas-price': castGasPrice,
  balance: castBalance,
  nonce: castNonce,
  code: castCode,
  storage: castStorage,
  block: castBlock,
  tx: castTx,
  receipt: castReceipt,
  rpc: castRpc,
  call: castCall,
  send: castSend,
};

/** Top-level entry point mirroring runAnvil / the forge dispatcher. */
export async function runCast(ctx: CastRunnerContext): Promise<void> {
  const subcommand = ctx.args[0];
  if (!subcommand) {
    ctx.pushOutput(`Usage: cast <subcommand> [args...]\n`);
    ctx.pushOutput(`Subcommands: ${Object.keys(CAST_COMMANDS).sort().join(', ')}\n`);
    ctx.finish(1);
    return;
  }
  const handler = CAST_COMMANDS[subcommand];
  if (!handler) {
    ctx.pushOutput(`cast: unknown subcommand "${subcommand}"\n`);
    ctx.pushOutput(`Subcommands: ${Object.keys(CAST_COMMANDS).sort().join(', ')}\n`);
    ctx.finish(1);
    return;
  }
  const sub: CastRunnerContext = {
    ...ctx,
    args: ctx.args.slice(1),
  };
  await handler(sub);
}

/**
 * All `forge <subcommand>` handlers, registered in a dispatch table. Each
 * handler takes a ForgeCommandContext — no access to WorkerManager internals.
 */

import type { ForgeCommand, ForgeCommandContext } from './context.js';
import { extractFlagValue, hasChainIdFlag, parseChainIdArg } from './args.js';
import {
  SCAFFOLD_COUNTER_SOL,
  SCAFFOLD_COUNTER_TEST_SOL,
  addRemapping,
  coerceCtorArg,
  findContractArtifact,
  flattenSources,
  readRemappings,
  readSolSources,
} from './project.js';

const forgeBuild: ForgeCommand = async ctx => {
  const sources = readSolSources(ctx.kernel, ctx.cwd);
  const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
  const result = await ctx.forgeLite.compile(sources, {
    remappings: readRemappings(ctx.kernel, ctx.cwd),
    entries,
  });
  const errors = (result.errors ?? []).filter(e => e.severity === 'error');
  if (errors.length > 0) {
    for (const err of errors) ctx.pushOutput(`Error: ${err.formattedMessage || err.message}\n`);
    ctx.finish(1);
    return;
  }
  const contracts = (result.contracts ?? {}) as Record<string, Record<string, unknown>>;
  const written = writeArtifacts(ctx, contracts);
  const count = Object.values(contracts).reduce((sum, file) => sum + Object.keys(file).length, 0);
  ctx.pushOutput(`Compiled ${count} contract(s) successfully.\n`);
  if (written > 0) ctx.pushOutput(`Wrote ${written} artifact(s) to out/.\n`);
  ctx.finish(0);
};

/** Write Foundry-shaped artifacts to `out/<basename>.sol/<Contract>.json`.
 *  Skips contracts with no bytecode (abstract/interface) — matches what
 *  forge produces for them. Returns the count actually written. */
function writeArtifacts(
  ctx: ForgeCommandContext,
  contracts: Record<string, Record<string, unknown>>,
): number {
  let written = 0;
  for (const [sourcePath, perFile] of Object.entries(contracts)) {
    const sourceBase = sourcePath.slice(sourcePath.lastIndexOf('/') + 1);
    const dir = `${ctx.cwd}/out/${sourceBase}`;
    for (const [name, raw] of Object.entries(perFile)) {
      const c = raw as {
        abi?: unknown;
        evm?: {
          bytecode?: { object?: string; linkReferences?: unknown };
          deployedBytecode?: { object?: string; linkReferences?: unknown };
          methodIdentifiers?: Record<string, string>;
        };
      };
      const bytecodeObj = c.evm?.bytecode?.object ?? '';
      const artifact = {
        abi: c.abi ?? [],
        bytecode: {
          object: bytecodeObj.startsWith('0x') ? bytecodeObj : `0x${bytecodeObj}`,
          linkReferences: c.evm?.bytecode?.linkReferences ?? {},
        },
        deployedBytecode: {
          object: prefix0x(c.evm?.deployedBytecode?.object ?? ''),
          linkReferences: c.evm?.deployedBytecode?.linkReferences ?? {},
        },
        methodIdentifiers: c.evm?.methodIdentifiers ?? {},
      };
      ctx.kernel.fs_mkdir(dir, true);
      ctx.kernel.fs_write_file_str(`${dir}/${name}.json`, JSON.stringify(artifact, null, 2));
      written++;
    }
  }
  return written;
}

function prefix0x(hex: string): string {
  return hex.startsWith('0x') ? hex : `0x${hex}`;
}

const forgeTest: ForgeCommand = async ctx => {
  const matchIdx = ctx.args.indexOf('--match-test');
  const match = matchIdx !== -1 ? ctx.args[matchIdx + 1] : undefined;
  const sources = readSolSources(ctx.kernel, ctx.cwd);
  const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
  const result = await ctx.forgeLite.runTests({
    sources,
    entries,
    remappings: readRemappings(ctx.kernel, ctx.cwd),
    match,
    onOutput: line => ctx.pushOutput(line + '\n'),
  });
  ctx.finish(result.failed > 0 ? 1 : 0);
};

const forgeInstall: ForgeCommand = async ctx => {
  const spec = ctx.args[0];
  if (!spec) {
    ctx.pushOutput('forge install: missing package spec\n');
    ctx.pushOutput('Usage: forge install <org>/<repo>[@ref]\n');
    ctx.finish(1);
    return;
  }
  ctx.pushOutput(`Installing ${spec}...\n`);
  const installed = await ctx.forgeLite.installLibrary(spec);
  const libDir = `${ctx.cwd}/lib/${installed.repo}`;
  ctx.kernel.fs_mkdir(libDir, true);
  for (const [path, content] of Object.entries(installed.files)) {
    const fullPath = `${libDir}/${path}`;
    ctx.kernel.fs_mkdir(fullPath.slice(0, fullPath.lastIndexOf('/')), true);
    ctx.kernel.fs_write_file_str(fullPath, content);
  }
  addRemapping(ctx.kernel, ctx.cwd, installed.repo);
  ctx.pushOutput(
    `Installed ${installed.repo}@${installed.ref} (${Object.keys(installed.files).length} files)\n`,
  );
  ctx.finish(0);
};

const forgeClean: ForgeCommand = ctx => {
  const targets = ['out', 'cache', 'broadcast'];
  const removed: string[] = [];
  for (const dir of targets) {
    const path = `${ctx.cwd}/${dir}`;
    if (ctx.kernel.fs_exists(path)) {
      ctx.kernel.fs_rm(path, true);
      removed.push(dir);
    }
  }
  ctx.pushOutput(removed.length === 0 ? 'Nothing to clean.\n' : `Removed: ${removed.join(', ')}\n`);
  ctx.finish(0);
};

const forgeInit: ForgeCommand = ctx => {
  const force = ctx.args.includes('--force');
  const existing = ['foundry.toml', 'src', 'test'].filter(p => ctx.kernel.fs_exists(`${ctx.cwd}/${p}`));
  if (existing.length > 0 && !force) {
    ctx.pushOutput(
      `forge init: refusing to overwrite existing ${existing.join(', ')} (use --force)\n`,
    );
    ctx.finish(1);
    return;
  }
  const files: Record<string, string> = {
    'foundry.toml': '[profile.default]\nsrc = "src"\ntest = "test"\nout = "out"\nlibs = ["lib"]\n',
    'src/Counter.sol': SCAFFOLD_COUNTER_SOL,
    'test/Counter.t.sol': SCAFFOLD_COUNTER_TEST_SOL,
    '.gitignore': 'out/\ncache/\nbroadcast/\n',
    'README.md': '# New foundry-webc project\n\nRun `forge build`, `forge test`, or `anvil` in this directory.\n',
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = `${ctx.cwd}/${rel}`;
    const parent = full.slice(0, full.lastIndexOf('/'));
    if (parent) ctx.kernel.fs_mkdir(parent, true);
    ctx.kernel.fs_write_file_str(full, content);
  }
  ctx.pushOutput(`Initialized project in ${ctx.cwd}\n`);
  ctx.pushOutput(
    '  created foundry.toml\n  created src/Counter.sol\n  created test/Counter.t.sol\n  created .gitignore\n  created README.md\n',
  );
  ctx.finish(0);
};

const forgeInspect: ForgeCommand = async ctx => {
  const spec = ctx.args[0];
  const field = (ctx.args[1] ?? 'abi').toLowerCase();
  if (!spec) {
    ctx.pushOutput('forge inspect: missing contract argument\n');
    ctx.pushOutput(
      'Usage: forge inspect <Contract|path:Contract> [abi|bytecode|deployedBytecode|methods]\n',
    );
    ctx.finish(1);
    return;
  }
  const sources = readSolSources(ctx.kernel, ctx.cwd);
  const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
  const compilation = await ctx.forgeLite.compile(sources, {
    remappings: readRemappings(ctx.kernel, ctx.cwd),
    entries,
  });
  const errors = (compilation.errors ?? []).filter(e => e.severity === 'error');
  if (errors.length) {
    for (const e of errors) ctx.pushOutput(`Error: ${e.formattedMessage || e.message}\n`);
    ctx.finish(1);
    return;
  }
  const artifact = findContractArtifact(compilation.contracts ?? {}, spec);
  if (!artifact) {
    ctx.pushOutput(`forge inspect: contract "${spec}" not found\n`);
    ctx.finish(1);
    return;
  }
  const contract = artifact.contract as {
    abi?: unknown[];
    evm?: {
      bytecode?: { object?: string };
      deployedBytecode?: { object?: string };
      methodIdentifiers?: Record<string, string>;
    };
  };
  let out: string;
  switch (field) {
    case 'abi':
      out = JSON.stringify(contract.abi ?? [], null, 2);
      break;
    case 'bytecode':
    case 'bin':
      out = '0x' + (contract.evm?.bytecode?.object ?? '').replace(/^0x/, '');
      break;
    case 'deployedbytecode':
    case 'runtimebytecode':
    case 'bin-runtime':
      out = '0x' + (contract.evm?.deployedBytecode?.object ?? '').replace(/^0x/, '');
      break;
    case 'methods':
    case 'methodidentifiers':
    case 'method-identifiers':
      out = JSON.stringify(contract.evm?.methodIdentifiers ?? {}, null, 2);
      break;
    default:
      ctx.pushOutput(`forge inspect: unknown field "${field}"\n`);
      ctx.pushOutput('Known fields: abi, bytecode, deployedBytecode, methods\n');
      ctx.finish(1);
      return;
  }
  ctx.pushOutput(out + '\n');
  ctx.finish(0);
};

const forgeRemove: ForgeCommand = ctx => {
  const name = ctx.args[0];
  if (!name) {
    ctx.pushOutput('forge remove: missing library name\n');
    ctx.finish(1);
    return;
  }
  const libPath = `${ctx.cwd}/lib/${name}`;
  if (!ctx.kernel.fs_exists(libPath)) {
    ctx.pushOutput(`forge remove: lib/${name} not installed\n`);
    ctx.finish(1);
    return;
  }
  ctx.kernel.fs_rm(libPath, true);
  const remapPath = `${ctx.cwd}/remappings.txt`;
  if (ctx.kernel.fs_exists(remapPath)) {
    const text = new TextDecoder().decode(ctx.kernel.fs_read_file(remapPath));
    const kept = text
      .split('\n')
      .filter(line => !line.includes(`lib/${name}/`))
      .join('\n');
    if (kept.trim() === '') {
      ctx.kernel.fs_rm(remapPath, false);
    } else {
      ctx.kernel.fs_write_file_str(remapPath, kept.endsWith('\n') ? kept : kept + '\n');
    }
  }
  ctx.pushOutput(`Removed lib/${name}\n`);
  ctx.finish(0);
};

const forgeUpdate: ForgeCommand = async ctx => {
  const libDir = `${ctx.cwd}/lib`;
  if (!ctx.kernel.fs_exists(libDir)) {
    ctx.pushOutput('forge update: no lib/ directory\n');
    ctx.finish(0);
    return;
  }
  const all = JSON.parse(ctx.kernel.fs_readdir(libDir)) as string[];
  const targets = ctx.args[0] ? [ctx.args[0]] : all;

  for (const name of targets) {
    const installedDir = `${ctx.cwd}/lib/${name}`;
    if (!ctx.kernel.fs_exists(installedDir)) {
      ctx.pushOutput(`forge update: lib/${name} not installed, skipping\n`);
      continue;
    }
    const pkgPath = `${installedDir}/package.json`;
    let orgRepo = name;
    if (ctx.kernel.fs_exists(pkgPath)) {
      try {
        const pkg = JSON.parse(new TextDecoder().decode(ctx.kernel.fs_read_file(pkgPath))) as {
          repository?: { url?: string } | string;
        };
        const rawUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
        if (rawUrl) {
          const match = rawUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)/);
          if (match) orgRepo = `${match[1]}/${match[2]}`;
        }
      } catch {
        /* bad package.json */
      }
    }
    if (!orgRepo.includes('/')) {
      ctx.pushOutput(
        `forge update: don't know the GitHub org for ${name}; reinstall with \`forge install <org>/${name}\`\n`,
      );
      continue;
    }
    ctx.pushOutput(`Updating ${name} from ${orgRepo}...\n`);
    ctx.kernel.fs_rm(installedDir, true);
    const installed = await ctx.forgeLite.installLibrary(orgRepo);
    ctx.kernel.fs_mkdir(installedDir, true);
    for (const [path, content] of Object.entries(installed.files)) {
      const fullPath = `${installedDir}/${path}`;
      ctx.kernel.fs_mkdir(fullPath.slice(0, fullPath.lastIndexOf('/')), true);
      ctx.kernel.fs_write_file_str(fullPath, content);
    }
    ctx.pushOutput(`  ${installed.repo}@${installed.ref} (${Object.keys(installed.files).length} files)\n`);
  }
  ctx.finish(0);
};

const forgeConfig: ForgeCommand = ctx => {
  const path = `${ctx.cwd}/foundry.toml`;
  let text = '';
  if (ctx.kernel.fs_exists(path)) text = new TextDecoder().decode(ctx.kernel.fs_read_file(path));
  ctx.pushOutput('[profile.default]\n');
  const defaults: Record<string, string> = {
    src: '"src"',
    test: '"test"',
    out: '"out"',
    libs: '["lib"]',
    solc: '"^0.8.0"',
  };
  for (const [k, v] of Object.entries(defaults)) {
    const re = new RegExp(`^\\s*${k}\\s*=\\s*(.+?)\\s*$`, 'm');
    const m = text.match(re);
    ctx.pushOutput(`${k} = ${m ? m[1] : v}\n`);
  }
  const remaps = readRemappings(ctx.kernel, ctx.cwd);
  if (remaps.length) {
    ctx.pushOutput('\n# remappings\n');
    for (const r of remaps) ctx.pushOutput(`  ${r}\n`);
  }
  ctx.finish(0);
};

const forgeTree: ForgeCommand = ctx => {
  const libDir = `${ctx.cwd}/lib`;
  if (!ctx.kernel.fs_exists(libDir)) {
    ctx.pushOutput('No libs installed\n');
    ctx.finish(0);
    return;
  }
  const names = (JSON.parse(ctx.kernel.fs_readdir(libDir)) as string[]).sort();
  if (names.length === 0) {
    ctx.pushOutput('No libs installed\n');
    ctx.finish(0);
    return;
  }
  const remaps = readRemappings(ctx.kernel, ctx.cwd);
  for (const name of names) {
    let version = '';
    const tryPkg = [
      `${ctx.cwd}/lib/${name}/contracts/package.json`,
      `${ctx.cwd}/lib/${name}/src/package.json`,
      `${ctx.cwd}/lib/${name}/package.json`,
    ];
    for (const p of tryPkg) {
      if (!ctx.kernel.fs_exists(p)) continue;
      try {
        const pkg = JSON.parse(new TextDecoder().decode(ctx.kernel.fs_read_file(p))) as {
          version?: string;
          private?: boolean;
        };
        if (pkg.private) continue;
        version = pkg.version ? `@${pkg.version}` : '';
        break;
      } catch {
        /* bad package.json */
      }
    }
    const remap = remaps.find(r => r.includes(`lib/${name}/`));
    ctx.pushOutput(`└─ ${name}${version}\n`);
    if (remap) ctx.pushOutput(`   ${remap}\n`);
  }
  ctx.finish(0);
};

const forgeFlatten: ForgeCommand = ctx => {
  const target = ctx.args[0];
  if (!target) {
    ctx.pushOutput('forge flatten: missing file argument\n');
    ctx.finish(1);
    return;
  }
  const targetPath = target.startsWith('/') ? target : `${ctx.cwd}/${target}`;
  if (!ctx.kernel.fs_exists(targetPath)) {
    ctx.pushOutput(`forge flatten: ${target} not found\n`);
    ctx.finish(1);
    return;
  }
  const sources = readSolSources(ctx.kernel, ctx.cwd);
  const remaps = readRemappings(ctx.kernel, ctx.cwd);
  const relTarget = target.startsWith(ctx.cwd) ? target.slice(ctx.cwd.length + 1) : target;
  ctx.pushOutput(flattenSources(relTarget, sources, remaps));
  ctx.finish(0);
};

/** Parse `--value` as decimal wei, hex wei, or Nether/Ngwei. */
function parseValueArg(raw: string | undefined): bigint | undefined {
  if (raw === undefined) return undefined;
  const match = raw.match(/^(\d+(?:\.\d+)?)(ether|gwei|wei)?$/);
  if (!match) return BigInt(raw); // accepts hex via BigInt
  const [, amount, unit = 'wei'] = match;
  const multipliers: Record<string, bigint> = {
    wei: 1n,
    gwei: 10n ** 9n,
    ether: 10n ** 18n,
  };
  // amount may be fractional (e.g. "0.5ether"); scale carefully.
  if (amount.includes('.')) {
    const [whole, frac] = amount.split('.');
    const scale = multipliers[unit];
    const fracScale = 10n ** BigInt(frac.length);
    return (BigInt(whole) * scale) + (BigInt(frac) * scale) / fracScale;
  }
  return BigInt(amount) * multipliers[unit];
}

const forgeCreate: ForgeCommand = async ctx => {
  const spec = ctx.args[0];
  if (!spec) {
    ctx.pushOutput('forge create: missing contract argument\n');
    ctx.pushOutput(
      'Usage: forge create <path:Contract|Contract> [--constructor-args ...] [--value <amount>] [--chain-id <n>] [--from <addr>]\n',
    );
    ctx.finish(1);
    return;
  }

  // --constructor-args takes everything until the next --flag.
  const ctorStart = ctx.args.indexOf('--constructor-args');
  const ctorArgs: string[] = ctorStart === -1 ? [] : ctx.args.slice(ctorStart + 1);
  const stopIdx = ctorArgs.findIndex(a => a.startsWith('--'));
  const ctorValues = stopIdx === -1 ? ctorArgs : ctorArgs.slice(0, stopIdx);

  const fullArgs = ['forge-create', ...ctx.args];
  const requestedChainId = parseChainIdArg(fullArgs);
  if (requestedChainId === null) {
    ctx.pushOutput('forge create: --chain-id requires a positive integer\n');
    ctx.finish(1);
    return;
  }

  let anvil: ReturnType<typeof selectAnvil>;
  try {
    anvil = selectAnvil(ctx, requestedChainId, hasChainIdFlag(fullArgs));
  } catch (err) {
    ctx.pushOutput((err as Error).message + '\n');
    ctx.finish(1);
    return;
  }

  const senderArg = extractFlagValue(ctx.args, ['--from']);
  const valueRaw = extractFlagValue(ctx.args, ['--value']);
  let txValue: bigint | undefined;
  try {
    txValue = parseValueArg(valueRaw);
  } catch {
    ctx.pushOutput(`forge create: cannot parse --value "${valueRaw}"\n`);
    ctx.finish(1);
    return;
  }

  ctx.pushOutput(`Compiling for forge create ${spec}...\n`);
  const sources = readSolSources(ctx.kernel, ctx.cwd);
  const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
  const compilation = await ctx.forgeLite.compile(sources, {
    remappings: readRemappings(ctx.kernel, ctx.cwd),
    entries,
  });
  const errors = (compilation.errors ?? []).filter(e => e.severity === 'error');
  if (errors.length) {
    for (const e of errors) ctx.pushOutput(`Error: ${e.formattedMessage || e.message}\n`);
    ctx.finish(1);
    return;
  }

  const artifact = findContractArtifact(compilation.contracts ?? {}, spec);
  if (!artifact) {
    ctx.pushOutput(`forge create: contract "${spec}" not found\n`);
    ctx.finish(1);
    return;
  }
  const { name, contract } = artifact;
  const evm = (contract as { evm?: { bytecode?: { object?: string } } }).evm;
  const bytecode = evm?.bytecode?.object;
  if (!bytecode || bytecode === '0x') {
    ctx.pushOutput(`forge create: ${name} has no bytecode (abstract?)\n`);
    ctx.finish(1);
    return;
  }

  const abi = (contract as { abi?: Array<{ type: string; inputs?: { type: string }[] }> }).abi ?? [];
  const ctor = abi.find(f => f.type === 'constructor');
  const ctorParams = ctor?.inputs ?? [];
  if (ctorValues.length !== ctorParams.length) {
    ctx.pushOutput(
      `forge create: ${name} constructor expects ${ctorParams.length} args, got ${ctorValues.length}\n`,
    );
    ctx.finish(1);
    return;
  }
  const decodedValues = ctorValues.map((v, i) => coerceCtorArg(v, ctorParams[i].type));

  let encodedArgs = '';
  try {
    encodedArgs = ctx.forgeLite.encodeAbiArgs(ctorParams, decodedValues);
  } catch (err) {
    ctx.pushOutput(`forge create: failed to encode constructor args: ${(err as Error).message}\n`);
    ctx.finish(1);
    return;
  }

  const deploymentData = '0x' + bytecode.replace(/^0x/, '') + encodedArgs;
  const from = senderArg ?? anvil.accounts[0];
  const txParams: Record<string, string> = { from, data: deploymentData };
  if (txValue !== undefined && txValue !== 0n) txParams.value = '0x' + txValue.toString(16);

  const sendResp = JSON.parse(
    await anvil.handleRequest(
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendTransaction', params: [txParams] }),
    ),
  ) as { result?: string; error?: { message: string } };
  if (sendResp.error) {
    ctx.pushOutput(`forge create: ${sendResp.error.message}\n`);
    ctx.finish(1);
    return;
  }
  const txHash = sendResp.result as string;

  const receiptResp = JSON.parse(
    await anvil.handleRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'eth_getTransactionReceipt',
        params: [txHash],
      }),
    ),
  ) as { result?: { contractAddress?: string; status?: string } | null };
  const address = receiptResp.result?.contractAddress;
  if (!address || receiptResp.result?.status !== '0x1') {
    ctx.pushOutput(`forge create: deployment reverted (tx ${txHash})\n`);
    ctx.finish(1);
    return;
  }

  ctx.pushOutput(`Compiled ${name} successfully.\n`);
  ctx.pushOutput(`Deployer: ${from}\n`);
  ctx.pushOutput(`Deployed to: ${address}\n`);
  ctx.pushOutput(`Transaction hash: ${txHash}\n`);
  ctx.finish(0);
};

/** Pick the running anvil instance to deploy to. */
function selectAnvil(
  ctx: ForgeCommandContext,
  requestedChainId: number,
  userSpecifiedChainId: boolean,
): { chainId: number; accounts: string[]; handleRequest(body: string): Promise<string> } {
  const instances = ctx.anvilInstances;
  if (userSpecifiedChainId) {
    const found = instances.get(requestedChainId);
    if (!found) {
      throw new Error(
        `forge create: no anvil running on chain ${requestedChainId} (start one with \`anvil --chain-id ${requestedChainId}\`)`,
      );
    }
    return found;
  }
  if (instances.size === 0) {
    throw new Error('forge create: no anvil running (start one with `anvil`)');
  }
  if (instances.size === 1) {
    return instances.values().next().value!;
  }
  const chains = Array.from(instances.keys()).sort((a, b) => a - b).join(', ');
  throw new Error(
    `forge create: multiple anvils running (${chains}); pick one with --chain-id <n>`,
  );
}

const forgeSnapshot: ForgeCommand = async ctx => {
  const check = ctx.args.includes('--check');
  const diff = ctx.args.includes('--diff');
  const snapPath = `${ctx.cwd}/.gas-snapshot`;

  const sources = readSolSources(ctx.kernel, ctx.cwd);
  const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
  const result = await ctx.forgeLite.runTests({
    sources,
    entries,
    remappings: readRemappings(ctx.kernel, ctx.cwd),
    onOutput: line => ctx.pushOutput(line + '\n'),
  });
  if (result.failed > 0) {
    ctx.pushOutput(`forge snapshot: ${result.failed} test(s) failed, not writing snapshot\n`);
    ctx.finish(1);
    return;
  }

  const current = new Map<string, number>();
  for (const r of result.results) {
    current.set(`${r.contract}:${r.function}()`, r.gasUsed);
  }
  const currentLines = Array.from(current.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, gas]) => `${key} (gas: ${gas})`)
    .join('\n') + '\n';

  if (diff || check) {
    if (!ctx.kernel.fs_exists(snapPath)) {
      ctx.pushOutput('forge snapshot: no existing .gas-snapshot to diff against\n');
      ctx.finish(check ? 1 : 0);
      return;
    }
    const previous = parseSnapshot(new TextDecoder().decode(ctx.kernel.fs_read_file(snapPath)));
    const keys = new Set([...current.keys(), ...previous.keys()]);
    const deltas: { key: string; prev?: number; curr?: number; delta: number }[] = [];
    for (const key of keys) {
      const prev = previous.get(key);
      const curr = current.get(key);
      if (prev === curr) continue;
      deltas.push({ key, prev, curr, delta: (curr ?? 0) - (prev ?? 0) });
    }
    if (deltas.length === 0) {
      ctx.pushOutput('No gas differences.\n');
      ctx.finish(0);
      return;
    }
    deltas.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta));
    for (const d of deltas) {
      const prev = d.prev ?? '(new)';
      const curr = d.curr ?? '(removed)';
      const sign = d.delta > 0 ? '+' : '';
      ctx.pushOutput(`  ${d.key}: ${prev} → ${curr}  (${sign}${d.delta})\n`);
    }
    ctx.finish(check ? 1 : 0);
    return;
  }

  ctx.kernel.fs_write_file_str(snapPath, currentLines);
  ctx.pushOutput(`Wrote ${current.size} snapshot(s) to .gas-snapshot\n`);
  ctx.finish(0);
};

export function parseSnapshot(text: string): Map<string, number> {
  const out = new Map<string, number>();
  const re = /^(.+?)\s*\(gas:\s*(\d+)\)\s*$/;
  for (const line of text.split('\n')) {
    const m = line.match(re);
    if (m) out.set(m[1].trim(), Number(m[2]));
  }
  return out;
}

const forgeScript: ForgeCommand = async ctx => {
  const spec = ctx.args[0];
  if (!spec) {
    ctx.pushOutput('forge script: missing script argument\n');
    ctx.pushOutput('Usage: forge script <Contract|path:Contract> [--sig "fn()"] [--chain-id <n>] [--from <addr>]\n');
    ctx.finish(1);
    return;
  }
  const sig = extractFlagValue(ctx.args, ['--sig']) ?? 'run()';
  if (ctx.args.includes('--broadcast')) {
    ctx.pushOutput(
      'forge script: --broadcast has no effect — cheatcode support (vm.startBroadcast) is not implemented yet. '
        + 'The script still runs end-to-end against the selected anvil; any deployments/calls it makes land in that chain\'s state.\n',
    );
  }

  const fullArgs = ['forge-script', ...ctx.args];
  const requestedChainId = parseChainIdArg(fullArgs);
  if (requestedChainId === null) {
    ctx.pushOutput('forge script: --chain-id requires a positive integer\n');
    ctx.finish(1);
    return;
  }

  let anvil: ReturnType<typeof selectAnvil>;
  try {
    anvil = selectAnvil(ctx, requestedChainId, hasChainIdFlag(fullArgs));
  } catch (err) {
    ctx.pushOutput((err as Error).message.replace('forge create:', 'forge script:') + '\n');
    ctx.finish(1);
    return;
  }
  const senderArg = extractFlagValue(ctx.args, ['--from']);

  ctx.pushOutput(`Compiling ${spec}...\n`);
  const sources = readSolSources(ctx.kernel, ctx.cwd);
  const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
  const compilation = await ctx.forgeLite.compile(sources, {
    remappings: readRemappings(ctx.kernel, ctx.cwd),
    entries,
  });
  const errors = (compilation.errors ?? []).filter(e => e.severity === 'error');
  if (errors.length) {
    for (const e of errors) ctx.pushOutput(`Error: ${e.formattedMessage || e.message}\n`);
    ctx.finish(1);
    return;
  }
  const artifact = findContractArtifact(compilation.contracts ?? {}, spec);
  if (!artifact) {
    ctx.pushOutput(`forge script: contract "${spec}" not found\n`);
    ctx.finish(1);
    return;
  }
  const contract = artifact.contract as {
    abi?: Array<{ type: string; name?: string; inputs?: { type: string }[] }>;
    evm?: { bytecode?: { object?: string } };
  };
  const bytecode = contract.evm?.bytecode?.object;
  if (!bytecode || bytecode === '0x') {
    ctx.pushOutput(`forge script: ${artifact.name} has no bytecode (abstract?)\n`);
    ctx.finish(1);
    return;
  }

  // Parse the --sig. We only support `name()` and `name(type,type,...)` — no args.
  const sigMatch = sig.match(/^(\w+)\(([^)]*)\)$/);
  if (!sigMatch) {
    ctx.pushOutput(`forge script: invalid --sig "${sig}"\n`);
    ctx.finish(1);
    return;
  }
  const fnName = sigMatch[1];
  const fnInputs = sigMatch[2].trim();
  if (fnInputs !== '') {
    ctx.pushOutput('forge script: sigs with arguments are not yet supported\n');
    ctx.finish(1);
    return;
  }

  // Deploy the script contract.
  const from = senderArg ?? anvil.accounts[0];
  const deployResp = JSON.parse(
    await anvil.handleRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_sendTransaction',
        params: [{ from, data: '0x' + bytecode.replace(/^0x/, '') }],
      }),
    ),
  ) as { result?: string; error?: { message: string } };
  if (deployResp.error) {
    ctx.pushOutput(`forge script: ${deployResp.error.message}\n`);
    ctx.finish(1);
    return;
  }
  const deployReceipt = JSON.parse(
    await anvil.handleRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'eth_getTransactionReceipt',
        params: [deployResp.result],
      }),
    ),
  ).result as { contractAddress?: string; status?: string } | null;
  if (!deployReceipt?.contractAddress || deployReceipt.status !== '0x1') {
    ctx.pushOutput('forge script: script contract failed to deploy\n');
    ctx.finish(1);
    return;
  }
  ctx.pushOutput(`Deployed script at ${deployReceipt.contractAddress}\n`);

  // Call the entry function.
  const selector = ctx.forgeLite.computeSelector(fnName, []);
  const runResp = JSON.parse(
    await anvil.handleRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'eth_sendTransaction',
        params: [{ from, to: deployReceipt.contractAddress, data: '0x' + selector }],
      }),
    ),
  ) as { result?: string; error?: { message: string } };
  if (runResp.error) {
    ctx.pushOutput(`forge script: ${sig}: ${runResp.error.message}\n`);
    ctx.finish(1);
    return;
  }
  const runReceipt = JSON.parse(
    await anvil.handleRequest(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'eth_getTransactionReceipt',
        params: [runResp.result],
      }),
    ),
  ).result as { status?: string; gasUsed?: string; logs?: unknown[] } | null;
  if (!runReceipt || runReceipt.status !== '0x1') {
    ctx.pushOutput(`forge script: ${sig} reverted (tx ${runResp.result})\n`);
    ctx.finish(1);
    return;
  }
  ctx.pushOutput(`${sig} executed successfully.\n`);
  ctx.pushOutput(`Gas: ${runReceipt.gasUsed ? BigInt(runReceipt.gasUsed).toString() : '?'}\n`);
  ctx.pushOutput(`Transaction: ${runResp.result}\n`);
  ctx.finish(0);
};

const forgeDoc: ForgeCommand = async ctx => {
  const sources = readSolSources(ctx.kernel, ctx.cwd);
  const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
  // Request devdoc/userdoc in addition to the normal outputs.
  const compilation = await ctx.forgeLite.compile(sources, {
    remappings: readRemappings(ctx.kernel, ctx.cwd),
    entries,
    settings: {
      outputSelection: {
        '*': {
          '*': [
            'abi',
            'evm.bytecode',
            'evm.deployedBytecode',
            'evm.methodIdentifiers',
            'devdoc',
            'userdoc',
          ],
        },
      },
    },
  });
  const errors = (compilation.errors ?? []).filter(e => e.severity === 'error');
  if (errors.length) {
    for (const e of errors) ctx.pushOutput(`Error: ${e.formattedMessage || e.message}\n`);
    ctx.finish(1);
    return;
  }

  const docDir = `${ctx.cwd}/docs`;
  ctx.kernel.fs_mkdir(docDir, true);
  let written = 0;
  for (const [, byName] of Object.entries(compilation.contracts ?? {})) {
    for (const [name, contract] of Object.entries(byName)) {
      const c = contract as {
        abi?: Array<{ type: string; name?: string; inputs?: { type: string; name?: string }[]; outputs?: { type: string; name?: string }[] }>;
        devdoc?: { methods?: Record<string, { details?: string; params?: Record<string, string>; returns?: Record<string, string> }>; title?: string };
        userdoc?: { methods?: Record<string, { notice?: string }>; notice?: string };
      };
      const md = renderContractDoc(name, c);
      ctx.kernel.fs_write_file_str(`${docDir}/${name}.md`, md);
      written++;
    }
  }
  ctx.pushOutput(`Wrote ${written} doc file(s) to docs/\n`);
  ctx.finish(0);
};

function renderContractDoc(
  name: string,
  c: {
    abi?: Array<{ type: string; name?: string; inputs?: { type: string; name?: string }[]; outputs?: { type: string; name?: string }[] }>;
    devdoc?: { methods?: Record<string, { details?: string; params?: Record<string, string>; returns?: Record<string, string> }>; title?: string };
    userdoc?: { methods?: Record<string, { notice?: string }>; notice?: string };
  },
): string {
  const lines: string[] = [];
  lines.push(`# ${name}`);
  if (c.devdoc?.title) lines.push('', c.devdoc.title);
  if (c.userdoc?.notice) lines.push('', c.userdoc.notice);
  lines.push('');
  const fns = (c.abi ?? []).filter(f => f.type === 'function');
  if (fns.length === 0) {
    lines.push('_No public functions._');
    return lines.join('\n') + '\n';
  }
  lines.push('## Functions');
  for (const fn of fns) {
    const params = (fn.inputs ?? []).map(p => `${p.type}${p.name ? ' ' + p.name : ''}`).join(', ');
    const sigKey = `${fn.name}(${(fn.inputs ?? []).map(p => p.type).join(',')})`;
    const notice = c.userdoc?.methods?.[sigKey]?.notice;
    const dev = c.devdoc?.methods?.[sigKey];
    lines.push('', `### \`${fn.name}(${params})\``);
    if (notice) lines.push('', notice);
    if (dev?.details) lines.push('', dev.details);
    if (dev?.params && Object.keys(dev.params).length) {
      lines.push('', '**Parameters**');
      for (const [pname, desc] of Object.entries(dev.params)) {
        lines.push(`- \`${pname}\` — ${desc}`);
      }
    }
    if (dev?.returns && Object.keys(dev.returns).length) {
      lines.push('', '**Returns**');
      for (const [rname, desc] of Object.entries(dev.returns)) {
        lines.push(`- \`${rname}\` — ${desc}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

const forgeFmt: ForgeCommand = async ctx => {
  const check = ctx.args.includes('--check');
  // prettier + prettier-plugin-solidity are heavy (~6MB) and are not
  // dependencies of this package: the host opts in. A host that bundles them
  // sets `globalThis.__wc_prettier` and `globalThis.__wc_prettierPluginSolidity`
  // (the same pre-injection convention as `__wc_forgeLite`). Otherwise they
  // are imported by name at run time, which works where the page can resolve
  // bare specifiers (an import map, or Node).
  //
  // The names are held in a variable on purpose. Written as string literals,
  // a consumer's bundler resolves them at build time and fails the whole
  // production build when they are not installed ("Rollup failed to resolve
  // import \"prettier\""), although only `forge fmt` ever needs them.
  type Prettier = { format(input: string, opts: unknown): Promise<string> };
  const injected = globalThis as { __wc_prettier?: Prettier; __wc_prettierPluginSolidity?: unknown };
  let prettier: Prettier;
  let soliditPlugin: unknown;
  try {
    if (injected.__wc_prettier && injected.__wc_prettierPluginSolidity) {
      prettier = injected.__wc_prettier;
      soliditPlugin = injected.__wc_prettierPluginSolidity;
    } else {
      const optional = ['prettier', 'prettier-plugin-solidity'];
      prettier = (await import(/* @vite-ignore */ optional[0])) as unknown as Prettier;
      soliditPlugin = await import(/* @vite-ignore */ optional[1]);
    }
  } catch {
    ctx.pushOutput(
      'forge fmt: prettier + prettier-plugin-solidity not available (the host page must provide them).\n',
    );
    ctx.finish(1);
    return;
  }

  const sources = readSolSources(ctx.kernel, ctx.cwd);
  const targets = Object.entries(sources).filter(([path]) => !path.startsWith('lib/'));
  const mismatches: string[] = [];
  for (const [path, content] of targets) {
    let formatted: string;
    try {
      formatted = await prettier.format(content, { parser: 'solidity-parse', plugins: [soliditPlugin] });
    } catch (err) {
      ctx.pushOutput(`forge fmt: ${path}: ${(err as Error).message}\n`);
      continue;
    }
    if (formatted === content) continue;
    if (check) {
      mismatches.push(path);
    } else {
      ctx.kernel.fs_write_file_str(`${ctx.cwd}/${path}`, formatted);
      ctx.pushOutput(`  formatted ${path}\n`);
    }
  }
  if (check && mismatches.length > 0) {
    for (const m of mismatches) ctx.pushOutput(`  not formatted: ${m}\n`);
    ctx.finish(1);
    return;
  }
  ctx.finish(0);
};

const forgeCoverage: ForgeCommand = async ctx => {
  const sources = readSolSources(ctx.kernel, ctx.cwd);
  const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
  // Request deployedBytecode explicitly — default output already includes it
  // but if a user passes custom settings we want to be sure.
  const compilation = await ctx.forgeLite.compile(sources, {
    remappings: readRemappings(ctx.kernel, ctx.cwd),
    entries,
  });
  const compErrors = (compilation.errors ?? []).filter(e => e.severity === 'error');
  if (compErrors.length) {
    for (const e of compErrors) ctx.pushOutput(`Error: ${e.formattedMessage || e.message}\n`);
    ctx.finish(1);
    return;
  }

  ctx.pushOutput('Running tests with coverage tracking...\n');
  const result = await ctx.forgeLite.runTests({
    compilation,
    coverage: true,
    onOutput: line => ctx.pushOutput(line + '\n'),
  });
  if (!result.coverage || result.coverage.length === 0) {
    ctx.pushOutput('\nNo coverage data recorded.\n');
    ctx.finish(result.failed > 0 ? 1 : 0);
    return;
  }

  const entriesOut = ctx.forgeLite.summarizeCoverage(result.coverage, compilation);

  if (entriesOut.length === 0) {
    ctx.pushOutput(
      '\nNo addresses matched compiled contracts. (Coverage only tracks deployed runtime bytecode; constructor-only code isn\'t mapped.)\n',
    );
    ctx.finish(result.failed > 0 ? 1 : 0);
    return;
  }

  // Aggregate per (file, contract).
  const agg = new Map<string, { touched: number; total: number; addrs: number }>();
  for (const e of entriesOut) {
    const key = `${e.file}:${e.contract}`;
    const cur = agg.get(key) ?? { touched: 0, total: e.pcsTotal, addrs: 0 };
    cur.touched = Math.max(cur.touched, e.pcsTouched); // dedup across addresses
    cur.total = e.pcsTotal;
    cur.addrs += 1;
    agg.set(key, cur);
  }

  ctx.pushOutput('\nCoverage (instruction-level, runtime bytecode only):\n');
  const rows = Array.from(agg.entries())
    .map(([key, v]) => ({
      key,
      percent: v.total === 0 ? 0 : (v.touched / v.total) * 100,
      touched: v.touched,
      total: v.total,
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
  const pad = Math.max(...rows.map(r => r.key.length), 20);
  for (const r of rows) {
    const pct = r.percent.toFixed(1).padStart(5);
    ctx.pushOutput(`  ${r.key.padEnd(pad)}  ${pct}%  (${r.touched}/${r.total})\n`);
  }
  ctx.finish(result.failed > 0 ? 1 : 0);
};

/** Subcommand → handler. */
export const FORGE_COMMANDS: Record<string, ForgeCommand> = {
  build: forgeBuild,
  test: forgeTest,
  install: forgeInstall,
  clean: forgeClean,
  create: forgeCreate,
  init: forgeInit,
  inspect: forgeInspect,
  remove: forgeRemove,
  rm: forgeRemove,
  update: forgeUpdate,
  config: forgeConfig,
  tree: forgeTree,
  flatten: forgeFlatten,
  snapshot: forgeSnapshot,
  script: forgeScript,
  doc: forgeDoc,
  fmt: forgeFmt,
  coverage: forgeCoverage,
};

export { parseValueArg };

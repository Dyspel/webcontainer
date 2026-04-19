/**
 * Argument parsers for forge/anvil CLI invocations. Exported so unit tests
 * can exercise them without spinning up a WorkerManager.
 */

/** Extract the value of `--flag <val>` or `--flag=<val>` from argv. */
export function extractFlagValue(args: string[], names: string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    for (const name of names) {
      if (a === name) return args[i + 1];
      const prefix = name + '=';
      if (a.startsWith(prefix)) return a.slice(prefix.length);
    }
  }
  return undefined;
}

export function hasChainIdFlag(args: string[]): boolean {
  return args.some(
    a =>
      a === '--chain-id' ||
      a === '--chain.id' ||
      a.startsWith('--chain-id=') ||
      a.startsWith('--chain.id='),
  );
}

/** `--chain-id <n>` (or `--chain.id`). Returns 31337 default, null on bad input. */
export function parseChainIdArg(args: string[]): number | null {
  const raw = extractFlagValue(args, ['--chain-id', '--chain.id']);
  if (raw === undefined) return 31337;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

/** `--fork-url <url>` or `--rpc-url <url>`. */
export function parseForkUrlArg(args: string[]): string | undefined {
  return extractFlagValue(args, ['--fork-url', '--rpc-url']);
}

/** `--fork-block-number <n>`. undefined when absent, null on bad input. */
export function parseForkBlockArg(args: string[]): number | undefined | null {
  const raw = extractFlagValue(args, ['--fork-block-number', '--fork.block-number']);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

/** `--accounts <n>`. undefined when absent, null on bad input. */
export function parseAccountsArg(args: string[]): number | undefined | null {
  const raw = extractFlagValue(args, ['--accounts']);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

/** `--mnemonic "phrase"` or `-m`. */
export function parseMnemonicArg(args: string[]): string | undefined {
  return extractFlagValue(args, ['--mnemonic', '-m']);
}

/** `--block-time <seconds>` / `--block.time` / `-b`. */
export function parseBlockTimeArg(args: string[]): number | undefined | null {
  const raw = extractFlagValue(args, ['--block-time', '--block.time', '-b']);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

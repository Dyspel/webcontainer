/**
 * Ambient types for @foundry-webc/forge-lite.
 * webcontainer-oss dynamically imports forge-lite when `forge`/`anvil` is
 * executed, but does not depend on it directly (consumer apps install both
 * packages). This declaration mirrors only the surface we call.
 */
declare module '@foundry-webc/forge-lite' {
  export function setWasmUrl(url: string | URL): void;

  export function compile(
    sources: Record<string, string>,
    options?: {
      settings?: Record<string, unknown>;
      solcVersion?: string;
      remappings?: string[];
      entries?: string[];
    },
  ): Promise<{
    contracts?: Record<string, Record<string, unknown>>;
    errors?: Array<{ severity: string; message: string; formattedMessage?: string }>;
  }>;

  export function runTests(options: {
    sources?: Record<string, string>;
    compilation?: unknown;
    match?: string | RegExp;
    onOutput?: (line: string) => void;
    gasLimit?: number;
    solcVersion?: string;
    remappings?: string[];
    entries?: string[];
    coverage?: boolean;
  }): Promise<{
    failed: number;
    passed: number;
    results: Array<{ contract: string; function: string; passed: boolean; gasUsed: number }>;
    coverage?: Array<{ address: string; pcs: number[]; deployedCode: string }>;
  }>;

  export function summarizeCoverage(
    hits: Array<{ address: string; pcs: number[]; deployedCode: string }>,
    compilation: unknown,
  ): Array<{
    address: string;
    file: string;
    contract: string;
    pcsTouched: number;
    pcsTotal: number;
    percent: number;
  }>;

  export function computeSelector(name: string, inputTypes: string[]): string;
  export function keccak256Hex(data: string | Uint8Array): string;

  export function loadEvmWasm(): Promise<{
    enable_coverage(): void;
    disable_coverage(): void;
    reset_coverage(): void;
    coverage_hits(): string;
    free(): void;
  }>;

  export function createAnvil(options?: {
    chainId?: number;
    accounts?: string[];
    accountCount?: number;
    mnemonic?: string;
    balance?: string;
    blockTime?: number;
    fork?: { url: string; blockTag?: string | number };
  }): Promise<{
    handleRequest(body: string): Promise<string>;
    accounts: string[];
    privateKeys: string[];
    chainId: number;
    mnemonic?: string;
    fork?: { url: string; blockNumber: number; blockHash: string };
  }>;

  export function installLibrary(
    spec: string,
  ): Promise<{ repo: string; ref: string; files: Record<string, string> }>;

  export function encodeAbiArgs(
    params: { type: string }[],
    values: unknown[],
  ): string;
}

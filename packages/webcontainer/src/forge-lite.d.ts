declare module '@foundry-webc/forge-lite' {
  export function compile(
    sources: Record<string, string>
  ): Promise<{
    contracts?: Record<string, Record<string, unknown>>;
    errors?: Array<{ severity: string; message: string; formattedMessage?: string }>;
  }>;

  export function runTests(options: {
    sources: Record<string, string>;
    match?: string;
    onOutput?: (line: string) => void;
  }): Promise<{
    failed: number;
    results: Array<{
      name: string;
      passed: boolean;
      gas?: number;
      error?: string;
    }>;
  }>;

  export function createAnvil(): Promise<{
    stop: () => void;
  }>;
}

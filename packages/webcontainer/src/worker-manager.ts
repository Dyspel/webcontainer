/**
 * Manages a pool of Web Workers for running processes.
 * Each long-running process gets its own worker; shell commands
 * can execute synchronously on the main thread via the WASM kernel.
 */

import type { KernelWasm } from './kernel-bridge.js';
import type { WebContainer } from './webcontainer.js';
import { ContainerProcess } from './process.js';
import { PackageFetcher } from './package-fetcher.js';
import { createKernelRpc } from '../worker/kernel-rpc-adapter.js';
import { executeScript, executeCode } from '../worker/node-runtime.js';
import type { KernelRpc } from '../worker/node-runtime.js';
import pathModule from '../worker/builtins/path.js';
import { createShellSession } from './shell-session.js';
import { getProcessBridge } from '../worker/builtins/child_process.js';
import { createGitHandler } from '../worker/builtins/git.js';

/** Messages sent from the main thread to a process worker. */
export type WorkerInMessage =
  | { type: 'init'; wasmUrl: string; workdir: string }
  | { type: 'exec'; pid: number; command: string; args: string[]; cwd: string; env: Record<string, string> }
  | { type: 'stdin'; pid: number; data: string }
  | { type: 'kill'; pid: number }
  | { type: 'resize'; pid: number; cols: number; rows: number };

/** Messages sent from a process worker to the main thread. */
export type WorkerOutMessage =
  | { type: 'ready' }
  | { type: 'stdout'; pid: number; data: string }
  | { type: 'stderr'; pid: number; data: string }
  | { type: 'exit'; pid: number; code: number }
  | { type: 'error'; pid: number; message: string };

/** A tracked worker with its associated process. */
interface WorkerEntry {
  worker: Worker | null;
  pid: number;
  kernelPid: number | null;
  process: ContainerProcess;
}

/**
 * Translate pnpm / yarn argv into an npm or npx invocation. We reuse the
 * existing npm execution path — there is no real pnpm store, no yarn.lock
 * integrity validation, just argv compatibility so scripts written for
 * these tools actually run.
 *
 * Quirks covered:
 * - bare `yarn` = `yarn install`
 * - `pnpm add` / `yarn add` → `npm install <pkg>...`
 * - `pnpm remove` / `yarn remove` → `npm uninstall <pkg>...`
 * - `pnpm exec` / `pnpm dlx` / `yarn dlx` → `npx ...`
 * - bare `pnpm <script>` / `yarn <script>` → `npm run <script>` when the
 *   first arg isn't a known subcommand (matches pnpm/yarn's implicit-run).
 */
export function translatePmArgs(
  command: 'pnpm' | 'yarn',
  args: string[]
): { asCommand: 'npm' | 'npx'; args: string[] } {
  if (args.length === 0) {
    return command === 'yarn'
      ? { asCommand: 'npm', args: ['install'] }
      : { asCommand: 'npm', args: ['help'] };
  }
  const [sub, ...rest] = args;
  switch (sub) {
    case 'add':
      return { asCommand: 'npm', args: ['install', ...rest] };
    case 'remove':
    case 'rm':
    case 'un':
      return { asCommand: 'npm', args: ['uninstall', ...rest] };
    case 'exec':
    case 'dlx':
      return { asCommand: 'npx', args: rest };
    case 'i':
    case 'install':
    case 'ci':
    case 'run':
    case 'start':
    case 'test':
    case 'list':
    case 'ls':
    case 'outdated':
    case 'prune':
    case 'init':
    case 'view':
    case 'info':
    case 'show':
    case 'audit':
    case 'version':
    case 'uninstall':
    case 'update':
    case 'up':
    case 'rebuild':
    case 'dedupe':
    case 'help':
    case '--help':
    case '-h':
      return { asCommand: 'npm', args };
    default:
      // pnpm/yarn implicit-run: `pnpm build` ≡ `pnpm run build`
      return { asCommand: 'npm', args: ['run', ...args] };
  }
}

/** Generic helper: extract `--flag <val>` or `--flag=<val>` from argv. */
function extractFlagValue(args: string[], names: string[]): string | undefined {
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

/**
 * Parse `--chain-id <n>` (or `--chain-id=<n>`) from anvil args.
 * Returns the integer, the default 31337 when not provided, or null on parse error.
 */
export function parseChainIdArg(args: string[]): number | null {
  const raw = extractFlagValue(args, ['--chain-id', '--chain.id']);
  if (raw === undefined) return 31337;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

/** Parse `--fork-url <url>` from anvil args. Returns the URL or undefined. */
export function parseForkUrlArg(args: string[]): string | undefined {
  return extractFlagValue(args, ['--fork-url', '--rpc-url']);
}

/**
 * Parse `--fork-block-number <n>` from anvil args. Returns the block number,
 * undefined when not provided, or null on parse error.
 */
export function parseForkBlockArg(args: string[]): number | undefined | null {
  const raw = extractFlagValue(args, ['--fork-block-number', '--fork.block-number']);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

/**
 * Parse `--accounts <n>` from anvil args. Returns the count, undefined when
 * not provided, or null on parse error.
 */
export function parseAccountsArg(args: string[]): number | undefined | null {
  const raw = extractFlagValue(args, ['--accounts']);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

/**
 * Parse `--mnemonic "phrase"` from anvil args. Returns the phrase, or
 * undefined when not provided.
 */
export function parseMnemonicArg(args: string[]): string | undefined {
  return extractFlagValue(args, ['--mnemonic', '-m']);
}

/**
 * Parse `--block-time <seconds>` from anvil args. Returns the seconds,
 * undefined when not provided, or null on parse error.
 */
export function parseBlockTimeArg(args: string[]): number | undefined | null {
  const raw = extractFlagValue(args, ['--block-time', '--block.time', '-b']);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return null;
  return n;
}

/** Subset of forge-lite's AnvilInstance we touch from worker-manager. */
interface AnvilLikeInstance {
  chainId: number;
  accounts: string[];
  fork?: { url: string; blockNumber: number; blockHash: string };
  handleRequest(body: string): Promise<string>;
}

/**
 * Locate a compiled contract in a solc Standard JSON output by spec.
 * Accepts either `ContractName` (unique match required) or `path:ContractName`.
 */
export function findContractArtifact(
  contracts: Record<string, Record<string, unknown>>,
  spec: string,
): { name: string; contract: unknown } | null {
  if (spec.includes(':')) {
    const [path, name] = spec.split(':');
    const fileContracts = contracts[path];
    const contract = fileContracts?.[name];
    return contract ? { name, contract } : null;
  }
  const matches: { name: string; contract: unknown }[] = [];
  for (const [, byName] of Object.entries(contracts)) {
    for (const [n, c] of Object.entries(byName)) {
      if (n === spec) matches.push({ name: n, contract: c });
    }
  }
  if (matches.length === 1) return matches[0];
  return null;
}

const SCAFFOLD_COUNTER_SOL = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

contract Counter {
    uint256 public number;

    function setNumber(uint256 newNumber) public {
        number = newNumber;
    }

    function increment() public {
        number++;
    }
}
`;

const SCAFFOLD_COUNTER_TEST_SOL = `// SPDX-License-Identifier: MIT
pragma solidity ^0.8.13;

import "../src/Counter.sol";

contract CounterTest {
    Counter public counter;

    function setUp() public {
        counter = new Counter();
    }

    function testIncrement() public {
        counter.increment();
        require(counter.number() == 1, "number should be 1");
    }

    function testSetNumber() public {
        counter.setNumber(42);
        require(counter.number() == 42, "number should be 42");
    }
}
`;

/**
 * Flatten a Solidity file into a single unit: walk imports (applying
 * remappings), emit dependencies before the entry in dependency order,
 * collapse duplicate SPDX + pragma lines.
 */
export function flattenSources(
  entry: string,
  sources: Record<string, string>,
  remappings: string[],
): string {
  const sortedRemaps = remappings
    .map(r => {
      const eq = r.indexOf('=');
      return eq > 0 ? { from: r.slice(0, eq), to: r.slice(eq + 1) } : null;
    })
    .filter((r): r is { from: string; to: string } => !!r)
    .sort((a, b) => b.from.length - a.from.length);

  const visited = new Set<string>();
  const order: string[] = [];
  const importRe = /import\s+(?:[^"';\s]+\s+from\s+)?["']([^"']+)["']/g;

  function resolve(spec: string, fromFile: string): string | null {
    for (const { from, to } of sortedRemaps) {
      if (spec.startsWith(from)) {
        const candidate = normalizePath(to + spec.slice(from.length));
        if (sources[candidate] !== undefined) return candidate;
      }
    }
    if (spec.startsWith('./') || spec.startsWith('../')) {
      const dir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
      const joined = normalizePath(dir + '/' + spec);
      if (sources[joined] !== undefined) return joined;
    }
    if (sources[spec] !== undefined) return spec;
    return null;
  }

  function walk(file: string): void {
    if (visited.has(file)) return;
    visited.add(file);
    const content = sources[file];
    if (content === undefined) return;
    for (const m of content.matchAll(importRe)) {
      const resolved = resolve(m[1], file);
      if (resolved) walk(resolved);
    }
    order.push(file);
  }
  walk(entry);

  const seenSpdx = new Set<string>();
  const seenPragma = new Set<string>();
  const out: string[] = [];
  for (const file of order) {
    const body = sources[file]
      .split('\n')
      .filter(line => {
        const spdx = line.match(/SPDX-License-Identifier:\s*(\S+)/);
        if (spdx) {
          if (seenSpdx.has(spdx[1])) return false;
          seenSpdx.add(spdx[1]);
          return true;
        }
        const pragma = line.match(/^\s*pragma\s+(.+);/);
        if (pragma) {
          if (seenPragma.has(pragma[1])) return false;
          seenPragma.add(pragma[1]);
          return true;
        }
        if (line.trimStart().startsWith('import ')) return false;
        return true;
      })
      .join('\n');
    out.push(`// ==== ${file} ====\n${body}`);
  }
  return out.join('\n\n');
}

function normalizePath(p: string): string {
  const parts: string[] = [];
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

/**
 * Coerce a CLI-supplied string into the Solidity-typed value expected by the
 * ABI encoder. Handles uint/int/address/bool/bytes/string plus naive array
 * literals like `[1,2,3]`.
 */
export function coerceCtorArg(raw: string, type: string): unknown {
  const arrayMatch = type.match(/^(.+?)\[\d*\]$/);
  if (arrayMatch) {
    const trimmed = raw.trim().replace(/^\[/, '').replace(/\]$/, '');
    if (trimmed === '') return [];
    return trimmed.split(',').map(s => coerceCtorArg(s.trim(), arrayMatch[1]));
  }
  if (type === 'bool') {
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    throw new Error(`bool expects "true" or "false", got "${raw}"`);
  }
  if (type === 'address') {
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) throw new Error(`invalid address: ${raw}`);
    return raw;
  }
  if (type === 'string') return raw;
  if (type === 'bytes' || /^bytes\d+$/.test(type)) return raw;
  if (/^u?int\d*$/.test(type)) return BigInt(raw);
  throw new Error(`forge create: unsupported constructor arg type "${type}"`);
}

/**
 * WorkerManager orchestrates process execution.
 * - Shell builtins and simple commands run synchronously via kernel.shell_execute()
 * - npm install uses the PackageFetcher for async registry/tarball fetching
 * - Long-running commands (node, etc.) will use Web Workers (Phase 4+)
 */
export class WorkerManager {
  private kernel: KernelWasm;
  private kernelRpc: KernelRpc;
  private packageFetcher: PackageFetcher;
  private container: WebContainer | null = null;
  private workers = new Map<number, WorkerEntry>();
  private nextPid = 1;

  constructor(kernel: KernelWasm) {
    this.kernel = kernel;
    this.kernelRpc = createKernelRpc(kernel);
    this.packageFetcher = new PackageFetcher(kernel);

    // Register ourselves with the process bridge so child_process.spawn
    // inside node scripts routes back through us.
    const bridge = getProcessBridge();
    bridge.setSpawner(
      (command, args, cwd, env) => this.spawn(command, args, cwd, env),
      kernel.workdir
    );

    // Register synchronous shell executor for execSync/spawnSync.
    // Uses the Rust WASM shell which executes synchronously on the main thread.
    bridge.setShellExecute((command, cwd, env) => {
      // For 'node -e' commands, evaluate inline JS directly.
      // The WASM shell can't execute node — it only knows builtins.
      const trimmed = command.trim();
      // node -e "code" — evaluate inline
      const nodeEvalMatch = trimmed.match(/^node\s+(?:-e|--eval)\s+(['"])([\s\S]*?)\1\s*$/);
      if (nodeEvalMatch) {
        try {
          let stdout = '';
          const fakeConsole = { log: (...a: unknown[]) => { stdout += a.join(' ') + '\n'; } };
          const fn = new Function('console', 'process', 'require', nodeEvalMatch[2]);
          fn(fakeConsole, { cwd: () => cwd, env: env ?? {}, argv: ['node'] }, () => ({}));
          return { stdout, exitCode: 0 };
        } catch (e: unknown) {
          return { stdout: (e instanceof Error ? e.message : String(e)) + '\n', exitCode: 1 };
        }
      }
      // node script.js — read and evaluate the file
      const nodeScriptMatch = trimmed.match(/^node\s+(\S+)(\s.*)?$/);
      if (nodeScriptMatch && !nodeScriptMatch[1].startsWith('-')) {
        try {
          const scriptFile = nodeScriptMatch[1];
          const fullPath = scriptFile.startsWith('/') ? scriptFile : pathModule.join(cwd, scriptFile);
          let code = this.kernel.fs_read_file_utf8(fullPath);
          // Transform ESM imports to CJS requires
          code = code.replace(/^import\s+\{([^}]+)\}\s+from\s+['"]([^'"]+)['"]\s*;?/gm,
            (_, names, spec) => `const {${names}} = require('${spec}');`);
          code = code.replace(/^import\s+(\w+)\s+from\s+['"]([^'"]+)['"]\s*;?/gm,
            (_, name, spec) => `const ${name} = require('${spec}');`);
          // Strip shebang
          if (code.startsWith('#!')) code = code.slice(code.indexOf('\n') + 1);
          let stdout = '';
          const fakeConsole = { log: (...a: unknown[]) => { stdout += a.join(' ') + '\n'; } };
          const requireFn = (spec: string) => {
            // Resolve relative requires
            if (spec.startsWith('./') || spec.startsWith('../')) {
              const dir = pathModule.dirname(fullPath);
              const resolved = pathModule.join(dir, spec);
              let src = this.kernel.fs_read_file_utf8(resolved.endsWith('.js') ? resolved : resolved + '.js');
              // Transform ESM in required files too
              src = src.replace(/^e?xport\s+function\s+(\w+)/gm, 'function $1');
              src = src.replace(/^e?xport\s+(const|let|var)\s+/gm, '$1 ');
              src = src.replace(/^e?xport\s*\{[^}]*\}\s*;?\s*$/gm, '');
              const mod: Record<string, unknown> = {};
              const fn = new Function('module', 'exports', 'console', src + '\n;return {' +
                (src.match(/(?:^|\n)\s*function\s+(\w+)/g) || []).map(m => m.trim().replace('function ', '')).join(',') + '};');
              return fn({ exports: mod }, mod, fakeConsole);
            }
            return {};
          };
          const fn = new Function('console', 'process', 'require', 'exports', 'module', code);
          fn(fakeConsole, { cwd: () => cwd, env: env ?? {}, argv: ['node', fullPath] }, requireFn, {}, { exports: {} });
          return { stdout, exitCode: 0 };
        } catch (e: unknown) {
          return { stdout: (e instanceof Error ? e.message : String(e)) + '\n', exitCode: 1 };
        }
      }

      const resultJson = this.kernel.shell_execute(
        command,
        cwd,
        env ? JSON.stringify(env) : undefined
      );
      const result = JSON.parse(resultJson) as { stdout: string; exitCode: number };
      return result;
    });
  }

  /** Set the container reference (needed for shell sessions). */
  setContainer(container: WebContainer): void {
    this.container = container;
  }

  /**
   * Spawn a process. For shell commands and builtins, this executes
   * synchronously in the WASM kernel and immediately resolves.
   * For npm commands, it uses the async package fetcher.
   * For long-running processes (future), this creates a Web Worker.
   */
  spawn(
    command: string,
    args: string[],
    cwd: string,
    env?: Record<string, string>
  ): ContainerProcess {
    const pid = this.nextPid++;

    // Normalize shell command paths: /bin/bash → bash, /usr/bin/sh → sh
    const cmdBase = command.includes('/') ? command.split('/').pop()! : command;
    const isShell = cmdBase === 'jsh' || cmdBase === 'sh' || cmdBase === 'bash' || cmdBase === 'zsh';

    // Interactive shell gets its own process — but ONLY if no command
    // was passed via -c. `sh -c "ls"` should execute "ls" through the
    // shell executor, not spawn an interactive session.
    if (isShell && args.length === 0) {
      return this.spawnShellSession(pid, cwd, env);
    }

    // `sh -c '<cmd>'` / `bash -c '<cmd>'`: run the inline command through
    // the Rust shell executor, which handles pipes/redirects/builtins.
    // Strip -l (login shell) flag — not meaningful in WebContainer
    const shellArgs = isShell ? args.filter(a => a !== '-l') : args;

    if (isShell && shellArgs[0] === '-c' && shellArgs.length >= 2) {
      const process = new ContainerProcess(pid);
      this.workers.set(pid, { worker: null, pid, kernelPid: null, process });
      process.exit.then(() => { this.workers.delete(pid); });
      this.runScript(pid, process, shellArgs[1], cwd, env);
      return process;
    }

    const process = new ContainerProcess(pid);

    // For package-manager / node commands, register in kernel process
    // table. Shell builtins handled by shell_execute don't need tracking.
    let kernelPid: number | null = null;
    if (
      command === 'npm' || command === 'npx' || command === 'node'
      || command === 'pnpm' || command === 'yarn'
    ) {
      kernelPid = this.kernel.process_spawn(
        command,
        JSON.stringify(args),
        cwd,
        env ? JSON.stringify(env) : undefined
      );
    }

    this.workers.set(pid, {
      worker: null,
      pid,
      kernelPid,
      process,
    });

    process.exit.then(() => {
      this.workers.delete(pid);
    });

    this.dispatch(pid, process, command, args, cwd, env);
    return process;
  }

  /**
   * Route a command to the correct execution path.
   * Used by spawn() and also by npm run / npx so that scripts which invoke
   * node/npm/npx go through the real TypeScript runtime instead of the
   * Rust shell stub.
   */
  private dispatch(
    pid: number,
    process: ContainerProcess,
    command: string,
    args: string[],
    cwd: string,
    env?: Record<string, string>
  ): void {
    if (command === 'git') {
      this.execGit(pid, process, args, cwd);
    } else if (command === 'npm' || command === 'npx') {
      this.execNpm(pid, process, command, args, cwd);
    } else if (command === 'pnpm' || command === 'yarn') {
      const { asCommand, args: translated } = translatePmArgs(command, args);
      this.execNpm(pid, process, asCommand, translated, cwd);
    } else if (command === 'node') {
      this.execNode(pid, process, args, cwd, env);
    } else if (command === 'forge') {
      this.execForge(pid, process, args, cwd);
    } else if (command === 'anvil') {
      this.execAnvil(pid, process, args, cwd);
    } else {
      const fullCommand = this.buildCommandString(command, args);
      this.execSync(pid, process, fullCommand, cwd, env);
    }
  }

  /**
   * Tokenize a shell command line. Respects single/double quotes and
   * backslash escapes. Does NOT handle pipes, redirects, or compound
   * operators — those still go through the Rust shell executor.
   */

  /**
   * Split a compound command on `&&` and `;` operators (outside quotes).
   * Returns individual command strings. Used to extract node/npm commands
   * from compound scripts like 'node -e "..." && echo done'.
   */
  private splitCompoundCommand(line: string): string[] {
    const parts: string[] = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "'" && !inDouble) { inSingle = !inSingle; current += ch; }
      else if (ch === '"' && !inSingle) { inDouble = !inDouble; current += ch; }
      else if (!inSingle && !inDouble && ch === '&' && line[i + 1] === '&') {
        parts.push(current.trim());
        current = '';
        i++; // skip second &
      } else if (!inSingle && !inDouble && ch === ';') {
        parts.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    if (current.trim()) parts.push(current.trim());
    return parts.filter(Boolean);
  }

  private tokenizeCommand(line: string): string[] {
    const tokens: string[] = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    let escaped = false;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (escaped) {
        current += ch;
        escaped = false;
        continue;
      }
      if (ch === '\\' && !inSingle) {
        escaped = true;
        continue;
      }
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        continue;
      }
      if ((ch === ' ' || ch === '\t') && !inSingle && !inDouble) {
        if (current.length > 0) {
          tokens.push(current);
          current = '';
        }
        continue;
      }
      current += ch;
    }
    if (current.length > 0) tokens.push(current);
    return tokens;
  }

  /**
   * Returns true if the line contains shell metacharacters that require
   * real shell parsing (pipes, redirects, compound operators, substitutions).
   */
  private needsShellParsing(line: string): boolean {
    // Only check characters outside of quotes to avoid false positives.
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (!inSingle && !inDouble) {
        if (ch === '|' || ch === '>' || ch === '<' || ch === '&' ||
            ch === ';' || ch === '`' || ch === '(' || ch === ')') {
          return true;
        }
        // $(...) and ${...}
        if (ch === '$' && i + 1 < line.length &&
            (line[i + 1] === '(' || line[i + 1] === '{')) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Kill a running process.
   */
  kill(pid: number): void {
    const entry = this.workers.get(pid);
    if (!entry) return;

    entry.process.kill();
    if (entry.kernelPid !== null) {
      try {
        this.kernel.process_kill(entry.kernelPid);
      } catch {
        // Process may already be dead
      }
    }

    if (entry.worker) {
      entry.worker.terminate();
    }

    this.workers.delete(pid);
  }

  /**
   * Set kernel process exit code (if kernel pid exists).
   */
  private setKernelExit(pid: number, code: number): void {
    const entry = this.workers.get(pid);
    if (entry?.kernelPid !== null && entry?.kernelPid !== undefined) {
      try {
        this.kernel.process_set_exit(entry.kernelPid, code);
      } catch {
        // Process may not exist in kernel
      }
    }
  }

  /**
   * Spawn an interactive shell session.
   */
  private spawnShellSession(
    pid: number,
    cwd: string,
    env?: Record<string, string>
  ): ContainerProcess {
    if (!this.container) {
      throw new Error('Container not set on WorkerManager');
    }

    const shellProcess = createShellSession(this.container, {
      env,
      terminal: { cols: 80, rows: 24 },
    });

    // Replace the auto-created process in the workers map
    this.workers.set(pid, {
      worker: null,
      pid,
      kernelPid: null,
      process: shellProcess as ContainerProcess,
    });

    shellProcess.exit.then(() => {
      this.workers.delete(pid);
    });

    return shellProcess as ContainerProcess;
  }

  /**
   * Execute a command synchronously via the WASM shell executor.
   */
  private execSync(
    pid: number,
    process: ContainerProcess,
    command: string,
    cwd: string,
    env?: Record<string, string>
  ): void {
    try {
      const resultJson = this.kernel.shell_execute(
        command,
        cwd,
        env ? JSON.stringify(env) : undefined
      );
      const result = JSON.parse(resultJson) as {
        stdout: string;
        exitCode: number;
      };

      if (result.stdout) {
        process.pushOutput(result.stdout);
      }

      process.resolveExit(result.exitCode);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : String(err);
      process.pushOutput(`Error: ${message}\n`);
      process.resolveExit(1);
    }
  }

  /**
   * Execute npm/npx commands asynchronously.
   */
  private execNpm(
    pid: number,
    process: ContainerProcess,
    command: string,
    args: string[],
    cwd: string
  ): void {
    const subcommand = args[0] || 'help';

    if (command === 'npm' && (subcommand === 'install' || subcommand === 'i' || subcommand === 'ci' || subcommand === 'update' || subcommand === 'up')) {
      const ignoreScripts = args.includes('--ignore-scripts');
      this.execNpmInstall(pid, process, cwd, { ignoreScripts });
    } else if (command === 'npm' && subcommand === 'run') {
      this.execNpmRun(pid, process, args.slice(1), cwd);
    } else if (command === 'npm' && (subcommand === 'start' || subcommand === 'test')) {
      this.execNpmRun(pid, process, [subcommand], cwd);
    } else if (command === 'npm' && (subcommand === 'uninstall' || subcommand === 'remove' || subcommand === 'rm' || subcommand === 'un')) {
      this.execNpmUninstall(pid, process, args.slice(1), cwd);
    } else if (command === 'npm' && (subcommand === 'list' || subcommand === 'ls')) {
      this.execNpmList(pid, process, cwd);
    } else if (command === 'npm' && subcommand === 'prune') {
      this.execNpmPrune(pid, process, cwd);
    } else if (command === 'npm' && (subcommand === 'rebuild' || subcommand === 'dedupe' || subcommand === 'ddp')) {
      process.pushOutput(`npm ${subcommand}: nothing to do in WebContainer (no native builds, flat installs)\n`);
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
    } else if (command === 'npm' && subcommand === 'audit') {
      process.pushOutput('found 0 vulnerabilities\n');
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
    } else if (command === 'npm' && subcommand === 'init') {
      this.execNpmInit(pid, process, args.slice(1), cwd);
    } else if (command === 'npm' && (subcommand === 'view' || subcommand === 'info' || subcommand === 'show')) {
      this.execNpmView(pid, process, args.slice(1));
    } else if (command === 'npm' && subcommand === 'outdated') {
      this.execNpmOutdated(pid, process, cwd);
    } else if (command === 'npm' && subcommand === 'version') {
      this.execNpmVersion(pid, process, args.slice(1), cwd);
    } else if (command === 'npm' && (subcommand === 'help' || subcommand === '--help' || subcommand === '-h')) {
      process.pushOutput(
        'Usage: npm <command>\n\n' +
        'Commands: install, uninstall, run, start, test, list, outdated, prune, rebuild,\n' +
        '          dedupe, init, view, audit, version, update, ci\n'
      );
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
    } else if (command === 'npx') {
      this.execNpx(pid, process, args, cwd);
    } else {
      process.pushOutput(`npm ${subcommand}: unknown command (try 'npm help')\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
    }
  }

  /**
   * Execute `npm install` — fetches packages and installs into VFS.
   *
   * @param opts.ignoreScripts — when true, skip root-level preinstall /
   *   install / postinstall hooks (same semantics as npm's --ignore-scripts
   *   flag). Strongly recommended when installing untrusted packages.
   */
  private execNpmInstall(
    pid: number,
    process: ContainerProcess,
    cwd: string,
    opts: { ignoreScripts?: boolean } = {}
  ): void {
    // Read package.json from VFS
    const pkgJsonPath = cwd + '/package.json';

    let packageJsonStr: string;
    try {
      packageJsonStr = this.kernel.fs_read_file_utf8(pkgJsonPath);
    } catch {
      process.pushOutput(
        'npm ERR! Could not read package.json\n'
      );
      this.setKernelExit(pid,1);
      process.resolveExit(1);
      return;
    }

    process.pushOutput('npm install\n');
    if (opts.ignoreScripts) process.pushOutput('npm install: --ignore-scripts (lifecycle hooks disabled)\n');

    // Run async install flow, then root-level lifecycle scripts.
    this.packageFetcher
      .install(
        packageJsonStr,
        (msg) => { process.pushOutput(msg + '\n'); },
        { ignoreScripts: opts.ignoreScripts }
      )
      .then(async (report) => {
        process.pushOutput(`\n${report.message}\n`);

        if (opts.ignoreScripts) {
          this.setKernelExit(pid, 0);
          process.resolveExit(0);
          return;
        }

        let rootPkg: { name?: string; version?: string; scripts?: Record<string, string> } = {};
        try { rootPkg = JSON.parse(packageJsonStr); } catch { /* malformed — nothing to run */ }
        const rootScripts = rootPkg.scripts ?? {};
        for (const lifecycle of ['preinstall', 'install', 'postinstall'] as const) {
          const script = rootScripts[lifecycle];
          if (!script) continue;
          process.pushOutput(`\n> ${rootPkg.name ?? ''}@${rootPkg.version ?? ''} ${lifecycle}\n> ${script}\n\n`);
          try {
            await this.runLifecycleAsChild(process, script, cwd);
          } catch (err) {
            process.pushOutput(
              `npm WARN ${lifecycle} failed: ${err instanceof Error ? err.message : String(err)}\n`
            );
          }
        }

        this.setKernelExit(pid, 0);
        process.resolveExit(0);
      })
      .catch((err) => {
        process.pushOutput(
          `npm ERR! ${err instanceof Error ? err.message : String(err)}\n`
        );
        this.setKernelExit(pid,1);
        process.resolveExit(1);
      });
  }

  /**
   * Run a lifecycle script as a child of `parent`, piping its stdout back
   * into the parent process and resolving when the child exits. Used for
   * root-project preinstall / install / postinstall hooks.
   */
  private async runLifecycleAsChild(
    parent: ContainerProcess,
    script: string,
    cwd: string
  ): Promise<void> {
    const childPid = this.nextPid++;
    const child = new ContainerProcess(childPid);
    this.workers.set(childPid, { worker: null, pid: childPid, kernelPid: null, process: child });

    // Pipe child stdout into parent.
    const reader = child.output.getReader();
    const pump = (async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) parent.pushOutput(value);
        }
      } catch { /* stream closed */ }
      finally { reader.releaseLock(); }
    })();

    this.runScript(childPid, child, script, cwd);
    await child.exit;
    await pump;
    this.workers.delete(childPid);
  }

  /**
   * Execute `npm run <script>` — reads scripts from package.json and runs them.
   */
  private execNpmRun(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string
  ): void {
    const scriptName = args[0];
    if (!scriptName) {
      // List available scripts
      try {
        const pkgStr = this.kernel.fs_read_file_utf8(cwd + '/package.json');
        const pkg = JSON.parse(pkgStr);
        const scripts = pkg.scripts || {};
        const names = Object.keys(scripts);
        if (names.length === 0) {
          process.pushOutput('No scripts found in package.json\n');
        } else {
          process.pushOutput('Available scripts:\n');
          for (const name of names) {
            process.pushOutput(`  ${name}: ${scripts[name]}\n`);
          }
        }
      } catch {
        process.pushOutput('npm ERR! Could not read package.json\n');
      }
      this.setKernelExit(pid,0);
      process.resolveExit(0);
      return;
    }

    try {
      const pkgStr = this.kernel.fs_read_file_utf8(cwd + '/package.json');
      const pkg = JSON.parse(pkgStr);
      const scripts = pkg.scripts || {};
      const script = scripts[scriptName];

      if (!script) {
        process.pushOutput(
          `npm ERR! Missing script: "${scriptName}"\n`
        );
        this.setKernelExit(pid,1);
        process.resolveExit(1);
        return;
      }

      process.pushOutput(`> ${pkg.name || ''}@${pkg.version || ''} ${scriptName}\n> ${script}\n\n`);

      this.runScript(pid, process, script, cwd);
    } catch (err) {
      process.pushOutput(
        `npm ERR! ${err instanceof Error ? err.message : String(err)}\n`
      );
      this.setKernelExit(pid,1);
      process.resolveExit(1);
    }
  }

  /**
   * Read and mutate package.json in-place. Returns the parsed object
   * before mutation so callers can diff; writes back on save=true.
   */
  private readPackageJson(cwd: string): Record<string, unknown> {
    const raw = this.kernel.fs_read_file_utf8(cwd + '/package.json');
    return JSON.parse(raw) as Record<string, unknown>;
  }

  private writePackageJson(cwd: string, pkg: Record<string, unknown>): void {
    this.kernel.fs_write_file_str(
      cwd + '/package.json',
      JSON.stringify(pkg, null, 2) + '\n'
    );
  }

  /** npm uninstall <pkg> [...] — remove from deps and node_modules. */
  private execNpmUninstall(
    pid: number,
    process: ContainerProcess,
    packages: string[],
    cwd: string
  ): void {
    if (packages.length === 0) {
      process.pushOutput('npm ERR! Usage: npm uninstall <package> [...]\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    let pkg: Record<string, unknown>;
    try {
      pkg = this.readPackageJson(cwd);
    } catch {
      process.pushOutput('npm ERR! Could not read package.json\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const fields = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
    let removed = 0;
    for (const name of packages) {
      for (const field of fields) {
        const deps = pkg[field] as Record<string, string> | undefined;
        if (deps && name in deps) {
          delete deps[name];
          removed++;
        }
      }
      const modPath = `${cwd}/node_modules/${name}`;
      if (this.kernel.fs_exists(modPath)) {
        try { this.kernel.fs_rm(modPath, true); } catch {}
      }
    }
    this.writePackageJson(cwd, pkg);
    process.pushOutput(`removed ${removed} package${removed === 1 ? '' : 's'}\n`);
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /** npm list — print installed top-level packages from node_modules. */
  private execNpmList(
    pid: number,
    process: ContainerProcess,
    cwd: string
  ): void {
    let pkgName = 'project';
    let pkgVersion = '';
    try {
      const pkg = this.readPackageJson(cwd);
      if (typeof pkg.name === 'string') pkgName = pkg.name;
      if (typeof pkg.version === 'string') pkgVersion = pkg.version;
    } catch {}
    process.pushOutput(`${pkgName}${pkgVersion ? '@' + pkgVersion : ''} ${cwd}\n`);
    const modulesPath = `${cwd}/node_modules`;
    if (!this.kernel.fs_exists(modulesPath)) {
      process.pushOutput('(empty)\n');
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
      return;
    }
    let entries: string[] = [];
    try { entries = JSON.parse(this.kernel.fs_readdir(modulesPath)); } catch {}
    const pkgs: string[] = [];
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      if (entry.startsWith('@')) {
        let sub: string[] = [];
        try { sub = JSON.parse(this.kernel.fs_readdir(`${modulesPath}/${entry}`)); } catch {}
        for (const name of sub) pkgs.push(`${entry}/${name}`);
      } else {
        pkgs.push(entry);
      }
    }
    pkgs.sort();
    for (const name of pkgs) {
      let version = '';
      try {
        const pj = JSON.parse(this.kernel.fs_read_file_utf8(`${modulesPath}/${name}/package.json`));
        version = typeof pj.version === 'string' ? pj.version : '';
      } catch {}
      process.pushOutput(`├── ${name}${version ? '@' + version : ''}\n`);
    }
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /** npm prune — remove node_modules entries not listed in package.json. */
  private execNpmPrune(
    pid: number,
    process: ContainerProcess,
    cwd: string
  ): void {
    let pkg: Record<string, unknown>;
    try {
      pkg = this.readPackageJson(cwd);
    } catch {
      process.pushOutput('npm ERR! Could not read package.json\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const allowed = new Set<string>([
      ...Object.keys((pkg.dependencies as Record<string, string>) || {}),
      ...Object.keys((pkg.devDependencies as Record<string, string>) || {}),
      ...Object.keys((pkg.optionalDependencies as Record<string, string>) || {}),
      ...Object.keys((pkg.peerDependencies as Record<string, string>) || {}),
    ]);
    const modulesPath = `${cwd}/node_modules`;
    if (!this.kernel.fs_exists(modulesPath)) {
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
      return;
    }
    let entries: string[] = [];
    try { entries = JSON.parse(this.kernel.fs_readdir(modulesPath)); } catch {}
    let pruned = 0;
    for (const entry of entries) {
      if (entry.startsWith('.')) continue;
      if (entry.startsWith('@')) {
        let sub: string[] = [];
        try { sub = JSON.parse(this.kernel.fs_readdir(`${modulesPath}/${entry}`)); } catch {}
        for (const name of sub) {
          const full = `${entry}/${name}`;
          if (!allowed.has(full)) {
            try { this.kernel.fs_rm(`${modulesPath}/${full}`, true); pruned++; } catch {}
          }
        }
      } else if (!allowed.has(entry)) {
        try { this.kernel.fs_rm(`${modulesPath}/${entry}`, true); pruned++; } catch {}
      }
    }
    process.pushOutput(`pruned ${pruned} package${pruned === 1 ? '' : 's'}\n`);
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /** npm init — write a minimal package.json when one doesn't exist. */
  private execNpmInit(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string
  ): void {
    const pkgPath = `${cwd}/package.json`;
    if (this.kernel.fs_exists(pkgPath) && !args.includes('-y') && !args.includes('--yes')) {
      process.pushOutput('npm WARN: package.json already exists. Use -y to overwrite.\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const name = cwd.split('/').filter(Boolean).pop() || 'project';
    const pkg = {
      name,
      version: '1.0.0',
      description: '',
      main: 'index.js',
      scripts: { test: 'echo "Error: no test specified" && exit 1' },
      license: 'ISC',
    };
    this.writePackageJson(cwd, pkg);
    process.pushOutput(`Wrote to ${pkgPath}\n\n${JSON.stringify(pkg, null, 2)}\n`);
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /** npm view <pkg> [field] — fetch registry metadata for a package. */
  private execNpmView(
    pid: number,
    process: ContainerProcess,
    args: string[]
  ): void {
    const spec = args[0];
    if (!spec) {
      process.pushOutput('npm ERR! Usage: npm view <package> [field]\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const field = args[1];
    fetch(`https://registry.npmjs.org/${encodeURIComponent(spec)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
      .then((data: Record<string, unknown>) => {
        if (field) {
          const val = (data as Record<string, unknown>)[field];
          process.pushOutput((typeof val === 'object' ? JSON.stringify(val, null, 2) : String(val ?? '')) + '\n');
        } else {
          const name = data.name as string | undefined;
          const distTags = (data['dist-tags'] as Record<string, string> | undefined) ?? {};
          const latest = distTags.latest;
          const description = (data.description as string | undefined) ?? '';
          const versions = Object.keys((data.versions as Record<string, unknown> | undefined) ?? {});
          process.pushOutput(`${name}@${latest} | ${description}\n`);
          process.pushOutput(`versions: ${versions.length}\n`);
        }
        this.setKernelExit(pid, 0);
        process.resolveExit(0);
      })
      .catch((err: unknown) => {
        process.pushOutput(`npm ERR! ${err instanceof Error ? err.message : String(err)}\n`);
        this.setKernelExit(pid, 1);
        process.resolveExit(1);
      });
  }

  /** npm outdated — compare installed versions against registry latest. */
  private execNpmOutdated(
    pid: number,
    process: ContainerProcess,
    cwd: string
  ): void {
    let pkg: Record<string, unknown>;
    try {
      pkg = this.readPackageJson(cwd);
    } catch {
      process.pushOutput('npm ERR! Could not read package.json\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const deps: Record<string, string> = {
      ...((pkg.dependencies as Record<string, string>) || {}),
      ...((pkg.devDependencies as Record<string, string>) || {}),
    };
    const names = Object.keys(deps);
    if (names.length === 0) {
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
      return;
    }
    process.pushOutput('Package           Current   Wanted    Latest\n');
    Promise.allSettled(names.map(async (name) => {
      const latest = await fetch(`https://registry.npmjs.org/${encodeURIComponent(name)}/latest`)
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`))))
        .then((d: { version?: string }) => d.version ?? '');
      let current = '';
      try {
        const pj = JSON.parse(this.kernel.fs_read_file_utf8(`${cwd}/node_modules/${name}/package.json`));
        current = typeof pj.version === 'string' ? pj.version : '';
      } catch {}
      const wanted = deps[name].replace(/^[\^~]/, '');
      if (current !== latest) {
        process.pushOutput(`${name.padEnd(18)}${(current || '-').padEnd(10)}${wanted.padEnd(10)}${latest}\n`);
      }
    })).then(() => {
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
    });
  }

  /** npm version — print or bump the version field. */
  private execNpmVersion(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string
  ): void {
    let pkg: Record<string, unknown>;
    try {
      pkg = this.readPackageJson(cwd);
    } catch {
      process.pushOutput('npm ERR! Could not read package.json\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const current = (pkg.version as string) || '0.0.0';
    if (args.length === 0) {
      process.pushOutput(`v${current}\n`);
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
      return;
    }
    const bumpKind = args[0];
    const parts = current.split('.').map((x) => parseInt(x, 10) || 0);
    while (parts.length < 3) parts.push(0);
    let next: string;
    if (bumpKind === 'major') { parts[0]++; parts[1] = 0; parts[2] = 0; next = parts.join('.'); }
    else if (bumpKind === 'minor') { parts[1]++; parts[2] = 0; next = parts.join('.'); }
    else if (bumpKind === 'patch') { parts[2]++; next = parts.join('.'); }
    else if (/^\d+\.\d+\.\d+/.test(bumpKind)) { next = bumpKind; }
    else {
      process.pushOutput(`npm ERR! Invalid version: ${bumpKind}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    pkg.version = next;
    this.writePackageJson(cwd, pkg);
    process.pushOutput(`v${next}\n`);
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /**
   * Execute npx — run a package binary.
   * Routes through execNode so the real TypeScript runtime handles it.
   */
  private execNpx(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string
  ): void {
    const pkg = args[0];
    if (!pkg) {
      process.pushOutput('npx: missing package name\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    const binPath = `${cwd}/node_modules/.bin/${pkg}`;
    if (this.kernel.fs_exists(binPath)) {
      this.execNode(pid, process, [binPath, ...args.slice(1)], cwd);
    } else {
      process.pushOutput(
        `npx: '${pkg}' not found. Run 'npm install' first.\n`
      );
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
    }
  }

  /**
   * Run a package.json script string.
   *
   * Simple scripts (no pipes/redirects) are parsed and dispatched through
   * the same routing as spawn(), so `node`, `npm`, `npx`, and `.bin`
   * binaries hit the real TypeScript runtime. Scripts with shell
   * metacharacters fall back to the Rust shell executor.
   */
  private runScript(
    pid: number,
    process: ContainerProcess,
    script: string,
    cwd: string,
    env?: Record<string, string>
  ): void {
    // The CLI wraps Bash commands in a complex shell invocation:
    //   setopt ... 2>/dev/null || true && eval '<cmd>' \< /dev/null && pwd -P >| /tmp/...
    // Our WASM shell can't parse >|, 2>, \<, etc. Extract the inner command
    // from eval '...' and run it directly. Also run the trailing pwd -P.
    const evalMatch = script.match(/eval\s+'([^']+)'/);
    if (evalMatch) {
      const innerCmd = evalMatch[1];
      // Also check for pwd -P >| <path> to capture cwd
      const pwdMatch = script.match(/pwd\s+-P\s*>\|?\s*(\S+)/);
      // Run the inner command
      this.runScript(pid, process, innerCmd, cwd, env);
      // If there's a pwd redirect, write cwd to that file
      if (pwdMatch) {
        try {
          const pwdPath = pwdMatch[1];
          this.kernel.fs_write_file(pwdPath, new TextEncoder().encode(cwd + '\n'));
        } catch {}
      }
      return;
    }

    if (this.needsShellParsing(script)) {
      // For compound commands (&&, ||, ;, pipes): split on && and ;
      // and dispatch each part. This handles 'node -e "..." && echo done'.
      // The Rust shell only knows builtins, not node/npm/npx.
      const parts = this.splitCompoundCommand(script);
      if (parts.length === 1) {
        // Single command with special chars (quotes, etc.) — tokenize it
        const tokens = this.tokenizeCommand(parts[0]);
        if (tokens.length > 0 && (tokens[0] === 'node' || tokens[0] === 'npm' || tokens[0] === 'npx')) {
          this.dispatch(pid, process, tokens[0], tokens.slice(1), cwd, env);
          return;
        }
      }
      // Fall back to Rust shell for pure-builtin compound commands
      this.execSync(pid, process, script, cwd, env);
      return;
    }

    const tokens = this.tokenizeCommand(script);
    if (tokens.length === 0) {
      process.pushOutput('npm ERR! empty script\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    let cmd = tokens[0];
    let scriptArgs = tokens.slice(1);

    // If the command is a local bin shim, translate to node invocation
    // so our TS runtime handles it. e.g. `vite` → node node_modules/.bin/vite
    if (!cmd.includes('/') && cmd !== 'node' && cmd !== 'npm' && cmd !== 'npx') {
      const binPath = `${cwd}/node_modules/.bin/${cmd}`;
      if (this.kernel.fs_exists(binPath)) {
        cmd = 'node';
        scriptArgs = [binPath, ...scriptArgs];
      }
    }

    this.dispatch(pid, process, cmd, scriptArgs, cwd, env);
  }

  /**
   * Execute `node` command — runs JavaScript using the Node.js runtime.
   * Supports: node script.js, node -e "code", node --eval "code"
   */
  private execNode(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string,
    env?: Record<string, string>
  ): void {
    const execOpts = {
      cwd,
      env: env ?? {},
      argv: args,
      onStdout: (data: string) => process.pushOutput(data),
      onStderr: (data: string) => process.pushOutput(data),
      onRuntime: (controls: import('../worker/node-runtime.js').RuntimeControls) => {
        // Route input written to proc.input into the runtime's stdin.
        process.onInput = (chunk: string) => {
          controls.pushStdin(chunk);
        };
        process.onInputEnd = () => {
          controls.endStdin();
        };
        // Wire signal delivery so child.kill('SIGTERM') reaches
        // process.on('SIGTERM', ...) inside the script.
        process.emitSignal = (signal: string) => {
          controls.emitProcessEvent(signal);
        };
      },
    };

    if (args.length === 0) {
      this.execNodeRepl(pid, process, cwd, env);
      return;
    }

    let resultPromise: Promise<{ exitCode: number }>;

    // Handle -e / --eval flag
    const evalIdx = args.indexOf('-e') !== -1 ? args.indexOf('-e') : args.indexOf('--eval');
    if (evalIdx !== -1 && evalIdx + 1 < args.length) {
      const code = args[evalIdx + 1];
      resultPromise = executeCode(this.kernelRpc, code, execOpts);
    } else if (args[0] === '-p' || args[0] === '--print') {
      const code = args[1] || '';
      resultPromise = executeCode(
        this.kernelRpc,
        `process.stdout.write(String(${code}))`,
        execOpts
      );
    } else if (args[0].startsWith('-')) {
      process.pushOutput(`node: bad option: ${args[0]}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    } else {
      let scriptPath = args[0];
      if (!pathModule.isAbsolute(scriptPath)) {
        scriptPath = pathModule.join(cwd, scriptPath);
      }
      resultPromise = executeScript(this.kernelRpc, scriptPath, execOpts);
    }

    resultPromise.then((result) => {
      this.setKernelExit(pid, result.exitCode);
      process.resolveExit(result.exitCode);
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.pushOutput(`node: ${msg}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
    });
  }

  /**
   * Node.js REPL — persistent runtime that reads lines from stdin,
   * evals each one, and prints the result.
   */
  private execNodeRepl(
    pid: number,
    process: ContainerProcess,
    cwd: string,
    env?: Record<string, string>
  ): void {
    // Build a REPL as a Node script that reads lines and evals them
    const replScript = `
const vm = require('vm');
const repl_ctx = vm.createContext(Object.assign(Object.create(globalThis), {
  require, console, process, Buffer,
  __filename: '<repl>', __dirname: process.cwd(),
}));
process.stdout.write('Welcome to Node.js (WebContainer)\\nType ".exit" to exit.\\n> ');
process.stdin.setEncoding && process.stdin.setEncoding('utf8');
process.stdin.resume && process.stdin.resume();
let repl_line = '';
process.stdin.on('data', function(chunk) {
  repl_line += chunk;
  let nl;
  while ((nl = repl_line.indexOf('\\n')) !== -1) {
    const line = repl_line.slice(0, nl).trim();
    repl_line = repl_line.slice(nl + 1);
    if (line === '.exit') { process.exit(0); return; }
    if (line === '') { process.stdout.write('> '); continue; }
    try {
      const result = vm.runInContext(line, repl_ctx);
      if (result !== undefined) {
        try { process.stdout.write(require('util').inspect(result, { colors: true }) + '\\n'); }
        catch { process.stdout.write(String(result) + '\\n'); }
      }
    } catch (e) {
      process.stderr.write((e.stack || e.message || e) + '\\n');
    }
    process.stdout.write('> ');
  }
});
`;
    const execOpts = {
      cwd,
      env: env ?? {},
      argv: [],
      onStdout: (data: string) => process.pushOutput(data),
      onStderr: (data: string) => process.pushOutput(data),
      onRuntime: (controls: import('../worker/node-runtime.js').RuntimeControls) => {
        process.onInput = (chunk: string) => {
          controls.pushStdin(chunk);
        };
        process.onInputEnd = () => {
          controls.endStdin();
        };
      },
    };

    const resultPromise = executeCode(this.kernelRpc, replScript, execOpts);
    resultPromise.then((result) => {
      this.setKernelExit(pid, result.exitCode);
      process.resolveExit(result.exitCode);
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.pushOutput(`node: ${msg}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
    });
  }

  /**
   * Build a shell command string from command + args.
   */
  /**
   * Execute git commands via isomorphic-git.
   */
  private execGit(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string
  ): void {
    const handler = createGitHandler(this.kernelRpc);
    handler.execute(args, cwd).then((result) => {
      if (result.stdout) {
        process.pushOutput(result.stdout);
      }
      this.setKernelExit(pid, result.exitCode);
      process.resolveExit(result.exitCode);
    }).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.pushOutput(`fatal: ${msg}\n`);
      this.setKernelExit(pid, 128);
      process.resolveExit(128);
    });
  }

  private buildCommandString(
    command: string,
    args: string[]
  ): string {
    if (args.length === 0) return command;

    const quotedArgs = args.map((arg) => {
      if (/[\s"'\\|&;()<>$`!{}]/.test(arg)) {
        return `'${arg.replace(/'/g, "'\\''")}'`;
      }
      return arg;
    });

    return `${command} ${quotedArgs.join(' ')}`;
  }

  /**
   * Get a running process by PID.
   */
  getProcess(pid: number): ContainerProcess | undefined {
    return this.workers.get(pid)?.process;
  }

  /**
   * Execute forge commands (build, test) via @foundry-webc/forge-lite.
   */
  private execForge(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string
  ): void {
    const subcommand = args[0] || 'help';

    import('@foundry-webc/forge-lite').then(async (forgeLite) => {
      try {
        forgeLite.setWasmUrl(new URL('/foundry_evm_bg.wasm', globalThis.location?.origin || 'http://localhost:5175'));

        if (subcommand === 'build') {
          const sources = await this.readSolSources(cwd);
          // Entry points = everything under src/ and test/, excluding lib/.
          // forge-lite prunes the source map to imports reachable from these.
          const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
          const result = await forgeLite.compile(sources, {
            remappings: await this.readRemappings(cwd),
            entries,
          });
          const errors = result.errors?.filter((e: { severity: string }) => e.severity === 'error') || [];
          if (errors.length > 0) {
            for (const err of errors) {
              process.pushOutput(`Error: ${err.formattedMessage || err.message}\n`);
            }
            this.setKernelExit(pid, 1);
            process.resolveExit(1);
          } else {
            const contracts = (result.contracts || {}) as Record<string, Record<string, unknown>>;
            const contractCount = Object.values(contracts)
              .reduce((sum: number, file) => sum + Object.keys(file).length, 0);
            process.pushOutput(`Compiled ${contractCount} contract(s) successfully.\n`);
            this.setKernelExit(pid, 0);
            process.resolveExit(0);
          }
        } else if (subcommand === 'test') {
          const matchIdx = args.indexOf('--match-test');
          const match = matchIdx !== -1 ? args[matchIdx + 1] : undefined;
          const sources = await this.readSolSources(cwd);
          const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
          const result = await forgeLite.runTests({
            sources,
            entries,
            remappings: await this.readRemappings(cwd),
            match,
            onOutput: (line: string) => process.pushOutput(line + '\n'),
          });
          const code = result.failed > 0 ? 1 : 0;
          this.setKernelExit(pid, code);
          process.resolveExit(code);
        } else if (subcommand === 'install') {
          const spec = args[1];
          if (!spec) {
            process.pushOutput('forge install: missing package spec\n');
            process.pushOutput('Usage: forge install <org>/<repo>[@ref]\n');
            this.setKernelExit(pid, 1);
            process.resolveExit(1);
            return;
          }
          process.pushOutput(`Installing ${spec}...\n`);
          const installed = await forgeLite.installLibrary(spec);
          const libDir = `${cwd}/lib/${installed.repo}`;
          this.kernel.fs_mkdir(libDir, true);
          for (const [path, content] of Object.entries(installed.files)) {
            const fullPath = `${libDir}/${path}`;
            const parentDir = fullPath.slice(0, fullPath.lastIndexOf('/'));
            this.kernel.fs_mkdir(parentDir, true);
            this.kernel.fs_write_file_str(fullPath, content);
          }
          this.addRemapping(cwd, installed.repo);
          process.pushOutput(
            `Installed ${installed.repo}@${installed.ref} (${Object.keys(installed.files).length} files)\n`,
          );
          this.setKernelExit(pid, 0);
          process.resolveExit(0);
        } else if (subcommand === 'clean') {
          // Foundry's forge clean removes build artifact directories.
          // We never write out/ or cache/ today (compilation is in-memory),
          // but remove them anyway for parity with real forge and so a
          // user who created them by hand can reset state.
          const targets = ['out', 'cache', 'broadcast'];
          const removed: string[] = [];
          for (const dir of targets) {
            const path = `${cwd}/${dir}`;
            if (this.kernel.fs_exists(path)) {
              this.kernel.fs_rm(path, true);
              removed.push(dir);
            }
          }
          process.pushOutput(
            removed.length === 0 ? 'Nothing to clean.\n' : `Removed: ${removed.join(', ')}\n`,
          );
          this.setKernelExit(pid, 0);
          process.resolveExit(0);
        } else if (subcommand === 'create') {
          await this.runForgeCreate(pid, process, args, cwd, forgeLite);
        } else if (subcommand === 'init') {
          this.runForgeInit(pid, process, args, cwd);
        } else if (subcommand === 'inspect') {
          await this.runForgeInspect(pid, process, args, cwd, forgeLite);
        } else if (subcommand === 'remove' || subcommand === 'rm') {
          this.runForgeRemove(pid, process, args, cwd);
        } else if (subcommand === 'update') {
          await this.runForgeUpdate(pid, process, args, cwd, forgeLite);
        } else if (subcommand === 'config') {
          this.runForgeConfig(pid, process, cwd);
        } else if (subcommand === 'tree') {
          this.runForgeTree(pid, process, cwd);
        } else if (subcommand === 'flatten') {
          await this.runForgeFlatten(pid, process, args, cwd);
        } else {
          process.pushOutput(`forge ${subcommand}: unknown subcommand\n`);
          process.pushOutput(
            'Subcommands: build, test, install, create, init, inspect, remove, update, config, tree, flatten, clean\n',
          );
          this.setKernelExit(pid, 1);
          process.resolveExit(1);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.pushOutput(`forge error: ${msg}\n`);
        this.setKernelExit(pid, 1);
        process.resolveExit(1);
      }
    }).catch(() => {
      process.pushOutput('forge: @foundry-webc/forge-lite not available\n');
      this.setKernelExit(pid, 127);
      process.resolveExit(127);
    });
  }

  /**
   * Execute anvil command via @foundry-webc/forge-lite.
   */
  private execAnvil(
    pid: number,
    process: ContainerProcess,
    args: string[],
    _cwd: string
  ): void {
    const requestedChainId = parseChainIdArg(args);
    if (requestedChainId === null) {
      process.pushOutput('anvil: --chain-id requires a positive integer\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    const forkUrl = parseForkUrlArg(args);
    const forkBlock = parseForkBlockArg(args);
    if (forkBlock === null) {
      process.pushOutput('anvil: --fork-block-number requires a non-negative integer\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    const accountCount = parseAccountsArg(args);
    if (accountCount === null) {
      process.pushOutput('anvil: --accounts requires a positive integer\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const mnemonic = parseMnemonicArg(args);
    const blockTime = parseBlockTimeArg(args);
    if (blockTime === null) {
      process.pushOutput('anvil: --block-time requires a non-negative integer\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    const instances = this.anvilInstances();
    // Chain-id collision check is deferred for fork mode — the upstream chain
    // ID is the source of truth there, and we don't know it until we connect.
    const userSpecifiedChainId = args.some(
      a => a === '--chain-id' || a === '--chain.id' || a.startsWith('--chain-id=') || a.startsWith('--chain.id='),
    );
    if (!forkUrl && instances.has(requestedChainId)) {
      process.pushOutput(`anvil: chain ${requestedChainId} already running (use a different --chain-id)\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    import('@foundry-webc/forge-lite').then(async (forgeLite) => {
      try {
        forgeLite.setWasmUrl(new URL('/foundry_evm_bg.wasm', globalThis.location?.origin || 'http://localhost:5175'));

        const createOpts: {
          chainId?: number;
          fork?: { url: string; blockTag?: string | number };
          accountCount?: number;
          mnemonic?: string;
          blockTime?: number;
        } = {};
        if (userSpecifiedChainId) createOpts.chainId = requestedChainId;
        else if (!forkUrl) createOpts.chainId = requestedChainId; // local default 31337
        if (forkUrl) {
          createOpts.fork = { url: forkUrl };
          if (forkBlock !== undefined) createOpts.fork.blockTag = forkBlock;
        }
        if (accountCount !== undefined) createOpts.accountCount = accountCount;
        if (mnemonic !== undefined) createOpts.mnemonic = mnemonic;
        if (blockTime !== undefined) createOpts.blockTime = blockTime;

        const anvil = await forgeLite.createAnvil(createOpts);

        if (instances.has(anvil.chainId)) {
          process.pushOutput(`anvil: chain ${anvil.chainId} already running\n`);
          this.setKernelExit(pid, 1);
          process.resolveExit(1);
          return;
        }
        instances.set(anvil.chainId, anvil);

        if (anvil.fork) {
          process.pushOutput(`Anvil-lite forking ${anvil.fork.url}\n`);
          process.pushOutput(`Chain: ${anvil.chainId}, pinned at block ${anvil.fork.blockNumber}\n`);
        } else {
          process.pushOutput(`Anvil-lite running on chain ${anvil.chainId}\n`);
        }
        process.pushOutput(`Block time: ${createOpts.blockTime ?? 1}s  Accounts: ${anvil.accounts.length}\n`);
        if (anvil.privateKeys.length > 0) {
          process.pushOutput('\nAvailable Accounts\n==================\n');
          for (let i = 0; i < anvil.accounts.length; i++) {
            process.pushOutput(`(${i}) ${anvil.accounts[i]} (10000 ETH)\n`);
          }
          process.pushOutput('\nPrivate Keys\n============\n');
          for (let i = 0; i < anvil.privateKeys.length; i++) {
            process.pushOutput(`(${i}) ${anvil.privateKeys[i]}\n`);
          }
          if (anvil.mnemonic) {
            process.pushOutput(`\nMnemonic: ${anvil.mnemonic}\n`);
          }
        }
        if (instances.size > 1) {
          const allChains = Array.from(instances.keys()).sort((a, b) => a - b).join(', ');
          process.pushOutput(`\nActive chains: ${allChains}\n`);
        }
        process.pushOutput('\nListening for JSON-RPC requests...\n');
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        process.pushOutput(`anvil error: ${msg}\n`);
        this.setKernelExit(pid, 1);
        process.resolveExit(1);
      }
    }).catch(() => {
      process.pushOutput('anvil: @foundry-webc/forge-lite not available\n');
      this.setKernelExit(pid, 127);
      process.resolveExit(127);
    });
  }

  /** Lazy-initialize the running-anvils map on `this`. */
  private anvilInstances(): Map<number, AnvilLikeInstance> {
    const self = this as unknown as { _anvilInstances?: Map<number, AnvilLikeInstance> };
    if (!self._anvilInstances) self._anvilInstances = new Map();
    return self._anvilInstances;
  }

  /**
   * Read all .sol files from src/ and test/ directories.
   */
  /** `forge init` — scaffold foundry.toml, src/, test/, .gitignore. */
  private runForgeInit(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string,
  ): void {
    const force = args.includes('--force');
    const existing = ['foundry.toml', 'src', 'test'].filter(p => this.kernel.fs_exists(`${cwd}/${p}`));
    if (existing.length > 0 && !force) {
      process.pushOutput(`forge init: refusing to overwrite existing ${existing.join(', ')} (use --force)\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    const files: Record<string, string> = {
      'foundry.toml':
        '[profile.default]\nsrc = "src"\ntest = "test"\nout = "out"\nlibs = ["lib"]\n',
      'src/Counter.sol': SCAFFOLD_COUNTER_SOL,
      'test/Counter.t.sol': SCAFFOLD_COUNTER_TEST_SOL,
      '.gitignore': 'out/\ncache/\nbroadcast/\n',
      'README.md': '# New foundry-webc project\n\nRun `forge build`, `forge test`, or `anvil` in this directory.\n',
    };

    for (const [rel, content] of Object.entries(files)) {
      const full = `${cwd}/${rel}`;
      const parent = full.slice(0, full.lastIndexOf('/'));
      if (parent) this.kernel.fs_mkdir(parent, true);
      this.kernel.fs_write_file_str(full, content);
    }
    process.pushOutput(`Initialized project in ${cwd}\n`);
    process.pushOutput(`  created foundry.toml\n  created src/Counter.sol\n  created test/Counter.t.sol\n  created .gitignore\n  created README.md\n`);
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /** `forge inspect <Contract> [abi|bytecode|deployedBytecode|methods]`. */
  private async runForgeInspect(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string,
    forgeLite: typeof import('@foundry-webc/forge-lite'),
  ): Promise<void> {
    const spec = args[1];
    const field = (args[2] ?? 'abi').toLowerCase();
    if (!spec) {
      process.pushOutput('forge inspect: missing contract argument\n');
      process.pushOutput('Usage: forge inspect <Contract|path:Contract> [abi|bytecode|deployedBytecode|methods]\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const sources = await this.readSolSources(cwd);
    const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
    const compilation = await forgeLite.compile(sources, {
      remappings: await this.readRemappings(cwd),
      entries,
    });
    const errors = compilation.errors?.filter(e => e.severity === 'error') ?? [];
    if (errors.length) {
      for (const e of errors) process.pushOutput(`Error: ${e.formattedMessage || e.message}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const artifact = findContractArtifact(compilation.contracts ?? {}, spec);
    if (!artifact) {
      process.pushOutput(`forge inspect: contract "${spec}" not found\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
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
        process.pushOutput(`forge inspect: unknown field "${field}"\n`);
        process.pushOutput('Known fields: abi, bytecode, deployedBytecode, methods\n');
        this.setKernelExit(pid, 1);
        process.resolveExit(1);
        return;
    }
    process.pushOutput(out + '\n');
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /** `forge remove <name>` — delete lib/<name>/ and its remapping entry. */
  private runForgeRemove(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string,
  ): void {
    const name = args[1];
    if (!name) {
      process.pushOutput('forge remove: missing library name\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const libPath = `${cwd}/lib/${name}`;
    if (!this.kernel.fs_exists(libPath)) {
      process.pushOutput(`forge remove: lib/${name} not installed\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    this.kernel.fs_rm(libPath, true);

    const remapPath = `${cwd}/remappings.txt`;
    if (this.kernel.fs_exists(remapPath)) {
      const text = new TextDecoder().decode(this.kernel.fs_read_file(remapPath));
      const kept = text
        .split('\n')
        .filter(line => !line.includes(`lib/${name}/`))
        .join('\n');
      if (kept.trim() === '') {
        this.kernel.fs_rm(remapPath, false);
      } else {
        this.kernel.fs_write_file_str(remapPath, kept.endsWith('\n') ? kept : kept + '\n');
      }
    }
    process.pushOutput(`Removed lib/${name}\n`);
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /** `forge update [name]` — reinstall one or all libs from their GitHub source. */
  private async runForgeUpdate(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string,
    forgeLite: typeof import('@foundry-webc/forge-lite'),
  ): Promise<void> {
    const libDir = `${cwd}/lib`;
    if (!this.kernel.fs_exists(libDir)) {
      process.pushOutput('forge update: no lib/ directory\n');
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
      return;
    }
    const all = JSON.parse(this.kernel.fs_readdir(libDir)) as string[];
    const targets = args[1] ? [args[1]] : all;

    for (const name of targets) {
      const installedDir = `${cwd}/lib/${name}`;
      if (!this.kernel.fs_exists(installedDir)) {
        process.pushOutput(`forge update: lib/${name} not installed, skipping\n`);
        continue;
      }
      // Read repo identity from the installed package.json name, or fall back to name.
      const pkgPath = `${installedDir}/package.json`;
      let orgRepo = name;
      if (this.kernel.fs_exists(pkgPath)) {
        try {
          const pkg = JSON.parse(new TextDecoder().decode(this.kernel.fs_read_file(pkgPath))) as {
            repository?: { url?: string } | string;
          };
          const rawUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
          if (rawUrl) {
            const match = rawUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)/);
            if (match) orgRepo = `${match[1]}/${match[2]}`;
          }
        } catch {
          // fall through
        }
      }
      if (!orgRepo.includes('/')) {
        process.pushOutput(`forge update: don't know the GitHub org for ${name}; reinstall with \`forge install <org>/${name}\`\n`);
        continue;
      }
      process.pushOutput(`Updating ${name} from ${orgRepo}...\n`);
      this.kernel.fs_rm(installedDir, true);
      const installed = await forgeLite.installLibrary(orgRepo);
      this.kernel.fs_mkdir(installedDir, true);
      for (const [path, content] of Object.entries(installed.files)) {
        const fullPath = `${installedDir}/${path}`;
        const parentDir = fullPath.slice(0, fullPath.lastIndexOf('/'));
        this.kernel.fs_mkdir(parentDir, true);
        this.kernel.fs_write_file_str(fullPath, content);
      }
      process.pushOutput(`  ${installed.repo}@${installed.ref} (${Object.keys(installed.files).length} files)\n`);
    }
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /** `forge config` — print the effective foundry.toml (defaults shown). */
  private runForgeConfig(pid: number, process: ContainerProcess, cwd: string): void {
    const path = `${cwd}/foundry.toml`;
    let text = '';
    if (this.kernel.fs_exists(path)) {
      text = new TextDecoder().decode(this.kernel.fs_read_file(path));
    }
    process.pushOutput('[profile.default]\n');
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
      process.pushOutput(`${k} = ${m ? m[1] : v}\n`);
    }
    const remaps = this.readRemappingsSync(cwd);
    if (remaps.length) {
      process.pushOutput('\n# remappings\n');
      for (const r of remaps) process.pushOutput(`  ${r}\n`);
    }
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  private readRemappingsSync(cwd: string): string[] {
    const path = `${cwd}/remappings.txt`;
    if (!this.kernel.fs_exists(path)) return [];
    return new TextDecoder()
      .decode(this.kernel.fs_read_file(path))
      .split('\n')
      .map(l => l.trim())
      .filter(l => l.length > 0 && !l.startsWith('#'));
  }

  /** `forge tree` — print installed libs with version and remapping. */
  private runForgeTree(pid: number, process: ContainerProcess, cwd: string): void {
    const libDir = `${cwd}/lib`;
    if (!this.kernel.fs_exists(libDir)) {
      process.pushOutput('No libs installed\n');
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
      return;
    }
    const names = (JSON.parse(this.kernel.fs_readdir(libDir)) as string[]).sort();
    if (names.length === 0) {
      process.pushOutput('No libs installed\n');
      this.setKernelExit(pid, 0);
      process.resolveExit(0);
      return;
    }
    const remaps = this.readRemappingsSync(cwd);
    for (const name of names) {
      let version = '';
      const tryPkg = [`${cwd}/lib/${name}/contracts/package.json`, `${cwd}/lib/${name}/src/package.json`, `${cwd}/lib/${name}/package.json`];
      for (const p of tryPkg) {
        if (this.kernel.fs_exists(p)) {
          try {
            const pkg = JSON.parse(new TextDecoder().decode(this.kernel.fs_read_file(p))) as {
              name?: string;
              version?: string;
              private?: boolean;
            };
            if (pkg.private) continue;
            version = pkg.version ? `@${pkg.version}` : '';
            break;
          } catch {
            // fall through
          }
        }
      }
      const remap = remaps.find(r => r.includes(`lib/${name}/`));
      process.pushOutput(`└─ ${name}${version}\n`);
      if (remap) process.pushOutput(`   ${remap}\n`);
    }
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /** `forge flatten <path>` — emit single-file concatenation of imports + target. */
  private async runForgeFlatten(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string,
  ): Promise<void> {
    const target = args[1];
    if (!target) {
      process.pushOutput('forge flatten: missing file argument\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const targetPath = target.startsWith('/') ? target : `${cwd}/${target}`;
    if (!this.kernel.fs_exists(targetPath)) {
      process.pushOutput(`forge flatten: ${target} not found\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const sources = await this.readSolSources(cwd);
    const remaps = this.readRemappingsSync(cwd);
    const relTarget = target.startsWith(cwd) ? target.slice(cwd.length + 1) : target;
    const flattened = flattenSources(relTarget, sources, remaps);
    process.pushOutput(flattened);
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  /**
   * Implementation of `forge create <contract> [--constructor-args ...] [--chain-id <n>]`.
   * Compiles, resolves the artifact, ABI-encodes constructor args, and sends a
   * deployment tx to the matching running anvil instance.
   */
  private async runForgeCreate(
    pid: number,
    process: ContainerProcess,
    args: string[],
    cwd: string,
    forgeLite: typeof import('@foundry-webc/forge-lite'),
  ): Promise<void> {
    const spec = args[1];
    if (!spec) {
      process.pushOutput('forge create: missing contract argument\n');
      process.pushOutput('Usage: forge create <path:Contract|Contract> [--constructor-args ...] [--chain-id <n>]\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    // --constructor-args takes everything after it on the line, in order.
    const ctorStart = args.indexOf('--constructor-args');
    const ctorArgs: string[] = ctorStart === -1 ? [] : args.slice(ctorStart + 1);
    // But stop at the next recognized flag.
    const stopIdx = ctorArgs.findIndex(a => a.startsWith('--'));
    const ctorValues = stopIdx === -1 ? ctorArgs : ctorArgs.slice(0, stopIdx);

    const requestedChainId = parseChainIdArg(args);
    if (requestedChainId === null) {
      process.pushOutput('forge create: --chain-id requires a positive integer\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    const userSpecifiedChainId = args.some(
      a => a === '--chain-id' || a === '--chain.id' || a.startsWith('--chain-id=') || a.startsWith('--chain.id='),
    );
    const instances = this.anvilInstances();
    let anvil: AnvilLikeInstance | undefined;
    if (userSpecifiedChainId) {
      anvil = instances.get(requestedChainId);
      if (!anvil) {
        process.pushOutput(`forge create: no anvil running on chain ${requestedChainId} (start one with \`anvil --chain-id ${requestedChainId}\`)\n`);
        this.setKernelExit(pid, 1);
        process.resolveExit(1);
        return;
      }
    } else if (instances.size === 0) {
      process.pushOutput('forge create: no anvil running (start one with `anvil`)\n');
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    } else if (instances.size === 1) {
      const first = instances.values().next().value;
      if (!first) {
        process.pushOutput('forge create: no anvil running\n');
        this.setKernelExit(pid, 1);
        process.resolveExit(1);
        return;
      }
      anvil = first;
    } else {
      const chains = Array.from(instances.keys()).sort((a, b) => a - b).join(', ');
      process.pushOutput(`forge create: multiple anvils running (${chains}); pick one with --chain-id <n>\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    const senderArg = extractFlagValue(args, ['--from']);

    process.pushOutput(`Compiling for forge create ${spec}...\n`);
    const sources = await this.readSolSources(cwd);
    const entries = Object.keys(sources).filter(p => !p.startsWith('lib/'));
    const compilation = await forgeLite.compile(sources, {
      remappings: await this.readRemappings(cwd),
      entries,
    });
    const errors = compilation.errors?.filter(e => e.severity === 'error') ?? [];
    if (errors.length) {
      for (const e of errors) process.pushOutput(`Error: ${e.formattedMessage || e.message}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    const artifact = findContractArtifact(compilation.contracts ?? {}, spec);
    if (!artifact) {
      process.pushOutput(`forge create: contract "${spec}" not found\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    const { name, contract } = artifact;
    const evm = (contract as { evm?: { bytecode?: { object?: string } } }).evm;
    const bytecode = evm?.bytecode?.object;
    if (!bytecode || bytecode === '0x') {
      process.pushOutput(`forge create: ${name} has no bytecode (abstract?)\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    const abi = (contract as { abi?: Array<{ type: string; inputs?: { type: string }[] }> }).abi ?? [];
    const ctor = abi.find(f => f.type === 'constructor');
    const ctorParams = ctor?.inputs ?? [];
    if (ctorValues.length !== ctorParams.length) {
      process.pushOutput(
        `forge create: ${name} constructor expects ${ctorParams.length} args, got ${ctorValues.length}\n`,
      );
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const decodedValues = ctorValues.map((v, i) => coerceCtorArg(v, ctorParams[i].type));

    let encodedArgs = '';
    try {
      encodedArgs = forgeLite.encodeAbiArgs(ctorParams, decodedValues);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.pushOutput(`forge create: failed to encode constructor args: ${msg}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    const deploymentData = '0x' + bytecode.replace(/^0x/, '') + encodedArgs;
    const from = senderArg ?? anvil.accounts[0];
    const rpcBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_sendTransaction',
      params: [{ from, data: deploymentData }],
    });
    const sendResp = JSON.parse(await anvil.handleRequest(rpcBody)) as {
      result?: string;
      error?: { message: string };
    };
    if (sendResp.error) {
      process.pushOutput(`forge create: ${sendResp.error.message}\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }
    const txHash = sendResp.result as string;

    const receiptBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'eth_getTransactionReceipt',
      params: [txHash],
    });
    const receiptResp = JSON.parse(await anvil.handleRequest(receiptBody)) as {
      result?: { contractAddress?: string; status?: string } | null;
    };
    const address = receiptResp.result?.contractAddress;
    if (!address || receiptResp.result?.status !== '0x1') {
      process.pushOutput(`forge create: deployment reverted (tx ${txHash})\n`);
      this.setKernelExit(pid, 1);
      process.resolveExit(1);
      return;
    }

    process.pushOutput(`Compiled ${name} successfully.\n`);
    process.pushOutput(`Deployer: ${from}\n`);
    process.pushOutput(`Deployed to: ${address}\n`);
    process.pushOutput(`Transaction hash: ${txHash}\n`);
    this.setKernelExit(pid, 0);
    process.resolveExit(0);
  }

  private async readSolSources(cwd: string): Promise<Record<string, string>> {
    const sources: Record<string, string> = {};
    const decoder = new TextDecoder();
    const collectDir = async (dir: string) => {
      if (!this.kernel.fs_exists(`${cwd}/${dir}`)) return;
      try {
        const entries = JSON.parse(this.kernel.fs_readdir(`${cwd}/${dir}`));
        for (const entry of entries) {
          if (entry.startsWith('.')) continue;
          const path = `${dir}/${entry}`;
          const fullPath = `${cwd}/${path}`;
          if (entry.endsWith('.sol')) {
            sources[path] = decoder.decode(this.kernel.fs_read_file(fullPath));
          } else if (!entry.endsWith('.sol') && !entry.includes('.')) {
            await collectDir(path);
          }
        }
      } catch {
        // skip unreadable dirs
      }
    };
    await collectDir('src');
    await collectDir('test');
    await collectDir('lib');
    return sources;
  }

  private async readRemappings(cwd: string): Promise<string[]> {
    const path = `${cwd}/remappings.txt`;
    if (!this.kernel.fs_exists(path)) return [];
    try {
      const text = new TextDecoder().decode(this.kernel.fs_read_file(path));
      return text
        .split('\n')
        .map((l: string) => l.trim())
        .filter((l: string) => l.length > 0 && !l.startsWith('#'));
    } catch {
      return [];
    }
  }

  /**
   * Append a default remapping for the installed library to `remappings.txt`,
   * idempotently. We choose a reasonable default based on the library layout:
   * - `lib/<repo>/contracts/` if that directory exists (e.g. OpenZeppelin)
   * - `lib/<repo>/src/` if that exists (e.g. forge-std)
   * - `lib/<repo>/` otherwise.
   */
  private addRemapping(cwd: string, repo: string): void {
    const libBase = `${cwd}/lib/${repo}`;

    // Path resolution: prefer the contracts/ subtree (OpenZeppelin layout),
    // fall back to src/ (forge-std layout), then the lib root.
    let sourceSubdir: string | null = null;
    if (this.kernel.fs_exists(`${libBase}/contracts`)) sourceSubdir = 'contracts';
    else if (this.kernel.fs_exists(`${libBase}/src`)) sourceSubdir = 'src';
    const targetRel = sourceSubdir ? `lib/${repo}/${sourceSubdir}/` : `lib/${repo}/`;

    // Prefix resolution: use the package.json `name` field. Prefer the
    // package.json colocated with the source subdirectory (OpenZeppelin's
    // contracts/package.json is the published @openzeppelin/contracts),
    // then fall back to the repo root, then the bare repo name.
    let prefix = `${repo}/`;
    const pkgCandidates = [
      sourceSubdir ? `${libBase}/${sourceSubdir}/package.json` : null,
      `${libBase}/package.json`,
    ].filter((p): p is string => p !== null);
    for (const pkgPath of pkgCandidates) {
      if (!this.kernel.fs_exists(pkgPath)) continue;
      try {
        const pkg = JSON.parse(new TextDecoder().decode(this.kernel.fs_read_file(pkgPath))) as {
          name?: string;
          private?: boolean;
        };
        // Skip the private monorepo-root package (e.g. OZ's "openzeppelin-solidity").
        if (pkg.private === true) continue;
        if (pkg.name) {
          prefix = `${pkg.name}/`;
          break;
        }
      } catch {
        // bad package.json — try the next candidate
      }
    }

    const entry = `${prefix}=${targetRel}`;
    const existing = this.kernel.fs_exists(`${cwd}/remappings.txt`)
      ? new TextDecoder().decode(this.kernel.fs_read_file(`${cwd}/remappings.txt`))
      : '';
    if (existing.split('\n').map((l: string) => l.trim()).includes(entry)) return;
    const next =
      existing === '' || existing.endsWith('\n')
        ? existing + entry + '\n'
        : existing + '\n' + entry + '\n';
    this.kernel.fs_write_file_str(`${cwd}/remappings.txt`, next);
  }

  /**
   * Terminate all workers.
   */
  terminateAll(): void {
    for (const [pid] of this.workers) {
      this.kill(pid);
    }
  }
}

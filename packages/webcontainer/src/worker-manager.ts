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

    // Interactive shell gets its own process
    if (command === 'jsh' || command === 'sh' || command === 'bash') {
      return this.spawnShellSession(pid, cwd, env);
    }

    const process = new ContainerProcess(pid);

    // For npm/node commands, register in kernel process table.
    // Shell builtins handled by shell_execute don't need kernel tracking.
    let kernelPid: number | null = null;
    if (command === 'npm' || command === 'npx' || command === 'node') {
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

    // Determine execution strategy
    if (command === 'npm' || command === 'npx') {
      this.execNpm(pid, process, command, args, cwd);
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

    return process;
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

    if (command === 'npm' && (subcommand === 'install' || subcommand === 'i')) {
      this.execNpmInstall(pid, process, cwd);
    } else if (command === 'npm' && subcommand === 'run') {
      this.execNpmRun(pid, process, args.slice(1), cwd);
    } else if (command === 'npm' && (subcommand === 'start' || subcommand === 'test')) {
      this.execNpmRun(pid, process, [subcommand], cwd);
    } else if (command === 'npx') {
      this.execNpx(pid, process, args, cwd);
    } else {
      process.pushOutput(`npm ${subcommand}: not yet implemented\n`);
      this.setKernelExit(pid,1);
      process.resolveExit(1);
    }
  }

  /**
   * Execute `npm install` — fetches packages and installs into VFS.
   */
  private execNpmInstall(
    pid: number,
    process: ContainerProcess,
    cwd: string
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

    // Run async install flow
    this.packageFetcher
      .install(packageJsonStr, (msg) => {
        process.pushOutput(msg + '\n');
      })
      .then((report) => {
        process.pushOutput(`\n${report.message}\n`);
        this.setKernelExit(pid,0);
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

      // Execute the script via shell
      const resultJson = this.kernel.shell_execute(script, cwd);
      const result = JSON.parse(resultJson) as {
        stdout: string;
        exitCode: number;
      };
      if (result.stdout) {
        process.pushOutput(result.stdout);
      }
      this.setKernelExit(pid,result.exitCode);
      process.resolveExit(result.exitCode);
    } catch (err) {
      process.pushOutput(
        `npm ERR! ${err instanceof Error ? err.message : String(err)}\n`
      );
      this.setKernelExit(pid,1);
      process.resolveExit(1);
    }
  }

  /**
   * Execute npx — run a package binary.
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
      this.setKernelExit(pid,1);
      process.resolveExit(1);
      return;
    }

    // Try to find it in node_modules/.bin
    const binPath = `${cwd}/node_modules/.bin/${pkg}`;
    if (this.kernel.fs_exists(binPath)) {
      try {
        const cmd = this.buildCommandString('node', [binPath, ...args.slice(1)]);
        const resultJson = this.kernel.shell_execute(cmd, cwd);
        const result = JSON.parse(resultJson) as {
          stdout: string;
          exitCode: number;
        };
        if (result.stdout) {
          process.pushOutput(result.stdout);
        }
        this.setKernelExit(pid,result.exitCode);
        process.resolveExit(result.exitCode);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        process.pushOutput(`npx: ${message}\n`);
        this.setKernelExit(pid,1);
        process.resolveExit(1);
      }
    } else {
      process.pushOutput(
        `npx: '${pkg}' not found. Run 'npm install' first.\n`
      );
      this.setKernelExit(pid,1);
      process.resolveExit(1);
    }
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
    };

    try {
      let result;

      if (args.length === 0) {
        // No args — node REPL not supported, exit with message
        process.pushOutput('Welcome to Node.js (WebContainer)\nREPL is not supported. Use node <script.js> or node -e "code".\n');
        this.setKernelExit(pid,0);
        process.resolveExit(0);
        return;
      }

      // Handle -e / --eval flag
      const evalIdx = args.indexOf('-e') !== -1 ? args.indexOf('-e') : args.indexOf('--eval');
      if (evalIdx !== -1 && evalIdx + 1 < args.length) {
        const code = args[evalIdx + 1];
        result = executeCode(this.kernelRpc, code, execOpts);
      } else if (args[0] === '-p' || args[0] === '--print') {
        // -p: evaluate and print
        const code = args[1] || '';
        result = executeCode(this.kernelRpc, `process.stdout.write(String(${code}))`, execOpts);
      } else if (args[0].startsWith('-')) {
        // Unknown flag
        process.pushOutput(`node: bad option: ${args[0]}\n`);
        this.setKernelExit(pid,1);
        process.resolveExit(1);
        return;
      } else {
        // Execute a script file
        let scriptPath = args[0];
        if (!pathModule.isAbsolute(scriptPath)) {
          scriptPath = pathModule.join(cwd, scriptPath);
        }
        result = executeScript(this.kernelRpc, scriptPath, execOpts);
      }

      this.setKernelExit(pid,result.exitCode);
      process.resolveExit(result.exitCode);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      process.pushOutput(`node: ${msg}\n`);
      this.setKernelExit(pid,1);
      process.resolveExit(1);
    }
  }

  /**
   * Build a shell command string from command + args.
   */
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
        // Point WASM loader at the served binary
        (forgeLite as any).setWasmUrl(new URL('/foundry_evm_bg.wasm', globalThis.location?.origin || 'http://localhost:5175'));

        if (subcommand === 'build') {
          const result = await forgeLite.compile(
            await this.readSolSources(cwd)
          );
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
          const result = await forgeLite.runTests({
            sources: await this.readSolSources(cwd),
            match,
            onOutput: (line: string) => process.pushOutput(line + '\n'),
          });
          const code = result.failed > 0 ? 1 : 0;
          this.setKernelExit(pid, code);
          process.resolveExit(code);
        } else {
          process.pushOutput(`forge ${subcommand}: unknown subcommand\n`);
          process.pushOutput('Usage: forge build | forge test [--match-test <pattern>]\n');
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
    _args: string[],
    _cwd: string
  ): void {
    import('@foundry-webc/forge-lite').then(async (forgeLite) => {
      try {
        (forgeLite as any).setWasmUrl(new URL('/foundry_evm_bg.wasm', globalThis.location?.origin || 'http://localhost:5175'));
        const anvil = await forgeLite.createAnvil();
        process.pushOutput('Anvil-lite running on http://localhost:8545\n');
        process.pushOutput('Chain ID: 31337\n');
        process.pushOutput('10 accounts funded with 10000 ETH each\n\n');
        process.pushOutput('Listening for JSON-RPC requests...\n');

        // Store the anvil instance for HTTP routing
        (this as any)._anvilInstance = anvil;

        // Anvil stays alive - don't resolve exit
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

  /**
   * Read all .sol files from src/ and test/ directories.
   */
  private async readSolSources(cwd: string): Promise<Record<string, string>> {
    const sources: Record<string, string> = {};
    const collectDir = async (dir: string) => {
      try {
        const entries = JSON.parse(this.kernel.fs_readdir(`${cwd}/${dir}`));
        for (const entry of entries) {
          const path = `${dir}/${entry}`;
          const fullPath = `${cwd}/${path}`;
          if (entry.endsWith('.sol')) {
            const content = new TextDecoder().decode(this.kernel.fs_read_file(fullPath));
            sources[path] = content;
          } else if (!entry.startsWith('.') && !entry.includes('.')) {
            await collectDir(path);
          }
        }
      } catch {
        // Directory doesn't exist, skip
      }
    };
    await collectDir('src');
    await collectDir('test');
    return sources;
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
